import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import {
  acceptsRides,
  anyToken,
  bindingRoomAtoms,
  findFund,
  isAgentUsable,
  minRideTradeAtoms,
  needsWalletSession,
  nonHolderDivisor,
  whoCanRide,
  type BuildResponse,
  type MarketsResponse,
  type RideApi,
  type TxBlob,
  type UsableFund,
} from "../api.js";
import { balances, signAndSend, signSession, sleep, type Session } from "../chain.js";
import type { Config } from "../config.js";
import { USDC_MINT } from "../constants.js";
import { ApiError, ConfirmTimeoutError, GuardError, RideError, errorMessage } from "../errors.js";
import { vaultIdentity, type VaultIdentity } from "../funds.js";
import { planBatch, verifyOpenTx, type OpenPolicy } from "../guard/index.js";
import { USDC_ATOMS_PER_USD, atoms, usd } from "../units.js";

export interface OpenArgs {
  vault: string;
  mint: string;
  periodSecs: number;
  bondUsd?: number;
  /** Made by the caller before the first try and reused for every retry of the same ride. */
  idempotencyKey: string;
  /** Skip the pre-checks: this key's ride may already be half open. */
  resume?: boolean;
  /** Open even though another open for this vault and token started recently and did not finish. */
  force?: boolean;
}

export interface OpenResult {
  proposalPk: string;
  intentPk?: string;
  idempotencyKey: string;
  bondUsd?: number;
  tradeUsd?: number;
  transactions: Landed[];
  note: string;
}

export interface OpenHooks {
  signal?: AbortSignal;
  progress?: (message: string) => void;
}

type Landed = { label: string; signature: string };

const OPEN_NOTE =
  "On a loss the vault keeps the loss from your bond and Ride takes 10% of what is left; on a profit Ride takes " +
  "10% of your profit share. Claim the bond back with claim_stake after the ride finishes.";

/** Tolerance for the build rounding the trade up to whole atoms. */
const TRADE_CAP_ROUNDING = 1.0001;
/** A bond may exceed the useful bond by 1% before it is refused, for rounding. */
const USEFUL_BOND_SLACK_DIVISOR = 100n;
/** Build replies that may hold back the buy before open_ride gives up. */
const MAX_BUILD_ROUNDS = 3;
/** Waits between polls while Ride holds back the buy. */
const BUILD_POLL_BACKOFF_SECS = [2, 4, 8, 8, 8];
/** Build refusals that mean "not yet": keep polling while waiting for the buy. */
const RETRYABLE_RESUME = new Set(["retry_not_approved", "build_in_progress", "state_unavailable"]);
/** Build refusals that mean this key's ride can never finish. */
const START_NEW = new Set(["intent_expired", "rebuild_window_closed"]);

// ---------- one open per ride ----------

/** Opens started in this process, by idempotency key: joins a retry onto a call that is still running. */
interface OpenEntry {
  vault: string;
  mint: string;
  startedAt: number;
  running?: Promise<OpenResult>;
  result?: OpenResult;
  /** A transaction was sent: a bond may be locked under this key. */
  sent: boolean;
}
const opens = new Map<string, OpenEntry>();
const DUPLICATE_WINDOW_MS = 10 * 60_000;

/** @internal Test hook. */
export function _resetOpens(): void {
  opens.clear();
}

/** Forget old keys that never sent anything. Keys that sent stay: they guard against a second ride. */
function pruneOpens(now: number): void {
  for (const [key, o] of opens) {
    if (!o.running && !o.sent && now - o.startedAt >= DUPLICATE_WINDOW_MS) opens.delete(key);
  }
}

export async function openRide(cfg: Config, api: RideApi, conn: Connection, kp: Keypair, a: OpenArgs, hooks: OpenHooks = {}): Promise<OpenResult> {
  const key = a.idempotencyKey;
  pruneOpens(Date.now());
  const prev = opens.get(key);
  if (prev && (prev.vault !== a.vault || prev.mint !== a.mint)) {
    throw new RideError(`idempotencyKey ${key} was already used for ${prev.vault} / ${prev.mint}. Use a new key for a different ride.`, "key_reused");
  }
  if (prev?.running) return prev.running; // the first call is still signing: wait for it, never start a second
  if (prev?.result) return { ...prev.result, note: `Already opened with this key. ${OPEN_NOTE}` };
  if (!prev && !a.force) assertNoOpenInFlight(a);
  const entry: OpenEntry = prev ?? { vault: a.vault, mint: a.mint, startedAt: Date.now(), sent: false };
  opens.set(key, entry);
  // Resume only when this key may already have sent something; a key whose build was simply refused starts fresh.
  const resuming = a.resume === true || prev?.sent === true;
  entry.running = doOpen({ cfg, api, conn, kp, args: a, hooks, entry, resuming });
  try {
    entry.result = await entry.running;
    return entry.result;
  } finally {
    entry.running = undefined;
  }
}

