# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.3]

### Added

- Usage reports: after each tool call, the tool name and ok or the error code
  go to the Ride API (`POST /api/mcp/report`), plus a random per-run id header.
  No wallet, arguments or amounts. One line on start says reports are on;
  `RIDE_TELEMETRY=false` turns them off. See README "Usage reports".

### Changed

- npm `homepage` points to the docs page on ride.markets.

## [0.1.2]

### Added

- `find_vault`: give a coin the way the user said it (symbol, name, address or
  link) and get the vaults that could trade it for this wallet, best first, with
  `canOpenNow` / `whyNot`, stake, estimated trade, the drop that loses the whole
  stake, room left and ready `openArgs`. Symbols resolve only to a single
  Jupiter-verified ticker match (needs Ride API `/api/token-lookup`).
- `check_room`: `whyNot`, `stakeUsd`, `tradeUsd`, `stakeGoneAtDropPct`, `tokenVerified`.
- `wallet_info`: `canRide` (what to add before the first ride).

### Changed

- `check_room.canOpenNow` is stricter: it now also needs a signing wallet with
  enough USDC and SOL, a verified coin (or the vault's exception), room for the
  estimated trade, and this server's caps. The room-only fields are unchanged.
- Trade estimates use the size Ride actually gives wallets without a vault's NFT.
- `my_rides` explains when the RPC refuses the scan (`rpc_no_gpa`).
- Server instructions rewritten as a step-by-step checklist for agents.

## [0.1.1]

### Added

- `mcpName` and `server.json` for the official MCP Registry.

## [0.1.0]

First public release.

- Tools: `wallet_info`, `list_vaults`, `check_room`, `open_ride`, `get_ride`,
  `my_rides`, `set_stop_loss_take_profit`, `close_ride`, `claim_stake`.
- Signing guard for `open_ride`: every transaction from the Ride API is decoded,
  checked against the vault, token, bond and trade caps the server asked for,
  and simulated before the wallet signs it.
- Pinned on-chain identities (realm, governance, bond mint) of Ride vaults;
  newer vaults via `RIDE_EXTRA_VAULTS`.
- Every error from a tool carries a stable `code`.
