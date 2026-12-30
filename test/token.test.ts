import { describe, expect, it, vi } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { assertIsMint, parseTokenInput, resolveToken } from "../src/token.js";
import { ApiError } from "../src/errors.js";
import type { RideApi } from "../src/api.js";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PUMP = "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

const conn = (owner: PublicKey | null, len = 82, typeByte?: number) =>
  ({
    getAccountInfo: vi.fn(async () => {
      if (!owner) return null;
      const data = Buffer.alloc(len);
      if (typeByte !== undefined) data[165] = typeByte;
      return { owner, data, lamports: 1, executable: false };
    }),
  }) as never;

const api = (matches: { mint: string; symbol: string; name: string }[] | Error) =>
  ({
    tokenLookup: vi.fn(async () => {
      if (matches instanceof Error) throw matches;
      return { query: "x", kind: "symbol", matches };
    }),
  }) as unknown as RideApi;

describe("parseTokenInput", () => {
  it("takes a bare mint", () => {
    expect(parseTokenInput(` ${BONK} `)).toEqual({ kind: "address", mint: BONK, from: "address" });
  });
  it("reads the mint from coin links", () => {
    expect(parseTokenInput(`https://pump.fun/coin/${PUMP}`)).toMatchObject({ mint: PUMP, from: "link" });
    expect(parseTokenInput(`https://birdeye.so/token/${BONK}?chain=solana`)).toMatchObject({ mint: BONK });
    expect(parseTokenInput(`https://solscan.io/token/${BONK}`)).toMatchObject({ mint: BONK });
    expect(parseTokenInput(`solscan.io/token/${BONK}`)).toMatchObject({ mint: BONK });
  });
  it("a Jupiter swap link means the coin bought (the output)", () => {
    expect(parseTokenInput(`https://jup.ag/swap/${USDC}-${BONK}`)).toMatchObject({ mint: BONK });
    expect(parseTokenInput(`https://jup.ag/swap/SOL-${BONK}`)).toMatchObject({ mint: BONK });
    expect(parseTokenInput(`https://jup.ag/swap?sell=${USDC}&buy=${BONK}`)).toMatchObject({ mint: BONK });
  });
  it("never reads an address from a query string, except Jupiter's bought side", () => {
    expect(parseTokenInput(`https://birdeye.so/token/${BONK}?ref=${USDC}`)).toMatchObject({ mint: BONK });
    expect(() => parseTokenInput(`https://birdeye.so/?ref=${BONK}`)).toThrow(expect.objectContaining({ code: "need_address" }));
    expect(parseTokenInput(`https://pump.fun/coin/${PUMP}?outputMint=${BONK}`)).toMatchObject({ mint: PUMP });
  });
  it("a Jupiter link selling a coin for SOL does not buy the sold coin", () => {
    expect(() => parseTokenInput(`https://jup.ag/swap/${BONK}-SOL`)).toThrow(expect.objectContaining({ code: "need_address" }));
    expect(() => parseTokenInput(`https://jup.ag/swap?sell=${BONK}&buy=SOL`)).toThrow(expect.objectContaining({ code: "need_address" }));
  });
  it("Photon and Birdeye pair pages are pair links", () => {
    expect(() => parseTokenInput(`https://photon-sol.tinyastro.io/en/lp/${BONK}`)).toThrow(expect.objectContaining({ code: "pair_link" }));
    expect(() => parseTokenInput(`https://birdeye.so/pair/${BONK}`)).toThrow(expect.objectContaining({ code: "pair_link" }));
  });
  it("refuses pair links and unknown sites", () => {
    expect(() => parseTokenInput(`https://dexscreener.com/solana/${BONK}`)).toThrow(expect.objectContaining({ code: "pair_link" }));
    expect(() => parseTokenInput(`https://www.geckoterminal.com/solana/pools/${BONK}`)).toThrow(expect.objectContaining({ code: "pair_link" }));
    expect(() => parseTokenInput(`https://evil.example/token/${BONK}`)).toThrow(expect.objectContaining({ code: "unsupported_link" }));
    expect(() => parseTokenInput(`https://pump.fun.evil.example/coin/${BONK}`)).toThrow(expect.objectContaining({ code: "unsupported_link" }));
  });
  it("a link with no or two addresses asks for the address", () => {
    expect(() => parseTokenInput("https://pump.fun/board")).toThrow(expect.objectContaining({ code: "need_address" }));
    expect(() => parseTokenInput(`https://solscan.io/token/${BONK}/${USDC}`)).toThrow(expect.objectContaining({ code: "need_address" }));
  });
  it("anything else is a symbol", () => {
    expect(parseTokenInput("$bonk")).toEqual({ kind: "symbol", symbol: "$bonk" });
    expect(() => parseTokenInput("  ")).toThrow(expect.objectContaining({ code: "need_token" }));
  });
});

