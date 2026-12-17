# Writing a game

A game is a pure `GameDefinition<S>` object; `S` is your state type. The engine owns seats, networking, the turn timer, persistence and rematches. This guide walks through [`examples/tic-tac-toe.ts`](../examples/tic-tac-toe.ts).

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

`id` and `version` must match on host and guests; otherwise the host refuses the guest with `version_mismatch`. Bump `version` when state or moves change incompatibly. `maxPlayers` may be at most 6 (`MAX_SEATS`); a full room refuses newcomers with `room_full`.

## 2. Options

```ts
options: [
  { kind: 'number', key: 'timer', label: 'Turn timer', min: 10, max: 60, step: 10, default: null, offLabel: 'Off' },
],
```

Options are a schema the host's lobby fills in. Field kinds are `choice`, `number` and `toggle`; `choice` and `number` can be `perPlayer`, and any field can be hidden with `visibleWhen`. A condition is `{ key, in }` (a plain value is in the list; never true for a per-player field), `{ key, someIn }` (the value, or any player's value, is in the list), `{ key, everyIn }` (the value, or every player's value, is in the list), or `{ all: [...] }` / `{ any: [...] }` of conditions. Hidden fields are not validated. Here `null` (with `offLabel`) means "no timer". The host calls `setOptions` before `start`; values are validated against the schema.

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

The engine, not your game, rejects moves from players who are not in `currentPlayers`, and moves carrying a stale `turnSeq` (a re-sent move after a reconnect is applied once and answered with `stale`). A move that throws is treated as `invalid_move`; the host keeps running and reports the error through the optional `onError` callback.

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

When the timer runs out, `onTimeout` runs like a move made by the current player. The timer pauses while any seated player is disconnected, and its remaining time survives a host restart.

## 7. Running it

Create a `HostSession` with `createHostSession` and guests with `createGuestSession` (see the [README](../README.md#quick-start)). The host:

- `start()` once enough players have joined; `move(name, args)` plays as `p0`; `snapshot()` returns the host's own view.
- Pass `onError` to hear about exceptions thrown by game code, callbacks or the transport; they never crash the session.
- Call `persistNow()` to flush the saved state (for example when the app goes to the background). The host also saves after changes and every 2 s while a timer runs. After a restart, `restoreHostSession(config)` (from `peerplay`, same config as `createHostSession` minus `options` and `seed`) rebuilds the session from the store, or resolves to `null` if nothing valid is saved.
- Rematch: after a result, `rematch()` (host) or a guest's `rematch()` casts a vote. The new match starts only when **every connected seated player** has voted and at least `minPlayers` seats are connected; the votes appear as `rematchVotes` in snapshots.

## 8. Testing without phones

`peerplay/testing` gives you `createMemoryNetwork`, `createFakeClock`, `createMemoryStore` and `flush`. Drive a match in one process, advance the fake clock to test timers. The suite in `tests/` does exactly that.
