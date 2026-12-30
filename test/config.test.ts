import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flag, loadConfig, loadKeypair, serviceUrl } from "../src/config.js";
import { ApiError, GuardError, RideError, errorCode } from "../src/errors.js";
import { testConfig } from "./helpers.js";

describe("config fails safe", () => {
  it("https only, except localhost", () => {
    expect(() => serviceUrl("RIDE_API_URL", "http://api.example.com", "")).toThrow(/https/);
    expect(serviceUrl("RIDE_API_URL", "http://localhost:8787/", "")).toBe("http://localhost:8787");
    expect(serviceUrl("RIDE_API_URL", undefined, "https://api.example.com")).toBe("https://api.example.com");
    expect(() => serviceUrl("RIDE_API_URL", "not a url", "")).toThrow(/valid URL/);
  });
  it("never repeats a URL's path, query or credentials in an error", () => {
    const secret = "http://user:pw@rpc.example.com/v1?api-key=SECRET";
    expect(() => serviceUrl("SOLANA_RPC_URL", secret, "")).toThrow("got http://rpc.example.com");
    expect(() => serviceUrl("SOLANA_RPC_URL", secret, "")).not.toThrow(/SECRET|pw/);
    expect(() => serviceUrl("SOLANA_RPC_URL", "nope?api-key=SECRET", "")).not.toThrow(/SECRET/);
  });
  it("switches accept TRUE/yes/on and refuse unknown values", () => {
    expect(flag("X", "TRUE")).toBe(true);
    expect(flag("X", " yes ")).toBe(true);
    expect(flag("X", "off")).toBe(false);
    expect(flag("X", undefined)).toBe(false);
    expect(() => flag("X", "maybe")).toThrow();
  });
  it("caps accept 0 and refuse negative or non-numeric values", () => {
    vi.stubEnv("RIDE_MAX_TRADE_USD", "0");
    expect(loadConfig().maxTradeUsd).toBe(0);
    vi.stubEnv("RIDE_MAX_BOND_USD", "-1");
    expect(() => loadConfig()).toThrow(/>= 0/);
    vi.stubEnv("RIDE_MAX_BOND_USD", "ten");
    expect(() => loadConfig()).toThrow(/>= 0/);
  });
  it("reads the wallet only from RIDE_KEYPAIR_PATH", () => {
    vi.stubEnv("RIDE_KEYPAIR_PATH", "");
    vi.stubEnv("KEYPAIR_PATH", "/tmp/other-wallet.json");
    expect(loadConfig().keypairPath).toBeNull();
  });
  it("checks RIDE_WALLET_ADDRESS at startup", () => {
    vi.stubEnv("RIDE_WALLET_ADDRESS", "not-an-address");
    expect(() => loadConfig()).toThrow(/RIDE_WALLET_ADDRESS/);
    vi.stubEnv("RIDE_WALLET_ADDRESS", "11111111111111111111111111111111");
    expect(loadConfig().walletAddress).toBe("11111111111111111111111111111111");
  });
});

describe("wallet errors carry a code", () => {
  const dir = mkdtempSync(join(tmpdir(), "ride-mcp-test-"));
  const file = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  };
  it.each([
    ["read-only mode", testConfig({ readOnly: true, keypairPath: "/x" }), "read_only"],
    ["no path", testConfig(), "no_wallet"],
    ["missing file", testConfig({ keypairPath: join(dir, "missing.json") }), "no_wallet"],
    ["not JSON", testConfig({ keypairPath: file("bad.json", "{") }), "bad_wallet_file"],
    ["wrong length", testConfig({ keypairPath: file("short.json", "[1,2,3]") }), "bad_wallet_file"],
    ["not bytes", testConfig({ keypairPath: file("big.json", JSON.stringify(Array(64).fill(300))) }), "bad_wallet_file"],
  ])("%s", (_name, cfg, code) => {
    expect(() => loadKeypair(cfg)).toThrow(expect.objectContaining({ code }));
  });
});

describe("every tool error has a code", () => {
  it.each<[unknown, string]>([
    [new RideError("x", "no_room"), "no_room"],
    [new ApiError("x", 0), "api_unreachable"],
    [new ApiError("x", 500), "api_error"],
    [new GuardError("x"), "refused_to_sign"],
    [new Error("rpc down"), "internal"],
    ["thrown string", "internal"],
  ])("%s", (e, code) => expect(errorCode(e)).toBe(code));
});

describe("RIDE_TELEMETRY", () => {
  const saved = process.env.RIDE_TELEMETRY;
  afterEach(() => {
    if (saved === undefined) delete process.env.RIDE_TELEMETRY;
    else process.env.RIDE_TELEMETRY = saved;
  });
  it("is on by default, off with false, and a typo stops the server", () => {
    delete process.env.RIDE_TELEMETRY;
    expect(loadConfig().telemetry).toBe(true);
    process.env.RIDE_TELEMETRY = "false";
    expect(loadConfig().telemetry).toBe(false);
    process.env.RIDE_TELEMETRY = "nah";
    expect(() => loadConfig()).toThrow(/RIDE_TELEMETRY/);
  });
});
