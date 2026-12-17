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
    game, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto', seed: 1, ...extra,
  });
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
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: game.id, gameVersion: game.version, name });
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
  clock.advance(60_000);
  await flush();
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

async function finishRace(host: ReturnType<typeof createHostSession>) {
  assert.deepEqual(host.start(), { ok: true });
  assert.equal(host.move('end'), null);
  assert.ok(host.snapshot()!.result);
}

test('rematch starts when every connected seat voted (3 players, one offline)', async () => {
  const { net, host, join } = setup(raceGame);
  const a = await join('A');
  const b = await join('B');
  await finishRace(host);
  net.drop(b.ch.peerId);
  await flush();
  a.ch.send({ t: 'rematch' });
  await flush();
  assert.ok(host.snapshot()!.result);
  host.rematch();
  await flush();
  assert.equal(host.snapshot()!.result, null);
  assert.equal(a.got.at(-1).snapshot.result, null);
});

test('a voter set that becomes complete when a seat drops starts the rematch', async () => {
  const { net, host, join } = setup(raceGame);
  const a = await join('A');
  const b = await join('B');
  await finishRace(host);
  a.ch.send({ t: 'rematch' });
  host.rematch();
  await flush();
  assert.deepEqual([...host.snapshot()!.rematchVotes].sort(), ['p0', 'p1']);
  net.drop(b.ch.peerId);
  await flush();
  assert.equal(host.snapshot()!.result, null);
  assert.deepEqual(host.snapshot()!.rematchVotes, []);
});

test('2-player rematch with the guest offline does not start', async () => {
  const { net, host, join } = setup(raceGame);
  const a = await join('A');
  await finishRace(host);
  net.drop(a.ch.peerId);
  await flush();
  host.rematch();
  await flush();
  assert.ok(host.snapshot()!.result);
  assert.deepEqual(host.snapshot()!.rematchVotes, ['p0']);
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
  let done = false;
  const p = host.close().then(() => { done = true; });
  await flush();
  assert.equal(done, false);
  release();
  await p;
  assert.equal(done, true);
  assert.equal(writes.length, 1);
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
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock: createFakeClock(), connectionMode: 'auto',
  });
  assert.ok(restored);
  assert.equal(await loadStoredHost(store, 'NOPE22'), null);
});
