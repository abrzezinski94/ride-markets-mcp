import { afterEach, describe, expect, it, vi } from "vitest";
import { RideApi, bindingRoomAtoms, isAgentUsable, minRideTradeAtoms, whoCanRide } from "../src/api.js";
import { ApiError } from "../src/errors.js";
import { fundMarket } from "./helpers.js";

describe("vault rules", () => {
  it("open_ride uses only live, open-to-anyone, dynamic USDC vaults", () => {
    expect(isAgentUsable(fundMarket())).toBe(true);
    expect(isAgentUsable(fundMarket({ acceptingRides: false }))).toBe(false);
    expect(isAgentUsable(fundMarket({ whoCanRide: "allowlist" }))).toBe(false);
    expect(isAgentUsable(fundMarket({ coinBond: { mode: "ratioOnly" } }))).toBe(false);
    expect(isAgentUsable(fundMarket({ bondMode: "fixed" }))).toBe(false);
    expect(isAgentUsable(fundMarket({ minBondNotionalAtoms: undefined }))).toBe(false);
  });
  it("fall back to the older fields when the newer ones are missing", () => {
    expect(isAgentUsable(fundMarket({ acceptingRides: undefined, whoCanRide: undefined, retired: true }))).toBe(false);
    expect(whoCanRide(fundMarket({ whoCanRide: undefined, allowlistOnly: true }))).toBe("allowlist");
    expect(whoCanRide(fundMarket({ whoCanRide: undefined, gates: ["nft"] }))).toBe("holders");
    expect(whoCanRide(fundMarket({ whoCanRide: undefined }))).toBe("anyone");
  });
  it("the smallest ride trade is the non-holder minimum", () => {
    expect(minRideTradeAtoms(fundMarket())).toBe(60_000_000n);
    expect(minRideTradeAtoms(fundMarket({ nonHolderCapDivisor: undefined }))).toBe(120_000_000n);
  });
  it("dollar room is the binding layer's", () => {
    const usd = { bindingLayer: "fund", layers: { fund: { availableAtoms: "70000000" }, token: { availableAtoms: "1" } } };
    expect(bindingRoomAtoms({ remaining: 1, concurrentRemaining: 1, usd })).toBe(70_000_000n);
    expect(bindingRoomAtoms({ remaining: 1, concurrentRemaining: 1 })).toBeUndefined();
  });
});

describe("responses are checked before use", () => {
  const api = new RideApi({ apiUrl: "https://api.invalid", pnlUrl: "https://pnl.invalid" });
  const answer = (body: unknown, status = 200) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));
  afterEach(() => vi.unstubAllGlobals());

  it("accepts a markets reply and reads null optional fields as missing", async () => {
    answer({ funds: [{ ...fundMarket(), maxBondAtoms: null, whoCanRide: "some-new-rule" }], deniedMints: [], extra: 1 });
    const m = await api.markets();
    expect(m.funds[0]!.maxBondAtoms).toBeUndefined();
    expect(isAgentUsable(m.funds[0]!)).toBe(false);
  });
  it("refuses a markets reply with a missing or mistyped field", async () => {
    answer({ funds: [{ ...fundMarket(), gates: undefined }], deniedMints: [] });
    await expect(api.markets()).rejects.toThrow(ApiError);
    answer({ funds: [fundMarket({ minBondAtoms: "1e6" })], deniedMints: [] });
    await expect(api.markets()).rejects.toThrow(/minBondAtoms/);
  });
  it("refuses a 200 reply that is not JSON", async () => {
    answer("<html>maintenance</html>");
    await expect(api.markets()).rejects.toMatchObject({ name: "ApiError", status: 200 });
  });
  it("keeps a build refusal readable, whatever fields it has", async () => {
    answer({ reasonCode: "no_room", details: "full" }, 409);
    const r = await api.build({}, "key");
    expect(r.data).toMatchObject({ approved: false, reasonCode: "no_room", details: { info: "full" } });
    answer("Bad Request", 400);
    expect((await api.build({}, "key")).data).toMatchObject({ approved: false, reasonHuman: "Bad Request" });
  });
  it("reads a numeric exit revision as text", async () => {
    answer({ enabled: true, hasTp: true, hasSl: false, rev: 7 });
    expect((await api.exitStatus("PK")).rev).toBe("7");
  });
});
