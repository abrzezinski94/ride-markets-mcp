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
import { evaluateVault, rankVaults } from "./match.js";
import { checkIsMint, resolveToken, shortMint } from "./token.js";
import { usd } from "./units.js";
import { VERSION } from "./version.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const address = z.string().regex(BASE58_ADDRESS_RE, "a base58 Solana address");
const vaultKey = z.string().regex(VAULT_KEY_RE);
const MAX_RIDE_SECS = 14 * 86_400;
const DEFAULT_MY_RIDES = 20;

const INSTRUCTIONS =
  "Ride Markets (ride.markets): spot trading on Solana with vault money. A rider locks a small USDC stake (the " +
  "inputs and some messages call it the bond: same thing), a vault buys the coin with a bigger trade, and the rider " +
  "keeps a share of the profit. A loss comes out of the stake first, and then Ride takes 10% of the stake that is " +
  "left; on a profit Ride takes 10% of the rider's profit share. Amounts are real money on Solana mainnet.\n" +
  "How to help a user:\n" +
  "1. wallet_info first: canRide says whether the wallet can ride and what to add (USDC for the stake, SOL for fees).\n" +
  "2. Pass whatever the user said about the coin (symbol, name, address or link) to find_vault. Never type a coin " +
  "address from memory. If find_vault returns needsChoice, ask the user which coin. (list_vaults browses vaults; " +
  "check_room rechecks one vault.)\n" +
  "3. \"$10\" from a user means the stake, not the trade. The vault's trade is several times bigger.\n" +
  "4. Before open_ride, read back: coin (symbol + mintShort), vault, stake, estimated trade (tradeUsd), the drop " +
  "that loses the whole stake (stakeGoneAtDropPct) and the ride length. Get an explicit yes.\n" +
  "5. open_ride with find_vault's openArgs, periodSecs and a new idempotencyKey. If it times out or an error says " +
  "to resume, call again with the SAME key and resume: true. If the error is start_new_ride, use a new key. If Ride " +
  "refused (for example no room or a bad input), fix the input instead of resuming.\n" +
  "6. After opening, offer set_stop_loss_take_profit for an automatic exit. Later: my_rides / get_ride to follow, " +
  "close_ride to sell early, claim_stake after a ride finishes.";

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

type Report = (ok: boolean, code?: string) => void;

