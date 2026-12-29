import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { Connection, PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  RideApi,
  acceptsRides,
  anyToken,
  bindingRoomAtoms,
  findFund,
  isAgentUsable,
  minRideTradeAtoms,
  needsWalletSession,
  nonHolderDivisor,
  whoCanRide,
  type FundMarket,
} from "./api.js";
import { balances } from "./chain.js";
import { loadConfig, loadKeypair, walletStatus, type Config } from "./config.js";
import { BASE58_ADDRESS_RE, USDC_MINT, VAULT_KEY_RE } from "./constants.js";
import { ApiError, RideError, errorCode, errorMessage } from "./errors.js";
import { claimStake } from "./rides/claim.js";
import { closeRide } from "./rides/close.js";
import { levelToken, setExit } from "./rides/exit.js";
import { myRides } from "./rides/list.js";
import { openRide } from "./rides/open.js";
import { rideStatus } from "./rides/status.js";
import { usd } from "./units.js";
import { VERSION } from "./version.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const address = z.string().regex(BASE58_ADDRESS_RE, "a base58 Solana address");
const vaultKey = z.string().regex(VAULT_KEY_RE);
const MAX_RIDE_SECS = 14 * 86_400;
const DEFAULT_MY_RIDES = 20;

const INSTRUCTIONS =
  "Ride Markets (ride.markets): spot trading on Solana with vault money. A rider locks a small USDC bond, " +
  "a vault buys the token with a bigger trade, and the rider keeps a share of the profit. A loss comes out of " +
  "the bond first, and then Ride takes 10% of the bond that is left; on a profit Ride takes 10% of the rider's " +
  "profit share. Flow: list_vaults -> check_room -> open_ride -> (set_stop_loss_take_profit) -> get_ride -> " +
  "(close_ride) -> after it finishes, claim_stake. Amounts are real money on Solana mainnet. Always tell the user " +
  "the vault, token, bond and the estimated trade size (bond x tradePerBondUsd from list_vaults; the build sets " +
  "the exact size) before calling open_ride, and get their OK.";

/** Progress notifications, when the client asked for them (lets it extend its timeout). */
function progressFor(extra: Extra): ((message: string) => void) | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  let n = 0;
  return (message) => {
    void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message } }).catch(() => undefined);
  };
}

function publicKey(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new RideError(`${what} ${value} is not a valid Solana address.`, "bad_address");
  }
}

function text(data: unknown): ToolResult["content"] {
  return [{ type: "text", text: JSON.stringify(data, null, 2) }];
}

function fail(e: unknown): ToolResult {
  const out: Record<string, unknown> = { error: errorMessage(e), code: errorCode(e) };
  if (e instanceof RideError) {
    if (e.details !== undefined) out.details = e.details;
  } else if (e instanceof ApiError) {
    out.httpStatus = e.status;
    if (e.body !== undefined) out.details = e.body;
  }
  return { content: text(out), isError: true };
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: text(await fn()) };
  } catch (e) {
    return fail(e);
  }
}

/** Trade size per $1 of bond, for estimating a ride's trade before open_ride. */
function tradePerBond(f: FundMarket) {
  if (f.bondMint !== USDC_MINT || !f.minBondAtoms || !f.minBondNotionalAtoms || f.bondMode !== "dynamic") return {};
  const ratio = Number(f.minBondNotionalAtoms) / Number(f.minBondAtoms);
  const divisor = Number(nonHolderDivisor(f));
  const cents = (v: number) => Math.round(v * 100) / 100;
  return {
    tradePerBondUsd: cents(ratio),
    ...(divisor > 1
      ? {
          nonHolderCapDivisor: divisor,
          nonHolderTradePerBondUsd: cents(ratio / divisor),
          nftNote: `Wallets without the vault's NFT get 1/${divisor} of the trade per bond.`,
        }
      : {}),
  };
}

