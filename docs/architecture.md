# How it works

## The pieces

- **Game**: a pure `GameDefinition` ([guide](writing-a-game.md)). No networking, no clocks.
- **Match** (`src/match.ts`): applies moves and timeouts to the state, tracks `turnSeq`, builds per-player views.
- **HostSession** (`src/host.ts`): runs on the host's phone. It owns the single authoritative match, the seats, the timer and persistence.
- **GuestSession** (`src/guest.ts`): runs on every other phone. It sends intents and shows the snapshots it receives.
- **Transports** behind a small `Channel` interface: in-memory (`peerplay/testing`), PeerJS/WebRTC (direct) and a WebSocket relay.
- **Service** (`server/`): Express, PeerServer for signalling and a `ws` relay. It has no game logic and no database.

## Packages

| Import | What |
| --- | --- |
| `peerplay` | Engine, sessions, protocol and relay transport. Safe in Node and tests. |
| `peerplay/net` | `openHost`, `createGuestConnector`, `fetchServerMode`. Browser only: it loads PeerJS. |
| `peerplay/testing` | Memory network, fake clock, memory store, `flush`. |

Only `src/transports/peerjs.ts` imports PeerJS.

## Seats and trust

The host is always `p0`; guests get `p1`, `p2`, … in join order, at most 6 seats in total at all times. Each seat has a secret token. A guest stores it and sends it on reconnect to reclaim the seat. A stranger may join at any time, also during a match (see Rooms). When the room is full, the host evicts the lowest-numbered offline guest that is not a member of a running match; that seat's token stops working. Only when no seat can be evicted is the newcomer refused with `room_full`. Guests cannot cheat: the host validates every move and sends each player only `view(state, viewer)`.

The `hello` is checked in this order: a numeric `protocol` other than `PROTOCOL_VERSION` (2) is refused with `version_mismatch` before any other field is looked at. A current-protocol hello with invalid `games`, `name` or `token` types is dropped like any malformed message. An otherwise valid hello with a blank name gets `bad_hello`. The hello lists the guest's games as `{ [id]: version }`. A new guest is never refused for its games. A returning player of the **running** match (valid token) whose hello lacks that match's game at its version is refused with `game_mismatch`: its seat stays offline, the timer is unaffected, and the host can end the game with `backToRoom()`.

**Old hosts.** A pre-rooms (protocol 1) host silently drops a protocol-2 hello, so a new guest would only time out. Apps detect such a host before connecting through the relay room lookup: `fetchRoomInfo(cfg, code)` returns `gameId`, and a current host always registers `ROOM_ID` (`'room'`). When `gameId !== ROOM_ID`, show "the host must update the app" instead of joining.

Messages are validated on arrival. Garbage, wrong types and guest messages over 64 KiB are dropped, and the host keeps running. Exceptions in game code, listeners or transports are isolated and reported through the optional `onError`.

## Moves, `turnSeq` and match ids

Each snapshot carries a `turnSeq` and the `matchId` of its match; a guest's move carries both. A re-sent move after a reconnect or a double tap is rejected as `stale`, so it applies once. Every new match (`start`, `playAgain`) gets a fresh random `matchId` (128-bit hex from `crypto.getRandomValues`; saved only as part of a running match, so restoring an older record cannot reissue an id), because each match starts again at `turnSeq` 0: a late move or resign from an earlier match is rejected with `wrong_match` before anything else is checked (only `not_started` comes first). `LobbyInfo.matchId` names the current match (`null` with `status: 'none'`).

## Connections

| Mode | Behaviour |
| --- | --- |
| `auto` | Try a direct link; after 6 s (`createGuestConnector(cfg, clock, { directTimeoutMs })`, `DEFAULT_DIRECT_TIMEOUT_MS`) also start the relay; the first link to open wins. The timer lives in `connectWithFallback` (`src/net.ts`). |
| `peered` | Direct links only. |
| `hosted` | Relay only. |

The service has its own mode (`CONNECTION_MODE`). It wins unless it is `auto`, in which case the host's choice applies. Guests ask the service which mode a room uses before connecting.

Direct links use public STUN only (`stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478`). There is no TURN, and PeerJS's default config (which includes a public TURN) is not used.

