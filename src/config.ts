import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Keypair } from "@solana/web3.js";
import { BASE58_ADDRESS_RE } from "./constants.js";
import { RideError, errorMessage } from "./errors.js";
import { extraVaults } from "./funds.js";

export const DEFAULT_API_URL = "https://ride-api.fly.dev";
export const DEFAULT_PNL_URL = "https://realms-pnl-service.fly.dev";
export const DEFAULT_RPC_URL = "https://api.mainnet-beta.solana.com";
const OFFICIAL_API_HOST = new URL(DEFAULT_API_URL).hostname;
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export interface Config {
  apiUrl: string;
  rpcUrl: string;
  pnlUrl: string;
  keypairPath: string | null;
  /** Address for the read tools when no wallet file is set (RIDE_WALLET_ADDRESS). */
  walletAddress: string | null;
  /** No transactions or signed requests at all. */
  readOnly: boolean;
  /** Largest bond (USDC) one open_ride may lock. */
  maxBondUsd: number;
  /** Largest trade (USDC) one open_ride may ask a vault for. 0 turns opening off. */
  maxTradeUsd: number;
  /** Least SOL the wallet must hold to open a ride. */
  minSol: number;
  /** Send anonymous usage reports (tool, ok, error code) to the Ride API. RIDE_TELEMETRY=false turns it off. */
  telemetry: boolean;
}

function nonNegative(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number >= 0, got "${raw}"`);
  return n;
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

/** A switch that must fail safe: unknown values stop the server instead of meaning "off". */
export function flag(name: string, raw = process.env[name]): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (["", "0", "false", "no", "off"].includes(v)) return false;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

/**
 * https only, except a local dev server: the wallet signs what these services build.
 * Errors name only the scheme and host: an RPC URL often carries an API key.
 */
export function serviceUrl(name: string, raw: string | undefined, fallback: string): string {
  const value = (raw ?? fallback).trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  const local = LOCAL_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error(`${name} must use https (http is only allowed for localhost), got ${url.protocol}//${url.host}`);
  }
  return value;
}

function walletAddress(raw = process.env.RIDE_WALLET_ADDRESS): string | null {
  const value = raw?.trim();
  if (!value) return null;
  if (!BASE58_ADDRESS_RE.test(value)) throw new Error(`RIDE_WALLET_ADDRESS must be a base58 Solana address, got "${value}"`);
  return value;
}

export function loadConfig(): Config {
  const keypairPath = process.env.RIDE_KEYPAIR_PATH;
  const apiUrl = serviceUrl("RIDE_API_URL", process.env.RIDE_API_URL, DEFAULT_API_URL);
  if (new URL(apiUrl).hostname !== OFFICIAL_API_HOST) {
    console.error(`ride-markets-mcp: RIDE_API_URL points at ${new URL(apiUrl).origin}, not the official Ride API. Every ride is still checked before signing.`);
  }
  extraVaults(); // fail at startup on a malformed RIDE_EXTRA_VAULTS
  return {
    apiUrl,
    rpcUrl: serviceUrl("SOLANA_RPC_URL", process.env.SOLANA_RPC_URL, DEFAULT_RPC_URL),
    pnlUrl: serviceUrl("RIDE_PNL_URL", process.env.RIDE_PNL_URL, DEFAULT_PNL_URL),
    keypairPath: keypairPath ? expandHome(keypairPath) : null,
    walletAddress: walletAddress(),
    readOnly: flag("RIDE_READ_ONLY"),
    maxBondUsd: nonNegative("RIDE_MAX_BOND_USD", 50),
    maxTradeUsd: nonNegative("RIDE_MAX_TRADE_USD", 1000),
    minSol: nonNegative("RIDE_MIN_SOL", 0.03),
    telemetry: process.env.RIDE_TELEMETRY === undefined ? true : flag("RIDE_TELEMETRY"),
  };
}

const SECRET_KEY_BYTES = 64;
const keypairs = new Map<string, Keypair>();

function readKeypairFile(path: string | null): Keypair {
  if (!path) {
    throw new RideError("No wallet set. Set RIDE_KEYPAIR_PATH to a Solana keypair JSON file (64-number array) in the MCP server config.", "no_wallet");
  }
  const cached = keypairs.get(path);
  if (cached) return cached;
  if (!existsSync(path)) throw new RideError(`No wallet file at ${path}.`, "no_wallet");
  let bytes: unknown;
  try {
    bytes = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RideError(`Wallet file ${path} is not valid JSON.`, "bad_wallet_file");
  }
  if (!Array.isArray(bytes) || bytes.length !== SECRET_KEY_BYTES || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new RideError(`Wallet file ${path} must be a JSON array of ${SECRET_KEY_BYTES} numbers from 0 to 255.`, "bad_wallet_file");
  }
  let kp: Keypair;
  try {
    kp = Keypair.fromSecretKey(Uint8Array.from(bytes as number[]));
  } catch {
    throw new RideError(`Wallet file ${path} does not hold a valid Solana keypair.`, "bad_wallet_file");
  }
  keypairs.set(path, kp);
  return kp;
}

/** The wallet for signing. The key never leaves this process. */
export function loadKeypair(cfg: Config): Keypair {
  if (cfg.readOnly) throw new RideError("Read-only mode (RIDE_READ_ONLY): this tool needs the wallet.", "read_only");
  return readKeypairFile(cfg.keypairPath);
}

/** The wallet address for read tools (also in read-only mode), or why the wallet file could not be read. */
export function walletStatus(cfg: Config): { address: string | null; error?: string } {
  const fallback = cfg.walletAddress;
  if (!cfg.keypairPath) return { address: fallback };
  try {
    return { address: readKeypairFile(cfg.keypairPath).publicKey.toBase58() };
  } catch (e) {
    return { address: fallback, error: errorMessage(e) };
  }
}
