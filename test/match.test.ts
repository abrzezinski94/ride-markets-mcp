import { describe, expect, it } from "vitest";
import { evaluateVault, rankVaults, type VaultCheckInput } from "../src/match.js";
import { fundMarket, testConfig } from "./helpers.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const room = (dollars: number) => ({ bindingLayer: "L2", layers: { L2: { availableAtoms: String(dollars * 1_000_000) } } });

const input = (over: Partial<VaultCheckInput> = {}): VaultCheckInput => ({
  fund: fundMarket(),
  mint: MINT,
  deniedMints: [],
  limits: { remaining: 3, concurrentRemaining: 2, usd: room(1000) },
  verified: true,
  holdsNft: false,
  wallet: { sol: 1, usdcAtoms: 100_000_000n },
  canSign: true,
  cfg: testConfig({ maxBondUsd: 50, maxTradeUsd: 1000 }),
  ...over,
});

describe("evaluateVault", () => {
  it("all good: can open, quotes the NON-holder trade by default", () => {
    const r = evaluateVault(input());
    expect(r).toMatchObject({ canOpenNow: true, whyNot: [], stakeUsd: 10, tradeUsd: 60, tradePerStakeUsd: 6, stakeGoneAtDropPct: 16.67 });
    expect(r.nftNote).toMatch(/1\/2/);
  });
  it("an NFT holder is quoted the full trade", () => {
    expect(evaluateVault(input({ holdsNft: true })).tradeUsd).toBe(120);
  });
  it("a bigger stake scales the trade", () => {
    expect(evaluateVault(input({ bondUsd: 20 })).tradeUsd).toBe(120);
  });
  it("collects every reason, in plain words", () => {
    const r = evaluateVault(
      input({
        deniedMints: [MINT],
        verified: false,
        limits: { remaining: 0, concurrentRemaining: 0, usd: room(10) },
        wallet: { sol: 0, usdcAtoms: 1_000_000n },
      }),
    );
    expect(r.canOpenNow).toBe(false);
    expect(r.whyNot.join(" ")).toMatch(/blocked/);
    expect(r.whyNot.join(" ")).toMatch(/not Jupiter-verified/);
    expect(r.whyNot.join(" ")).toMatch(/limit of new rides/);
    expect(r.whyNot.join(" ")).toMatch(/most open rides/);
    expect(r.whyNot.join(" ")).toMatch(/\$10 of room/);
    expect(r.whyNot.join(" ")).toMatch(/Add SOL/);
    expect(r.whyNot.join(" ")).toMatch(/Add USDC/);
  });
  it("unverified is fine when the vault lists the coin as an exception", () => {
    expect(evaluateVault(input({ verified: false, fund: fundMarket({ bypassMints: [MINT] }) })).canOpenNow).toBe(true);
    // Could not check verification: not offered until it can be checked.
    const unk = evaluateVault(input({ verified: null }));
    expect(unk.canOpenNow).toBe(false);
    expect(unk.whyNot.join(" ")).toMatch(/Could not check/);
    // The open (ungated) unverified allowance counts; a gated one needs a signature this server does not make.
    const lim = { remaining: 3, concurrentRemaining: 2, usd: room(1000), unverifiedRemaining: 1 };
    expect(evaluateVault(input({ verified: false, limits: { ...lim, unverifiedUngated: true } })).canOpenNow).toBe(true);
    expect(evaluateVault(input({ verified: false, limits: lim })).canOpenNow).toBe(false);
  });
  it("a closed vault list without the coin", () => {
    const r = evaluateVault(input({ fund: fundMarket({ anyToken: false, open: false, allowedMints: ["Other111111111111111111111111111111111111"] }) }));
    expect(r.whyNot[0]).toMatch(/own list of 1 coins/);
  });
  it("this server's caps show up as reasons, not crashes", () => {
    expect(evaluateVault(input({ bondUsd: 80 })).whyNot.join(" ")).toMatch(/RIDE_MAX_BOND_USD/);
    expect(evaluateVault(input({ cfg: testConfig({ maxTradeUsd: 0 }) })).whyNot.join(" ")).toMatch(/turned off/);
  });
  it("a retired or wallet-gated vault says so and stops", () => {
    expect(evaluateVault(input({ fund: fundMarket({ acceptingRides: false }) })).whyNot).toEqual(["This vault takes no new rides."]);
    expect(evaluateVault(input({ fund: fundMarket({ whoCanRide: "holders" }) })).whyNot[0]).toMatch(/some wallets/);
  });
  it("no limits reported, no wallet, or no signer: not openable", () => {
    expect(evaluateVault(input({ limits: undefined })).canOpenNow).toBe(false);
    expect(evaluateVault(input({ wallet: undefined, canSign: false })).whyNot.join(" ")).toMatch(/no signing wallet/);
  });
  it("an unpinned vault cannot open", () => {
    expect(evaluateVault(input({ fund: fundMarket({ fundKey: "notareal" }) })).whyNot.join(" ")).toMatch(/on-chain address/);
  });
});

describe("sizing like the build", () => {
  it("non-holder trade = min(asked, backed / divisor), not the capped size halved", () => {
    // $20 stake backs $240 at the holder rate; cap $200. Build: min(200, 240/2) = 120, not 200/2 = 100.
    const r = evaluateVault(input({ bondUsd: 20, cfg: testConfig({ maxBondUsd: 50, maxTradeUsd: 200 }) }));
    expect(r.tradeUsd).toBe(120);
  });
  it("NFT status unknown: quote the smaller trade, the drop from the bigger one, and say so", () => {
    const r = evaluateVault(input({ holdsNft: null }));
    expect(r.tradeUsd).toBe(60);
    expect(r.stakeGoneAtDropPct).toBe(8.33); // 10 / 120
    expect(r.nftNote).toMatch(/Could not check/);
  });
  it("room below the estimated trade (but above the floor): not openable, with a stake that fits", () => {
    const r = evaluateVault(input({ bondUsd: 20, limits: { remaining: 3, concurrentRemaining: 2, usd: room(90) } }));
    expect(r.canOpenNow).toBe(false);
    expect(r.whyNot.join(" ")).toMatch(/\$90 of room left, less than this \$120 trade\. A stake of about \$15 or less would fit/);
  });
  it("cap messages say stake, not bond", () => {
    expect(evaluateVault(input({ bondUsd: 80 })).whyNot.join(" ")).toMatch(/Stake \$80 is above/);
  });
});

describe("rankVaults", () => {
  it("openable first, then the most trade per $1 of stake", () => {
    const rows = rankVaults([
      { vault: "a", canOpenNow: false, whyNot: ["x"], tradePerStakeUsd: 20, takesThisCoin: false },
      { vault: "d", canOpenNow: false, whyNot: ["no wallet"], tradePerStakeUsd: 2, takesThisCoin: true },
      { vault: "b", canOpenNow: true, whyNot: [], tradePerStakeUsd: 6, takesThisCoin: true },
      { vault: "c", canOpenNow: true, whyNot: [], tradePerStakeUsd: 12, takesThisCoin: true },
    ]);
    // Openable first, then vaults that take the coin, then trade per stake.
    expect(rows.map((r) => r.vault)).toEqual(["c", "b", "d", "a"]);
  });
});
