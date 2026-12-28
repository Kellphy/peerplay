import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { loadStoredHost, restoreHostSession } from '../src/persist.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { GameDefinition, KeyValueStore } from '../src/types.ts';
import type { Channel } from '../src/transport.ts';

const raceGame: GameDefinition<{ done: boolean }> = {
  id: 'race', version: 1, minPlayers: 2, maxPlayers: 3, options: [],
  setup: () => ({ done: false }),
  moves: { end: () => ({ state: { done: true } }) },
  view: (s) => s,
  currentPlayers: () => ['p0'],
  result: (s) => (s.done ? { winners: ['p0'], reason: 'end' } : null),
};

function setup(game: GameDefinition<any> = ticTacToe, store: KeyValueStore = createMemoryStore(), extra: Record<string, unknown> = {}) {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [game], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto', seed: 1, ...extra,
  });
  host.chooseGame(game.id);
  async function open() {
    const ch: Channel = await net.guest().connect('ABC234');
    let closed = false;
    ch.onClose(() => { closed = true; });
    return { ch, isClosed: () => closed };
  }
  async function join(name: string) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { [game.id]: game.version }, name });
    await flush();
    return { ch, got };
  }
  return { net, clock, host, open, join };
}

test('a channel that never says hello is closed after 10 s', async () => {
  const { clock, open, join } = setup();
  const idle = await open();
  clock.advance(9999);
  await flush();
  assert.equal(idle.isClosed(), false);
  const a = await join('Ana');
  clock.advance(1);
  await flush();
  assert.equal(idle.isClosed(), true);
  for (let i = 0; i < 12; i++) {
    a.ch.send({ t: 'ping' });
    clock.advance(5000);
    await flush();
  }
  assert.equal(a.got[0].t, 'welcome');
  a.ch.send({ t: 'ping' });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'pong' });
});

test('at most 16 pre-hello channels: the oldest is closed first', async () => {
  const { open } = setup();
  const chans = [];
  for (let i = 0; i < 17; i++) chans.push(await open());
  await flush();
  assert.equal(chans[0]!.isClosed(), true);
  assert.ok(chans.slice(1).every((c) => !c.isClosed()));
});

test('close() resolves after the final write', async () => {
  let release!: () => void;
  const writes: string[] = [];
  const store: KeyValueStore = {
    get: async () => null,
    set: (_k, v) => new Promise<void>((res) => { release = () => { writes.push(v); res(); }; }),
    remove: async () => {},
  };
  const { host } = setup(ticTacToe, store);
  // The fresh room's own save, then chooseGame's.
  await flush();
  release();
  await flush();
  release();
  await flush();
  let done = false;
  const p = host.close().then(() => { done = true; });
  await flush();
  assert.equal(done, false);
  release();
  await p;
  assert.equal(done, true);
  assert.equal(writes.length, 3);
  await host.close();
});

test('hostSecret is saved and loadStoredHost reads it back; older records still restore', async () => {
  const store = createMemoryStore();
  const { host } = setup(ticTacToe, store, { hostSecret: 'sekrit-123456' });
  await host.close();
  assert.equal((await loadStoredHost(store, 'ABC234'))!.hostSecret, 'sekrit-123456');
  const old = JSON.parse(store.dump()['peerplay:host:ABC234']!);
  delete old.hostSecret;
  await store.set('peerplay:host:ABC234', JSON.stringify(old));
  assert.equal((await loadStoredHost(store, 'ABC234'))!.hostSecret, undefined);
  const net = createMemoryNetwork();
  const restored = await restoreHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock: createFakeClock(), connectionMode: 'auto',
  });
  assert.ok(restored);
  assert.equal(await loadStoredHost(store, 'NOPE22'), null);
});

test('a game.view throw after a move commit reaches onError and the session keeps working', async () => {
  const errors: unknown[] = [];
  const counter: GameDefinition<{ n: number }> = {
    id: 'counter', version: 1, minPlayers: 2, maxPlayers: 2, options: [],
    setup: () => ({ n: 0 }),
    moves: { inc: (s) => ({ state: { n: s.n + 1 } }) },
    view: (s) => {
      if (s.n === 1) throw new Error('view boom');
      return s;
    },
    currentPlayers: () => ['p0'],
    result: (s) => (s.n >= 5 ? { winners: ['p0'], reason: 'end' } : null),
  };
  const { host, join } = setup(counter, createMemoryStore(), { onError: (e: unknown) => errors.push(e) });
  const a = await join('Ana');
  const updates: number[] = [];
  host.on('update', (s) => updates.push(s.turnSeq));
  host.start();
  assert.equal(host.move('inc'), null);
  await flush();
  assert.equal(errors.length >= 1, true);
  assert.equal((errors[0] as Error).message, 'view boom');
  assert.equal(host.matchState()!.turnSeq, 1);
  assert.equal(host.move('inc'), null);
  await flush();
  assert.equal(host.matchState()!.turnSeq, 2);
  assert.deepEqual(updates, [0, 2]);
  assert.equal(a.got.at(-1).snapshot.turnSeq, 2);
});

test('start() after close() reports closed', async () => {
  const { host, join } = setup();
  await join('Ana');
  await host.close();
  assert.deepEqual(host.start(), { ok: false, reason: 'closed' });
});

test('a throw while building welcome/lobby goes to onError, not out of the channel callback', async (t) => {
  const errors: unknown[] = [];
  const consoleErr = t.mock.method(console, 'error', () => {});
  let broken = false;
  const game: GameDefinition<{ done: boolean }> = {
    ...raceGame,
    get options() {
      if (broken) throw new Error('options boom');
      return [];
    },
  };
  const { join, host } = setup(game, createMemoryStore(), { onError: (e: unknown) => errors.push(e) });
  broken = true;
  await join('Ana');
  assert.ok(errors.length >= 1);
  assert.equal((errors[0] as Error).message, 'options boom');
  assert.equal(consoleErr.mock.callCount(), 0);
  broken = false;
  assert.equal(host.lobby().seats.length, 2);
});
