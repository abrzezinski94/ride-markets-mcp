/**
 * Structural checks of the open transactions. Pure: no network.
 *
 * The core rule: the wallet (account 0, the fee payer) may appear only in the
 * account slots a Ride open needs. A program gets the wallet's signer power only
 * in instructions that list the wallet, so this rule blocks token transfers,
 * approvals, SOL transfers and swaps out of the wallet. On top of that, every
 * program is allowlisted per step, and the bond, trade, vault and swap program
 * are read from the signed bytes, not from the API's JSON.
 */
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import * as gov from "@realms-today/sowell-governance";
import {
  IX_EXECUTE_INTENT,
  JUPITER_V6_PROGRAM_ID,
  getVaultAuthorityAddress,
} from "@realms-today/sowell-governance/dist/tradeExecutor/index.js";
import type { TxBlob } from "../api.js";
import { GOV_PROGRAM_ID, TRADE_EXECUTOR_ID, USDC_MINT_ID } from "../constants.js";
import { errorMessage } from "../errors.js";
import { ANCHOR_DISCRIMINATOR_LEN, decodeCpwtData, decodeCreateIntentData } from "./decode.js";
import {
  ATA_CREATE_TAGS,
  ATA_PROGRAM_ID,
  AtaCreateAccounts,
  COMPUTE_BUDGET_ID,
  COMPUTE_BUDGET_U32_IX_LEN,
  COMPUTE_BUDGET_U64_IX_LEN,
  ComputeBudgetIx,
  CpwtAccounts,
  CreateIntentAccounts,
  DEFAULT_CU_PER_IX,
  EXECUTE_INTENT_MIN_ACCOUNTS,
  ExecuteIntentAccounts,
  ExecuteTransactionAccounts,
  LIGHTHOUSE_FIRST_ASSERT_TAG,
  LIGHTHOUSE_ID,
  MAX_HEAP_FRAME_BYTES,
  MICRO_LAMPORTS_PER_LAMPORT,
  SYSTEM_PROGRAM_ID,
  SYSTEM_TRANSFER_IX_LEN,
  SYSTEM_TRANSFER_TAG,
  SetupAccounts,
  SystemTransferAccounts,
} from "./layouts.js";
import {
  MAX_ATA_CREATES,
  MAX_CU_LIMIT,
  MAX_PREFUND_LAMPORTS,
  MAX_PRIORITY_FEE_LAMPORTS,
  OPEN_LABELS,
  isOpenLabel,
  nativeTreasury,
  refuse,
  type OpenLabel,
  type OpenPolicy,
} from "./policy.js";

// ---------- batch shape ----------

/**
 * Decide whether a build reply may be signed.
 * - A label outside the open steps, a repeat, or a wrong order: refuse.
 * - A label that already landed in this call, or (after the first round) anything but the
 *   remaining execute steps: "wait" (the API is lagging; poll again, sign nothing).
 */
export function planBatch(txs: Pick<TxBlob, "label">[], landed: string[], laterRound: boolean): "sign" | "wait" {
  let last = -1;
  for (const { label } of txs) {
    const i = OPEN_LABELS.indexOf(label as OpenLabel);
    if (i < 0) refuse(label, "this server never asks for this transaction");
    if (i <= last) refuse(label, "transactions are repeated or out of order");
    last = i;
  }
  for (const { label } of txs) {
    if (landed.includes(label)) return "wait";
    if (laterRound && label !== "executeTransaction" && label !== "executeIntent") return "wait";
  }
  return "sign";
}

// ---------- one transaction ----------

/** One instruction being checked. */
interface IxCtx {
  label: OpenLabel;
  program: PublicKey;
  data: Buffer;
  accounts: PublicKey[];
  /** Positions of the wallet in `accounts`. */
  walletAt: number[];
  policy: OpenPolicy;
}

/** Refuse if the wallet sits in any slot but `allowed`. */
function walletOnlyAt(ix: IxCtx, ...allowed: number[]): void {
  if (ix.walletAt.some((pos) => !allowed.includes(pos))) {
    refuse(ix.label, `${ix.program.toBase58()} uses your wallet in a slot a Ride open never needs`);
  }
}

interface TxTally {
  cuLimit?: number;
  cuPrice?: bigint;
  govIxs: number;
  tradeIxs: number;
  ataCreates: number;
  /** Instructions other than compute budget. */
  otherIxs: number;
  intent?: PublicKey;
  prefundTo?: PublicKey;
}