function vaultView(f: FundMarket, withMints = false) {
  const usdcBond = f.bondMint === USDC_MINT;
  return {
    vault: f.fundKey,
    acceptingRides: acceptsRides(f),
    whoCanRide: whoCanRide(f),
    usableByThisServer: isAgentUsable(f),
    tokens: anyToken(f) ? "any token that passes Ride's safety checks" : `only ${f.allowedMints.length} listed tokens`,
    allowedMints: anyToken(f) || !withMints ? undefined : f.allowedMints,
    bond: f.coinBond ? "vault's own coin" : f.bondMode === "dynamic" ? "USDC, adjustable" : "fixed",
    // Other vaults bond in their own coin: show those amounts in atoms, not dollars.
    minBondUsd: usdcBond ? usd(f.minBondAtoms) : undefined,
    maxBondUsd: usdcBond ? usd(f.maxBondAtoms) : undefined,
    bondMint: usdcBond ? undefined : f.bondMint,
    minBondTokenAtoms: usdcBond ? undefined : f.minBondAtoms,
    minBondTradeUsd: usd(f.minBondNotionalAtoms),
    ...tradePerBond(f),
    profitSharePct: f.callerPayoutBps !== undefined ? f.callerPayoutBps / 100 : undefined,
    downRides: f.perpEnabled,
    gates: f.gates.length ? f.gates : undefined,
  };
}

