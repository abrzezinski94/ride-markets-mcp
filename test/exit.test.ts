import { describe, expect, it, vi } from "vitest";
import type { RideApi } from "../src/api.js";
import { closeRide } from "../src/rides/close.js";
import { levelToken, setExit } from "../src/rides/exit.js";
import { me } from "./helpers.js";

type Post = { status: number; retryAfter: string | null; data: Record<string, unknown> };
const ok = (): Post => ({ status: 200, retryAfter: null, data: { ok: true } });

describe("levelToken", () => {
  it("percent, price, none", () => {
    expect(levelToken("tp", 20)).toBe("r2000");
    expect(levelToken("sl", 10)).toBe("r1000");
    expect(levelToken("tp", undefined, 0.52)).toBe("p0.52");
    expect(levelToken("sl")).toBe("-");
  });
  it("refuses out-of-range percents and both forms at once", () => {
    expect(() => levelToken("sl", 99.5)).toThrow(expect.objectContaining({ code: "bad_level" }));
    expect(() => levelToken("tp", 0.1)).toThrow(expect.objectContaining({ code: "bad_level" }));
    expect(() => levelToken("tp", 10, 1)).toThrow(expect.objectContaining({ code: "bad_level" }));
  });
  it("writes small, float-noisy and normal prices in Ride's decimal format", () => {
    expect(levelToken("sl", undefined, 0.0000005)).toBe("p0.0000005");
    expect(levelToken("sl", undefined, 1.2e-7)).toBe("p0.00000012");
    expect(levelToken("tp", undefined, 0.1 + 0.2)).toBe("p0.3");
    expect(levelToken("tp", undefined, 250)).toBe("p250");
  });
  it("refuses prices Ride can't take", () => {
    expect(() => levelToken("tp", undefined, 1e-13)).toThrow(/percent/);
    expect(() => levelToken("tp", undefined, 1e21)).toThrow(/percent/);
    expect(() => levelToken("tp", undefined, 1.23456789e-11)).toThrow(/percent/);
  });
});

describe("setExit", () => {
  const exitApi = (status: Record<string, unknown>, post: () => Post) => {
    const api = {
      exitStatus: async () => ({ enabled: true, hasTp: false, hasSl: false, rev: "3", ...status }),
      rideExit: vi.fn(async () => post()),
    };
    return api as typeof api & RideApi;
  };

  it("never silently deletes a level that is set", async () => {
    const api = exitApi({ hasSl: true, hasTp: true }, ok);
    await expect(setExit(api, me, "P", "r3000", "-")).rejects.toMatchObject({ code: "would_remove_level" });
    expect(api.rideExit).not.toHaveBeenCalled();
    await expect(setExit(api, me, "P", "r3000", "-", { removeStopLoss: true })).resolves.toMatchObject({ saved: true });
  });
  it("returns at once with retryAfterSec when the watcher is offline", async () => {
    const api = exitApi({ rev: null }, () => ({ status: 503, retryAfter: "60", data: { ok: false, code: "watcher_offline", human: "Watcher offline." } }));
    await expect(setExit(api, me, "P", "r2000", "r1000")).rejects.toMatchObject({ code: "watcher_offline", details: { retryAfterSec: 60 } });
    expect(api.rideExit).toHaveBeenCalledTimes(1);
  });
  it("is refused while the feature is off", async () => {
    const api = exitApi({ enabled: false }, ok);
    await expect(setExit(api, me, "P", "r2000", "-")).rejects.toMatchObject({ code: "disabled" });
  });
});

describe("closeRide", () => {
  it("does not wait past its budget", async () => {
    const closeCall = vi.fn(async (): Promise<Post> => ({ status: 409, retryAfter: "60", data: { ok: false, code: "close_restricted", human: "Too early." } }));
    const api = { closeCall } as unknown as RideApi;
    await expect(closeRide(api, me, "P", { budgetMs: 10_000 })).rejects.toMatchObject({ code: "close_restricted", details: { retryAfterSec: 60 } });
    expect(closeCall).toHaveBeenCalledTimes(1);
  });
  it("queues a close", async () => {
    const api = { closeCall: vi.fn(async () => ok()) } as unknown as RideApi;
    await expect(closeRide(api, me, "P")).resolves.toMatchObject({ queued: true });
  });
});
