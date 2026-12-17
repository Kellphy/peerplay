# Changelog

## 0.1.0 - unreleased

First version.

- Pure `GameDefinition` modules, with options, per-player views, events and an optional turn timer.
- `HostSession` and `GuestSession` over in-memory, PeerJS (direct) and WebSocket relay transports.
- Connection modes `auto`, `peered` and `hosted`; the service's mode wins unless it is `auto`.
- Up to 6 seats per room; seat tokens let guests rejoin; a disconnect never ends a match.
- Host state persists (including remaining timer time) and restores after a restart; `persistNow()` forces a save.
- Rematch needs a vote from every seated player.
- Host errors are isolated and reported through the optional `onError`.
- Guest welcome timeout (10 s) and automatic reconnect with backoff; host reconnects to the signalling server with backoff.
- Subpaths `peerplay/net` (browser only) and `peerplay/testing`.
- A small service (Express, PeerServer, relay) with a Docker setup.
- Documentation, CI and release workflow.