/**
 * Check one open transaction against the policy. `keys` are the message's account
 * keys with lookup tables resolved. Returns the intent an executeIntent runs.
 */
export function checkOpenTx(tx: VersionedTransaction, label: string, keys: PublicKey[], p: OpenPolicy): { intent?: PublicKey } {
  if (!isOpenLabel(label)) refuse(label, "unknown transaction");
  const msg = tx.message;
  if (!msg.staticAccountKeys[0]?.equals(p.wallet)) refuse(label, "fee payer is not your wallet");
  const maxSigners = label === "executeIntent" ? 2 : 1;
  if (msg.header.numRequiredSignatures > maxSigners) refuse(label, "needs more signers than a Ride open does");

  const t: TxTally = { govIxs: 0, tradeIxs: 0, ataCreates: 0, otherIxs: 0 };
  for (const compiled of msg.compiledInstructions) {
    const program = keys[compiled.programIdIndex];
    const accounts = compiled.accountKeyIndexes.map((i) => keys[i]);
    if (!program || accounts.some((a) => !a)) refuse(label, "references an account that is not in the transaction");
    const a = accounts as PublicKey[];
    const ix: IxCtx = {
      label,
      program,
      data: Buffer.from(compiled.data),
      accounts: a,
      walletAt: a.flatMap((k, pos) => (k.equals(p.wallet) ? [pos] : [])),
      policy: p,
    };
    if (program.equals(COMPUTE_BUDGET_ID)) checkComputeBudgetIx(ix, t);
    else {
      t.otherIxs++;
      checkProgramIx(ix, t);
    }
  }

  if (label === "executeIntent") {
    if (t.tradeIxs !== 1 || t.govIxs !== 0) refuse(label, "must run exactly one execute_intent");
  } else if (t.govIxs !== 1 || t.otherIxs !== 1) {
    refuse(label, "must hold exactly one governance instruction");
  }
  if (t.prefundTo && (!t.intent || !t.prefundTo.equals(getVaultAuthorityAddress(t.intent, TRADE_EXECUTOR_ID)[0]))) {
    refuse(label, "sends SOL somewhere other than this trade's vault authority");
  }
  const limit = BigInt(t.cuLimit ?? Math.min(MAX_CU_LIMIT, DEFAULT_CU_PER_IX * t.otherIxs));
  const fee = ((t.cuPrice ?? 0n) * limit + MICRO_LAMPORTS_PER_LAMPORT - 1n) / MICRO_LAMPORTS_PER_LAMPORT;
  if (fee > MAX_PRIORITY_FEE_LAMPORTS) refuse(label, `priority fee ${fee} lamports is above ${MAX_PRIORITY_FEE_LAMPORTS}`);
  return { intent: t.intent };
}

/** One compute limit, one price, and the harmless heap-frame and loaded-data limits. */
function checkComputeBudgetIx({ label, data, accounts }: IxCtx, t: TxTally): void {
  if (accounts.length) refuse(label, "malformed compute budget instruction");
  const kind = data[0];
  if (kind === ComputeBudgetIx.SetComputeUnitLimit && data.length === COMPUTE_BUDGET_U32_IX_LEN && t.cuLimit === undefined) {
    t.cuLimit = data.readUInt32LE(1);
    if (t.cuLimit > MAX_CU_LIMIT) refuse(label, `compute limit ${t.cuLimit} is above ${MAX_CU_LIMIT}`);
  } else if (kind === ComputeBudgetIx.SetComputeUnitPrice && data.length === COMPUTE_BUDGET_U64_IX_LEN && t.cuPrice === undefined) {
    t.cuPrice = data.readBigUInt64LE(1);
  } else if (kind === ComputeBudgetIx.RequestHeapFrame && data.length === COMPUTE_BUDGET_U32_IX_LEN && data.readUInt32LE(1) <= MAX_HEAP_FRAME_BYTES) {
    // harmless
  } else if (kind === ComputeBudgetIx.SetLoadedAccountsDataSizeLimit && data.length === COMPUTE_BUDGET_U32_IX_LEN) {
    // harmless
  } else {
    refuse(label, "unexpected or repeated compute budget instruction");
  }
}

