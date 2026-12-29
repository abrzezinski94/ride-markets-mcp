import { PublicKey } from "@solana/web3.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_MINT_ID = new PublicKey(USDC_MINT);

/** The Ride governance program (rides, bonds, receipts). */
export const GOV_PROGRAM_ID = new PublicKey("soGovSpYWEyohCPzQu3cwKrvBDBqL4kCbj3kBXvD8LW");
/** The Ride trade executor (escrowed vault trades). */
export const TRADE_EXECUTOR_ID = new PublicKey("tRADeQ3SJVHnFXv1rpwZzVt5HE6DWDu4J6cH34Md6ZA");

export const BASE58_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const VAULT_KEY_RE = /^[a-z0-9]{1,32}$/;
