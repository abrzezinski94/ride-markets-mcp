/** Checks that read the chain: lookup tables, the co-signer, the intent account, and a simulation. */
import { AddressLookupTableAccount, Connection, PublicKey, VersionedTransaction, type MessageAccountKeys } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as gov from "@realms-today/sowell-governance";
import { IntentStatus, JUPITER_V6_PROGRAM_ID, decodeIntent } from "@realms-today/sowell-governance/dist/tradeExecutor/index.js";
import type { TxBlob } from "../api.js";
import { readTokenAmount, sleep } from "../chain.js";
import { GOV_PROGRAM_ID, TRADE_EXECUTOR_ID, USDC_MINT_ID } from "../constants.js";
import { GuardError } from "../errors.js";
import { MAX_SOL_PER_TX_LAMPORTS, nativeTreasury, refuse, type OpenPolicy } from "./policy.js";

/** A load-balanced RPC node may not have seen the previous step yet: wait this long and read once more. */
const LAGGING_NODE_RETRY_MS = 2_000;
/** Index of the co-signer in a two-signer executeIntent (0 is the wallet). */
const CO_SIGNER_INDEX = 1;

/** Read, and read once more after a short wait if `stale` says the node may be behind. */
async function readWithRetry<T>(read: () => Promise<T>, stale: (result: T) => boolean): Promise<T> {
  const first = await read();
  if (!stale(first)) return first;
  await sleep(LAGGING_NODE_RETRY_MS);
  return read();
}

function keyList(keys: MessageAccountKeys): PublicKey[] {
  return Array.from({ length: keys.length }, (_, i) => keys.get(i)!);
}

/** The message's account keys with lookup tables resolved. */
export async function resolveKeys(conn: Connection, tx: VersionedTransaction): Promise<PublicKey[]> {
  const tables: AddressLookupTableAccount[] = [];
  for (const l of tx.message.addressTableLookups) {
    const table = (await conn.getAddressLookupTable(l.accountKey)).value;
    if (!table) throw new GuardError(`lookup table ${l.accountKey.toBase58()} not found. Refusing to sign.`);
    tables.push(table);
  }
  return keyList(tx.message.getAccountKeys({ addressLookupTableAccounts: tables }));
}

/** The only co-signer an executeIntent may carry: the vault's on-chain api_authority, which must have signed. */
export async function checkSigners(conn: Connection, tx: VersionedTransaction, blob: TxBlob, p: OpenPolicy): Promise<void> {
  const msg = tx.message;
  if (msg.header.numRequiredSignatures === 1) return;
  const signer = msg.staticAccountKeys[CO_SIGNER_INDEX]!;
  const config = await gov.fetchSowellianConfig(conn, gov.getSowellianConfigAddress(GOV_PROGRAM_ID, p.realm), {
    throwIfMissing: false,
    commitment: "confirmed",
  });
  const api = config?.apiAuthority;
  if (!api || api.equals(PublicKey.default) || !signer.equals(api) || signer.equals(p.wallet)) {
    refuse(blob.label, `needs an unexpected signer ${signer.toBase58()}`);
  }
  const sig = tx.signatures[CO_SIGNER_INDEX];
  if (!(blob.alreadySignedBy ?? []).includes(signer.toBase58()) || !sig || sig.every((b) => b === 0)) {
    refuse(blob.label, `co-signer ${signer.toBase58()} has not signed`);
  }
}

/** The intent an executeIntent runs must be this vault's open USDC-to-token trade through Jupiter, within the cap. */
export async function checkIntent(conn: Connection, label: string, intentPk: PublicKey, p: OpenPolicy): Promise<void> {
  const info = await readWithRetry(() => conn.getAccountInfo(intentPk, "confirmed"), (i) => i === null);
  if (!info) refuse(label, "the intent does not exist yet");
  if (!info.owner.equals(TRADE_EXECUTOR_ID)) refuse(label, "the intent is not a trade-executor account");
  let intent: ReturnType<typeof decodeIntent>;
  try {
    intent = decodeIntent(info.data);
  } catch {
    refuse(label, "cannot read the intent");
  }
  if (!intent.treasury.equals(nativeTreasury(p.governance))) refuse(label, "the intent is not this vault's");
  if (!intent.inputMint.equals(USDC_MINT_ID)) refuse(label, "the intent does not spend USDC");
  if (!intent.outputMint.equals(p.outputMint)) refuse(label, "the intent buys a different token than the one asked for");
  if (intent.minOutput <= 0n) refuse(label, "the intent has no minimum output");
  if (!intent.swapProgram.equals(JUPITER_V6_PROGRAM_ID)) refuse(label, "the intent's swap program is not Jupiter");
  if (intent.totalInputAmount > p.maxTradeAtoms) refuse(label, "the intent's trade is above this server's cap");
  if (intent.status !== IntentStatus.Open) refuse(label, "the intent is not open");
}

/**
 * Simulate and compare what leaves the wallet with what the step may cost: USDC
 * only the bond (cpwt), SOL only fees, rent and the prefund. A backstop for
 * anything the structural check could miss.
 */
export async function checkBalances(conn: Connection, tx: VersionedTransaction, label: string, p: OpenPolicy): Promise<void> {
  const ata = getAssociatedTokenAddressSync(USDC_MINT_ID, p.wallet);
  const simulate = async () => {
    const [walletBefore, ataBefore] = await conn.getMultipleAccountsInfo([p.wallet, ata], "confirmed");
    const sim = await conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [p.wallet.toBase58(), ata.toBase58()] },
    });
    return { walletBefore, ataBefore, sim };
  };
  const { walletBefore, ataBefore, sim } = await readWithRetry(simulate, (r) => Boolean(r.sim.value.err));
  if (sim.value.err) throw new GuardError(`${label}: simulation failed (${JSON.stringify(sim.value.err)}). Nothing signed.`);
  const [walletAfter, ataAfter] = sim.value.accounts ?? [];
  if (!walletAfter) throw new GuardError(`${label}: simulation did not return the wallet. Refusing to sign.`);
  const solSpent = BigInt(walletBefore?.lamports ?? 0) - BigInt(walletAfter.lamports);
  const usdcAfter = ataAfter?.data ? Buffer.from(ataAfter.data[0], "base64") : null;
  const usdcSpent = readTokenAmount(ataBefore?.data) - readTokenAmount(usdcAfter);
  const usdcAllowed = label === "cpwt" ? (p.bondAtoms ?? 0n) : 0n;
  if (usdcSpent > usdcAllowed) refuse(label, `would take ${usdcSpent} USDC atoms from your wallet, ${usdcAllowed} allowed`);
  if (solSpent > MAX_SOL_PER_TX_LAMPORTS) refuse(label, `would take ${solSpent} lamports of SOL, ${MAX_SOL_PER_TX_LAMPORTS} allowed`);
}
