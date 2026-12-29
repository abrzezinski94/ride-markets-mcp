import { Connection, LAMPORTS_PER_SOL, PublicKey, VersionedTransaction, type Keypair } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import type { TxBlob } from "./api.js";
import { USDC_MINT_ID } from "./constants.js";
import { ConfirmTimeoutError, RideError, TxFailedError } from "./errors.js";
import { usd } from "./units.js";

const CONFIRM_TIMEOUT_MS = 90_000;
const CONFIRM_POLL_MS = 1_500;
/** Re-send the same signed bytes this often while waiting: a dropped transaction gets another chance to land. */
const REBROADCAST_MS = 2_000;
const SEND_MAX_RETRIES = 5;

/** SPL token account layout: mint (32), owner (32), amount (u64 LE). */
const SPL_TOKEN_AMOUNT_OFFSET = 64;
const SPL_TOKEN_AMOUNT_END = SPL_TOKEN_AMOUNT_OFFSET + 8;

const SESSION_TTL_SECS = 86_400;
/** Back-date session signatures for clock skew between this machine and the API. */
const SESSION_SKEW_SECS = 60;

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** The amount of an SPL token account, or 0 for a missing or short account. */
export function readTokenAmount(data: Buffer | Uint8Array | null | undefined): bigint {
  if (!data || data.length < SPL_TOKEN_AMOUNT_END) return 0n;
  return Buffer.from(data.buffer, data.byteOffset, data.length).readBigUInt64LE(SPL_TOKEN_AMOUNT_OFFSET);
}

export async function confirm(conn: Connection, signature: string, opts: { raw?: Uint8Array; timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? CONFIRM_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let lastResend = Date.now();
  while (Date.now() < deadline) {
    try {
      const status = (await conn.getSignatureStatuses([signature])).value[0];
      if (status?.err) throw new TxFailedError(`Transaction ${signature} failed on chain: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    } catch (e) {
      if (e instanceof TxFailedError) throw e;
      // An RPC hiccup is not a failed transaction: keep polling until the deadline.
    }
    if (opts.raw && Date.now() - lastResend >= REBROADCAST_MS) {
      lastResend = Date.now();
      // The same signed bytes can never land twice.
      await conn.sendRawTransaction(opts.raw, { skipPreflight: true, maxRetries: 0 }).catch(() => undefined);
    }
    await sleep(CONFIRM_POLL_MS);
  }
  throw new ConfirmTimeoutError(`Transaction ${signature} was not confirmed in ${timeoutMs / 1000}s. Check it on Solscan before retrying.`);
}

/** Send a signed transaction and wait until it is confirmed. */
export async function sendAndConfirm(conn: Connection, tx: VersionedTransaction): Promise<string> {
  const raw = tx.serialize();
  const signature = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: SEND_MAX_RETRIES });
  await confirm(conn, signature, { raw });
  return signature;
}

export interface SendOptions {
  /** Checks one transaction before the wallet signs it; throws to refuse. */
  verify: (tx: VersionedTransaction, blob: TxBlob) => Promise<void>;
  /** Confirmed transactions are pushed here one by one, so a later failure still reports them. */
  landed: { label: string; signature: string }[];
  /** Stop before the next send once the MCP request is cancelled. */
  signal?: AbortSignal;
  onConfirmed?: (label: string, signature: string) => void;
}

/** Check, sign and send each transaction in order, waiting for each to confirm. */
export async function signAndSend(conn: Connection, kp: Keypair, txs: TxBlob[], o: SendOptions): Promise<void> {
  for (const blob of txs) {
    if (o.signal?.aborted) throw new RideError("Cancelled by the client before the next transaction. Nothing more was signed.", "cancelled");
    const tx = VersionedTransaction.deserialize(Buffer.from(blob.txB64, "base64"));
    await o.verify(tx, blob);
    tx.sign([kp]); // keeps the co-signer's signature on executeIntent
    const signature = await sendAndConfirm(conn, tx);
    o.landed.push({ label: blob.label, signature });
    o.onConfirmed?.(blob.label, signature);
  }
}

/** ed25519 signature over a UTF-8 message. */
export function signMessage(kp: Keypair, message: string): Uint8Array {
  return nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey);
}

export function signMessageBase64(kp: Keypair, message: string): string {
  return Buffer.from(signMessage(kp, message)).toString("base64");
}

export interface Session {
  walletSig: string;
  walletSignedAt: number;
  walletValidUntil: number;
}

export function sessionMessage(wallet: string, signedAt: number, validUntil: number): string {
  return `ride.markets:ledger-session:${wallet}:${signedAt}:${validUntil}`;
}

/** A 24-hour session that proves the wallet is ours (base58 signature). */
export function signSession(kp: Keypair, nowSec = Math.floor(Date.now() / 1000)): Session {
  const wallet = kp.publicKey.toBase58();
  const walletSignedAt = nowSec - SESSION_SKEW_SECS;
  const walletValidUntil = walletSignedAt + SESSION_TTL_SECS;
  const sig = signMessage(kp, sessionMessage(wallet, walletSignedAt, walletValidUntil));
  return { walletSig: bs58.encode(sig), walletSignedAt, walletValidUntil };
}

export function closeCallMessage(proposalPk: string, signedAt: number): string {
  return `ride.markets:close-call:${proposalPk}:${signedAt}`;
}

export function rideExitMessage(signedAt: number, expectedRev: string, tp: string, sl: string, proposalPks: string[]): string {
  return `ride.markets:ride-exit:v2:${signedAt}:${expectedRev}:${tp}:${sl}:${proposalPks.join(",")}`;
}

export async function balances(conn: Connection, owner: PublicKey): Promise<{ sol: number; usdc: number; usdcAtoms: bigint }> {
  const [lamports, accounts] = await Promise.all([
    conn.getBalance(owner),
    conn.getParsedTokenAccountsByOwner(owner, { mint: USDC_MINT_ID }),
  ]);
  const usdcAtoms = accounts.value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount as string), 0n);
  return { sol: lamports / LAMPORTS_PER_SOL, usdc: usd(usdcAtoms), usdcAtoms };
}

export function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}
