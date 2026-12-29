import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type Keypair,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as gov from "@realms-today/sowell-governance";
import { readTokenAmount, sendAndConfirm } from "../chain.js";
import { GOV_PROGRAM_ID, USDC_MINT } from "../constants.js";
import { RideError } from "../errors.js";
import { usd } from "../units.js";
import { CLAIMABLE_BET_VERSION, bondSplit, isClaimable } from "./bet.js";

/** Compute for ATA creates, the payout and closing the receipt. */
const CLAIM_CU_LIMIT = 280_000;

export type ClaimState =
  | { ready: false; reason: string }
  | { ready: true; bond: bigint; lossToVault: bigint; rideFee: bigint; back: bigint };
export type ReadyClaim = Extract<ClaimState, { ready: true }>;

/** The rider's receipt: seeded with the bet itself. */
function receiptAddress(betPk: PublicKey): PublicKey {
  return gov.getReceiptAddress(GOV_PROGRAM_ID, betPk, betPk);
}

/** Whether the bond can be claimed now, and how it splits, in bond-coin atoms. */
export async function claimState(conn: Connection, betPk: PublicKey, bet: gov.BetAccount): Promise<ClaimState> {
  if (bet.version !== CLAIMABLE_BET_VERSION) return { ready: false, reason: "Older ride: its stake is paid out automatically." };
  if (!isClaimable(bet)) return { ready: false, reason: "Ride not finished yet." };
  const receipt = await gov.fetchReceipt(conn, receiptAddress(betPk), { throwIfMissing: false });
  if (!receipt || receipt.isWithdrawn || receipt.amount <= 0n) return { ready: false, reason: "Already claimed or paid out." };
  return { ready: true, bond: receipt.amount, ...bondSplit(bet, receipt.amount) };
}

/** A ready claim for the agent: dollars when the bond is USDC, bond-coin atoms otherwise. */
export function claimView(state: ReadyClaim, inUsd: boolean) {
  const amount = (v: bigint) => (inUsd ? usd(v) : v.toString());
  const fullLoss = state.back === 0n;
  return {
    ready: true,
    fullLoss,
    reason: fullLoss
      ? "The loss used the whole stake: no USDC comes back. claim_stake still closes the receipt and returns about 0.0008 SOL of rent."
      : "Stake can be claimed with claim_stake.",
    unit: inUsd ? "USD" : "bond coin atoms",
    bond: amount(state.bond),
    lossToVault: amount(state.lossToVault),
    rideFee: amount(state.rideFee),
    claimable: amount(state.back),
    /** What this ride cost the rider from the bond (the profit share, if any, was paid at the sale). */
    riderBondResult: inUsd ? -usd(state.bond - state.back) : (state.back - state.bond).toString(),
  };
}

/** One transaction, built here: returns the bond (minus any loss and fee) to the wallet and closes the receipt. */
export async function claimStake(conn: Connection, kp: Keypair, proposalPk: string) {
  const me = kp.publicKey;
  const proposal = new PublicKey(proposalPk);
  const betPk = gov.getBetAddress(GOV_PROGRAM_ID, proposal);
  const bet = await gov.fetchBet(conn, betPk, { throwIfMissing: false });
  if (!bet) throw new RideError("No bet account for this ride (already cleaned up, or not a ride).", "no_bet");
  if (!bet.creator.equals(me)) throw new RideError("This wallet is not the rider of this ride.", "not_rider");
  const state = await claimState(conn, betPk, bet);
  if (!state.ready) return { claimed: false, reason: state.reason };

  const governance = await gov.fetchGovernance(conn, bet.governance, { throwIfMissing: false });
  if (!governance) throw new RideError("Vault governance not found.", "vault_not_found");
  const realm = governance.realm;
  const config = await gov.fetchSowellianConfig(conn, gov.getSowellianConfigAddress(GOV_PROGRAM_ID, realm), { throwIfMissing: false });
  if (!config) throw new RideError("Vault config not found.", "vault_not_found");
  const mint = config.communityMint;
  const mintInfo = await conn.getAccountInfo(mint);
  if (!mintInfo) throw new RideError("Bond coin not found.", "vault_not_found");
  const tokenProgram = mintInfo.owner;
  const inUsd = mint.toBase58() === USDC_MINT;

  const receipt = receiptAddress(betPk);
  const myAta = getAssociatedTokenAddressSync(mint, me, false, tokenProgram);
  const betVault = getAssociatedTokenAddressSync(mint, betPk, true, tokenProgram);
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CLAIM_CU_LIMIT }),
    createAssociatedTokenAccountIdempotentInstruction(me, myAta, me, mint, tokenProgram),
  ];
  let lossAccounts = {};
  if (!bet.cancelled) {
    // A loss pays the vault and Ride: their token accounts must exist.
    const vaultAta = getAssociatedTokenAddressSync(mint, config.treasuryWallet, true, tokenProgram);
    const rideAta = getAssociatedTokenAddressSync(mint, gov.FEE_TAKER, true, tokenProgram);
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(me, vaultAta, config.treasuryWallet, mint, tokenProgram),
      createAssociatedTokenAccountIdempotentInstruction(me, rideAta, gov.FEE_TAKER, mint, tokenProgram),
    );
    lossAccounts = { treasuryTokenAccount: vaultAta, rideTokenAccount: rideAta };
  }
  ixs.push(
    gov.withdrawPayoffInstruction({
      programId: GOV_PROGRAM_ID,
      realm,
      governance: bet.governance,
      proposal,
      parent: betPk,
      parentVault: betVault,
      receipt,
      destinationTokenAccount: myAta,
      communityMint: mint,
      splTokenProgram: tokenProgram,
      ...lossAccounts,
    }),
    gov.closeReceiptInstruction({ programId: GOV_PROGRAM_ID, proposal, parent: betPk, receipt, beneficiary: me }),
  );
  const tokenBalance = async () => readTokenAmount((await conn.getAccountInfo(myAta, "confirmed").catch(() => null))?.data);
  const before = await tokenBalance();
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  tx.sign([kp]);
  const signature = await sendAndConfirm(conn, tx);
  const received = (await tokenBalance()) - before;
  const view = claimView(state, inUsd);
  return {
    claimed: !view.fullLoss,
    settled: true,
    received: inUsd ? usd(received) : received.toString(),
    unit: view.unit,
    breakdown: { bond: view.bond, lossToVault: view.lossToVault, rideFee: view.rideFee },
    note: view.fullLoss ? "No coins back: the loss used the whole bond. The receipt rent came back in SOL." : undefined,
    signature,
    explorer: `https://solscan.io/tx/${signature}`,
  };
}
