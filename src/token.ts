import { Connection, PublicKey } from "@solana/web3.js";
import type { RideApi, VerifiedToken } from "./api.js";
import { BASE58_ADDRESS_RE } from "./constants.js";
import { ApiError, RideError } from "./errors.js";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
/** Base mint size; a Token-2022 mint with extensions is longer and has account type 1 at byte 165. */
const MINT_LEN = 82;
const ACCOUNT_TYPE_OFFSET = 165;
const ACCOUNT_TYPE_MINT = 1;

/** Sites whose links carry the coin's mint in the path. */
const COIN_LINK_HOSTS = ["pump.fun", "jup.ag", "birdeye.so", "solscan.io", "solana.fm", "gmgn.ai"];
/** Sites whose links usually carry a trading-pair (pool) address, not the coin. */
const PAIR_LINK_HOSTS = ["dexscreener.com", "geckoterminal.com", "dextools.io", "photon-sol.tinyastro.io"];
/** Pair pages on otherwise-coin sites (host, path prefix). */
const PAIR_LINK_PATHS: [string, string][] = [["birdeye.so", "/pair"]];

export type TokenInput = { kind: "address"; mint: string; from: "address" | "link" } | { kind: "symbol"; symbol: string };

function hostMatches(host: string, site: string): boolean {
  return host === site || host.endsWith(`.${site}`);
}

/**
 * What the user gave: a mint, a link with the mint in it, or a symbol/name.
 * A pair link (Dexscreener and the like) is refused: its address is a pool,
 * and guessing the coin from it is how a wrong coin gets bought.
 */
export function parseTokenInput(raw: string): TokenInput {
  const s = raw.normalize("NFKC").trim();
  if (!s) throw new RideError("Give a coin: its symbol (BONK), its address, or a link to it.", "need_token");
  if (BASE58_ADDRESS_RE.test(s)) return { kind: "address", mint: s, from: "address" };

  const looksLikeLink = /^https?:\/\//i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(s);
  if (looksLikeLink) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    } catch {
      throw new RideError("That link could not be read. Paste the coin's address instead.", "bad_link");
    }
    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();
    if (
      PAIR_LINK_HOSTS.some((p) => hostMatches(host, p)) ||
      PAIR_LINK_PATHS.some(([h, prefix]) => hostMatches(host, h) && path.startsWith(prefix))
    ) {
      throw new RideError(
        "That is a trading-pair link, not the coin itself. Paste the coin's address (its mint), or a pump.fun / Jupiter / Birdeye / Solscan link to the coin.",
        "pair_link",
      );
    }
    if (!COIN_LINK_HOSTS.some((h) => hostMatches(host, h))) {
      throw new RideError(`Links from ${host} are not supported. Paste the coin's address (its mint) instead.`, "unsupported_link");
    }
    const needAddress = (why: string) => new RideError(`${why} Paste the coin's address (its mint) instead.`, "need_address");
    // Jupiter swap links name both sides (sell-buy): the coin is the side bought, and only that side.
    if (hostMatches(host, "jup.ag")) {
      const q = url.searchParams.get("outputMint") ?? url.searchParams.get("buy");
      if (q !== null) {
        if (BASE58_ADDRESS_RE.test(q)) return { kind: "address", mint: q, from: "link" };
        throw needAddress("That Jupiter link buys a coin by name, not by address.");
      }
      const parts = url.pathname.split("/").filter(Boolean);
      const pair = parts[parts.length - 1]?.split("-") ?? [];
      const bought = pair.length >= 2 ? pair[pair.length - 1] : parts[parts.length - 1];
      if (bought && BASE58_ADDRESS_RE.test(bought)) return { kind: "address", mint: bought, from: "link" };
      throw needAddress("That Jupiter link does not name the coin bought by its address.");
    }
    // Other sites: the coin's address is in the path. Query strings (?ref=, ?address=) are never read.
    const candidates = new Set<string>();
    for (const part of url.pathname.split("/")) if (BASE58_ADDRESS_RE.test(part)) candidates.add(part);
    if (candidates.size === 1) return { kind: "address", mint: [...candidates][0]!, from: "link" };
    throw new RideError(
      candidates.size === 0
        ? "That link has no coin address in it. Paste the coin's address (its mint) instead."
        : "That link has more than one address in it. Paste the coin's address (its mint) instead.",
      "need_address",
    );
  }
  if (s.length > 64) throw new RideError("That is too long for a coin symbol. Paste the coin's address instead.", "need_token");
  return { kind: "symbol", symbol: s };
}

/** Characters outside plain ASCII in a symbol: lookalike letters are a common trick. */
export function hasUnusualChars(symbol: string): boolean {
  return /[^\x20-\x7E]/.test(symbol);
}

