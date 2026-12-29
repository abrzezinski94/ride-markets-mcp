import type { Keypair } from "@solana/web3.js";
import type { RideApi } from "../api.js";
import { closeCallMessage, nowSecs, signMessageBase64, sleep } from "../chain.js";
import { RideError } from "../errors.js";
import { TOOL_BUDGET_MS, fitsBudget } from "./budget.js";

/** Extra wait after the API's Retry-After, so the retry lands after the window opens. */
const RETRY_MARGIN_SECS = 2;

/** Ask Ride to sell an open ride now. Signs a message, not a transaction. */
export async function closeRide(api: RideApi, kp: Keypair, proposalPk: string, opts: { signal?: AbortSignal; budgetMs?: number } = {}) {
  const deadline = Date.now() + (opts.budgetMs ?? TOOL_BUDGET_MS);
  // A ride can't close in its first minute: wait a little instead of failing, within the budget.
  for (;;) {
    if (opts.signal?.aborted) throw new RideError("Cancelled by the client. Nothing was sent.", "cancelled");
    const signedAt = nowSecs();
    const signature = signMessageBase64(kp, closeCallMessage(proposalPk, signedAt));
    const r = await api.closeCall({ proposalPk, walletPk: kp.publicKey.toBase58(), signature, signedAt });
    if (r.data.ok) return { queued: true, note: "The close is queued; Ride's resolver sells the position. Check get_ride for progress." };
    const code = r.data.code ?? r.data.reasonCode;
    const waitSecs = Number(r.retryAfter ?? 0);
    const retryable = code === "close_restricted" || r.status === 429;
    const waitMs = (waitSecs + RETRY_MARGIN_SECS) * 1000;
    if (retryable && waitSecs > 0 && fitsBudget(deadline, waitMs)) {
      await sleep(waitMs);
      continue;
    }
    throw new RideError(
      `${r.data.human ?? r.data.reasonHuman ?? "Close refused"}${r.retryAfter ? ` (retry after ${r.retryAfter}s)` : ""}`,
      code ?? "request_refused",
      retryable ? { retryAfterSec: waitSecs || null } : undefined,
    );
  }
}
