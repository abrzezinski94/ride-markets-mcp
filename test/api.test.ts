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

describe("usage report", () => {
  afterEach(() => vi.unstubAllGlobals());
  const calls = () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", f);
    return f;
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("sends only tool, outcome and code, with a session header", async () => {
    const f = calls();
    const api = new RideApi({ apiUrl: "https://api.invalid", pnlUrl: "https://pnl.invalid", telemetry: true });
    api.report("open_ride", false, "send_failed");
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://api.invalid/api/mcp/report");
    expect(JSON.parse(String(init!.body))).toEqual({ tool: "open_ride", ok: false, code: "send_failed" });
    const h = init!.headers as Record<string, string>;
    expect(h["X-Ride-MCP-Session"]).toMatch(/^[0-9a-f]{32}$/);
    expect(h["User-Agent"]).toMatch(/^ride-markets-mcp\//);
  });

  it("a success sends no code; a failing report never throws", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const api = new RideApi({ apiUrl: "https://api.invalid", pnlUrl: "https://pnl.invalid", telemetry: true });
    expect(() => api.report("list_vaults", true, "ignored")).not.toThrow();
    await flush();
    const f = calls();
    api.report("list_vaults", true, "ignored");
    await flush();
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({ tool: "list_vaults", ok: true });
  });

  it("RIDE_TELEMETRY=false: no report and no session header", async () => {
    const f = calls();
    const api = new RideApi({ apiUrl: "https://api.invalid", pnlUrl: "https://pnl.invalid", telemetry: false });
    api.report("open_ride", false, "x");
    await flush();
    expect(f).not.toHaveBeenCalled();
    f.mockResolvedValueOnce(new Response(JSON.stringify({ matches: [], query: "x", kind: "symbol", truncated: false, listAgeSec: 1 })));
    await api.tokenLookup("x").catch(() => {});
    const h = f.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(h["X-Ride-MCP-Session"]).toBeUndefined();
  });

  it("the session header is not sent to the P&L service", async () => {
    const f = calls();
    const api = new RideApi({ apiUrl: "https://api.invalid", pnlUrl: "https://pnl.invalid", telemetry: true });
    await api.getJson("/x", (await import("zod")).z.unknown(), "https://pnl.invalid").catch(() => {});
    const h = f.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(h["X-Ride-MCP-Session"]).toBeUndefined();
  });
});
