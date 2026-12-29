/** A real mainnet Ride open (test/fixtures/live-open.json), with its lookup tables. */
import { readFileSync } from "node:fs";
import { AddressLookupTableAccount, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { ExecuteIntentAccounts } from "../src/guard/layouts.js";
import { TRADE_EXECUTOR_ID } from "../src/constants.js";

interface Fixture {
  wallet: string;
  txs: { label: string; txB64: string }[];
  /** Lookup table address -> { index: address }, only the entries the transactions use. */
  luts: Record<string, Record<string, string>>;
}

const fx = JSON.parse(readFileSync(new URL("./fixtures/live-open.json", import.meta.url), "utf8")) as Fixture;
const MAX_LUT_ENTRIES = 256;

export const liveWallet = new PublicKey(fx.wallet);

export function lookupTable(key: PublicKey): AddressLookupTableAccount {
  const entries = fx.luts[key.toBase58()];
  if (!entries) throw new Error(`fixture has no lookup table ${key.toBase58()}`);
  const addresses = Array.from({ length: MAX_LUT_ENTRIES }, (_, i) => new PublicKey(entries[i] ?? PublicKey.default));
  return new AddressLookupTableAccount({
    key,
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses },
  });
}

export function resolvedKeys(tx: VersionedTransaction): PublicKey[] {
  const keys = tx.message.getAccountKeys({ addressLookupTableAccounts: tx.message.addressTableLookups.map((l) => lookupTable(l.accountKey)) });
  return Array.from({ length: keys.length }, (_, i) => keys.get(i)!);
}

export const liveTxs = fx.txs.map((t) => ({ label: t.label, txB64: t.txB64, tx: VersionedTransaction.deserialize(Buffer.from(t.txB64, "base64")) }));
export const liveExec = liveTxs.find((t) => t.label === "executeIntent")!;

const execKeys = resolvedKeys(liveExec.tx);
const execIx = liveExec.tx.message.compiledInstructions.find((ix) => execKeys[ix.programIdIndex]!.equals(TRADE_EXECUTOR_ID))!;
export const liveIntent = execKeys[execIx.accountKeyIndexes[ExecuteIntentAccounts.intent]!]!;
export const liveOutputMint = execKeys[execIx.accountKeyIndexes[ExecuteIntentAccounts.outputMint]!]!;
/** The executeIntent's co-signer (signer 1). */
export const liveCoSigner = liveExec.tx.message.staticAccountKeys[1]!;