function assertNoOpenInFlight(a: OpenArgs): void {
  for (const [other, o] of opens) {
    const unfinished = !o.result && (o.running || o.sent) && Date.now() - o.startedAt < DUPLICATE_WINDOW_MS;
    if (o.vault === a.vault && o.mint === a.mint && unfinished) {
      throw new RideError(
        `Another open_ride on ${a.vault} for this token (idempotencyKey ${other}) has not finished and may have locked a bond. ` +
          "Resume it with that key, or check get_ride / my_rides. Pass force: true only if the user wants a second ride.",
        "possible_duplicate",
        { idempotencyKey: other },
      );
    }
  }
}

// ---------- the open flow ----------

interface OpenRun {
  cfg: Config;
  api: RideApi;
  conn: Connection;
  kp: Keypair;
  args: OpenArgs;
  hooks: OpenHooks;
  entry: OpenEntry;
  resuming: boolean;
}

/** What this call did so far; every error carries it. */
class OpenProgress {
  readonly landed: Landed[] = [];
  /** Labels the wallet signed and sent, landed or not (a send can time out and still land). */
  readonly signed: string[] = [];
  proposalPk?: string;

  constructor(
    readonly idempotencyKey: string,
    private readonly resuming: boolean,
  ) {}

  get bondLocked(): boolean | "unknown" {
    if (this.landed.some((t) => t.label === "cpwt")) return true;
    return this.resuming || this.signed.includes("cpwt") ? "unknown" : false;
  }

  context() {
    return { idempotencyKey: this.idempotencyKey, proposalPk: this.proposalPk, landed: [...this.landed], bondLocked: this.bondLocked };
  }

  advice(): string {
    const key = this.idempotencyKey;
    switch (this.bondLocked) {
      case true:
        return ` The bond is locked in ride ${this.proposalPk}. Resume with open_ride and idempotencyKey ${key} (resume: true); if get_ride later shows the ride cancelled, claim_stake returns the bond. Do not open a new ride for this.`;
      case "unknown":
        return ` Retry with the same idempotencyKey ${key}; check get_ride / my_rides before opening anything new.`;
      default:
        return ` No bond was locked. Retrying with the same idempotencyKey ${key} is safe.`;
    }
  }
}

async function doOpen(run: OpenRun): Promise<OpenResult> {
  const progress = new OpenProgress(run.args.idempotencyKey, run.resuming);
  try {
    return await openSteps(run, progress);
  } catch (e) {
    throw explainFailure(e, progress);
  }
}

/** Every open error as a RideError that says what landed and how to retry safely. */
function explainFailure(e: unknown, progress: OpenProgress): RideError {
  const ctx = progress.context();
  const advice = progress.advice();
  if (e instanceof RideError) {
    if (e.code === "start_new_ride") return e;
    const own = e.details && typeof e.details === "object" ? (e.details as Record<string, unknown>) : e.details !== undefined ? { info: e.details } : {};
    return new RideError(`${e.message}${advice}`, e.code, { ...own, ...ctx });
  }
  if (e instanceof ApiError) {
    return new RideError(`${e.message}.${advice}`, e.status === 0 ? "build_unreachable" : "api_error", { ...ctx, httpStatus: e.status, body: e.body });
  }
  if (e instanceof GuardError) return new RideError(`${e.message}${advice}`, "refused_to_sign", ctx);
  if (e instanceof ConfirmTimeoutError) return new RideError(`${e.message}${advice}`, "confirm_timeout", ctx);
  return new RideError(`${errorMessage(e)}${advice}`, "send_failed", ctx);
}

