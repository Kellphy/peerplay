# Changelog

## 0.2.0 - 2026-12-28

Rooms.

**Breaking:** protocol 2 and host record v2. Apps must update host and guests together; older apps get `refused` `version_mismatch`, and saved v1 host records are ignored. `HostConfig.game`/`options`, `GuestConfig.game`, `rematch()` and the `match_started` refusal are removed.

- A room is not bound to one game. `HostConfig.games` is a registry; the host picks the current game with `chooseGame(gameId, options?)`, checks it with `canStart(gameId?)` (same answer as `start`), sees guests without it through `lacking(gameId)`, and starts with `start()`.
- `LobbyInfo` carries `gameId`, `gameVersion`, `options`, `status` (`none`, `running`, `result`) and `matchPlayers`.
- Host-only `playAgain()` replaces rematch votes; it checks the game's own options and player range again.
- `backToRoom()` returns from a result to the room, or ends a running match early (silent: guests see `status` go from `running` to `none`). It stops a running turn timer.
- `chooseGame` and `setOptions` after a result clear the finished match.
- Guests drop their snapshot when the room has no match.
- Guests who join during a match get a waiting seat: they see the lobby, their moves get `not_seated`, and their seat is removed at once if they leave.
- The room cap is 6 seats at all times; a game's `minPlayers..maxPlayers` is checked only at `start` / `playAgain`.
- A full room evicts an offline seat that is not in the running match instead of refusing the join; a member of a running match is never evicted.
- Games may define `onResign`: one player can drop out of a 3+ player match, recorded in `MatchState.left` and the snapshot's `left`. Left players cannot move or resign again.
- The turn timer pauses only for offline match players not in `left`.
- Protocol 2: `hello` carries the guest's `games` (`{ id: version }`).
- Host record v2, keyed by room. Only running matches are saved. Restore keeps the room, drops waiting seats, and clears the current game when it is no longer in `games` or has another version.
- Relay hosts register the fixed id `ROOM_ID` (`"room"`).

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
