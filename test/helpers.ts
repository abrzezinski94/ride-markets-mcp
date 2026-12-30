import { vi } from "vitest";
import { Keypair } from "@solana/web3.js";
import type { BuildResponse, FundMarket, RideApi } from "../src/api.js";
import type { Config } from "../src/config.js";
import { USDC_MINT } from "../src/constants.js";

export const me = Keypair.generate();
export const randomAddress = () => Keypair.generate().publicKey.toBase58();

export const testConfig = (over: Partial<Config> = {}): Config => ({
  apiUrl: "https://api.invalid",
  rpcUrl: "https://rpc.invalid",
  pnlUrl: "https://pnl.invalid",
  keypairPath: null,
  walletAddress: null,
  readOnly: false,
  maxBondUsd: 50,
  maxTradeUsd: 100,
  minSol: 0.03,
  telemetry: false,
  ...over,
});

/** A live, open-to-anyone, dynamic USDC vault shaped like the monkedao market entry. */
export const fundMarket = (over: Partial<FundMarket> = {}): FundMarket => ({
  fundKey: "monkedao",
  acceptingRides: true,
  whoCanRide: "anyone",
  anyToken: true,
  open: true,
  allowedMints: [],
  perpEnabled: false,
  bondMode: "dynamic",
  minBondNotionalAtoms: "120000000",
  minBondAtoms: "10000000",
  maxBondAtoms: "100000000",
  nonHolderCapDivisor: 2,
  bondMint: USDC_MINT,
  retired: false,
  allowlistOnly: false,
  gates: [],
  ledgerManaged: false,
  ...over,
});

/** A fake Ride API: markets, limits, and a build answered by `build`. Never touches the network. */
export function fakeApi(
  build: (body: Record<string, unknown>) => Promise<Partial<BuildResponse>>,
  funds: FundMarket[] = [fundMarket()],
  limits: Record<string, unknown> = {},
) {
  const api = {
    markets: vi.fn(async () => ({ funds, deniedMints: ["BAD"] })),
    limits: vi.fn(async () => ({
      limits: Object.fromEntries(funds.map((f) => [f.fundKey, { remaining: 5, concurrentRemaining: 2, ...limits }])),
    })),
    build: vi.fn(async (body: Record<string, unknown>) => ({ status: 200, retryAfter: null, data: await build(body) })),
  };
  return api as typeof api & RideApi;
}

/** A connection that only answers the wallet balance reads. */
export const fakeConn = (usdcAtoms: bigint, lamports = 1e9) =>
  ({
    getBalance: async () => lamports,
    getParsedTokenAccountsByOwner: async () => ({
      value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: usdcAtoms.toString() } } } } } }],
    }),
  }) as never;