async function openSteps(run: OpenRun, progress: OpenProgress): Promise<OpenResult> {
  const { cfg, api, kp, args: a, hooks } = run;
  const markets = await api.markets();
  const { fund, identity } = assertRideAllowed(markets, a);
  const size = sizeBond(cfg, fund, a.bondUsd);
  const sessionFund = needsWalletSession(fund);
  if (!run.resuming) await preflight(run, fund, size, sessionFund);

  let session: Session | undefined = sessionFund && !run.resuming ? signSession(kp) : undefined;
  const post = async (): Promise<BuildResponse> => {
    const body = {
      fund: a.vault,
      outputMint: a.mint,
      usdcAmount: size.usdcAmount,
      walletPk: kp.publicKey.toBase58(),
      evaluationPeriodSecs: a.periodSecs,
      ...(size.bondAtoms !== undefined ? { bondAmount: size.bondAtoms.toString() } : {}),
      ...session,
    };
    const r = await api.build(body, a.idempotencyKey);
    if (r.status === 429) {
      throw new RideError(`Rate limited by Ride. Retry after ${r.retryAfter ?? "?"} s.`, "rate_limited", { retryAfterSec: Number(r.retryAfter) || null });
    }
    return r.data;
  };

  let built = await post();
  if (!built.approved && built.reasonCode === "wallet_signature_required" && !session) {
    session = signSession(kp);
    built = await post();
  }
  if (!built.approved || !built.txs) throw notApproved(built, progress.context());
  progress.proposalPk = built.proposalPk;
  const first = built;
  const reported = readBuildReport(first, size, cfg);

  const policy: OpenPolicy = {
    wallet: kp.publicKey,
    realm: new PublicKey(identity.realm),
    governance: new PublicKey(identity.governance),
    maxBondAtoms: size.capBond,
    bondAtoms: reported.bondAtoms,
    maxTradeAtoms: size.capTrade,
    intentPk: first.intentPk ? new PublicKey(first.intentPk) : undefined,
    outputMint: new PublicKey(a.mint),
    maxEvaluationPeriod: a.periodSecs,
  };
  const send = (txs: TxBlob[]) =>
    signAndSend(run.conn, kp, txs, {
      verify: async (tx, blob) => {
        await verifyOpenTx(run.conn, tx, blob, policy);
        run.entry.sent = true;
        progress.signed.push(blob.label);
      },
      landed: progress.landed,
      signal: hooks.signal,
      onConfirmed: (label) => hooks.progress?.(`${label} confirmed (${progress.landed.length} landed)`),
    });

  await runRounds(built, first, progress, send, post, hooks);

  return {
    proposalPk: first.proposalPk ?? built.proposalPk!,
    intentPk: first.intentPk ?? built.intentPk,
    idempotencyKey: a.idempotencyKey,
    bondUsd: usd(first.bondAtoms),
    tradeUsd: usd(first.tradeAtoms),
    transactions: progress.landed,
    note: OPEN_NOTE,
  };
}

/**
 * Sign what the build sent; while Ride holds back the buy, poll and sign only
 * the remaining execute steps. Never signs a second cpwt or another intent.
 */
async function runRounds(
  initial: BuildResponse,
  first: BuildResponse,
  progress: OpenProgress,
  send: (txs: TxBlob[]) => Promise<void>,
  post: () => Promise<BuildResponse>,
  hooks: OpenHooks,
): Promise<void> {
  let built = initial;
  const landedLabels = () => progress.landed.map((t) => t.label);
  for (let round = 1; ; round++) {
    const txs = built.txs ?? [];
    if (built.intentPk && first.intentPk && built.intentPk !== first.intentPk) {
      throw new GuardError("A later build runs a different intent than the first one. Refusing to sign.");
    }
    const plan = planBatch(txs, landedLabels(), round > 1);
    if (plan === "sign" && txs.length) await send(txs);
    if (plan === "sign" && !built.executeIntentDeferred) return;
    if (round >= MAX_BUILD_ROUNDS) throw new RideError(`The buy is still held back by Ride after ${MAX_BUILD_ROUNDS} rounds.`, "deferred");
    hooks.progress?.("waiting for Ride to release the buy");
    for (const wait of BUILD_POLL_BACKOFF_SECS) {
      await sleep(wait * 1000);
      if (hooks.signal?.aborted) throw new RideError("Cancelled by the client while waiting for Ride.", "cancelled");
      try {
        built = await post();
      } catch (e) {
        if (e instanceof ApiError || (e instanceof RideError && e.code === "rate_limited")) continue; // keep backing off
        throw e;
      }
      if (built.approved && built.txs && planBatch(built.txs, landedLabels(), true) === "sign") break;
      if (!built.approved && !RETRYABLE_RESUME.has(built.reasonCode ?? "")) break;
    }
    if (!built.approved) throw notApproved(built, progress.context());
  }
}

// ---------- checks before the build ----------

