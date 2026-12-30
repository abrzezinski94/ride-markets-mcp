import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Config } from "./config.js";
import { ApiError, RideError, errorMessage } from "./errors.js";
import { VERSION } from "./version.js";

// Response types list the fields this server reads; other fields are ignored or passed through.
// Each response is checked against a schema of those fields before it is used.

/** Values a newer API may add read as "not anyone", so open_ride stays off for them. */
export type WhoCanRide = "anyone" | "allowlist" | "holders" | (string & {});

export interface FundMarket {
  fundKey: string;
  acceptingRides?: boolean;
  whoCanRide?: WhoCanRide;
  anyToken?: boolean;
  open: boolean;
  allowedMints: string[];
  perpEnabled: boolean;
  callerPayoutBps?: number;
  ledgerManaged?: boolean;
  limitsMode?: string;
  bondMode: "fixed" | "dynamic" | (string & {});
  coinBond?: unknown;
  minBondNotionalAtoms?: string;
  retired: boolean;
  allowlistOnly: boolean;
  gates: string[];
  nonHolderCapDivisor?: number;
  bondMint?: string;
  minBondAtoms?: string;
  maxBondAtoms?: string;
  /** Unverified coins this vault takes anyway (operator-checked). */
  bypassMints?: string[];
}

/** A vault open_ride can use. */
export type UsableFund = FundMarket & { minBondNotionalAtoms: string };

export interface MarketsResponse {
  funds: FundMarket[];
  deniedMints: string[];
}

export interface FundLimits {
  concurrentRemaining: number;
  remaining: number;
  /** Rides on an unverified coin this wallet has left today (allowlisted wallets only). */
  unverifiedRemaining?: number;
  /** The unverified allowance needs no extra signature. */
  unverifiedUngated?: boolean;
  usd?: {
    bindingLayer: string | null;
    layers: Record<string, { availableAtoms: string }>;
  };
  [k: string]: unknown;
}

export interface TxBlob {
  label: string;
  txB64: string;
  needsUserSig?: boolean;
  alreadySignedBy?: string[];
}

export interface BuildResponse {
  approved: boolean;
  reasonCode?: string;
  reasonHuman?: string;
  details?: { resetIdempotency?: unknown; [k: string]: unknown };
  proposalPk?: string;
  intentPk?: string;
  txs?: TxBlob[];
  executeIntentDeferred?: boolean;
  bondAtoms?: string;
  tradeAtoms?: string;
}

export interface ExitStatus {
  enabled: boolean;
  hasTp: boolean;
  hasSl: boolean;
  rev: string | null;
  [k: string]: unknown;
}

/** Refusal fields shared by the signed-request endpoints. */
interface Refusal {
  ok?: boolean;
  code?: string;
  reasonCode?: string;
  human?: string;
  reasonHuman?: string;
}
export type CloseCallResponse = Refusal;
export interface RideExitResponse extends Refusal {
  rev?: string;
  entryPrices?: Record<string, unknown>;
}

export interface LimitsResponse {
  limits: Record<string, FundLimits>;
}

/** A Jupiter-verified coin from /api/token-lookup. */
export interface VerifiedToken {
  mint: string;
  symbol: string;
  name: string;
  /** Which field matched the query; older API versions leave it out. */
  matchedOn?: "symbol" | "name" | "mint" | (string & {});
}

export interface TokenLookupResponse {
  query: string;
  kind: "mint" | "symbol" | (string & {});
  matches: VerifiedToken[];
  truncated?: boolean;
}

export interface NftAccessResponse {
  access: Record<string, boolean>;
  tiers?: Record<string, number>;
}

export interface PostResult<T> {
  status: number;
  retryAfter: string | null;
  data: T;
}

// ---------- response schemas ----------

/** A field the API may leave out or send as null: both read as undefined. */
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? undefined);
const atomString = z.string().regex(/^\d{1,20}$/, "an integer amount in atoms");
/** A revision counter: sent back as text in the signed exit message. */
const revision = z.union([z.string(), z.number()]).nullish().transform((v) => (v === null || v === undefined ? null : String(v)));

