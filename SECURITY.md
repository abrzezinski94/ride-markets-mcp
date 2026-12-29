# Security

This server signs Solana mainnet transactions with a local wallet. Please report
vulnerabilities privately, not in a public issue.

Use GitHub's private vulnerability reporting ("Report a vulnerability" on the
repository's Security tab). Include the version, what an attacker can do, and the
steps or the transaction that shows it.

In scope: anything that makes `open_ride` sign a transaction the README says it
refuses, anything that moves funds out of the wallet other than the bond, fees
and rent, and any way to make the server use a different wallet file or service
than the one configured.
