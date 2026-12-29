import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/errors.js";
import { _resetOpens, openRide, sizeBond, type OpenArgs } from "../src/rides/open.js";
import { fakeApi, fakeConn, fundMarket, me, randomAddress, testConfig } from "./helpers.js";

const MINT = randomAddress();
const rich = () => fakeConn(10n ** 9n);
const open = (api: ReturnType<typeof fakeApi>, conn: unknown, a: Partial<OpenArgs> = {}, cfg = testConfig()) =>
  openRide(cfg, api, conn as never, me, { vault: "monkedao", mint: MINT, periodSecs: 3600, idempotencyKey: crypto.randomUUID(), ...a });
const refusedBuild = async () => ({ approved: false, reasonCode: "nope" });

beforeEach(() => _resetOpens());
afterEach(() => vi.useRealTimers());

describe("openRide validates vault, token and bond before calling the build API", () => {
  it.each([
    ["bond above RIDE_MAX_BOND_USD", { bondUsd: 60 }, "bond_over_cap"],
    ["bond below the vault minimum", { bondUsd: 5 }, "bond_out_of_range"],
    ["blocked token", { mint: "BAD" }, "mint_denylisted"],
    ["unknown vault", { vault: "nope" }, "unknown_fund"],
  ] as const)("%s", async (_name, args, code) => {
    const api = fakeApi(refusedBuild);
    await expect(open(api, rich(), args)).rejects.toMatchObject({ code });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("a token not on a listed-tokens vault", async () => {
    const api = fakeApi(refusedBuild, [fundMarket({ anyToken: false, open: false, allowedMints: ["A"] })]);
    await expect(open(api, rich())).rejects.toMatchObject({ code: "mint_not_allowlisted" });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("a vault that takes no rides", async () => {
    const api = fakeApi(refusedBuild, [fundMarket({ acceptingRides: false })]);
    await expect(open(api, rich())).rejects.toMatchObject({ code: "vault_not_usable", message: /takes no new rides/ });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("a vault this server has no pinned address for", async () => {
    const api = fakeApi(refusedBuild, [fundMarket({ fundKey: "brandnew" })]);
    await expect(open(api, rich(), { vault: "brandnew" })).rejects.toMatchObject({ code: "vault_not_pinned" });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("the vault minimum above RIDE_MAX_BOND_USD", async () => {
    const api = fakeApi(refusedBuild, [fundMarket({ minBondAtoms: "60000000" })]);
    await expect(open(api, rich())).rejects.toMatchObject({ code: "bond_over_cap" });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("too little USDC for the bond, compared in atoms", async () => {
    const api = fakeApi(refusedBuild);
    await expect(open(api, fakeConn(9_999_999n))).rejects.toMatchObject({ code: "low_usdc" });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("too little SOL for fees", async () => {
    const api = fakeApi(refusedBuild);
    await expect(open(api, fakeConn(10n ** 9n, 1e6))).rejects.toMatchObject({ code: "low_sol" });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("no limits for the vault", async () => {
    const api = fakeApi(refusedBuild);
    api.limits.mockResolvedValue({ limits: {} });
    await expect(open(api, rich())).rejects.toMatchObject({ code: "limits_unavailable" });
  });
  it("a bond bigger than the trade cap can use", async () => {
    const api = fakeApi(refusedBuild, [fundMarket({ fundKey: "ownershipfundv2", minBondNotionalAtoms: "233333333", nonHolderCapDivisor: undefined })]);
    await expect(open(api, rich(), { vault: "ownershipfundv2", bondUsd: 50 })).rejects.toMatchObject({ code: "bond_above_useful" });
    expect(api.build).not.toHaveBeenCalled();
  });
  it("the room check uses the non-holder minimum on NFT-tier vaults", async () => {
    const room = (availableAtoms: string) => ({ usd: { bindingLayer: "fund", layers: { fund: { availableAtoms } } } });
    const roomy = fakeApi(async () => ({ approved: false, reasonCode: "x" }), [fundMarket()], room("70000000"));
    await expect(open(roomy, rich())).rejects.toMatchObject({ code: "x" });
    const tight = fakeApi(refusedBuild, [fundMarket()], room("50000000"));
    await expect(open(tight, rich())).rejects.toMatchObject({ code: "no_room" });
    expect(tight.build).not.toHaveBeenCalled();
  });
});

describe("sizeBond", () => {
  const fund = fundMarket() as Parameters<typeof sizeBond>[1];
  it("asks for the minimum-bond trade, or the trade a bigger bond backs, never above the cap", () => {
    expect(sizeBond({ maxBondUsd: 50, maxTradeUsd: 1000 }, fund).usdcAmount).toBe(120);
    expect(sizeBond({ maxBondUsd: 50, maxTradeUsd: 1000 }, fund, 20).usdcAmount).toBe(240);
    expect(sizeBond({ maxBondUsd: 50, maxTradeUsd: 200 }, fund, 20).usdcAmount).toBe(200);
  });
  it("RIDE_MAX_TRADE_USD=0 turns opening off", () => {
    expect(() => sizeBond({ maxBondUsd: 50, maxTradeUsd: 0 }, fund)).toThrow(expect.objectContaining({ code: "trade_cap_zero" }));
  });
});

describe("openRide checks the build reply before signing", () => {
  it("a build without bond and trade sizes for a cpwt", async () => {
    const api = fakeApi(async () => ({ approved: true, proposalPk: "P", txs: [{ label: "cpwt", txB64: "", needsUserSig: true }] }));
    await expect(open(api, rich())).rejects.toMatchObject({ code: "bad_build" });
  });
  it("a size that is not a plain integer", async () => {
    const api = fakeApi(async () => ({ approved: true, proposalPk: "P", bondAtoms: "1e7", tradeAtoms: "60000000", txs: [] }));
    await expect(open(api, rich())).rejects.toMatchObject({ code: "bad_build" });
  });
  it("a bond or trade above this server's caps", async () => {
    const bond = fakeApi(async () => ({ approved: true, proposalPk: "P", bondAtoms: "60000000", tradeAtoms: "60000000", txs: [] }));
    await expect(open(bond, rich())).rejects.toMatchObject({ code: "bond_over_cap" });
    const trade = fakeApi(async () => ({ approved: true, proposalPk: "P", bondAtoms: "10000000", tradeAtoms: "200000000", txs: [] }));
    await expect(open(trade, rich())).rejects.toMatchObject({ code: "trade_over_cap" });
  });
  it("re-posts once with a wallet session when the API asks for one", async () => {
    const api = fakeApi(async (body) => (body.walletSig ? { approved: false, reasonCode: "nope" } : { approved: false, reasonCode: "wallet_signature_required" }));
    await expect(open(api, rich())).rejects.toMatchObject({ code: "nope" });
    expect(api.build).toHaveBeenCalledTimes(2);
    expect(api.build.mock.calls[1]![0]).toHaveProperty("walletSig");
  });
});

describe("openRide waits while Ride holds back the buy", () => {
  const deferred = (intentPk: string) => ({ approved: true, proposalPk: "P", intentPk, bondAtoms: "10000000", tradeAtoms: "60000000", txs: [], executeIntentDeferred: true });

  it("refuses a later build that runs a different intent", async () => {
    vi.useFakeTimers();
    const api = fakeApi(async () => deferred(randomAddress()));
    const done = expect(open(api, rich())).rejects.toMatchObject({ code: "refused_to_sign" });
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
  });
  it("gives up after three rounds", async () => {
    vi.useFakeTimers();
    const intent = randomAddress();
    const api = fakeApi(async () => deferred(intent));
    const done = expect(open(api, rich())).rejects.toMatchObject({ code: "deferred" });
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(api.build).toHaveBeenCalledTimes(3);
  });
  it("stops when the client cancels", async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const api = fakeApi(async () => deferred(randomAddress()));
    const done = openRide(testConfig(), api, rich(), me, { vault: "monkedao", mint: MINT, periodSecs: 3600, idempotencyKey: crypto.randomUUID() }, { signal: ctrl.signal });
    const settled = expect(done).rejects.toMatchObject({ code: "cancelled" });
    ctrl.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await settled;
  });
});

describe("openRide errors keep the key and say what is locked", () => {
  it("a build timeout returns the idempotencyKey and says nothing was locked", async () => {
    const api = fakeApi(async () => {
      throw new ApiError("Could not reach /api/build-trade: aborted", 0);
    });
    const key = crypto.randomUUID();
    const err = await open(api, rich(), { idempotencyKey: key }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "build_unreachable", details: { idempotencyKey: key, bondLocked: false, landed: [] } });
    expect((err as Error).message).toContain(key);
  });
  it("an expired intent asks for a new ride", async () => {
    const api = fakeApi(async () => ({ approved: false, reasonCode: "intent_expired", reasonHuman: "Intent expired", details: { resetIdempotency: true } }));
    await expect(open(api, rich(), { resume: true })).rejects.toMatchObject({ code: "start_new_ride" });
  });
  it("a refusal without a reason code still has a code", async () => {
    const api = fakeApi(async () => ({ approved: false }));
    await expect(open(api, rich())).rejects.toMatchObject({ code: "not_approved" });
  });
});

describe("open_ride never opens twice for one ride", () => {
  it("a retry with the same key joins the running call; another key on the same token is refused", async () => {
    let release!: (v: { approved: boolean; reasonCode: string }) => void;
    const api = fakeApi(() => new Promise((r) => (release = r)));
    const key = crypto.randomUUID();
    const first = open(api, rich(), { idempotencyKey: key });
    await vi.waitFor(() => expect(api.build).toHaveBeenCalledTimes(1));
    const again = open(api, rich(), { idempotencyKey: key });
    await expect(open(api, rich())).rejects.toMatchObject({ code: "possible_duplicate" });
    release({ approved: false, reasonCode: "nope" });
    await expect(first).rejects.toMatchObject({ code: "nope" });
    await expect(again).rejects.toMatchObject({ code: "nope" });
    expect(api.build).toHaveBeenCalledTimes(1);
  });
  it("the same key for a different token is refused", async () => {
    const api = fakeApi(refusedBuild);
    const key = crypto.randomUUID();
    await open(api, rich(), { idempotencyKey: key }).catch(() => undefined);
    await expect(open(api, rich(), { idempotencyKey: key, mint: randomAddress() })).rejects.toMatchObject({ code: "key_reused" });
  });
});