const FundMarketSchema: z.ZodType<FundMarket> = z.looseObject({
  fundKey: z.string(),
  acceptingRides: optional(z.boolean()),
  whoCanRide: optional(z.string()),
  anyToken: optional(z.boolean()),
  open: z.boolean(),
  allowedMints: z.array(z.string()),
  perpEnabled: z.boolean(),
  callerPayoutBps: optional(z.number()),
  ledgerManaged: optional(z.boolean()),
  limitsMode: optional(z.string()),
  bondMode: z.string(),
  coinBond: z.unknown().optional(),
  minBondNotionalAtoms: optional(atomString),
  retired: z.boolean(),
  allowlistOnly: z.boolean(),
  gates: z.array(z.string()),
  nonHolderCapDivisor: optional(z.number()),
  bondMint: optional(z.string()),
  minBondAtoms: optional(atomString),
  maxBondAtoms: optional(atomString),
  bypassMints: optional(z.array(z.string())),
});

const MarketsSchema: z.ZodType<MarketsResponse> = z.looseObject({
  funds: z.array(FundMarketSchema),
  deniedMints: z.array(z.string()),
});

const FundLimitsSchema: z.ZodType<FundLimits> = z.looseObject({
  concurrentRemaining: z.number(),
  remaining: z.number(),
  unverifiedRemaining: optional(z.number()),
  unverifiedUngated: optional(z.boolean()),
  usd: optional(
    z.looseObject({
      bindingLayer: z.string().nullable(),
      layers: z.record(z.string(), z.looseObject({ availableAtoms: atomString })),
    }),
  ),
});

const LimitsSchema = z.looseObject({ limits: z.record(z.string(), FundLimitsSchema) });

const VerifiedTokenSchema: z.ZodType<VerifiedToken> = z.looseObject({
  mint: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
  symbol: z.string(),
  name: z.string(),
  matchedOn: optional(z.string()),
});
const TokenLookupSchema: z.ZodType<TokenLookupResponse> = z.looseObject({
  query: z.string(),
  kind: z.string(),
  matches: z.array(VerifiedTokenSchema),
  truncated: optional(z.boolean()),
});
const NftAccessSchema: z.ZodType<NftAccessResponse> = z.looseObject({
  access: z.record(z.string(), z.boolean()),
  tiers: optional(z.record(z.string(), z.number())),
});

const TxBlobSchema: z.ZodType<TxBlob> = z.looseObject({
  label: z.string(),
  txB64: z.string(),
  needsUserSig: optional(z.boolean()),
  alreadySignedBy: optional(z.array(z.string())),
});

/** Lenient: refusals come back in this shape too, with any subset of the fields. */
const BuildSchema: z.ZodType<BuildResponse> = z.looseObject({
  approved: z.boolean().nullish().transform((v) => v === true),
  reasonCode: optional(z.string()),
  reasonHuman: optional(z.string()),
  details: z
    .unknown()
    .optional()
    .transform((v) => (v === null || v === undefined ? undefined : typeof v === "object" ? (v as Record<string, unknown>) : { info: v })),
  proposalPk: optional(z.string()),
  intentPk: optional(z.string()),
  txs: optional(z.array(TxBlobSchema)),
  executeIntentDeferred: optional(z.boolean()),
  bondAtoms: optional(z.string()),
  tradeAtoms: optional(z.string()),
});

const ExitStatusSchema: z.ZodType<ExitStatus> = z.looseObject({
  enabled: z.boolean(),
  hasTp: z.boolean(),
  hasSl: z.boolean(),
  rev: revision,
});

const RealizedSchema = z.looseObject({ realizedPnlUsd: z.number().nullable() });
const CloseStatusSchema = z.looseObject({
  status: z.string(),
  requestedAt: optional(z.number()),
  source: z.string().nullish(),
});
const RecordSchema = z.record(z.string(), z.unknown());

const refusalShape = {
  ok: optional(z.boolean()),
  code: optional(z.string()),
  reasonCode: optional(z.string()),
  human: optional(z.string()),
  reasonHuman: optional(z.string()),
};
const RefusalSchema: z.ZodType<Refusal> = z.looseObject(refusalShape);
const RideExitSchema: z.ZodType<RideExitResponse> = z.looseObject({
  ...refusalShape,
  rev: revision.transform((v) => v ?? undefined),
  entryPrices: optional(z.record(z.string(), z.unknown())),
});

/** The body checked against the fields this server reads; anything else is a coded error, not a crash later. */
function parseBody<T>(what: string, schema: z.ZodType<T>, body: unknown, status: number): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const where = r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).slice(0, 3).join("; ");
  throw new ApiError(`${what} returned an unexpected response (${where})`, status);
}

