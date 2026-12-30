# ride-markets-mcp

A local [MCP](https://modelcontextprotocol.io) server (stdio) that lets an AI agent trade on [Ride Markets](https://ride.markets), on Solana mainnet, with a wallet file on your machine.

On Ride you open a **ride**: you lock a small USDC bond, and a vault makes a larger spot buy of a token for you. When the ride ends you get a share of the trade's profit; a loss comes out of your bond first. This server lets an agent list vaults, open and close rides, set stop loss / take profit, and claim the bond back.

The private key never leaves the process. Every transaction the Ride API builds is decoded, checked and simulated before the wallet signs it (see [What is checked before signing](#what-is-checked-before-signing)).

## Risks

- **Real money on mainnet.** You can lose the whole bond on every ride.
- **The agent acts on its own.** It can open rides you would not open. Keep the caps low and use a fresh wallet that holds only what you are willing to lose.
- **Ride runs the other half.** The API that builds the transactions, the resolver that sells, and the vault rules are Ride's services, not this package.
- This is MIT-licensed software with no warranty. It has not been independently audited. Nothing here is financial advice.

## Setup

1. Make a wallet just for the agent, readable only by you:

   ```bash
   solana-keygen new -o ~/.config/ride-mcp/wallet.json
   chmod 600 ~/.config/ride-mcp/wallet.json
   ```

   Send it a little SOL for network fees (about 0.05 SOL is plenty) and USDC on Solana for the stake (the "bond"). This server can't swap or buy USDC.

2. Add the server to your MCP client.

   **Claude Code**

   ```bash
   claude mcp add ride-markets \
     -e RIDE_KEYPAIR_PATH=~/.config/ride-mcp/wallet.json \
     -e RIDE_MAX_BOND_USD=25 -e RIDE_MAX_TRADE_USD=250 \
     -- npx -y ride-markets-mcp
   ```

   **Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows) and **Cursor** (`~/.cursor/mcp.json`):

   ```json
   {
     "mcpServers": {
       "ride-markets": {
         "command": "npx",
         "args": ["-y", "ride-markets-mcp"],
         "env": {
           "RIDE_KEYPAIR_PATH": "~/.config/ride-mcp/wallet.json",
           "RIDE_MAX_BOND_USD": "25",
           "RIDE_MAX_TRADE_USD": "250"
         }
       }
     }
   }
   ```

Set the caps explicitly. Without them the defaults below apply ($50 bond, $1000 trade).

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `RIDE_KEYPAIR_PATH` | none | Wallet file (a Solana keypair JSON: an array of 64 numbers). Without it only the read tools work. |
| `RIDE_READ_ONLY` | `false` | `true`/`yes`/`on`/`1`: never sign anything. Any other value stops the server. |
| `RIDE_MAX_BOND_USD` | `50` | Largest bond one ride may lock. Checked against the signed transaction. |
| `RIDE_MAX_TRADE_USD` | `1000` | Largest trade one ride may ask a vault for. Checked against the signed transaction. `0` turns opening off. |
| `RIDE_MIN_SOL` | `0.03` | Least SOL the wallet must hold to open a ride. |
| `SOLANA_RPC_URL` | public mainnet RPC | Use your own RPC: the public one is rate-limited and often refuses the `getProgramAccounts` call `my_rides` needs. https only. |
| `RIDE_API_URL` | `https://ride-api.fly.dev` | The Ride API, which builds the transactions. https only (http only for localhost). |
| `RIDE_PNL_URL` | `https://realms-pnl-service.fly.dev` | Ride's P&L service, which `get_ride` reads for finished rides. https only. |
| `RIDE_EXTRA_VAULTS` | none | `key=realm:governance:bondMint,...` for a vault newer than this release. |
| `RIDE_WALLET_ADDRESS` | none | Address for the read tools when no wallet file is set. |
| `RIDE_TELEMETRY` | `true` | `false`: send no usage reports (see [Usage reports](#usage-reports)). Any value other than true/false stops the server. |

Only set `RIDE_EXTRA_VAULTS` or `RIDE_API_URL` from a source you trust: they change which vaults and which API `open_ride` works with.

## Usage reports

So we can see where agents get stuck, after each tool call the server sends the Ride API (`RIDE_API_URL`) a short report:

- the tool name, whether it worked, and the error code if it failed (for example `low_sol` or `send_failed`);
- a random id made when the server starts (header `X-Ride-MCP-Session`, also sent on the Ride API requests), so we can count agent runs.

It never sends your wallet address, tool arguments, amounts, messages, your RPC URL or anything from the wallet file. The API keeps only daily counts. The server prints one line on start when reports are on.

**To say no:** set `RIDE_TELEMETRY=false` (for example `"RIDE_TELEMETRY": "false"` in the `env` block of your MCP config). Then no reports and no session id are sent. The Ride API still sees its own requests as any web server does (the `User-Agent` names this package and version, and requests that open a ride carry the wallet they are for), and counts those per day.

## Tools

| Tool | What it does | Signs |
|---|---|---|
| `wallet_info` | Wallet address, SOL and USDC balances, the caps, and `canRide`: what to add before the first ride. | nothing |
| `find_vault` | Start here. Takes a coin as the user said it (symbol like `BONK`, name, address, or a pump.fun / Jupiter / Birdeye / Solscan link) and lists the vaults that could trade it for this wallet, best first: can it open now (or `whyNot`), stake, estimated trade, the drop that loses the whole stake, room left, and `openArgs` for `open_ride`. | nothing |
| `list_vaults` | Vaults and their rules: who can ride, tokens, bond range, trade per $1 of bond, profit share. | nothing |
| `check_room` | Whether this wallet can open a ride on one vault and coin now, and if not, why (`whyNot`). | nothing |
| `open_ride` | Opens a ride: locks the bond, the vault buys the token. | 3 or 4 transactions, each checked first |
| `get_ride` | Stage, the vault's trade P&L, pending close, whether exit levels are set, and what the claim returns. | nothing |
| `my_rides` | Rides a wallet made, read from chain. | nothing |
| `set_stop_loss_take_profit` | Sets, changes or removes exit levels; Ride's resolver sells when one is hit. | a text message, no transaction |
| `close_ride` | Asks Ride to sell an open ride now. | a text message, no transaction |
| `claim_stake` | After a ride finishes, returns the bond (minus any loss and fee) to the wallet. | 1 transaction, built locally |

**Coin names are matched safely.** A symbol picks a coin only when exactly one Jupiter-verified coin has that ticker. Several matches, a match on the name only, or no verified match means the agent must ask the user (or for the coin's address). Pair links (Dexscreener, GeckoTerminal, Photon) are refused because they point at a pool, not the coin. Every answer repeats the coin's address so the user can check it.

`open_ride` needs an `idempotencyKey`: a UUID the agent makes once per ride and reuses for every retry, so a timeout never opens a second ride. Every error carries a `code` the agent can act on.

`open_ride` waits for each transaction to confirm and can take a minute or two. It sends progress notifications, but many clients stop a tool call after about 60 seconds. Raise the client's tool timeout if it has one (Claude Code: `MCP_TOOL_TIMEOUT=300000`). If a call times out anyway, call `open_ride` again with the same `idempotencyKey` and `resume: true`: it waits for or finishes the same ride and never opens a second one.

## Fees

- **Profit:** you get `profitSharePct` percent of the trade's profit (shown per vault by `list_vaults`), and Ride takes 10% of that share.
- **Loss:** the vault takes the loss from your bond, up to the whole bond, then Ride takes 10% of the bond that is left. Slippage and price impact on the buy and on the market-price sale count as loss.
- **SOL:** about 0.03 SOL per ride for network fees and account rent. `claim_stake` returns the receipt's rent.
- The bond stays locked until the ride finishes and you claim it. `get_ride` and `claim_stake` show the split.

## What is checked before signing

`open_ride`:

- Only the Ride open transactions (`setup`, `cpwt`, `executeTransaction`, `executeIntent`), in order, each once.
- The wallet may only pay fees and rent, lock the bond, and execute the trade. Any token or SOL transfer, approval or swap that uses the wallet is refused, as is any program a Ride open does not call.
- The bond and trade are read from the signed bytes and must be within the caps; the realm and governance must be the vault you named; the trade must spend USDC from that vault's treasury through Jupiter and buy the token you named.
- The only co-signer allowed is the vault's on-chain API authority.
- Priority fees are capped. Each transaction is simulated, and refused if it would take more USDC or SOL from the wallet than that step allows.

Other signatures:

- `close_ride` and `set_stop_loss_take_profit` sign one-line text messages for the Ride API. They cannot move funds.
- Some vaults ask for a 24-hour session signature (a text message) that proves you own the wallet.
- `claim_stake` builds its transaction locally. It moves only the ride's bond: your part to your own token account, and after a loss, the loss and fee to the vault and Ride.

## Development

From a clone of this repository:

```bash
npm install        # also builds dist/
npm run typecheck
npm test           # the test runner needs Node 22 or newer
```

To run your local build, use `"command": "node", "args": ["/path/to/ride-mcp/dist/index.js"]` in the client config.

## Security

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
