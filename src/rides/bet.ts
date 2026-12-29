import * as gov from "@realms-today/sowell-governance";
import { vaultByGovernance } from "../funds.js";
import { usd } from "../units.js";

/** Bets written by the current program; older (version 0) bets pay out without a claim. */
export const CLAIMABLE_BET_VERSION = 1;
/** Ride's cut of the bond left after a loss. */
export const LOSS_CUT_BPS = 1_000n;
const BPS = 10_000n;

/** Finished for display: any final state, on old and new rides alike. */
export function isSettled(bet: gov.BetAccount): boolean {
  return gov.isBetPayoffFinal(bet) || bet.pnlSet;
}

/** Whether the rider can claim the bond back now. */
export function isClaimable(bet: gov.BetAccount): boolean {
  return bet.version === CLAIMABLE_BET_VERSION && (bet.cancelled || (bet.pnlSet && bet.bondPriceDen > 0n));
}

/** Bond split on a loss, as the program pays it: the loss goes to the vault first, then 10% of what is left goes to Ride. */
export function bondSplit(bet: gov.BetAccount, bond: bigint): { lossToVault: bigint; rideFee: bigint; back: bigint } {
  if (bet.cancelled || !bet.pnlSet || bet.pnlUsdc >= 0n || bet.bondPriceNum === 0n) {
    return { lossToVault: 0n, rideFee: 0n, back: bond };
  }
  const lossTokens = (-bet.pnlUsdc * bet.bondPriceDen + bet.bondPriceNum - 1n) / bet.bondPriceNum;
  if (lossTokens >= bond) return { lossToVault: bond, rideFee: 0n, back: 0n };
  const left = bond - lossTokens;
  const rideFee = (left * LOSS_CUT_BPS) / BPS;
  return { lossToVault: lossTokens, rideFee, back: left - rideFee };
}

/** A bet as the tools show it. */
export function betView(bet: gov.BetAccount) {
  const vault = vaultByGovernance(bet.governance.toBase58());
  return {
    rider: bet.creator.toBase58(),
    governance: bet.governance.toBase58(),
    vault: vault?.key ?? null,
    rideVault: vault !== null,
    version: bet.version,
    executed: bet.executed,
    cancelled: bet.cancelled,
    finished: isSettled(bet),
    vaultTradePnlUsd: bet.pnlSet ? usd(bet.pnlUsdc) : null,
    evaluationPeriodSecs: bet.evaluationPeriod,
  };
}
