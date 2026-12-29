import { PublicKey } from "@solana/web3.js";
import * as gov from "@realms-today/sowell-governance";
import { GOV_PROGRAM_ID } from "../constants.js";
import { GuardError } from "../errors.js";

/** The Ride open transactions, in the order they must come. */
export const OPEN_LABELS = ["setup", "cpwt", "executeTransaction", "executeIntent"] as const;
export type OpenLabel = (typeof OPEN_LABELS)[number];

export function isOpenLabel(label: string): label is OpenLabel {
  return (OPEN_LABELS as readonly string[]).includes(label);
}

/** Solana's per-transaction compute maximum. */
export const MAX_CU_LIMIT = 1_400_000;
/** Most priority fee this server signs per transaction (0.003 SOL). */
export const MAX_PRIORITY_FEE_LAMPORTS = 3_000_000n;
/** Most SOL an executeIntent may send to the trade's vault authority for rent. */
export const MAX_PREFUND_LAMPORTS = 10_000_000n;
/** Token accounts the swap may create with the wallet as payer, per executeIntent. */
export const MAX_ATA_CREATES = 4;
/** Most SOL one open transaction may cost the wallet: fees, rent and the prefund. */
export const MAX_SOL_PER_TX_LAMPORTS = 30_000_000n;

export interface OpenPolicy {
  wallet: PublicKey;
  realm: PublicKey;
  governance: PublicKey;
  /** Largest bond this server allows (RIDE_MAX_BOND_USD), in atoms. */
  maxBondAtoms: bigint;
  /** The bond the build said it uses. Required to sign a cpwt. */
  bondAtoms?: bigint;
  /** Largest trade this server allows (RIDE_MAX_TRADE_USD), in atoms. */
  maxTradeAtoms: bigint;
  /** The intent of the first build; every executeIntent must run this one. */
  intentPk?: PublicKey;
  /** The token the user asked to buy: the trade may buy nothing else. */
  outputMint: PublicKey;
  /** Longest ride the user asked for: the signed proposal may not be longer. */
  maxEvaluationPeriod: number;
}

export function refuse(label: string, why: string): never {
  throw new GuardError(`${label}: ${why}. Refusing to sign.`);
}

/** The governance's treasury: the only account a ride's trade may spend from. */
export function nativeTreasury(governance: PublicKey): PublicKey {
  return gov.getNativeTreasuryAddress(GOV_PROGRAM_ID, governance);
}
