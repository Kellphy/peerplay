# Changelog

## 0.2.0 - 2026-12-28

Rooms.

**Breaking:** protocol 2 and host record v2. Apps must update host and guests together; a pre-rooms guest gets `refused` `version_mismatch`, and saved v1 host records are ignored. A pre-rooms **host** silently drops a protocol-2 hello: detect it before joining with the relay room lookup (`fetchRoomInfo(cfg, code)`; `gameId !== ROOM_ID` means an old host) and show an update message.

Removed: `HostConfig.game`/`options`, `GuestConfig.game`, `rematch()`, the `match_started` refusal, `LobbyInfo.started`, `PlayerSnapshot.rematchVotes`, and the `gameId` option of `openHost` (`OpenHostOptions`) and `createRelayHost` (`RelayHostOptions`), which now always register `ROOM_ID`.

- A room is not bound to one game. `HostConfig.games` is a registry; the host picks the current game with `chooseGame(gameId, options?)`, checks it with `canStart(gameId?)` (same answer as `start`), sees guests without it through `lacking(gameId)`, and starts with `start()`.
- `LobbyInfo` carries `gameId`, `gameVersion`, `options`, `status` (`none`, `running`, `result`), `matchId` and `matchPlayers`. `LobbyInfo.seats` is the room roster; `PlayerSnapshot.seats` lists only the match's players (a player whose seat was later evicted keeps their name, shown offline).
- Every match has a fresh random `matchId` (128-bit hex, independent of saved state, so restoring an older record cannot reissue one) (`MatchState.matchId`, `PlayerSnapshot.matchId`, `LobbyInfo.matchId`; kept across a restore). Guest `move` messages carry it, and the host rejects a move or resign for another match with `wrong_match`, so a late move cannot reach the next match.
- Host-only `playAgain()` replaces rematch votes; it checks the game's own options and player range again. `canPlayAgain()` answers exactly what `playAgain()` would, with the options the lobby shows.
- Per-player option values leave with their seat, so a newcomer who gets a reused seat id starts from the default. `lobby().options` is checked against the connected seats.
- `backToRoom()` returns from a result to the room, or ends a running match early (silent: guests see `status` go from `running` to `none`). It stops a running turn timer.
- `chooseGame` and `setOptions` after a result clear the finished match first (its offline seats go), then check the values against the remaining seats.
- Host `lobby`/`update` listeners run after the change that caused them is fully published, so a listener may call `backToRoom()` or `playAgain()` on a result without hiding it from anyone.
- Guests drop their snapshot (before the `connection`/`lobby` events) when the room has no match, another match, or a match without them. `GuestSession.seat()` gives the current seat id after every welcome; the `seat` event fires only when a welcome brings a different id (the first welcome, or a reconnect that lands on a new seat).
- `HostSession.close()` sends a terminal `{ t: 'bye', reason: 'closed' }`. Guests stop retrying and emit `ended` with `'closed'` (`GuestSession.ended()`); a relay `no_room` while reconnecting after a welcome ends them with `'expired'`. Other drops stay resumable.
- New refusal `game_mismatch`: a returning player of the running match whose hello lacks that match's game at its version. Their seat stays offline; the host can end the game.
- Guests who join during a match get a waiting seat: they see the lobby, their moves get `not_seated`, and their seat is removed at once if they leave.
- The room cap is 6 seats at all times; a game's `minPlayers..maxPlayers` is checked only at `start` / `playAgain`.
- A full room evicts the lowest-numbered offline seat that is not in the running match instead of refusing the join; a member of a running match is never evicted.
- Games may define `onResign`: one player can drop out of a 3+ player match, recorded in `MatchState.left` and the snapshot's `left`. Left players cannot move or resign again.
- The turn timer pauses only for offline match players not in `left`.
- Protocol 2: `hello` carries the guest's `games` (`{ id: version }`). Host messages are validated field by field (lobby, snapshot and seat fields included).
- Host record v2, keyed by room, saved as soon as the room is created. Only running matches are saved, so a finished match never comes back. Restore keeps the room (seats, tokens, current game and options), drops waiting seats when a running match is restored, and clears the current game when the saved match's game is no longer in `games` or has another version. The reader ignores records for another room code or with duplicate seats, match players who are not seats, an invalid RNG state, or a running match without a string `matchId`.
- Relay hosts register the fixed id `ROOM_ID` (`"room"`), exported from `peerplay`.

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
