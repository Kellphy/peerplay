# Troubleshooting

## Port 8080 is already taken

`docker compose up` fails with `address already in use`. Change only the host side of the port mapping in `docker-compose.yml` (for example `127.0.0.1:18080:8080`) and use that port for health checks and routing. Details in [Self-hosting setup](pi-setup.md#4-if-port-8080-is-already-in-use).

## Guests are stuck on "Connecting"

The direct link may be blocked. Switch the room to **Hosted** (or set the service's `CONNECTION_MODE` to `hosted`): everything then goes through the service. In `auto`, guests fall back to it after 6 s by themselves. Also check that the service is reachable (`/healthz` prints `ok`) and the room code is typed correctly.

## Peered fails on some mobile networks

Direct links need NAT traversal. Carrier-grade or symmetric NAT often defeats STUN-only setups, and peerplay deliberately has no TURN server. Use **Auto** (falls back to the relay) or **Hosted**. Remember that the service's mode wins unless it is `auto`; a service set to `peered` cannot fall back.

## "Version mismatch"

The guest speaks a different protocol version than the host. Update both phones to the same build. A different game id or version does not cause this: the guest still joins, and the host cannot start that game (`missing_game`) until the guest has it.

## The timer is paused

The turn timer pauses while a match player who has not resigned and left is disconnected, and resumes with the same remaining time when they are back. Waiting guests are removed when they disconnect and never pause it. A disconnect never ends a match or gives anyone a win.

**The timer is paused but the other player is still there?** Wait up to 15 s. A peer that vanished without closing its connection (closed tab, lost signal) is detected by the heartbeat after 15 s of silence, and a briefly stalled peer is reconnected automatically; the timer resumes once they are back.

## A guest cannot rejoin

A returning guest uses a token stored on their device. Only members of the current match keep a seat while away; other guests rejoin as a new seat. If the token is lost, the guest also joins as a new seat (during a match it waits for the next one). A full room evicts the lowest-numbered offline guest outside the running match, and that guest's token stops working; only when no seat can be evicted does the room answer `room_full`.

## The host closed the app

Reopen it and resume the saved room: the app re-opens the **same room code** with its saved host secret (`openHost` with `roomCode` and `hostSecret`, see the README) and calls `restoreHostSession`. That brings back the room, the running match, seats and the remaining timer time; guests reconnect on their own; match players reclaim their seats (waiting seats are not restored). Opening a new room instead gives a new code, and guests cannot follow it.

If the host comes back within 3 minutes (`HOST_GRACE_MS` on the service) the code is still reserved for it. After that, the saved secret still re-opens the code unless another host took it in between (`room_taken`).

## Guests get "no_room"

The service does not know that code: it was mistyped, or the host has been gone longer than the reservation and nobody re-opened it. A first connect with `no_room` does not retry. While the host is merely reconnecting the room answers `hostOnline: false` and guests keep retrying.

## The host gets "room_taken" for its own code

Someone else registered the code after the reservation ended. Start a new room.

## Play again is refused

Only the host starts games. `playAgain()` and `start()` answer a reason: `too_few_players` (wait for an offline guest to return), `missing_game` (a guest lacks the game at the host's version; `lacking(gameId)` lists them) and so on. `canStart()` gives the same answer as `start()` in advance. For `playAgain()` it does not check for a result: without one `playAgain()` answers `no_result`.