function checkProgramIx(ix: IxCtx, t: TxTally): void {
  const { label, program, data, accounts: a, policy: p } = ix;
  if (program.equals(GOV_PROGRAM_ID)) {
    t.govIxs++;
    checkGovIx(ix);
  } else if (program.equals(TRADE_EXECUTOR_ID)) {
    if (label !== "executeIntent") refuse(label, "calls the trade executor outside executeIntent");
    if (!data.subarray(0, ANCHOR_DISCRIMINATOR_LEN).equals(IX_EXECUTE_INTENT)) refuse(label, "trade executor call is not execute_intent");
    if (a.length < EXECUTE_INTENT_MIN_ACCOUNTS) refuse(label, "execute_intent is missing accounts");
    t.tradeIxs++;
    // The wallet is only the executor, never in the swap route: route accounts get signer power in the swap.
    walletOnlyAt(ix, ExecuteIntentAccounts.executor);
    const at = (slot: number) => a[slot]!;
    if (!at(ExecuteIntentAccounts.executor).equals(p.wallet)) refuse(label, "executor is not your wallet");
    t.intent = at(ExecuteIntentAccounts.intent);
    if (p.intentPk && !t.intent.equals(p.intentPk)) refuse(label, "runs a different intent than the build created");
    if (!at(ExecuteIntentAccounts.treasury).equals(nativeTreasury(p.governance))) refuse(label, "intent treasury is not this vault's");
    if (!at(ExecuteIntentAccounts.inputMint).equals(USDC_MINT_ID)) refuse(label, "trade input is not USDC");
    if (!at(ExecuteIntentAccounts.outputMint).equals(p.outputMint)) refuse(label, "buys a different token than the one asked for");
    if (!at(ExecuteIntentAccounts.swapProgram).equals(JUPITER_V6_PROGRAM_ID)) refuse(label, "swap program is not Jupiter");
  } else if (program.equals(ATA_PROGRAM_ID)) {
    if (label !== "executeIntent") refuse(label, "creates token accounts outside executeIntent");
    const isCreate = data.length === 0 || (data.length === 1 && ATA_CREATE_TAGS.includes(data[0]!));
    if (!isCreate) refuse(label, "unexpected token-account instruction");
    if (++t.ataCreates > MAX_ATA_CREATES) refuse(label, "creates too many token accounts");
    walletOnlyAt(ix, AtaCreateAccounts.payer, AtaCreateAccounts.owner);
  } else if (program.equals(SYSTEM_PROGRAM_ID)) {
    // The only SOL the wallet sends directly: rent for the trade's vault authority, once.
    if (label !== "executeIntent" || t.prefundTo) refuse(label, "moves SOL in a way a Ride open never does");
    const isTransfer = data.length === SYSTEM_TRANSFER_IX_LEN && data.readUInt32LE(0) === SYSTEM_TRANSFER_TAG && a.length === 2;
    if (!isTransfer || !a[SystemTransferAccounts.from]!.equals(p.wallet)) refuse(label, "unexpected system instruction");
    const lamports = data.readBigUInt64LE(4);
    if (lamports > MAX_PREFUND_LAMPORTS) refuse(label, `sends ${lamports} lamports, above the ${MAX_PREFUND_LAMPORTS} prefund limit`);
    walletOnlyAt(ix, SystemTransferAccounts.from);
    t.prefundTo = a[SystemTransferAccounts.to]!;
  } else if (program.equals(LIGHTHOUSE_ID)) {
    if (label !== "executeIntent" || data.length === 0 || data[0]! < LIGHTHOUSE_FIRST_ASSERT_TAG) refuse(label, "unexpected Lighthouse instruction");
    walletOnlyAt(ix);
  } else {
    // Includes SPL Token / Token-2022 and top-level Jupiter: a Ride open never calls them directly.
    refuse(label, `calls ${program.toBase58()}, which a Ride open never calls directly`);
  }
}

