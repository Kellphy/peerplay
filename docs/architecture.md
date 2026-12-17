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

The host is always `p0`; guests get `p1`, `p2`, … in join order, at most 6 seats in total. Each seat has a secret token. A guest stores it and sends it on reconnect to reclaim the seat. A stranger without a token is refused once the match starts (`match_started`); a full room refuses with `room_full`. Guests cannot cheat: the host validates every move and sends each player only `view(state, viewer)`.

Messages are validated on arrival. Garbage, wrong types and guest messages over 64 KiB are dropped, and the host keeps running. Exceptions in game code, listeners or transports are isolated and reported through the optional `onError`.

## Moves and `turnSeq`

Each snapshot carries a `turnSeq`; a guest's move carries the one it saw. A re-sent move after a reconnect or a double tap is rejected as `stale`, so it applies once.

## Connections

| Mode | Behaviour |
| --- | --- |
| `auto` | Try a direct link; after 10 s fall back to the relay. |
| `peered` | Direct links only. |
| `hosted` | Relay only. |

The service has its own mode (`CONNECTION_MODE`). It wins unless it is `auto`, in which case the host's choice applies. Guests ask the service which mode a room uses before connecting.

Direct links use public STUN only (`stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478`). There is no TURN, and PeerJS's default config (which includes a public TURN) is not used.

Room codes have 6 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`. If two hosts pick the same code, the second one gets a fresh code.

### Staying connected

- A guest waits up to 10 s for the host's welcome, then gives up on that attempt.
- After the first welcome, a dropped guest reconnects automatically with backoff (1 s, 2 s, 5 s, then every 10 s) and reclaims its seat with its token.
- The host's PeerJS connection to the signalling server reconnects with backoff too, so rooms survive short network glitches.

## Disconnects, timer, persistence

A disconnect never ends a match and never awards a win. While any seated player is disconnected the turn timer pauses; it resumes with the same remaining time. Before a match starts, a guest who leaves simply gives up the seat.

The host saves its state through a `KeyValueStore` after each change, on a 2 s interval while a timer runs, and on `persistNow()`. `restoreHostSession` brings back the match, seats, tokens and the timer's **remaining** time.

## Rematch

After a result, every seated player must vote (`rematch()`); a new match starts when all have. Votes are listed in `rematchVotes` in snapshots and reset when the match changes.

## Relay

The service relays frames between a room's host and guests. Frames over 64 KiB are not relayed. It never interprets game messages.