describe("assertIsMint", () => {
  it("accepts classic and Token-2022 mints", async () => {
    await expect(assertIsMint(conn(TOKEN), BONK)).resolves.toMatchObject({ tokenProgram: TOKEN.toBase58() });
    await expect(assertIsMint(conn(TOKEN22), BONK)).resolves.toBeTruthy();
    await expect(assertIsMint(conn(TOKEN22, 300, 1), BONK)).resolves.toBeTruthy();
  });
  it("refuses token accounts, wallets, pools and missing accounts", async () => {
    await expect(assertIsMint(conn(TOKEN, 165), BONK)).rejects.toMatchObject({ code: "not_a_mint" });
    await expect(assertIsMint(conn(TOKEN22, 300, 2), BONK)).rejects.toMatchObject({ code: "not_a_mint" });
    await expect(assertIsMint(conn(new PublicKey("11111111111111111111111111111111"), 0), BONK)).rejects.toMatchObject({ code: "not_a_mint" });
    await expect(assertIsMint(conn(Keypair.generate().publicKey, 82), BONK)).rejects.toMatchObject({ code: "not_a_mint" });
    await expect(assertIsMint(conn(null), BONK)).rejects.toMatchObject({ code: "not_a_mint" });
  });
});

describe("resolveToken", () => {
  it("one verified match picks it, with the mint to read back", async () => {
    const r = await resolveToken(api([{ mint: BONK, symbol: "Bonk", name: "Bonk" }]), conn(TOKEN), "BONK");
    expect(r).toEqual({ token: expect.objectContaining({ mint: BONK, mintShort: "DezX…B263", verified: true, from: "symbol" }) });
  });
  it("two verified matches: the user chooses, nothing is picked", async () => {
    const r = await resolveToken(
      api([
        { mint: BONK, symbol: "DUP", name: "a" },
        { mint: USDC, symbol: "DUP", name: "b" },
      ]),
      conn(TOKEN),
      "dup",
    );
    expect("needsChoice" in r && r.needsChoice.map((t) => t.mint)).toEqual([BONK, USDC]);
  });
  it("no verified match: refuse, never guess", async () => {
    await expect(resolveToken(api([]), conn(TOKEN), "NOPE")).rejects.toMatchObject({ code: "no_verified_match" });
  });
  it("lookup busy: retry; lookup missing (old API): ask for the address", async () => {
    await expect(resolveToken(api(new ApiError("x", 503)), conn(TOKEN), "BONK")).rejects.toMatchObject({ code: "lookup_busy" });
    await expect(resolveToken(api(new ApiError("x", 404)), conn(TOKEN), "BONK")).rejects.toMatchObject({ code: "lookup_unavailable" });
  });
  it("a single NAME match is not auto-picked: the user confirms", async () => {
    const r = await resolveToken(api([{ mint: BONK, symbol: "WIF", name: "bonk", matchedOn: "name" } as never]), conn(TOKEN), "bonk");
    expect("needsChoice" in r && r.message).toMatch(/NAME/);
  });
  it("a cut-off list asks for the address", async () => {
    const tl = { tokenLookup: vi.fn(async () => ({ query: "x", kind: "symbol", matches: [{ mint: BONK, symbol: "X", name: "x" }], truncated: true })) };
    const r = await resolveToken(tl as unknown as RideApi, conn(TOKEN), "x");
    expect("needsChoice" in r && r.message).toMatch(/may not be listed/);
  });
  it("an RPC failure on the mint check is 'not checked', not an error", async () => {
    const bad = { getAccountInfo: vi.fn(async () => { throw new Error("429 Too Many Requests"); }) } as never;
    const r = await resolveToken(api([{ mint: BONK, symbol: "Bonk", name: "Bonk", matchedOn: "symbol" } as never]), bad, BONK);
    expect("token" in r && r.token.mintChecked).toBe(false);
  });
  it("a mint: verified true / false / unknown", async () => {
    const v = await resolveToken(api([{ mint: BONK, symbol: "Bonk", name: "Bonk" }]), conn(TOKEN), BONK);
    expect("token" in v && v.token.verified).toBe(true);
    const nv = await resolveToken(api([]), conn(TOKEN), BONK);
    expect("token" in nv && nv.token.verified).toBe(false);
    const unk = await resolveToken(api(new ApiError("x", 503)), conn(TOKEN), BONK);
    expect("token" in unk && unk.token.verified).toBe(null);
  });
  it("flags lookalike characters", async () => {
    const r = await resolveToken(api([{ mint: BONK, symbol: "BΟNK", name: "x" }]), conn(TOKEN), "BΟNK");
    expect("token" in r && r.token.warning).toMatch(/unusual characters/);
  });
});