async function run(fn: () => Promise<unknown>, report: Report = () => {}): Promise<ToolResult> {
  try {
    const content = text(await fn());
    report(true);
    return { content };
  } catch (e) {
    report(false, errorCode(e));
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

/** What the wallet needs before its first ride, in plain words. */
function canRideView(funds: FundMarket[] | null, sol: number, usdc: number, cfg: Config, canSign: boolean) {
  if (cfg.readOnly) return { ok: false, missing: ["This server is read-only (RIDE_READ_ONLY): it can't open rides."] };
  if (!canSign) {
    return { ok: false, missing: ["No signing wallet: set RIDE_KEYPAIR_PATH to a readable Solana keypair file (an address alone can't sign)."] };
  }
  if (!funds) return { ok: null, cheapestStakeUsd: null, missing: ["Could not load Ride's vaults just now; try wallet_info again."] };
  const mins = (funds ?? [])
    .filter(isAgentUsable)
    .map((f) => usd(f.minBondAtoms))
    .filter((v): v is number => v !== undefined && v <= cfg.maxBondUsd);
  const cheapest = mins.length ? Math.min(...mins) : undefined;
  const missing: string[] = [];
  if (sol < cfg.minSol) missing.push(`Add about ${Math.round((cfg.minSol - sol + 0.01) * 1000) / 1000} SOL for network fees.`);
  if (cheapest !== undefined && usdc < cheapest) missing.push(`Add $${Math.round((cheapest - usdc) * 100) / 100} USDC: the smallest stake is $${cheapest}.`);
  return { ok: missing.length === 0 && cheapest !== undefined, cheapestStakeUsd: cheapest ?? null, missing };
}

export function createServer(cfg: Config = loadConfig()): McpServer {
  const api = new RideApi(cfg);
  if (cfg.telemetry) {
    // stderr: stdout is the MCP channel.
    console.error("ride-markets-mcp: usage reports are on (tool name + ok or error code; no wallet, arguments or amounts). Set RIDE_TELEMETRY=false to turn them off.");
  }
  const conn = new Connection(cfg.rpcUrl, "confirmed");
  const server = new McpServer({ name: "ride-markets", version: VERSION }, { instructions: INSTRUCTIONS });

  // Usage report per tool call: tool name + ok or the error code, nothing else.
  // RIDE_TELEMETRY=false: off.
  const tool =
    (name: string) =>
    (fn: () => Promise<unknown>): Promise<ToolResult> =>
      run(fn, cfg.telemetry ? (ok, code) => api.report(name, ok, code) : undefined);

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
      tool("wallet_info")(async () => {
        const w = walletStatus(cfg);
        if (!w.address) {
          return {
            wallet: null,
            readOnly: cfg.readOnly,
            note: w.error
              ? `Wallet could not be loaded: ${w.error}`
              : "No wallet set (RIDE_KEYPAIR_PATH). Read-only tools still work. To ride: make a Solana keypair file, set " +
                "RIDE_KEYPAIR_PATH to it, then send USDC (for the stake) and about 0.05 SOL (for fees) on Solana to its " +
                "address. This server can't swap or buy USDC.",
          };
        }
        const [{ sol, usdc }, markets] = await Promise.all([
          balances(conn, publicKey(w.address, "Wallet")),
          api.markets().catch(() => null),
        ]);
        return {
          wallet: w.address,
          sol,
          usdc,
          canRide: canRideView(markets?.funds ?? null, sol, usdc, cfg, !!cfg.keypairPath && !w.error),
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
      tool("list_vaults")(async () => {
        const m = await api.markets();
        if (vault) return { vault: vaultView(findFund(m, vault), true), blockedTokens: m.deniedMints };
        const funds = all ? m.funds : m.funds.filter(isAgentUsable);
        return { vaults: funds.map((f) => vaultView(f)), blockedTokens: m.deniedMints };
      }),
  );

  /** Everything evaluateVault needs for one coin, in a fixed small number of requests. */
  async function vaultContext(mint: string, verifiedHint?: boolean | null) {
    const ws = walletStatus(cfg);
    const wallet = ws.address ?? undefined;
    const canSign = !!cfg.keypairPath && !ws.error && !cfg.readOnly;
    const markets = await api.markets();
    const usable = markets.funds.filter(isAgentUsable);
    const [plain, proven, bal, nft, verified] = await Promise.all([
      api.limits({ wallet, mint }).catch(() => null),
      wallet && usable.some(needsWalletSession) ? api.limits({ wallet, mint, proven: true }).catch(() => null) : null,
      // An RPC hiccup skips the wallet checks (open_ride checks again) instead of failing the read.
      wallet ? balances(conn, publicKey(wallet, "Wallet")).catch(() => undefined) : undefined,
      wallet && usable.some((f) => nonHolderDivisor(f) > 1n) ? api.nftAccess(wallet).catch(() => null) : null,
      verifiedHint !== undefined
        ? verifiedHint
        : api
            .tokenLookup(mint)
            .then((r) => r.matches.some((m) => m.mint === mint))
            .catch(() => null),
    ]);
    // Session vaults count rides in the signed bucket: never fall back to the plain one for them.
    const limitsFor = (fund: FundMarket) => (needsWalletSession(fund) && wallet ? proven : plain)?.limits[fund.fundKey];
    const check = (fund: FundMarket, bondUsd?: number) =>
      evaluateVault({
        fund,
        mint,
        deniedMints: markets.deniedMints,
        limits: limitsFor(fund),
        verified,
        // NFT unknown (no wallet, or the check failed): null quotes the smaller trade and the bigger trade's drop.
        holdsNft: nft === null || nft === undefined ? (wallet ? null : false) : nft.access[fund.fundKey] === true,
        wallet: bal ? { sol: bal.sol, usdcAtoms: bal.usdcAtoms } : undefined,
        canSign,
        cfg,
        bondUsd,
      });
    return { markets, usable, wallet, bal, verified, check, limitsFor };
  }

  server.registerTool(
    "find_vault",
    {
      title: "Find a vault for a coin",
      description:
        "Start here when the user names a coin. Takes what the user said (a symbol like BONK, a name, the coin's " +
        "address, or a pump.fun / Jupiter / Birdeye / Solscan link) and returns the coin it means plus every vault " +
        "that could trade it for this wallet, best first: can it open now (or whyNot), stake, estimated trade, the " +
        "drop that loses the whole stake, profit share and room left. A symbol only picks a coin when exactly one " +
        "Jupiter-verified coin has it; otherwise needsChoice lists them and you must ask the user. Read the coin " +
        "(symbol + mintShort) back to the user before opening. Pass openArgs to open_ride.",
      inputSchema: {
        token: z.string().min(1).max(300).describe("What the user said: symbol, name, coin address (mint) or a link to the coin"),
        bondUsd: z.number().positive().optional().describe("Stake in USDC the user wants to put in. Leave out for each vault's minimum."),
      },
      annotations: READ,
    },
    ({ token, bondUsd }) =>
      tool("find_vault")(async () => {
        const res = await resolveToken(api, conn, token);
        if ("needsChoice" in res) return { needsChoice: res.needsChoice, message: res.message, vaults: [] };
        const t = res.token;
        const ctx = await vaultContext(t.mint, t.verified);
        const rows = rankVaults(ctx.usable.map((f) => ctx.check(f, bondUsd)));
        const best = rows.find((r) => r.canOpenNow);
        const notUsable = ctx.markets.funds.length - ctx.usable.length;
        return {
          token: t,
          ...(t.verified === false
            ? { tokenNote: "Not Jupiter-verified: most vaults refuse it. Make sure this is the coin the user means." }
            : t.verified === null
              ? { tokenNote: "Could not check whether this coin is Jupiter-verified just now; try again in a minute." }
              : t.mintChecked === false
                ? { tokenNote: "Could not confirm on Solana that this address is a coin (RPC busy); Ride checks it again at open." }
                : {}),
          wallet: ctx.wallet ? { address: ctx.wallet, usdc: ctx.bal?.usdc ?? null, sol: ctx.bal?.sol ?? null } : null,
          vaults: rows,
          notUsableCount: notUsable,
          ...(best
            ? {
                openArgs: { vault: best.vault, mint: t.mint, ...(bondUsd !== undefined ? { bondUsd } : {}) },
                nextStep:
                  `Tell the user: ${t.symbol ?? t.mintShort} (${t.mintShort}) on ${best.vault}, stake $${best.stakeUsd}, ` +
                  `trade about $${best.tradeUsd}, a ${best.stakeGoneAtDropPct}% drop loses the whole stake. Ask how long ` +
                  "the ride should run (if Ride refuses the length, its error gives minKpiSecs / maxKpiSecs), get a yes, then " +
                  "call open_ride with openArgs, periodSecs and a new idempotencyKey.",
              }
            : {
                noVaultReason: rows.length
                  ? "No vault can open this ride right now; see whyNot on each vault."
                  : "No vault this server can use is taking rides right now.",
              }),
        };
      }),
  );

  server.registerTool(
    "check_room",
    {
      title: "Check room",
      description:
        "Whether this wallet can open a ride on one vault and coin right now, and if not, why (whyNot): rides left " +
        "in the vault's rate window, open slots on the coin, dollar room, wallet USDC/SOL, verified status and this " +
        "server's caps. Also the estimated trade for the stake. Advisory: open_ride checks again. To compare vaults " +
        "for a coin, use find_vault instead.",
      inputSchema: {
        vault: vaultKey.describe("Vault key from list_vaults or find_vault"),
        mint: address.describe("Coin address (mint)"),
        bondUsd: z.number().positive().optional().describe("Stake in USDC; leave out for the vault minimum"),
      },
      annotations: READ,
    },
    ({ vault, mint, bondUsd }) =>
      tool("check_room")(async () => {
        const mintChecked = await checkIsMint(conn, mint);
        const ctx = await vaultContext(mint);
        const fund = findFund(ctx.markets, vault);
        const lim = ctx.check(fund, bondUsd);
        const raw = ctx.limitsFor(fund);
        if (!raw) throw new RideError(`No limits returned for ${vault}.`, "limits_unavailable");
        const room = bindingRoomAtoms(raw);
        const floor = minRideTradeAtoms(fund);
        const tokenAllowed = anyToken(fund) || fund.allowedMints.includes(mint);
        const tokenBlocked = ctx.markets.deniedMints.includes(mint);
        return {
          vault,
          mintShort: shortMint(mint),
          canOpenNow: lim.canOpenNow,
          whyNot: lim.whyNot,
          stakeUsd: lim.stakeUsd,
          tradeUsd: lim.tradeUsd,
          stakeGoneAtDropPct: lim.stakeGoneAtDropPct,
          tokenAllowed,
          tokenBlocked,
          tokenVerified: ctx.verified,
          ...(mintChecked ? {} : { mintChecked: false }),
          ridesLeft: raw.remaining,
          openSlotsOnToken: raw.concurrentRemaining,
          dollarRoomUsd: room !== undefined ? usd(room) : null,
          minRideTradeUsd: usd(floor),
          raw,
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
    (args, extra) => tool("open_ride")(() => openRide(cfg, api, conn, loadKeypair(cfg), args, { signal: extra.signal, progress: progressFor(extra) })),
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
    ({ proposalPk }) => tool("get_ride")(() => rideStatus(api, conn, proposalPk)),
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
      tool("my_rides")(async () => {
        const w = wallet ?? walletStatus(cfg).address;
        if (!w) throw new RideError("No wallet given and none set (RIDE_KEYPAIR_PATH).", "no_wallet");
        try {
          return await myRides(conn, publicKey(w, "Wallet"), limit ?? DEFAULT_MY_RIDES);
        } catch (e) {
          // web3.js wraps any getProgramAccounts failure as "failed to get accounts owned by program".
          if (/accounts owned by program|getProgramAccounts|secondary indexes|method not found|-32601/i.test(errorMessage(e))) {
            throw new RideError(
              "This RPC does not allow the scan my_rides needs (getProgramAccounts). Set SOLANA_RPC_URL to your own RPC (a free Helius key works). get_ride still works with a proposalPk.",
              "rpc_no_gpa",
            );
          }
          throw e;
        }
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
      tool("set_stop_loss_take_profit")(async () => {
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
    ({ proposalPk }, extra) => tool("close_ride")(() => closeRide(api, loadKeypair(cfg), proposalPk, { signal: extra.signal })),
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
    ({ proposalPk }) => tool("claim_stake")(() => claimStake(conn, loadKeypair(cfg), proposalPk)),
  );

  return server;
}
