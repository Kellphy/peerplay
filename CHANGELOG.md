# Changelog

## 0.1.1 - 2026-12-17

Better direct connections.

- Every direct-connect failure falls back to the relay at once in `auto`; no retry. It is reported through `onDirectFailed(cause)` on `createGuestConnector` / `connectWithFallback`.
- `auto` starts the relay after 6 s without a direct link (was 10 s): a phone-to-phone link over cellular (PeerJS /id fetch, PeerServer WebSocket, STUN, two signalling round trips, ICE/DTLS) takes about 3-6 s. New `DEFAULT_DIRECT_TIMEOUT_MS` and `createGuestConnector(cfg, clock, { directTimeoutMs, onDirectFailed })` options.
- `SeatInfo.transport?: 'direct' | 'relay'` tells the host (and every player's snapshot) which link each connected guest uses. When a guest reconnects during a match, every player gets a fresh update (with no events), so the `connected` and `transport` values in every snapshot are current. Apps should not treat an update with no events as a move.

## 0.1.0 - 2026-12-17

First version.

- Pure `GameDefinition` modules, with options, per-player views, events and an optional turn timer.
- `HostSession` and `GuestSession` over in-memory, PeerJS (direct) and WebSocket relay transports.
- Connection modes `auto`, `peered` and `hosted`; the service's mode wins unless it is `auto`.
- Session heartbeat: guests ping every 5 s and either side treats 15 s of silence as a dead peer on any transport (host marks the seat disconnected and pauses the timer; guest reconnects). Guests accept `heartbeatIntervalMs` and `heartbeatTimeoutMs`; hosts accept `heartbeatTimeoutMs`. The testing helpers gain `silence(id)` on the memory network and `pending()` on the fake clock.
- Faster leave detection: guests send `bye` on `pagehide` and on `close()` after they have joined, and the host frees or offlines the seat at once; `HostSession.close()` likewise sends `bye` to seated guests, which handle it like a channel close; PeerJS channels close when ICE fails or stays disconnected for 3 s.
- Up to 6 seats per room; seat tokens let guests rejoin; a disconnect never ends a match.
- Host state persists (including remaining timer time) and restores after a restart; `persistNow()` forces a save; `close()` resolves after its final write.
- Resume on the same room code: the service issues a host secret per room, `openHost` accepts `roomCode` + `hostSecret`, `loadStoredHost` reads the saved secret.
- The service keeps a room reserved for 3 minutes (`HOST_GRACE_MS`) when its host drops; the relay host transport reconnects with backoff and reports `onStatus`.
- Room takeover protection: re-registering a code needs its secret; PeerJS room ids need a token derived from it.
- `/api/rooms/:code` returns `{ mode, hostOnline }` (`fetchRoomInfo`, typed `RoomInfo`); invalid codes get `bad_code`.
- Rooms record the host's `gameId`; `/api/rooms/:code` returns it.
- Pre-hello channels expire after 10 s, at most 16 at a time.
- Rematch needs a vote from every connected seated player, with at least `minPlayers` connected.
- Host errors are isolated and reported through the optional `onError`.
- Guest welcome timeout (10 s) and automatic reconnect with backoff; host reconnects to the signalling server with backoff.
- Subpaths `peerplay/net` (browser only) and `peerplay/testing`.
- A small service (Express, PeerServer, relay) with a Docker setup.
- Documentation, CI and release workflow.
- `game.view` receives the match result as an optional 4th argument, so games can reveal hidden information when a match ends, including by resign.
- `isPerPlayer(field)` is exported, so apps can tell per-player option fields apart without repeating the rule.
- `visibleWhen` conditions `{ key, someIn }` and `{ key, everyIn }` also look inside per-player values, so a field can show when any (or every) player picked a value; `{ key, in }` is unchanged.
