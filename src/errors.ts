/**
 * Codes this server raises. Refusal codes from the Ride API (for example
 * "close_restricted" or "watcher_offline") are passed through unchanged.
 */
export type RideErrorCode =
  | "unknown_fund"
  | "vault_not_usable"
  | "vault_not_pinned"
  | "vault_not_found"
  | "mint_denylisted"
  | "mint_not_allowlisted"
  | "bond_over_cap"
  | "bond_out_of_range"
  | "bond_above_useful"
  | "trade_cap_zero"
  | "trade_over_cap"
  | "limits_unavailable"
  | "no_room"
  | "low_sol"
  | "low_usdc"
  | "rate_limited"
  | "bad_build"
  | "not_approved"
  | "deferred"
  | "start_new_ride"
  | "key_reused"
  | "possible_duplicate"
  | "build_unreachable"
  | "api_error"
  | "refused_to_sign"
  | "send_failed"
  | "confirm_timeout"
  | "cancelled"
  | "bad_level"
  | "bad_price"
  | "would_remove_level"
  | "disabled"
  | "request_refused"
  | "no_wallet"
  | "read_only"
  | "bad_wallet_file"
  | "bad_address"
  | "api_unreachable"
  | "tx_failed"
  | "internal"
  | "no_bet"
  | "not_rider"
  | (string & {});

/** An expected failure with a stable code the agent can act on. */
export class RideError extends Error {
  override name = "RideError";
  constructor(
    message: string,
    readonly code: RideErrorCode,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** The signing guard refused a transaction. Nothing was signed. */
export class GuardError extends Error {
  override name = "GuardError";
}

/** An HTTP call to a Ride service failed (status 0: it could not be reached). */
export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/** A transaction landed and failed on chain. */
export class TxFailedError extends Error {
  override name = "TxFailedError";
}

/** A transaction was sent but not seen confirmed in time. It may still land. */
export class ConfirmTimeoutError extends Error {
  override name = "ConfirmTimeoutError";
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The code a tool error reports. "internal" marks an error this server has no code for, such as an RPC failure. */
export function errorCode(e: unknown): RideErrorCode {
  if (e instanceof RideError) return e.code;
  if (e instanceof ApiError) return e.status === 0 ? "api_unreachable" : "api_error";
  if (e instanceof GuardError) return "refused_to_sign";
  if (e instanceof ConfirmTimeoutError) return "confirm_timeout";
  if (e instanceof TxFailedError) return "tx_failed";
  return "internal";
}