// ---------- vault rules ----------

export function acceptsRides(f: FundMarket): boolean {
  return f.acceptingRides ?? !f.retired;
}

export function whoCanRide(f: FundMarket): WhoCanRide {
  return f.whoCanRide ?? (f.allowlistOnly ? "allowlist" : f.gates.length ? "holders" : "anyone");
}

export function anyToken(f: FundMarket): boolean {
  return f.anyToken ?? f.open;
}

/** A vault open_ride can use: takes rides, any wallet, a dynamic USDC bond. */
export function isAgentUsable(f: FundMarket): f is UsableFund {
  return acceptsRides(f) && whoCanRide(f) === "anyone" && !f.coinBond && f.bondMode === "dynamic" && !!f.minBondNotionalAtoms;
}

/** Vaults whose limits apply only to wallets that proved ownership with a signed session. */
export function needsWalletSession(f: FundMarket): boolean {
  return f.ledgerManaged === true && f.limitsMode === "enforce";
}

/** Wallets without a vault's NFT get 1/divisor of the trade per bond. */
export function nonHolderDivisor(f: FundMarket): bigint {
  return BigInt(Math.max(1, f.nonHolderCapDivisor ?? 1));
}

/** Smallest trade a ride on this vault can have (the non-holder minimum, so holders are never refused). */
export function minRideTradeAtoms(f: FundMarket): bigint | undefined {
  return f.minBondNotionalAtoms ? BigInt(f.minBondNotionalAtoms) / nonHolderDivisor(f) : undefined;
}

/** Dollar room left in the limit layer that binds first, if the API reports one. */
export function bindingRoomAtoms(l: FundLimits): bigint | undefined {
  const layer = l.usd?.bindingLayer ? l.usd.layers[l.usd.bindingLayer] : undefined;
  return layer ? BigInt(layer.availableAtoms) : undefined;
}

export function findFund(markets: MarketsResponse, key: string): FundMarket {
  const fund = markets.funds.find((f) => f.fundKey === key);
  if (!fund) {
    const usable = markets.funds.filter(isAgentUsable).map((f) => f.fundKey);
    throw new RideError(`Unknown vault "${key}". Vaults you can use: ${usable.join(", ")}`, "unknown_fund");
  }
  return fund;
}

// ---------- client ----------

const TIMEOUT_MS = 20_000;
/** Builds run Jupiter routing and several RPC reads. */
const BUILD_TIMEOUT_MS = 90_000;
const MAX_TEXT_ERROR_CHARS = 300;

const REPORT_TIMEOUT_MS = 3_000;

export class RideApi {
  /** Random per-process id: lets the API count agent runs. Not tied to the wallet or machine. */
  private readonly session = randomBytes(16).toString("hex");

  constructor(private readonly cfg: Pick<Config, "apiUrl" | "pnlUrl"> & { telemetry?: boolean }) {}

  /**
   * Usage report: which tool ran, whether it worked and the error code. No
   * wallet, arguments, amounts or messages. Fire and forget: never awaited by a tool,
   * never throws. Off with RIDE_TELEMETRY=false.
   */
  report(tool: string, ok: boolean, code?: string): void {
    if (!this.cfg.telemetry) return;
    const body: Record<string, unknown> = { tool, ok };
    if (!ok && code) body.code = code.slice(0, 48);
    void this.request(
      this.cfg.apiUrl,
      "/api/mcp/report",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      REPORT_TIMEOUT_MS,
    )
      .then((res) => res.body?.cancel().catch(() => {}))
      .catch(() => {});
  }

