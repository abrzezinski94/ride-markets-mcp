import { describe, expect, it } from "vitest";
import * as gov from "@realms-today/sowell-governance";
import { bondSplit, isClaimable, isSettled } from "../src/rides/bet.js";
import { claimView } from "../src/rides/claim.js";

const bet = (over: Partial<gov.BetAccount>): gov.BetAccount =>
  ({
    version: 1,
    cancelled: false,
    pnlSet: true,
    pnlUsdc: 0n,
    bondPriceNum: 1n,
    bondPriceDen: 1n,
    resolvedAt: null,
    outcome: gov.BetOutcome.Pending,
    executed: true,
    ...over,
  }) as gov.BetAccount;

describe("bondSplit matches the program", () => {
  it("a loss goes to the vault first, then 10% of the rest to Ride", () => {
    // 10 USDC bond, 0.342655 loss: the vault gets 0.342655, Ride 10% of the rest, the rider 8.691611.
    expect(bondSplit(bet({ pnlUsdc: -342_655n }), 10_000_000n)).toEqual({ lossToVault: 342_655n, rideFee: 965_734n, back: 8_691_611n });
  });
  it("profit or cancelled: the full bond; full loss: nothing back and no fee", () => {
    expect(bondSplit(bet({ pnlUsdc: 5_000_000n }), 10_000_000n).back).toBe(10_000_000n);
    expect(bondSplit(bet({ cancelled: true, pnlSet: false }), 10_000_000n).back).toBe(10_000_000n);
    expect(bondSplit(bet({ pnlUsdc: -20_000_000n }), 10_000_000n)).toEqual({ lossToVault: 10_000_000n, rideFee: 0n, back: 0n });
  });
});

describe("finished rides", () => {
  it("an old (version 0) ride that resolved is finished, but not claimable here", () => {
    const old = bet({ version: 0, pnlSet: false, resolvedAt: 1_700_000_000n, outcome: gov.BetOutcome.Yes });
    expect(isSettled(old)).toBe(true);
    expect(isClaimable(old)).toBe(false);
    expect(isSettled(bet({ version: 0, pnlSet: false }))).toBe(false);
    expect(isClaimable(bet({ pnlUsdc: -1n }))).toBe(true);
  });
});

describe("claimView", () => {
  const state = { ready: true as const, bond: 10_000_000n, lossToVault: 342_655n, rideFee: 965_734n, back: 8_691_611n };
  it("shows dollars for a USDC bond", () => {
    expect(claimView(state, true)).toMatchObject({ unit: "USD", bond: 10, claimable: 8.691611, riderBondResult: -1.308389 });
  });
  it("shows atoms for any other bond coin", () => {
    expect(claimView(state, false)).toMatchObject({ unit: "bond coin atoms", bond: "10000000", claimable: "8691611", riderBondResult: "-1308389" });
  });
});
