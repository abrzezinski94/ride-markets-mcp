import { describe, expect, it } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { USDC_MINT_ID } from "../src/constants.js";
import { GuardError } from "../src/errors.js";
import { VAULTS } from "../src/funds.js";
import { checkOpenTx, type OpenPolicy } from "../src/guard/index.js";
import { liveExec, liveIntent, liveOutputMint, liveTxs, liveWallet, resolvedKeys } from "./live-fixture.js";

const monke = VAULTS.monkedao!;
const live = (over: Partial<OpenPolicy> = {}): OpenPolicy => ({
  wallet: liveWallet,
  realm: new PublicKey(monke.realm),
  governance: new PublicKey(monke.governance),
  maxBondAtoms: 50_000_000n,
  bondAtoms: 10_000_000n,
  maxTradeAtoms: 1_000_000_000n,
  intentPk: liveIntent,
  outputMint: liveOutputMint,
  maxEvaluationPeriod: 1_209_600,
  ...over,
});
const checkLive = (t: (typeof liveTxs)[number], over: Partial<OpenPolicy> = {}, label = t.label) => checkOpenTx(t.tx, label, resolvedKeys(t.tx), live(over));

describe("a real mainnet Ride open", () => {
  const cpwt = liveTxs.find((t) => t.label === "cpwt")!;

  it("passes all four structural checks unchanged", () => {
    expect(liveTxs.map((t) => t.label)).toEqual(["setup", "cpwt", "executeTransaction", "executeIntent"]);
    for (const t of liveTxs) expect(() => checkLive(t)).not.toThrow();
  });
  it("fails on a lower bond cap, a lower trade cap, another token or a shorter ride", () => {
    expect(() => checkLive(cpwt, { maxBondAtoms: 5_000_000n })).toThrow(/cap/);
    expect(() => checkLive(cpwt, { maxTradeAtoms: 50_000_000n })).toThrow(/trade/);
    expect(() => checkLive(cpwt, { outputMint: USDC_MINT_ID })).toThrow(/different token/);
    expect(() => checkLive(liveExec, { outputMint: USDC_MINT_ID })).toThrow(/different token/);
    expect(() => checkLive(cpwt, { maxEvaluationPeriod: 59 })).toThrow(/ride length/);
  });
  it("fails for another vault", () => {
    const other = VAULTS.torrino!;
    for (const t of liveTxs) {
      expect(() => checkLive(t, { realm: new PublicKey(other.realm), governance: new PublicKey(other.governance) })).toThrow(GuardError);
    }
  });
  it("fails under a swapped label", () => {
    expect(() => checkLive(liveExec, {}, "cpwt")).toThrow(GuardError);
  });
});