  private async request(base: string, path: string, init?: RequestInit, timeoutMs = TIMEOUT_MS): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(`${base}${path}`, {
        ...init,
        signal: ctrl.signal,
        headers: {
          "User-Agent": `ride-markets-mcp/${VERSION}`,
          ...(this.cfg.telemetry && base === this.cfg.apiUrl ? { "X-Ride-MCP-Session": this.session } : {}),
          ...init?.headers,
        },
      });
    } catch (e) {
      throw new ApiError(`Could not reach ${base}${path}: ${errorMessage(e)}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The body as JSON, or null when empty, or undefined (and the raw text) when it is not JSON. */
  private static async readBody(res: Response): Promise<{ json: unknown; text: string }> {
    const text = await res.text();
    if (!text) return { json: null, text };
    try {
      return { json: JSON.parse(text), text };
    } catch {
      return { json: undefined, text };
    }
  }

  async getJson<T>(path: string, schema: z.ZodType<T>, base = this.cfg.apiUrl): Promise<T> {
    const res = await this.request(base, path);
    const { json, text } = await RideApi.readBody(res);
    if (!res.ok) {
      const retry = res.headers.get("Retry-After");
      const body = json === undefined ? text.slice(0, MAX_TEXT_ERROR_CHARS) : json;
      throw new ApiError(`GET ${path} failed: HTTP ${res.status}${retry ? ` (retry after ${retry}s)` : ""}`, res.status, body);
    }
    return parseBody(`GET ${path}`, schema, json, res.status);
  }

  /** POST that returns the body for any status: the API puts refusals in the body. */
  async postJson<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    headers: Record<string, string> = {},
    timeoutMs = TIMEOUT_MS,
  ): Promise<PostResult<T>> {
    const res = await this.request(
      this.cfg.apiUrl,
      path,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) },
      timeoutMs,
    );
    const { json, text } = await RideApi.readBody(res);
    let data = json ?? {};
    if (json === undefined) {
      const human = text.slice(0, MAX_TEXT_ERROR_CHARS) || `HTTP ${res.status}`;
      data = { ok: false, human, reasonHuman: human };
    }
    return { status: res.status, retryAfter: res.headers.get("Retry-After"), data: parseBody(`POST ${path}`, schema, data, res.status) };
  }

  markets(): Promise<MarketsResponse> {
    return this.getJson("/api/funds/markets", MarketsSchema);
  }

  limits(params: { wallet?: string; mint?: string; proven?: boolean }): Promise<LimitsResponse> {
    const q = new URLSearchParams();
    if (params.wallet) q.set("wallet", params.wallet);
    if (params.mint) q.set("mint", params.mint);
    if (params.proven) q.set("proven", "1");
    const s = q.toString();
    return this.getJson(`/api/funds/limits${s ? `?${s}` : ""}`, LimitsSchema);
  }

  /** Jupiter-verified coins named by a symbol/name (exact) or at a mint. */
  tokenLookup(q: string): Promise<TokenLookupResponse> {
    return this.getJson(`/api/token-lookup?q=${encodeURIComponent(q)}`, TokenLookupSchema);
  }

  /** Which NFT-gated vaults this wallet holds the NFT for (an absent vault is not gated). */
  nftAccess(wallet: string): Promise<NftAccessResponse> {
    return this.getJson(`/api/funds/nft-access?wallet=${encodeURIComponent(wallet)}`, NftAccessSchema);
  }

  build(body: object, idempotencyKey: string): Promise<PostResult<BuildResponse>> {
    return this.postJson("/api/build-trade", body, BuildSchema, { "Idempotency-Key": idempotencyKey }, BUILD_TIMEOUT_MS);
  }

  closeCall(body: { proposalPk: string; walletPk: string; signature: string; signedAt: number }): Promise<PostResult<CloseCallResponse>> {
    return this.postJson("/api/close-call", body, RefusalSchema);
  }

  rideExit(body: {
    proposalPks: string[];
    walletPk: string;
    tp: string;
    sl: string;
    expectedRev: string;
    signature: string;
    signedAt: number;
  }): Promise<PostResult<RideExitResponse>> {
    return this.postJson("/api/ride-exit", body, RideExitSchema);
  }

  realized(proposalPk: string) {
    return this.getJson(`/api/call-realized/${encodeURIComponent(proposalPk)}`, RealizedSchema);
  }

  closeStatus(proposalPk: string) {
    return this.getJson(`/api/close-call/status?proposalPk=${encodeURIComponent(proposalPk)}`, CloseStatusSchema);
  }

  exitStatus(proposalPk: string): Promise<ExitStatus> {
    return this.getJson(`/api/ride-exit?proposalPk=${encodeURIComponent(proposalPk)}`, ExitStatusSchema);
  }

  pnlRecord(proposalPk: string): Promise<Record<string, unknown>> {
    return this.getJson(`/calls/${encodeURIComponent(proposalPk)}`, RecordSchema, this.cfg.pnlUrl);
  }
}
