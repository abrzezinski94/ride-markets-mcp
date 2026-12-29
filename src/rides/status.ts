import { Connection, PublicKey } from "@solana/web3.js";
import * as gov from "@realms-today/sowell-governance";
import type { RideApi } from "../api.js";
import { GOV_PROGRAM_ID, USDC_MINT } from "../constants.js";
import { vaultByGovernance } from "../funds.js";
import { betView } from "./bet.js";
import { claimState, claimView } from "./claim.js";

const RESULT_NOTE =
  "vaultTradePnlUsd / realizedPnlUsd are the vault's trade result, not yours. Your result: on a profit, the vault's " +
  "profit share minus Ride's 10% fee; on a loss, the loss plus 10% of the bond left after it (see claim).";

type Stage =
  | "unknown (chain read failed)"
  | "finished (paid out, accounts closed)"
  | "not found (not a ride, or finished and not indexed yet)"
  | "finished"
  | "sold, settling"
  | "open"
  | "not started (buy not done yet)";

function stageOf(bet: ReturnType<typeof betView> | null, chainReadFailed: boolean, indexed: boolean, sold: boolean): Stage {
  if (!bet) {
    if (chainReadFailed) return "unknown (chain read failed)";
    return indexed ? "finished (paid out, accounts closed)" : "not found (not a ride, or finished and not indexed yet)";
  }
  if (bet.finished) return "finished";
  if (sold) return "sold, settling";
  return bet.executed ? "open" : "not started (buy not done yet)";
}

/** Everything about one ride, from chain and the Ride services. Each source may fail on its own. */
export async function rideStatus(api: RideApi, conn: Connection, proposalPk: string) {
  const betPk = gov.getBetAddress(GOV_PROGRAM_ID, new PublicKey(proposalPk));
  const [bet, realized, close, exit] = await Promise.allSettled([
    gov.fetchBet(conn, betPk, { throwIfMissing: false }),
    api.realized(proposalPk),
    api.closeStatus(proposalPk),
    api.exitStatus(proposalPk),
  ]);
  const account = bet.status === "fulfilled" ? bet.value : null;
  const view = account ? betView(account) : null;

  let claim: unknown = null;
  if (account) {
    const inUsd = vaultByGovernance(account.governance.toBase58())?.identity.bondMint === USDC_MINT;
    claim = await claimState(conn, betPk, account)
      .then((state) => (state.ready ? claimView(state, inUsd) : state))
      .catch(() => ({ ready: null, reason: "Could not read the stake receipt; try again." }));
  }
  const realizedPnl = realized.status === "fulfilled" ? realized.value.realizedPnlUsd : null;
  // A finished ride's accounts are closed after payout: fall back to the P&L service's record.
  const record = bet.status === "fulfilled" && !account ? await api.pnlRecord(proposalPk).catch(() => null) : null;
  return {
    proposalPk,
    stage: stageOf(view, bet.status === "rejected", record !== null, realizedPnl !== null),
    bet: view,
    realizedPnlUsd: realizedPnl,
    note: RESULT_NOTE,
    result: record,
    closeRequest: close.status === "fulfilled" ? close.value : null,
    stopLossTakeProfit: exit.status === "fulfilled" ? exit.value : null,
    claim,
  };
}
