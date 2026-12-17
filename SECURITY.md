# Security

peerplay's host is authoritative: it validates every move and sends each player only their own view. The service introduces players and relays frames; it has no accounts and no database. Room codes are short and not secret, so treat a room as open to anyone who knows its code until the match starts, and don't put sensitive data in game state meant for other players.

## Report a problem privately

Report issues affecting the latest release through [GitHub private vulnerability reporting](https://github.com/Kellphy/peerplay/security/advisories/new). If that option isn't available, open a [public issue](https://github.com/Kellphy/peerplay/issues/new) asking for a private contact method **without including sensitive details**.

In private, include the peerplay version, runtime (browser or Node), connection mode, observed impact and the smallest sanitized example you can share. Replace private hosts, tokens and room codes with fictional values. Please coordinate disclosure with the maintainer before posting details publicly.