/** The vault takes this server's rides, its address is pinned, and the token may be ridden there. */
function assertRideAllowed(markets: MarketsResponse, a: OpenArgs): { fund: UsableFund; identity: VaultIdentity } {
  const fund = findFund(markets, a.vault);
  if (!isAgentUsable(fund)) {
    const who = whoCanRide(fund);
    const why = !acceptsRides(fund) || fund.retired
      ? "takes no new rides"
      : who !== "anyone"
        ? `only accepts some wallets (${who})`
        : "is not a USDC-bond dynamic vault, which this server supports";
    throw new RideError(`${a.vault} ${why}. Use list_vaults to pick another.`, "vault_not_usable");
  }
  const identity = vaultIdentity(a.vault);
  if (!identity || identity.bondMint !== USDC_MINT || fund.bondMint !== USDC_MINT) {
    throw new RideError(
      `This server does not know ${a.vault}'s on-chain address (or its bond is not USDC), so it cannot check the transactions. Update ride-markets-mcp or set RIDE_EXTRA_VAULTS.`,
      "vault_not_pinned",
    );
  }
  if (markets.deniedMints.includes(a.mint)) throw new RideError("This token is blocked on Ride.", "mint_denylisted");
  if (!anyToken(fund) && !fund.allowedMints.includes(a.mint)) {
    throw new RideError(`${a.vault} only takes its own token list (${fund.allowedMints.length} tokens) and this token is not on it.`, "mint_not_allowlisted");
  }
  return { fund, identity };
}

export interface BondSize {
  /** The bond asked for; undefined means the vault minimum. */
  bondAtoms?: bigint;
  minBondAtoms?: bigint;
  capBond: bigint;
  capTrade: bigint;
  /** The trade to ask for, in dollars. */
  usdcAmount: number;
  /** The trade the stake backs at the holder rate, before RIDE_MAX_TRADE_USD. */
  backedUsd: number;
}

/** Check the bond against this server's caps and the vault's range, and size the trade it backs. Pure. */
export function sizeBond(cfg: Pick<Config, "maxBondUsd" | "maxTradeUsd">, fund: UsableFund, bondUsd?: number): BondSize {
  const capBond = atoms(cfg.maxBondUsd);
  const capTrade = atoms(cfg.maxTradeUsd * TRADE_CAP_ROUNDING);
  const minBond = fund.minBondAtoms ? BigInt(fund.minBondAtoms) : undefined;
  const minNotional = BigInt(fund.minBondNotionalAtoms);
  let bondAtoms: bigint | undefined;
  if (bondUsd !== undefined) {
    bondAtoms = atoms(bondUsd);
    if (bondAtoms > capBond) {
      throw new RideError(`Bond $${bondUsd} is above this server's cap of $${cfg.maxBondUsd} (RIDE_MAX_BOND_USD).`, "bond_over_cap");
    }
    if (minBond && bondAtoms < minBond) throw new RideError(`Bond is below this vault's minimum of $${usd(minBond)}.`, "bond_out_of_range");
    if (fund.maxBondAtoms && bondAtoms > BigInt(fund.maxBondAtoms)) {
      throw new RideError(`Bond is above this vault's maximum of $${usd(fund.maxBondAtoms)}.`, "bond_out_of_range");
    }
    // A bond bigger than the trade can use only raises the 10% loss fee. Size it for the smaller
    // (non-holder) backing so holders are never refused here; the API decides the real trade.
    if (minBond) {
      const needed = (capTrade * minBond * nonHolderDivisor(fund) + minNotional - 1n) / minNotional;
      const useful = needed > minBond ? needed : minBond;
      if (bondAtoms > useful + useful / USEFUL_BOND_SLACK_DIVISOR) {
        throw new RideError(
          `A $${bondUsd} bond is more than a trade of up to $${cfg.maxTradeUsd} (RIDE_MAX_TRADE_USD) can use; about $${usd(useful)} is enough. ` +
            "A bigger bond only raises the 10% fee on what is left after a loss.",
          "bond_above_useful",
          { usefulBondUsd: usd(useful) },
        );
      }
    }
  } else if (minBond && minBond > capBond) {
    throw new RideError(`${fund.fundKey}'s minimum bond of $${usd(minBond)} is above this server's cap of $${cfg.maxBondUsd} (RIDE_MAX_BOND_USD).`, "bond_over_cap");
  }
  // Ask for the trade the bond backs: the minimum-bond trade, scaled by bond/minBond, and never above RIDE_MAX_TRADE_USD.
  const minTradeUsd = usd(minNotional);
  const backedUsd = bondAtoms === undefined || !minBond ? minTradeUsd : (Number(bondAtoms) / Number(minBond)) * minTradeUsd;
  const usdcAmount = Math.min(Math.floor(backedUsd * USDC_ATOMS_PER_USD) / USDC_ATOMS_PER_USD, cfg.maxTradeUsd);
  if (usdcAmount <= 0) throw new RideError("RIDE_MAX_TRADE_USD is 0: opening rides is turned off.", "trade_cap_zero");
  return { bondAtoms, minBondAtoms: minBond, capBond, capTrade, usdcAmount, backedUsd };
}

