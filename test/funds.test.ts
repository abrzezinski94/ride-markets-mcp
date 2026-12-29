import { describe, expect, it, vi } from "vitest";
import { VAULTS, extraVaults, vaultByGovernance, vaultIdentity } from "../src/funds.js";
import { randomAddress } from "./helpers.js";

describe("pinned vaults", () => {
  it("map a governance to its vault, and unknown governances to null", () => {
    expect(vaultByGovernance(VAULTS.monkedao!.governance)?.key).toBe("monkedao");
    expect(vaultByGovernance(randomAddress())).toBeNull();
  });
  it("ignore object prototype keys", () => {
    expect(vaultIdentity("constructor")).toBeUndefined();
    expect(vaultIdentity("tostring")).toBeUndefined();
  });
});

describe("RIDE_EXTRA_VAULTS", () => {
  it("is validated", () => {
    const a = randomAddress();
    expect(extraVaults(`x=${a}:${a}:${a}`)).toEqual({ x: { realm: a, governance: a, bondMint: a } });
    for (const bad of ["x=nope", `X=${a}:${a}:${a}`, `x=${a}:${a}`, `x=${a}:${a}:${a}:${a}`, `=${a}:${a}:${a}`]) {
      expect(() => extraVaults(bad)).toThrow(/key=realm:governance:bondMint/);
    }
  });
  it("adds and overrides vaults", () => {
    const [realm, governance, bondMint] = [randomAddress(), randomAddress(), randomAddress()];
    vi.stubEnv("RIDE_EXTRA_VAULTS", `monkedao=${realm}:${governance}:${bondMint},newvault=${realm}:${governance}:${bondMint}`);
    expect(vaultIdentity("monkedao")).toEqual({ realm, governance, bondMint });
    expect(vaultIdentity("newvault")).toEqual({ realm, governance, bondMint });
  });
});
