# Troubleshooting

## Port 8080 is already taken

`docker compose up` fails with `address already in use`. Change only the host side of the port mapping in `docker-compose.yml` (for example `127.0.0.1:18080:8080`) and use that port for health checks and routing. Details in [Self-hosting setup](pi-setup.md#4-if-port-8080-is-already-in-use).

## Guests are stuck on "Connecting"

The direct link may be blocked. Switch the room to **Hosted** (or set the service's `CONNECTION_MODE` to `hosted`): everything then goes through the service. In `auto`, guests fall back to it after 10 s by themselves. Also check that the service is reachable (`/healthz` prints `ok`) and the room code is typed correctly.

## Peered fails on some mobile networks

Direct links need NAT traversal. Carrier-grade or symmetric NAT often defeats STUN-only setups, and peerplay deliberately has no TURN server. Use **Auto** (falls back to the relay) or **Hosted**. Remember that the service's mode wins unless it is `auto`; a service set to `peered` cannot fall back.

## "Version mismatch"

The host and guest run a different game id or version, or a different protocol version. Update both phones to the same build of the game.

## The timer is paused

The turn timer pauses while any seated player is disconnected, and resumes with the same remaining time when everyone is back. A disconnect never ends a match or gives anyone a win.

## A guest cannot rejoin

A returning guest uses a token stored on their device. If the match has started and the token is lost, the seat cannot be claimed (`match_started`). Rooms with all seats taken answer `room_full`.

## The host closed the app

Reopen it: the host restores the match, seats and the remaining timer time from its store. Guests reconnect on their own.