/** The address must be a token mint (classic or Token-2022), not a wallet, pool or token account. */
export async function assertIsMint(conn: Connection, mint: string): Promise<{ tokenProgram: string }> {
  let info;
  try {
    info = await conn.getAccountInfo(new PublicKey(mint), "confirmed");
  } catch (e) {
    if (e instanceof Error && /invalid public key/i.test(e.message)) throw new RideError(`${mint} is not a valid Solana address.`, "bad_address");
    throw e;
  }
  const notCoin = () =>
    new RideError(`${mint} is not a coin (it may be a wallet, a trading pair or a token account). Paste the coin's own address.`, "not_a_mint");
  if (!info) throw new RideError(`Nothing exists at ${mint} on Solana. Check the coin address.`, "not_a_mint");
  const owner = info.owner.toBase58();
  if (owner === TOKEN_PROGRAM) {
    if (info.data.length !== MINT_LEN) throw notCoin();
    return { tokenProgram: owner };
  }
  if (owner === TOKEN_2022_PROGRAM) {
    const len = info.data.length;
    if (len === MINT_LEN || (len > ACCOUNT_TYPE_OFFSET && info.data[ACCOUNT_TYPE_OFFSET] === ACCOUNT_TYPE_MINT)) return { tokenProgram: owner };
    throw notCoin();
  }
  throw notCoin();
}

/**
 * assertIsMint, but an RPC failure is "not checked" instead of an error:
 * only a confirmed "not a coin" stops the caller. open_ride's own guard and
 * Ride's build still check the coin.
 */
export async function checkIsMint(conn: Connection, mint: string): Promise<boolean> {
  try {
    await assertIsMint(conn, mint);
    return true;
  } catch (e) {
    if (e instanceof RideError) throw e;
    return false;
  }
}

export interface ResolvedToken {
  mint: string;
  mintShort: string;
  symbol: string | null;
  name: string | null;
  /** Jupiter-verified; null when the check could not run. */
  verified: boolean | null;
  from: "address" | "link" | "symbol";
  /** false when the RPC could not confirm the address is a coin (Ride checks again at open). */
  mintChecked?: boolean;
  /** The user's word matched the coin's NAME, not its ticker. */
  matchedOn?: "symbol" | "name";
  warning?: string;
}

export type Resolution = { token: ResolvedToken } | { needsChoice: ResolvedToken[]; message: string };

export function shortMint(mint: string): string {
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

function view(t: VerifiedToken, from: ResolvedToken["from"]): ResolvedToken {
  const out: ResolvedToken = { mint: t.mint, mintShort: shortMint(t.mint), symbol: t.symbol, name: t.name, verified: true, from };
  if (from === "symbol" && (t.matchedOn === "symbol" || t.matchedOn === "name")) out.matchedOn = t.matchedOn === "name" ? "name" : "symbol";
  if (hasUnusualChars(t.symbol) || hasUnusualChars(t.name)) out.warning = "The name has unusual characters; confirm the address with the user.";
  return out;
}

/**
 * Turn what the user said into ONE coin, or a list to choose from. A symbol
 * picks a coin only when exactly one Jupiter-verified coin has that TICKER;
 * a name-only match, several matches or a cut-off list go to the user. Never
 * by popularity, never by a near match. Every answer carries the mint for the
 * user to confirm.
 */
export async function resolveToken(api: RideApi, conn: Connection, raw: string): Promise<Resolution> {
  const input = parseTokenInput(raw);
  if (input.kind === "symbol") {
    let res;
    try {
      res = await api.tokenLookup(input.symbol);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 503 || e.status === 429 || e.status === 0)) {
        throw new RideError("Coin search is busy right now. Try again in about 30 seconds.", "lookup_busy", { retryAfterSec: 30 });
      }
      if (e instanceof ApiError && e.status === 404) {
        throw new RideError("Coin search by name is not available yet. Ask the user for the coin's address (its mint) or a link.", "lookup_unavailable");
      }
      throw e;
    }
    const matches = res.matches;
    if (matches.length === 0) {
      throw new RideError(
        `No Jupiter-verified coin is called "${input.symbol}". Ride only trades verified coins by name; ask the user for the coin's address (its mint). Never guess one.`,
        "no_verified_match",
      );
    }
    if (res.truncated) {
      return {
        needsChoice: matches.map((m) => view(m, "symbol")),
        message: `More than ${matches.length} verified coins are called "${input.symbol}", so the right one may not be listed. Ask the user for the coin's address (its mint) or a link.`,
      };
    }
    if (matches.length > 1) {
      return {
        needsChoice: matches.map((m) => view(m, "symbol")),
        message: `${matches.length} verified coins are called "${input.symbol}". Ask the user which one (show symbol, name and mintShort).`,
      };
    }
    const token = view(matches[0]!, "symbol");
    if (matches[0]!.matchedOn === "name") {
      return {
        needsChoice: [token],
        message: `"${input.symbol}" matches the NAME of one verified coin, whose ticker is different. Confirm it is this coin (symbol, name, mintShort) before using it.`,
      };
    }
    if (!(await checkIsMint(conn, token.mint))) token.mintChecked = false;
    return { token };
  }

  const mintChecked = await checkIsMint(conn, input.mint);
  let verified: VerifiedToken | undefined;
  let verifiedKnown = true;
  try {
    verified = (await api.tokenLookup(input.mint)).matches.find((m) => m.mint === input.mint);
  } catch {
    verifiedKnown = false;
  }
  const token: ResolvedToken = verified
    ? view(verified, input.from)
    : { mint: input.mint, mintShort: shortMint(input.mint), symbol: null, name: null, verified: verifiedKnown ? false : null, from: input.from };
  if (!mintChecked) token.mintChecked = false;
  return { token };
}
