# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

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
