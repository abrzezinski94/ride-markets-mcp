import { acceptsRides, anyToken, bindingRoomAtoms, isAgentUsable, minRideTradeAtoms, nonHolderDivisor, whoCanRide, type FundLimits, type FundMarket } from "./api.js";
import type { Config } from "./config.js";
import { USDC_MINT } from "./constants.js";
import { RideError } from "./errors.js";
import { vaultIdentity } from "./funds.js";
import { sizeBond } from "./rides/open.js";
import { usd } from "./units.js";

export interface VaultCheckInput {
  fund: FundMarket;
  mint: string;
  deniedMints: string[];
  /** This vault's limits for the wallet + coin; undefined when the API returned none. */
  limits?: FundLimits;
  /** Jupiter-verified; null = could not check (the vault is not offered until it can). */
  verified: boolean | null;
  /** Wallet holds this vault's NFT; null when the check failed. */
  holdsNft: boolean | null;
  /** Wallet balances; undefined when there is no wallet. */
  wallet?: { sol: number; usdcAtoms: bigint };
  /** This server can sign rides (a keypair loaded, not read-only). */
  canSign: boolean;
  cfg: Pick<Config, "maxBondUsd" | "maxTradeUsd" | "minSol">;
  /** Stake asked for; undefined = the vault minimum. */
  bondUsd?: number;
}