Room codes have 6 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`. If two hosts pick the same code, the second one gets a fresh code (unless it asked for a specific code with `openHost({ roomCode })`, which fails with `room_taken`). A code that is not valid is answered with `bad_code`.

### Room ownership

The first host to register a code gets a random **host secret** from the service (`openHost` returns it as `hostSecret`; `HostSession` saves it in its record when given `hostSecret`). Only a host that presents the secret can register that code again, so a stranger cannot take over a room and collect the seat tokens guests send on reconnect. The PeerJS id `peerplay-<CODE>` is guarded the same way: the host connects to the signalling server with `token = SHA-256 hex of the secret`, and the service refuses that id with any other token, or when no relay room with that code exists. Guests use random PeerJS ids and are not checked.

### Staying connected

- A guest's direct dial (`src/transports/peer-connect.ts`) makes one attempt with a 10 s deadline. Any PeerJS error, data-connection error or close fails it at once. The rejection's `cause` (a PeerJS error type such as `peer-unavailable`, or `conn-error`, `conn-close`, `timeout`) is passed to `onDirectFailed`, and `auto` then uses the relay. The bundled PeerServer queues offers to an id that is not registered yet, so `peer-unavailable` arrives only after its 5 s expiry.
- The host reports each connected guest's link in `SeatInfo.transport` (`'direct' | 'relay'`, from the kind of the channel the seat is attached to); it changes when the guest reconnects over the other link and is unset while the seat is offline. A reconnect during a match sends a fresh update to every player.
- A guest waits up to 10 s for the host's welcome, then gives up on that attempt.
- After the first welcome, a dropped guest reconnects automatically with backoff (1 s, 2 s, 5 s, then every 10 s) and reclaims its seat with its token if the seat still exists (see Disconnects); otherwise it joins as a new seat. Every welcome sets `GuestSession.seat()`; when the seat id changes the guest emits `seat` (before `connection` and `lobby`), so the app always knows which player it is.
- **Terminal outcomes.** Two things end a welcomed guest for good (no more retries; `connection` goes `disconnected`, then the `ended` event fires with the reason and `ended()` returns it): the host's closing `bye` (`'closed'`), and a relay lookup that answers `no_room` while reconnecting (`'expired'`: the room's reservation ran out or the code was never re-opened). A refusal (`refused` event) is terminal too. Every other drop stays resumable.
- The host's relay socket is its room registration in every mode. If it drops, the service keeps the room **reserved** for 3 minutes (`HOST_GRACE_MS`): `/api/rooms/:code` answers `{ mode, hostOnline: false }`, connected relay guests get `host-away` and are disconnected, and new guest joins get `host_away`. Guests treat that as a normal drop and keep retrying. The host's relay transport reconnects with backoff (0, 1, 2, 5, then every 10 s) using its secret and reports `onStatus('reconnecting' | 'online')`. If the reservation ended and someone else took the code, it calls `onError(Error('room_taken'))` and stops.
- The host's PeerJS connection to the signalling server reconnects with backoff too.
- A guest's first connect to a code the service does not know fails with `no_room` and does not retry (the code was mistyped or the room is gone).
- **Liveness (heartbeat).** A closed tab or lost phone may never fire a transport `close` event, so the engine checks liveness itself on every transport. A welcomed guest sends `ping` every 5 s (`heartbeatIntervalMs`); the host answers `pong`. If the host hears nothing from a seated guest for 15 s (`heartbeatTimeoutMs`) it closes that channel and treats it as a disconnect (see Disconnects: a match player's seat goes offline and may pause the timer; any other seat is removed; lobby update). If a guest hears nothing from the host for 15 s it closes the channel and reconnects as above. Any message counts as a sign of life. `createGuestSession` accepts both `heartbeatIntervalMs` and `heartbeatTimeoutMs`; `createHostSession` accepts only `heartbeatTimeoutMs` (guests set the ping rate). Defaults are 5 s and 15 s.
- **Goodbye.** A welcomed guest sends `bye` when the page fires `pagehide` (only where `window` exists) and on `GuestSession.close()`. The host closes that channel and handles it exactly like a channel close, so the disconnect takes effect at once; a match player can resume its seat with its token as after any disconnect. After a `pagehide` the session itself keeps running, so a page restored from the back/forward cache reconnects on its own. `bye` is best-effort: the heartbeat still catches guests that vanish without one.
- **Host goodbye.** `HostSession.close()` sends `{ t: 'bye', reason: 'closed' }` to every seated guest before closing its channel. The guest ends with `'closed'` (see Terminal outcomes) instead of retrying. A `bye` without a reason is handled like a channel close (resumable). Older guests drop the unknown field and treat it as before.
- **ICE failure (PeerJS).** A direct channel also closes when its `RTCPeerConnection` reports `failed` (or `closed`) in `iceConnectionState` or `connectionState`, or stays `disconnected` for 3 s. In practice browsers report `disconnected` about 5 s after traffic stops, so a lost direct guest is noticed after roughly 8 s. A local `close()` flushes the data channel and destroys the guest's peer 250 ms later, so a final `bye` has a chance to arrive.
- The host closes channels that do not send `hello` within 10 s, and keeps at most 16 of them waiting (the oldest is closed first).

## Disconnects, timer, persistence

A disconnect never ends a match and never awards a win. While a match player who has not left (`left`) is disconnected, the turn timer pauses; it resumes with the same remaining time. Only members of the current match (running or finished) keep their seat when they disconnect: it is marked offline and they reclaim it with their token. Any other guest's seat is removed at once: before the first match, after going back to the room, and a waiting seat during a match. Such a guest joins again as a new seat.

The host saves its state through a `KeyValueStore` when the room is created, after each change, on a 2 s interval while a timer runs, on `persistNow()` and on `close()` (which returns a promise that resolves after that final write). The record is `v: 2`, keyed by room code. A record is ignored when it is not `v: 2`, names another room code, has more than 6 seats, duplicate seat ids, a match player who is not a saved seat, a `left` id that is not a match player, an RNG state outside 0..2^32-1, or malformed players or match id. Only a **running** match is saved; a finished one is not. `restoreHostSession` brings back the room (seats, tokens, current game and options) and a running match with the timer's **remaining** time; a saved finished match never comes back. If the saved match's game is no longer in `games`, or has another version, the room comes back without the match and without a current game. When a running match is restored, saved seats outside it (waiting seats) are discarded.

To resume after the host app restarts, the app needs the same room code and its host secret: it remembers the code itself (the engine has no listing of saved rooms), reads the secret with `loadStoredHost(store, code)`, re-opens the room with `openHost(cfg, { ..., roomCode, hostSecret })` and passes that transport to `restoreHostSession`. Guests keep retrying the same code while the service keeps the room reserved; those whose seats were restored reclaim them with their tokens. Once the reservation has ended and the code is unknown, retrying guests end with `'expired'`. See the README for the code.

## Rooms

A **room** is the code, the seats and the host's registry of games (`HostConfig.games`). A **match** is one game played in it. The room has a nullable current game; `LobbyInfo` shows it as `gameId`/`gameVersion`/`options`, with `status` `'none' | 'running' | 'result'`, `matchId` and `matchPlayers` (empty when `status` is `'none'`). `LobbyInfo.seats` is the whole room roster; `PlayerSnapshot.seats` lists only the match's players (in match order, with their current connection; a player whose room seat was evicted after the match shows offline under the name they played with).

Only the host configures and starts games; guests have no message for it.

- `chooseGame(gameId, options?)` sets the current game (options default to the schema's defaults). `setOptions(values)` changes its options.
- Per-player option values belong to a seat: they are dropped when that seat leaves the room (or is evicted), so a newcomer who gets the same id starts from the field's default. `lobby().options` shows the options checked against the connected seats, i.e. the players a start or replay would seat.
- `canStart(gameId?)` answers exactly what `start()` would: `closed`, `match_running`, `no_game`, `unknown_game`, `invalid_options`, `too_few_players`, `too_many_players` or `missing_game` (a connected guest's hello lacks the game at the host's version; `lacking(gameId)` lists them). The game's `minPlayers..maxPlayers` is checked only here.
- `start()` seats every connected player in the match.
- `playAgain()` starts a new match of the same game after a result, with the options `lobby().options` shows (the finished match's options, minus the values of players who left the room). `canPlayAgain()` answers exactly what it would: the `canStart` reasons plus `no_result`.
- `backToRoom()` ends the match. After a result it goes back to the room; while running it is **End game** and sends no result. Guests see it as a lobby change from `'running'` to `'none'`. A running turn timer stops.
- Back in the room, and when `chooseGame`/`setOptions` run after a result, the finished match is cleared (`status: 'none'`) and offline guests are dropped; `chooseGame`/`setOptions` do this first and then check the values against the remaining seats.

**Notification order.** Guests get each message as soon as the state changes. The host's own `lobby`/`update` listeners run from a queue, after the change that caused them has been fully published: a listener that calls `backToRoom()` or `playAgain()` on the result update still lets the result lobby go out first (to guests and to the other listeners).

A guest drops its snapshot, before the `connection` and `lobby` events of the same message, when a welcome or lobby shows `status: 'none'`, another `matchId`, or a match without this guest's seat.

A guest who joins during a match gets a **waiting** seat: it is not in `matchPlayers`, receives lobby and presence but no updates. It has no snapshot (also after a reconnect that lands in a newer match), so `GuestSession.move()` sends nothing; a move that reaches the host anyway is rejected with `not_seated` (or `wrong_match` when it names another match). A waiting seat that drops is removed at once. It plays from the next `start` or `playAgain`.

## Resign

`resign` is a built-in move. Without `onResign` it ends the match; the others win. A game with `onResign` (useful for 3+ players) decides what happens and may reject it; when it accepts, the resigner is added to `left`, cannot move again, and the game's `result` decides when the match ends. See [Writing a game](writing-a-game.md#resign).

## Relay

The service relays frames between a room's host and guests. Frames over 64 KiB are not relayed. It never interprets game messages.

| Endpoint / frame | Meaning |
| --- | --- |
| `GET /api/rooms/:code` | `200 { mode, hostOnline, gameId? }` while the room exists or is reserved (`gameId` is `'room'` for current hosts); `404` otherwise. |
| host `{ t: 'join', room, role: 'host', mode, secret?, gameId? }` | Registers or re-opens a room; the host sends `gameId: ROOM_ID` (`'room'`). Answered `{ t: 'joined', secret }` or `{ t: 'error', reason: 'room_taken' \| 'bad_code' }`. |
| guest `{ t: 'join', room, role: 'guest', clientId }` | Answered `{ t: 'joined' }` or `error` with `no_room`, `relay_disabled`, `host_away` or `bad_code`. |
| `{ t: 'host-away' }` | Sent to relay guests when the host's socket drops; the guest socket is then closed. |

