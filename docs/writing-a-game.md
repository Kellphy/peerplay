# Writing a game

A game is a pure `GameDefinition<S>` object; `S` is your state type. The engine owns seats, networking, the turn timer, persistence and the room around the match. This guide walks through [`examples/tic-tac-toe.ts`](../examples/tic-tac-toe.ts).

## Rules for game code

- Keep the state JSON-serializable: the host saves it and restores it after a restart.
- Be deterministic. Use `ctx.rng` (seeded), never `Math.random()`, and `ctx.now` instead of `Date.now()`.
- Never mutate the incoming state; return a new one.
- Use erasable TypeScript syntax only (no `enum`, `namespace` or constructor parameter properties), so Node 24 can run `.ts` directly.

## 1. Identity and size

```ts
id: 'tic-tac-toe',
version: 1,
minPlayers: 2,
maxPlayers: 2,
```

`id` and `version` are checked per game when the host starts it, not when a guest joins: each guest's hello lists the games it has, and `start` is refused with `missing_game` while a connected guest lacks this `id` at the host's `version`. Bump `version` when state or moves change incompatibly. `maxPlayers` may be at most 6 (`MAX_SEATS`); `minPlayers..maxPlayers` is checked only at `start` and `playAgain` (`too_few_players`, `too_many_players`).

## 2. Options

```ts
options: [
  { kind: 'number', key: 'timer', label: 'Turn timer', min: 10, max: 60, step: 10, default: null, offLabel: 'Off' },
],
```

Options are a schema the host's lobby fills in. Field kinds are `choice`, `number` and `toggle`; `choice` and `number` can be `perPlayer`, and any field can be hidden with `visibleWhen`. A condition is `{ key, in }` (a plain value is in the list; never true for a per-player field), `{ key, someIn }` (the value, or any player's value, is in the list), `{ key, everyIn }` (the value, or every player's value, is in the list), or `{ all: [...] }` / `{ any: [...] }` of conditions. Hidden fields are not validated. Here `null` (with `offLabel`) means "no timer". The host calls `chooseGame(id, options?)` or `setOptions` before `start`; values are validated against the schema.

## 3. Setup

```ts
setup: ({ players }) => ({ board: Array(9).fill(null), turn: players[0]!.id }),
```

`setup` receives the options, the seated players and a seeded `rng` and returns the first state.

## 4. Moves

```ts
moves: {
  place(state, args, ctx) {
    // validate args, then:
    return { state: { board, turn: other(ctx.players, ctx.player) } };
    // or: return { rejected: { code: 'cell_taken' } };
  },
},
```

Each move receives the state, untrusted `args` from a phone, and a context (`player`, `players`, `options`, `rng`, `now`). Validate everything: return `{ rejected: { code } }` for illegal input. A move may also return `events` (`{ type, data?, to? }`); `to` limits an event to some players.

The engine, not your game, rejects moves from players who are not in `currentPlayers`, moves carrying a stale `turnSeq` (a re-sent move after a reconnect is applied once and answered with `stale`), and moves naming another match (`wrong_match`: a late move from an earlier match never reaches the next one, which starts at `turnSeq` 0 again). A move that throws is treated as `invalid_move`; the host keeps running and reports the error through the optional `onError` callback.

## 5. Views, turns and results

```ts
view: (state) => state,
currentPlayers: (state) => [state.turn],
result(state) { /* { winners, reason } or null */ },
```

`view(state, viewer, players, result?)` returns what that player may see; hide secrets here, because the host sends each player only their own view. The optional 4th argument `result` is the match result: it is `null` while the game goes on and non-null once the match is over, including after the engine's built-in resign. Use it to reveal hidden information at the end.

`currentPlayers` lists who may move now. `result` returns `{ winners, reason }` (an empty `winners` is a draw) or `null` while the game goes on.

## 6. Turn timer

```ts
turnTimeoutMs: (_state, options) => (typeof options.timer === 'number' ? options.timer * 1000 : null),
onTimeout: (state, ctx) => ({ state: /* pass the turn */ }),
```

When the timer runs out, `onTimeout` runs like a move made by the current player. The timer pauses while a match player who has not left is disconnected, and its remaining time survives a host restart.

## Resign

`resign` is a built-in move every player may send. By default it ends the match at once: the other players win with reason `'resign'`.

A game for 3+ players can let one player drop out instead with `onResign(state, ctx)`. It runs like a move by `ctx.player` (the resigner) and returns a `MoveOutcome`; it may return `rejected`. When it accepts, the engine adds the resigner to `left` (in `MatchState` and snapshots); a left player cannot move or resign again (`left`). Your `currentPlayers` must skip left players, and your `result` decides when the match ends (for example when one player remains).

## 7. Running it

Create a `HostSession` with `createHostSession({ games: [...], ... })` and guests with `createGuestSession({ games: { [id]: version }, ... })` (see the [README](../README.md#quick-start)). The host:

- `chooseGame(id, options?)` picks the game; `canStart()` tells why `start()` would fail; `start()` begins the match; `move(name, args)` plays as `p0`; `snapshot()` returns the host's own view.
- `playAgain()` after a result starts a new match of the same game; `canPlayAgain()` tells why it would fail. `backToRoom()` returns to the room after a result, or ends a running match early (no result is sent). Host `lobby`/`update` listeners may call these directly: the engine publishes the result to everyone first.
- Per-player option values (`perPlayer` fields) belong to a seat and are dropped when it leaves the room; a newcomer starts from the field's default.
- Pass `onError` to hear about exceptions thrown by game code, callbacks or the transport; they never crash the session.
- The room is saved as soon as it is created. Call `persistNow()` to flush the saved state (for example when the app goes to the background). The host also saves after changes and every 2 s while a timer runs. After a restart, `restoreHostSession(config)` (from `peerplay`, same config as `createHostSession` minus `seed`) rebuilds the room from the store, or resolves to `null` if nothing valid is saved. A running match comes back only if its game and version are still in `games`; a finished match is never saved.

Guests: `seat()` is the current seat id (the `seat` event fires when a reconnect gets a different one), `snapshot()` is `null` whenever the guest is not a player of the current match, and the `ended` event (`'closed'` when the host closed the room, `'expired'` when the room no longer exists) means the session is over: go back to the start screen. A returning player whose app no longer has the running game at its version is refused with `game_mismatch`.

## 8. Testing without phones

`peerplay/testing` gives you `createMemoryNetwork`, `createFakeClock`, `createMemoryStore` and `flush`. Drive a match in one process, advance the fake clock to test timers. The suite in `tests/` does exactly that.
