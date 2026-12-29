/**
 * What the wallet may sign for open_ride. The Ride API builds the transactions,
 * so nothing it sends is trusted: every transaction is decoded and checked
 * against what this server asked for, then simulated, before the wallet signs.
 */
import type { Connection, VersionedTransaction } from "@solana/web3.js";
import type { TxBlob } from "../api.js";
import { checkBalances, checkIntent, checkSigners, resolveKeys } from "./onchain.js";
import { checkOpenTx } from "./structure.js";
import type { OpenPolicy } from "./policy.js";

export { decodeCpwtData, decodeCreateIntentData } from "./decode.js";
export { checkOpenTx, planBatch } from "./structure.js";
export { resolveKeys } from "./onchain.js";
export * from "./policy.js";

/** Every check for one open transaction, right before the wallet signs it. */
export async function verifyOpenTx(conn: Connection, tx: VersionedTransaction, blob: TxBlob, p: OpenPolicy): Promise<void> {
  const keys = await resolveKeys(conn, tx);
  const { intent } = checkOpenTx(tx, blob.label, keys, p);
  await checkSigners(conn, tx, blob, p);
  if (intent) await checkIntent(conn, blob.label, intent, p);
  await checkBalances(conn, tx, blob.label, p);
}