/** Room on the vault, SOL for fees and USDC for the bond. Skipped on resume: the ride may already hold them. */
async function preflight(run: OpenRun, fund: UsableFund, size: BondSize, proven: boolean): Promise<void> {
  const { api, conn, kp, cfg, args: a } = run;
  const lim = (await api.limits({ wallet: kp.publicKey.toBase58(), mint: a.mint, proven })).limits[a.vault];
  if (!lim) throw new RideError(`No limits returned for ${a.vault}.`, "limits_unavailable");
  if (lim.remaining < 1 || lim.concurrentRemaining < 1) throw new RideError(`No room on ${a.vault} for this wallet/token right now.`, "no_room", lim);
  const room = bindingRoomAtoms(lim);
  const floor = minRideTradeAtoms(fund)!;
  if (room !== undefined && room < floor) {
    throw new RideError(`${a.vault} has no room for a new ride: $${usd(room)} left, a ride needs $${usd(floor)}.`, "no_room");
  }
  const bal = await balances(conn, kp.publicKey);
  if (bal.sol < cfg.minSol) throw new RideError(`Add SOL for network fees: wallet has ${bal.sol}, needs ${cfg.minSol}.`, "low_sol");
  const bondNeeded = size.bondAtoms ?? size.minBondAtoms;
  if (bondNeeded !== undefined && bal.usdcAtoms < bondNeeded) {
    throw new RideError(`Add USDC: the bond is $${usd(bondNeeded)}, the wallet has $${bal.usdc}.`, "low_usdc");
  }
}

// ---------- build replies ----------

function notApproved(built: BuildResponse, ctx: Record<string, unknown>): RideError {
  if (START_NEW.has(built.reasonCode ?? "") || built.details?.resetIdempotency === true) {
    return new RideError(
      `${built.reasonHuman ?? built.reasonCode}. Nothing was bought. Open a new ride with a NEW idempotencyKey. ` +
        "If a bond was locked under the old key, claim it with claim_stake once get_ride shows the ride cancelled.",
      "start_new_ride",
      { ...ctx, reasonCode: built.reasonCode, details: built.details },
    );
  }
  return new RideError(`Not approved: ${built.reasonHuman ?? built.reasonCode ?? "no reason given"}`, built.reasonCode ?? "not_approved", {
    ...ctx,
    details: built.details,
  });
}

/**
 * The bond and trade the build says it uses: a first, cheap filter. The real
 * check is on the signed bytes (guard).
 */
function readBuildReport(built: BuildResponse, size: BondSize, cfg: Pick<Config, "maxBondUsd" | "maxTradeUsd">): { bondAtoms?: bigint; tradeAtoms?: bigint } {
  const parse = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    if (!/^\d{1,20}$/.test(v)) throw new RideError(`The build reported an invalid ${name}. Nothing signed.`, "bad_build");
    return BigInt(v);
  };
  const bondAtoms = parse(built.bondAtoms, "bond");
  const tradeAtoms = parse(built.tradeAtoms, "trade");
  if (built.txs?.some((t) => t.label === "cpwt") && (bondAtoms === undefined || tradeAtoms === undefined)) {
    throw new RideError("The build did not report its bond and trade size. Nothing signed.", "bad_build");
  }
  if (bondAtoms !== undefined && bondAtoms > size.capBond) {
    throw new RideError(`The build asks for a $${usd(bondAtoms)} bond, above the cap of $${cfg.maxBondUsd}. Nothing signed.`, "bond_over_cap");
  }
  if (tradeAtoms !== undefined && tradeAtoms > size.capTrade) {
    throw new RideError(`The build opens a $${usd(tradeAtoms)} trade, above the cap of $${cfg.maxTradeUsd}. Nothing signed.`, "trade_over_cap");
  }
  return { bondAtoms, tradeAtoms };
}
