# peerplay

**Turn-based multiplayer games, phone to phone.** The host's device runs the game; a tiny service only introduces players.

[![Version 0.2.0](assets/version.svg)](CHANGELOG.md) [![MIT license](assets/license.svg)](LICENSE)

[Quick start](#quick-start) · [Connection modes](#connection-modes) · [Guides](#guides)

A game is a pure TypeScript module. One phone hosts: it owns the authoritative match state, validates every move and sends each player only their own view. Other phones join with a six-character room code. The service never sees game logic and keeps no database.

- A room is not bound to one game. The host picks a game and options, starts, plays again or goes back to the room, all under one room code.
- Up to 6 seats per room (a game may need fewer to start). The host is always `p0`; guests get `p1`, `p2`, … in join order.
- A disconnect never ends a match and never awards a win. The turn timer pauses while a match player is away (unless they resigned and left), and match players can rejoin their seat.
- If the host app is closed mid-match, the room, the running match, seats and remaining timer time come back when it is reopened.
- No test framework or build step: Node 24 runs the TypeScript directly.

## Quick start

### 1. Define a game

A game is a plain object: `setup`, `moves`, `view`, `currentPlayers`, `result`. [Tic-tac-toe](examples/tic-tac-toe.ts) is the complete example, walked through in [Writing a game](docs/writing-a-game.md).

### 2. Host and join

`peerplay/testing` provides an in-memory network, a fake clock and a memory store, so a whole match runs in one process:

```ts
import { createHostSession, createGuestSession } from 'peerplay';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from 'peerplay/testing';
import { ticTacToe } from './examples/tic-tac-toe.ts'; // from a clone of the repo

const net = createMemoryNetwork();
const clock = createFakeClock();

const host = createHostSession({
  games: [ticTacToe],             // every game this room can play
  roomCode: 'ABC234',
  hostName: 'Ann',
  transport: net.host('ABC234'),
  store: createMemoryStore(),
  clock,
  connectionMode: 'auto',
});

const guest = createGuestSession({
  connector: net.guest(),
  roomCode: 'ABC234',
  name: 'Bo',
  games: { [ticTacToe.id]: ticTacToe.version }, // the games this guest has
  store: createMemoryStore(),
  clock,
});

await guest.connect();          // { ok: true, seat: 'p1' }
host.chooseGame('tic-tac-toe'); // { ok: true }
host.start();                   // { ok: true }, or { ok: false, reason } (see host.canStart())
host.move('place', { cell: 4 }); // the host plays as p0
await flush();                   // messages travel asynchronously
guest.move('place', { cell: 0 });
```

For real phones, import from `peerplay/net` (browser only; it loads PeerJS):

```ts
import { openHost, createGuestConnector, fetchServerMode } from 'peerplay/net';

const cfg = { baseUrl: 'https://play.example.com' };
const serverMode = await fetchServerMode(cfg);
const { roomCode, transport, hostSecret } = await openHost(cfg, {
  rng: createRng(randomSeed()), // both exported from 'peerplay'
  hostMode: 'auto',
  serverMode,
});
// pass `transport` to createHostSession (with `hostSecret`); guests use createGuestConnector(cfg, clock)
```

```ts
openHost(cfg: { baseUrl: string }, opts: { rng, hostMode, serverMode, roomCode?, hostSecret?, onError?, onStatus? })
  : Promise<{ roomCode, transport, effectiveMode, hostSecret }>
createGuestConnector(cfg: { baseUrl: string }, clock: Clock, opts?: { directTimeoutMs?: number; onDirectFailed?: (cause: string) => void }): GuestConnector
fetchServerMode(cfg: { baseUrl: string }): Promise<ConnectionMode>
```

`directTimeoutMs` (default 6000, `DEFAULT_DIRECT_TIMEOUT_MS`) is how long an `auto` guest waits for the direct link before it also starts the relay; the first one to open wins. A failed direct attempt falls back at once (no retry). `onDirectFailed(cause)` is called with why it failed, for logging: a PeerJS error type such as `peer-unavailable` or `network`, `conn-error`, `conn-close`, or `timeout` (the direct dial's own 10 s deadline). With the bundled PeerServer, a dial to a host id that is not registered yet is queued and only fails with `peer-unavailable` after about 5 s. The hook can also fire after the relay has already been chosen (the direct dial kept running and failed later); it reports the direct path only.

```ts
createGuestConnector(cfg, clock, { directTimeoutMs: 6000, onDirectFailed: (cause) => console.info('direct failed:', cause) });
```

Each connected guest seat in `LobbyInfo.seats` (the whole room) and `PlayerSnapshot.seats` (the match's players only) carries `transport?: 'direct' | 'relay'`: the link that guest is attached through right now (updated when it reconnects over the other one). It is unset for the host seat, offline seats and in-memory links.

Before a guest joins, check the host's version through the room lookup: `fetchRoomInfo(cfg, code)` returns the host's `gameId`, which current hosts set to `ROOM_ID` (`'room'`). A pre-rooms host has another value and silently ignores new guests, so show an "update the app" message instead of connecting.

A guest's `ended` event is terminal: `'closed'` (the host closed the room) or `'expired'` (the room no longer exists on the service while the guest was reconnecting). Other drops reconnect on their own; `seat()` tells the app its seat after each reconnect, and the `seat` event fires when that id changes.

#### Resuming after the host app restarts

The engine does not list saved rooms: your app remembers the room codes it hosted (for example the last one).

```ts
const saved = await loadStoredHost(store, savedCode);            // from 'peerplay'
const { transport } = await openHost(cfg, {
  rng, hostMode: 'auto', serverMode, roomCode: savedCode, hostSecret: saved?.hostSecret,
});
const host = await restoreHostSession({ games, roomCode: savedCode, hostName, transport, store, clock, connectionMode });
// null: nothing valid was saved; close `transport` and start a new room instead.
```

With `roomCode`, `openHost` never picks another code: `room_taken` (someone else holds it) and `bad_code` are errors. Guests keep retrying the old code while it is reserved; those whose seats were restored reclaim them with their tokens. The service keeps a room reserved for its host for 3 minutes (`HOST_GRACE_MS`); after that the code is free again (retrying guests end with `'expired'`) and the saved secret still re-opens it unless someone else took it.

The [architecture guide](docs/architecture.md) explains how the pieces fit.

### 3. Run the service

```sh
mkdir -p web
docker compose up -d --build
curl http://127.0.0.1:8080/healthz   # prints: ok
```

The service serves the PeerJS signalling endpoint, the relay and an optional static web build from `./web`. Set `CONNECTION_MODE` in `docker-compose.yml`. For a self-hosting walkthrough (for example on a Raspberry Pi behind a tunnel), see [Self-hosting setup](docs/pi-setup.md).

## Connection modes

| Mode | Behaviour | Name in the UI |
| --- | --- | --- |
| `auto` | Try a direct phone-to-phone link first; fall back to the relay after 6 s (`directTimeoutMs`), or at once if the direct attempt fails. | Auto |
| `peered` | Direct phone-to-phone links only (WebRTC). The relay is not used. | Peered |
| `hosted` | Always relay through the service. | Hosted |

The service's `CONNECTION_MODE` wins over the host's choice unless it is `auto`; then the host's choice applies. Direct links use public STUN only, no TURN. Some mobile networks block them, so keep `auto` or `hosted` available.

## Guides

[Writing a game](docs/writing-a-game.md) · [How it works](docs/architecture.md) · [Self-hosting setup](docs/pi-setup.md) · [Troubleshooting](docs/troubleshooting.md) · [Roadmap](docs/roadmap.md)

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

[Changelog](CHANGELOG.md) · [MIT license](LICENSE)