function checkGovIx(ix: IxCtx): void {
  const { label, data, accounts: a, policy: p } = ix;
  const disc = data[0];
  if (label === "setup") {
    if (disc !== gov.GovernanceInstruction.CreateTokenOwnerRecord || data.length !== 1) refuse(label, "setup is not CreateTokenOwnerRecord");
    walletOnlyAt(ix, SetupAccounts.governingTokenOwner, SetupAccounts.payer);
    if (!a[SetupAccounts.realm]?.equals(p.realm)) refuse(label, "not this vault's realm");
    if (!a[SetupAccounts.governingTokenMint]?.equals(USDC_MINT_ID)) refuse(label, "bond coin is not USDC");
    return;
  }
  if (label === "executeTransaction") {
    if (disc !== gov.GovernanceInstruction.ExecuteTransaction || data.length !== 1) refuse(label, "is not ExecuteTransaction");
    // The wallet must not be passed into the proposal's instruction: that would lend it the wallet's signature.
    walletOnlyAt(ix);
    if (!a[ExecuteTransactionAccounts.governance]?.equals(p.governance)) refuse(label, "not this vault's governance");
    return;
  }
  if (label !== "cpwt") refuse(label, "calls the governance program where a Ride open never does");
  if (disc !== gov.GovernanceInstruction.CreateProposalWithTransactions) refuse(label, "is not CreateProposalWithTransactions");
  walletOnlyAt(ix, CpwtAccounts.governanceAuthority, CpwtAccounts.payer);
  if (!ix.walletAt.includes(CpwtAccounts.governanceAuthority)) refuse(label, "the ride is not yours");
  if (!a[CpwtAccounts.realm]?.equals(p.realm)) refuse(label, "not this vault's realm");
  if (!a[CpwtAccounts.governance]?.equals(p.governance)) refuse(label, "not this vault's governance");
  if (!a[CpwtAccounts.governingTokenMint]?.equals(USDC_MINT_ID)) refuse(label, "bond coin is not USDC");

  let d: ReturnType<typeof decodeCpwtData>;
  try {
    d = decodeCpwtData(data);
  } catch (e) {
    refuse(label, `cannot read the proposal (${errorMessage(e)})`);
  }
  if (d.vote) refuse(label, "casts a vote this server did not ask for");
  const s = d.sowellianArgs;
  if (!s) refuse(label, "has no bond");
  if (s.impactEnabled) refuse(label, "asks for impact resolution");
  if (s.evaluationPeriod > p.maxEvaluationPeriod) refuse(label, `ride length ${s.evaluationPeriod}s is longer than the ${p.maxEvaluationPeriod}s asked for`);
  if (p.bondAtoms === undefined) refuse(label, "the build did not say how big the bond is");
  if (s.bondAmount !== p.bondAtoms) refuse(label, `bond ${s.bondAmount} is not the ${p.bondAtoms} the build reported`);
  if (s.bondAmount <= 0n || s.bondAmount > p.maxBondAtoms) refuse(label, `bond ${s.bondAmount} is above this server's cap of ${p.maxBondAtoms}`);

  const only = d.transactions.length === 1 && d.transactions[0]!.instructions.length === 1 ? d.transactions[0]!.instructions[0] : undefined;
  if (!only) refuse(label, "the proposal must hold exactly one trade");
  if (!a[only.programIdIndex]?.equals(TRADE_EXECUTOR_ID)) refuse(label, "the proposal's trade does not use the Ride trade executor");
  const innerKeys = only.accounts.map((m) => a[m.accountIndex]);
  if (innerKeys.some((k) => !k)) refuse(label, "the proposal's trade references a missing account");
  if (innerKeys.some((k) => k!.equals(p.wallet))) refuse(label, "the proposal's trade uses your wallet");
  let ci: ReturnType<typeof decodeCreateIntentData>;
  try {
    ci = decodeCreateIntentData(Buffer.from(only.data));
  } catch (e) {
    refuse(label, `the proposal's trade is not a create_intent (${errorMessage(e)})`);
  }
  const treasury = nativeTreasury(p.governance);
  if (!innerKeys[CreateIntentAccounts.payer]?.equals(treasury) || !innerKeys[CreateIntentAccounts.treasury]?.equals(treasury)) {
    refuse(label, "the trade is not paid from this vault's treasury");
  }
  if (!innerKeys[CreateIntentAccounts.inputMint]?.equals(USDC_MINT_ID)) refuse(label, "the trade does not spend USDC");
  if (!innerKeys[CreateIntentAccounts.outputMint]?.equals(p.outputMint)) refuse(label, "the trade buys a different token than the one asked for");
  // A zero floor lets any fill through; a bad fill's loss comes out of your bond.
  if (ci.minOutput <= 0n) refuse(label, "the trade has no minimum output");
  if (!ci.swapProgram.equals(JUPITER_V6_PROGRAM_ID)) refuse(label, "the trade's swap program is not Jupiter");
  if (ci.totalInputAmount <= 0n || ci.totalInputAmount > p.maxTradeAtoms) {
    refuse(label, `trade of ${ci.totalInputAmount} is above this server's cap of ${p.maxTradeAtoms}`);
  }
}