export function createServer(cfg: Config = loadConfig()): McpServer {
  const api = new RideApi(cfg);
  const conn = new Connection(cfg.rpcUrl, "confirmed");
  const server = new McpServer({ name: "ride-markets", version: VERSION }, { instructions: INSTRUCTIONS });

  const READ = { readOnlyHint: true, openWorldHint: true } as const;
  const WRITE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

  server.registerTool(
    "wallet_info",
    {
      title: "Wallet",
      description: "The agent wallet's address and its SOL and USDC balances. SOL pays network fees; USDC pays the bond.",
      annotations: READ,
    },
    () =>
      run(async () => {
        const w = walletStatus(cfg);
        if (!w.address) {
          return {
            wallet: null,
            readOnly: cfg.readOnly,
            note: w.error ? `Wallet could not be loaded: ${w.error}` : "No wallet set (RIDE_KEYPAIR_PATH). Read-only tools still work.",
          };
        }
        const { sol, usdc } = await balances(conn, publicKey(w.address, "Wallet"));
        return {
          wallet: w.address,
          sol,
          usdc,
          readOnly: cfg.readOnly,
          ...(w.error ? { walletFileError: w.error } : {}),
          maxBondUsd: cfg.maxBondUsd,
          maxTradeUsd: cfg.maxTradeUsd,
        };
      }),
  );

  server.registerTool(
    "list_vaults",
    {
      title: "List vaults",
      description:
        "Ride vaults (funds) and their rules. By default only vaults this server can open rides on " +
        "(take new rides, any wallet, USDC bond). Set all=true to see every vault, including retired ones. " +
        "Pass vault to get one vault with its full token list.",
      inputSchema: {
        all: z.boolean().optional().describe("Include vaults that take no new rides or are wallet-gated."),
        vault: vaultKey.optional().describe("One vault key: returns its full token list too."),
      },
      annotations: READ,
    },
    ({ all, vault }) =>
      run(async () => {
        const m = await api.markets();
        if (vault) return { vault: vaultView(findFund(m, vault), true), blockedTokens: m.deniedMints };
        const funds = all ? m.funds : m.funds.filter(isAgentUsable);
        return { vaults: funds.map((f) => vaultView(f)), blockedTokens: m.deniedMints };
      }),
  );

  server.registerTool(
    "check_room",
    {
      title: "Check room",
      description:
        "How much room a vault has for a new ride on a token for this wallet: rides left today, open slots, and " +
        "dollar room. Advisory: open_ride checks again.",
      inputSchema: {
        vault: vaultKey.describe("Vault key from list_vaults"),
        mint: address.describe("Token mint address"),
      },
      annotations: READ,
    },
    ({ vault, mint }) =>
      run(async () => {
        const m = await api.markets();
        const fund = findFund(m, vault);
        const wallet = walletStatus(cfg).address ?? undefined;
        const l = (await api.limits({ wallet, mint, proven: needsWalletSession(fund) })).limits[vault];
        if (!l) throw new RideError(`No limits returned for ${vault}.`, "limits_unavailable");
        const room = bindingRoomAtoms(l);
        const floor = minRideTradeAtoms(fund);
        const tokenAllowed = anyToken(fund) || fund.allowedMints.includes(mint);
        const tokenBlocked = m.deniedMints.includes(mint);
        return {
          vault,
          tokenAllowed,
          tokenBlocked,
          ridesLeft: l.remaining,
          openSlotsOnToken: l.concurrentRemaining,
          dollarRoomUsd: room !== undefined ? usd(room) : null,
          minRideTradeUsd: usd(floor),
          canOpenNow:
            tokenAllowed &&
            !tokenBlocked &&
            isAgentUsable(fund) &&
            l.remaining > 0 &&
            l.concurrentRemaining > 0 &&
            (room === undefined || floor === undefined || room >= floor),
          raw: l,
        };
      }),
  );

  server.registerTool(
    "open_ride",
    {
      title: "Open a ride (Up)",
      description:
        "Opens an Up ride: locks your USDC bond and the vault buys the token. REAL MONEY. Signs and sends 3 or 4 " +
        "Solana transactions from the agent wallet. Before signing, each one is decoded and must be a plain Ride open " +
        "on the vault you named: the bond and trade must be within RIDE_MAX_BOND_USD / RIDE_MAX_TRADE_USD, the trade " +
        "must swap USDC through Jupiter from the vault's treasury, and your wallet may only pay fees, rent and the bond. " +
        "Without bondUsd the vault's minimum bond is used. Also costs about 0.03 SOL in network fees and rent; part " +
        "of the rent comes back on claim. Fees: on a loss Ride takes 10% of the bond left after the loss (a bigger " +
        "bond means a bigger fee); on a profit 10% of your profit share. " +
        "idempotencyKey is REQUIRED: make a new UUID for each new ride before the first call, and reuse the SAME key " +
        "to retry or resume that ride after any error or timeout, so it never opens twice. Only use a new key for a " +
        "new ride, or when an error says start_new_ride. Can take a minute or two; if the call times out, call again " +
        "with the same key and resume: true. Returns proposalPk (keep it).",
      inputSchema: {
        vault: vaultKey.describe("Vault key from list_vaults"),
        mint: address.describe("Token mint to buy"),
        periodSecs: z
          .number()
          .int()
          .min(60)
          .max(MAX_RIDE_SECS)
          .describe("How long the ride runs, in seconds (the vault's own window applies, often 1 hour to 3 days)"),
        bondUsd: z.number().positive().optional().describe("Bond in USDC. Leave out for the vault minimum. Capped by RIDE_MAX_BOND_USD."),
        idempotencyKey: z.string().uuid().describe("A UUID you make for this ride. Reuse it for every retry of the same ride."),
        resume: z.boolean().optional().describe("true when retrying a ride that failed midway (skips the pre-checks)"),
        force: z
          .boolean()
          .optional()
          .describe("Open even if an earlier open_ride for this vault and token started in the last 10 minutes and did not finish"),
      },
      annotations: WRITE,
    },
    (args, extra) => run(() => openRide(cfg, api, conn, loadKeypair(cfg), args, { signal: extra.signal, progress: progressFor(extra) })),
  );

  server.registerTool(
    "get_ride",
    {
      title: "Ride status",
      description:
        "Everything about one ride: stage (open, sold/settling, finished), the vault's trade P&L, a pending close, " +
        "whether stop loss / take profit levels are set (never their values), and what the stake claim returns: " +
        "bond, loss to the vault, Ride's 10% fee and the amount you get back. The vault's P&L is not your result.",
      inputSchema: { proposalPk: address.describe("The ride's proposalPk from open_ride or my_rides") },
      annotations: READ,
    },
    ({ proposalPk }) => run(() => rideStatus(api, conn, proposalPk)),
  );

  server.registerTool(
    "my_rides",
    {
      title: "My rides",
      description:
        "Rides made by the agent wallet (or another wallet), read from chain: Ride vaults first, open ones before " +
        "finished ones. rideVault false marks a bet on a vault that is not a known Ride vault. Needs an RPC that " +
        "allows getProgramAccounts (set SOLANA_RPC_URL).",
      inputSchema: {
        wallet: address.optional().describe("Defaults to the agent wallet"),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: READ,
    },
    ({ wallet, limit }) =>
      run(async () => {
        const w = wallet ?? walletStatus(cfg).address;
        if (!w) throw new RideError("No wallet given and none set (RIDE_KEYPAIR_PATH).", "no_wallet");
        return myRides(conn, publicKey(w, "Wallet"), limit ?? DEFAULT_MY_RIDES);
      }),
  );

  server.registerTool(
    "set_stop_loss_take_profit",
    {
      title: "Set stop loss / take profit",
      description:
        "Sets, changes or removes automatic exit levels on an open Up ride (after its buy filled). Ride's resolver " +
        "sells when a level is hit; the agent need not stay online. Give each side as a percent from entry " +
        "(takeProfitPct 20 = +20%, stopLossPct 10 = -10%) or as a USD price per token. Every call replaces BOTH " +
        "sides, and Ride never shows a level's value: to change one side, pass the other side again too. A call " +
        "that would delete a level that is set is refused unless removeTakeProfit / removeStopLoss (or removeAll) " +
        "is true. Levels can't fire in the first minute and fills are at market. If the buy has not filled yet the " +
        "call returns a retryAfterSec; call again then.",
      inputSchema: {
        proposalPk: address,
        takeProfitPct: z.number().positive().optional().describe("Take profit as a percent above entry (20 = +20%)"),
        takeProfitPrice: z.number().positive().optional().describe("Take profit as a USD price per token"),
        stopLossPct: z.number().positive().optional().describe("Stop loss as a percent below entry (10 = -10%)"),
        stopLossPrice: z.number().positive().optional().describe("Stop loss as a USD price per token"),
        removeTakeProfit: z.boolean().optional().describe("Allow deleting a take profit that is set"),
        removeStopLoss: z.boolean().optional().describe("Allow deleting a stop loss that is set"),
        removeAll: z.boolean().optional().describe("Delete both levels"),
      },
      annotations: WRITE,
    },
    (a, extra) =>
      run(async () => {
        const tp = levelToken("tp", a.takeProfitPct, a.takeProfitPrice);
        const sl = levelToken("sl", a.stopLossPct, a.stopLossPrice);
        return setExit(api, loadKeypair(cfg), a.proposalPk, tp, sl, {
          removeTakeProfit: a.removeTakeProfit || a.removeAll,
          removeStopLoss: a.removeStopLoss || a.removeAll,
          signal: extra.signal,
        });
      }),
  );

  server.registerTool(
    "close_ride",
    {
      title: "Close a ride early",
      description:
        "Asks Ride to sell an open Up ride now (take profit / close early). Only the rider can. Signs a message, " +
        "no transaction; Ride's resolver sells. Newer rides can close at any profit or loss after the first minute; " +
        "older rides only above the vault's profit floor. Follow progress with get_ride.",
      inputSchema: { proposalPk: address },
      annotations: WRITE,
    },
    ({ proposalPk }, extra) => run(() => closeRide(api, loadKeypair(cfg), proposalPk, { signal: extra.signal })),
  );

  server.registerTool(
    "claim_stake",
    {
      title: "Claim stake",
      description:
        "After a newer Up ride finishes, sends one transaction that returns the bond to the wallet: the full bond on " +
        "a win or a cancelled ride; after a loss, the bond minus the loss minus Ride's 10% fee on what is left. " +
        "Returns the amount received and the breakdown. On a full loss it pays nothing but still closes the receipt " +
        "and returns its SOL rent. Does nothing if there is nothing to claim.",
      inputSchema: { proposalPk: address },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ proposalPk }) => run(() => claimStake(conn, loadKeypair(cfg), proposalPk)),
  );

  return server;
}