export interface VaultCheck {
  vault: string;
  canOpenNow: boolean;
  /** Plain-English reasons it can't open now (empty when it can). */
  whyNot: string[];
  /** Stake that would be locked, in USDC. */
  stakeUsd?: number;
  /** Estimated trade the vault makes (the build sets the exact size). */
  tradeUsd?: number;
  /** Trade per $1 of stake for this wallet. */
  tradePerStakeUsd?: number;
  /** A drop of this % in the coin loses the whole stake. */
  stakeGoneAtDropPct?: number;
  profitSharePct?: number;
  /** Dollar room left on the vault's tightest limit. */
  roomUsd?: number;
  nftNote?: string;
  /** The vault trades this coin at all (list, block and verified checks pass). */
  takesThisCoin: boolean;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * Can this wallet open a ride on this vault for this coin right now, and how big.
 * Pure: the same rule for find_vault and check_room. Advisory: open_ride and the
 * Ride API check again; this only exists so the agent is not told "yes" and
 * then refused.
 */
export function evaluateVault(i: VaultCheckInput): VaultCheck {
  const { fund, mint, limits: lim, cfg } = i;
  const whyNot: string[] = [];
  const out: VaultCheck = { vault: fund.fundKey, canOpenNow: false, whyNot, takesThisCoin: false };
  if (fund.callerPayoutBps !== undefined) out.profitSharePct = fund.callerPayoutBps / 100;

  if (!isAgentUsable(fund)) {
    whyNot.push(
      !acceptsRides(fund) || fund.retired
        ? "This vault takes no new rides."
        : whoCanRide(fund) !== "anyone"
          ? `This vault only takes some wallets (${whoCanRide(fund)}).`
          : "This vault's stake is not USDC, which this server does not support.",
    );
    return out;
  }
  const identity = vaultIdentity(fund.fundKey);
  if (!identity || identity.bondMint !== USDC_MINT || fund.bondMint !== USDC_MINT) {
    whyNot.push("This server version does not know this vault's on-chain address yet (update ride-markets-mcp).");
  }
  if (i.deniedMints.includes(mint)) whyNot.push("This coin is blocked on Ride.");
  if (!anyToken(fund) && !fund.allowedMints.includes(mint)) {
    whyNot.push(`This vault only trades its own list of ${fund.allowedMints.length} coins, and this coin is not on it.`);
  }
  // An unverified coin needs the vault's exception list, or the vault's open daily allowance
  // (ungated: no extra signature, which this server does not make).
  const unverifiedOk =
    (fund.bypassMints ?? []).includes(mint) || ((lim?.unverifiedRemaining ?? 0) > 0 && lim?.unverifiedUngated === true);
  if (i.verified === false && !unverifiedOk) {
    whyNot.push("This coin is not Jupiter-verified, and this vault only trades verified coins.");
  } else if (i.verified === null && !unverifiedOk) {
    whyNot.push("Could not check whether this coin is Jupiter-verified right now; try again in a minute.");
  }
  out.takesThisCoin = whyNot.length === 0;

  // Size: stake → trade, with this server's caps and the vault's range.
  let size: ReturnType<typeof sizeBond> | undefined;
  try {
    size = sizeBond(cfg, fund, i.bondUsd);
    const stakeAtoms = size.bondAtoms ?? size.minBondAtoms;
    if (stakeAtoms !== undefined) out.stakeUsd = usd(stakeAtoms);
  } catch (e) {
    whyNot.push(stakeWords(e instanceof RideError ? e.message : String(e)));
  }
  const divisor = Number(nonHolderDivisor(fund));
  if (size) {
    // Ride sizes the trade min(asked, stake x rate / divisor): the NFT divisor cuts the backed size, not the capped one.
    const holderTrade = size.usdcAmount;
    const nonHolderTrade = Math.min(size.usdcAmount, size.backedUsd / divisor);
    const trade = i.holdsNft === true || divisor <= 1 ? holderTrade : nonHolderTrade;
    // Unknown NFT status: quote the smaller trade, but the drop from the bigger one (the worse case).
    const dropTrade = i.holdsNft === null && divisor > 1 ? holderTrade : trade;
    out.tradeUsd = round2(trade);
    if (out.stakeUsd) {
      out.tradePerStakeUsd = round2(trade / out.stakeUsd);
      out.stakeGoneAtDropPct = round2(Math.min(100, (out.stakeUsd / dropTrade) * 100));
    }
  }
  if (divisor > 1) {
    out.nftNote =
      i.holdsNft === true
        ? "Your wallet holds this vault's NFT: full trade size."
        : i.holdsNft === null
          ? `Could not check this vault's NFT. Without it the trade is 1/${divisor} (shown); with it, up to ${divisor}x bigger.`
          : `Wallets without this vault's NFT get 1/${divisor} of the trade; the trade shown is that smaller size.`;
  }

  // Room on the vault for this wallet and coin.
  if (!lim) {
    whyNot.push("Ride did not report this vault's limits; try again shortly.");
  } else {
    if (lim.remaining < 1) whyNot.push("This vault has hit its limit of new rides for now (for this coin or overall); it frees up later.");
    if (lim.concurrentRemaining < 1) whyNot.push("This vault already has the most open rides allowed on this coin.");
    const room = bindingRoomAtoms(lim);
    const floor = minRideTradeAtoms(fund);
    if (room !== undefined) {
      out.roomUsd = usd(room);
      if (floor !== undefined && room < floor) {
        whyNot.push(`This vault has $${usd(room)} of room left; a ride needs at least $${usd(floor)}.`);
      } else if (out.tradeUsd !== undefined && out.roomUsd < out.tradeUsd) {
        const fits = out.tradePerStakeUsd ? Math.floor((out.roomUsd / out.tradePerStakeUsd) * 100) / 100 : undefined;
        whyNot.push(
          `This vault has $${out.roomUsd} of room left, less than this $${out.tradeUsd} trade.` +
            (fits !== undefined ? ` A stake of about $${fits} or less would fit.` : ""),
        );
      }
    }
  }

  // Wallet funds.
  if (i.wallet) {
    if (i.wallet.sol < cfg.minSol) whyNot.push(`Add SOL for network fees: the wallet has ${i.wallet.sol}, it needs ${cfg.minSol}.`);
    const stakeAtoms = out.stakeUsd !== undefined ? BigInt(Math.round(out.stakeUsd * 1_000_000)) : undefined;
    if (stakeAtoms !== undefined && i.wallet.usdcAtoms < stakeAtoms) {
      whyNot.push(`Add USDC: the stake is $${out.stakeUsd}, the wallet has $${usd(i.wallet.usdcAtoms)}.`);
    }
  }
  if (!i.canSign) whyNot.push("This server has no signing wallet (RIDE_KEYPAIR_PATH unset or unreadable, or RIDE_READ_ONLY on), so it can't open rides.");

  out.canOpenNow = whyNot.length === 0;
  return out;
}

/** Best first: rides that can open now, then vaults that take the coin at all, then the most trade per $1 of stake. */
export function rankVaults(rows: VaultCheck[]): VaultCheck[] {
  return [...rows].sort(
    (a, b) =>
      Number(b.canOpenNow) - Number(a.canOpenNow) ||
      Number(b.takesThisCoin) - Number(a.takesThisCoin) ||
      (b.tradePerStakeUsd ?? 0) - (a.tradePerStakeUsd ?? 0) ||
      a.vault.localeCompare(b.vault),
  );
}

/** sizeBond speaks of the "bond"; users know it as the stake. */
function stakeWords(message: string): string {
  return message.replace(/\bbond\b/g, "stake").replace(/\bBond\b/g, "Stake");
}
