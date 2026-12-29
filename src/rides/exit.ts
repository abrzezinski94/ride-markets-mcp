import type { Keypair } from "@solana/web3.js";
import type { RideApi } from "../api.js";
import { nowSecs, rideExitMessage, signMessageBase64, sleep } from "../chain.js";
import { RideError } from "../errors.js";
import { TOOL_BUDGET_MS, fitsBudget } from "./budget.js";

export type LevelKind = "tp" | "sl";

/** Price format Ride accepts for a level: plain decimal, up to 12 integer and 12 fraction digits. */
const PRICE_RE = /^(0|[1-9]\d{0,11})(\.\d{1,12})?$/;
const PRICE_DECIMALS = 12;
/** Most a price may move when written in Ride's format. */
const MAX_PRICE_ROUNDING = 0.001;
/** Allowed level distance from entry, in basis points. */
const LEVEL_BPS_RANGE: Record<LevelKind, readonly [number, number]> = { tp: [50, 100_000], sl: [50, 9_900] };
/** The token for "no level on this side". */
export const NO_LEVEL = "-";
/** Codes that mean "try again shortly". */
const RETRY_CODES = new Set(["not_filled", "rate_limited"]);
const DEFAULT_RETRY_SECS = 5;

export function priceToken(kind: LevelKind, price: number): string {
  const text = price.toFixed(PRICE_DECIMALS).replace(/0+$/, "").replace(/\.$/, "");
  if (!PRICE_RE.test(text) || text === "0" || Math.abs(Number(text) - price) / price > MAX_PRICE_ROUNDING) {
    throw new RideError(`${kind} price ${price} can't be sent to Ride (it allows ${PRICE_DECIMALS} decimals). Use a percent level instead.`, "bad_price");
  }
  return `p${text}`;
}

/** One side of a stop loss / take profit as Ride's token: r<bps>, p<price>, or "-" for none. */
export function levelToken(kind: LevelKind, pct?: number, price?: number): string {
  if (pct !== undefined && price !== undefined) throw new RideError(`Give ${kind} as a percent or a price, not both.`, "bad_level");
  if (pct !== undefined) {
    const bps = Math.round(pct * 100);
    const [lo, hi] = LEVEL_BPS_RANGE[kind];
    if (bps < lo || bps > hi) throw new RideError(`${kind} percent must be between ${lo / 100}% and ${hi / 100}%.`, "bad_level");
    return `r${bps}`;
  }
  if (price !== undefined) {
    if (!(price > 0) || !Number.isFinite(price)) throw new RideError(`${kind} price must be above 0.`, "bad_level");
    return priceToken(kind, price);
  }
  return NO_LEVEL;
}

export interface ExitOptions {
  /** Every call replaces both sides; removing a side that is set must be asked for. */
  removeTakeProfit?: boolean;
  removeStopLoss?: boolean;
  signal?: AbortSignal;
  budgetMs?: number;
}

export async function setExit(api: RideApi, kp: Keypair, proposalPk: string, tp: string, sl: string, opts: ExitOptions = {}) {
  const before = await api.exitStatus(proposalPk);
  if (!before.enabled && !(tp === NO_LEVEL && sl === NO_LEVEL)) throw new RideError("Stop loss / take profit is turned off on Ride right now.", "disabled");
  // Ride never shows a level's value, so a missing side here would silently delete the user's level.
  const removing = [
    before.hasSl && sl === NO_LEVEL && !opts.removeStopLoss ? "stop loss" : null,
    before.hasTp && tp === NO_LEVEL && !opts.removeTakeProfit ? "take profit" : null,
  ].filter(Boolean);
  if (removing.length) {
    throw new RideError(
      `This ride already has a ${removing.join(" and a ")} set, and this call would delete it (every call replaces both sides). ` +
        "Ride can't show the current value: ask the user for it and pass it again, or pass removeStopLoss / removeTakeProfit: true to delete it. Nothing was changed.",
      "would_remove_level",
      { hasTakeProfit: before.hasTp, hasStopLoss: before.hasSl },
    );
  }
  const expectedRev = before.rev ?? NO_LEVEL;
  const deadline = Date.now() + (opts.budgetMs ?? TOOL_BUDGET_MS);
  for (;;) {
    if (opts.signal?.aborted) throw new RideError("Cancelled by the client. Levels not saved.", "cancelled");
    const signedAt = nowSecs();
    const signature = signMessageBase64(kp, rideExitMessage(signedAt, expectedRev, tp, sl, [proposalPk]));
    const r = await api.rideExit({ proposalPks: [proposalPk], walletPk: kp.publicKey.toBase58(), tp, sl, expectedRev, signature, signedAt });
    const d = r.data;
    if (d.ok) return { saved: true, tp, sl, entryPrice: d.entryPrices?.[proposalPk] ?? null, rev: d.rev ?? null };
    const code = d.code ?? d.reasonCode;
    const waitSecs = Math.max(1, Number(r.retryAfter ?? DEFAULT_RETRY_SECS) || DEFAULT_RETRY_SECS);
    const human = d.human ?? d.reasonHuman ?? code ?? "Levels refused";
    // watcher_offline asks for a minute: return now rather than block the agent.
    if (code && RETRY_CODES.has(code) && fitsBudget(deadline, waitSecs * 1000)) {
      await sleep(waitSecs * 1000);
      continue;
    }
    if (code && (RETRY_CODES.has(code) || code === "watcher_offline")) {
      throw new RideError(`${human} Levels not saved yet; call again in ${waitSecs} s.`, code, { saved: false, retryAfterSec: waitSecs });
    }
    throw new RideError(human, code ?? "request_refused");
  }
}
