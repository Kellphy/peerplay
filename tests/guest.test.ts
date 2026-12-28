import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel, GuestConnector } from '../src/transport.ts';

function setup() {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe');
  const store = createMemoryStore();
  const mk = (roomCode = 'ABC234', connector: GuestConnector = net.guest()) => createGuestSession({
    connector, roomCode, name: 'Ana', games: { 'tic-tac-toe': 1 }, store, clock,
    // scripted hosts stay silent for long stretches; heartbeat is covered in heartbeat.test.ts
    heartbeatTimeoutMs: 1e9, heartbeatIntervalMs: 1e9,
  });
  return { net, clock, host, store, mk };
}

async function fillRoom(net: ReturnType<typeof createMemoryNetwork>, n: number) {
  for (let i = 0; i < n; i++) {
    const ch = await net.guest().connect('ABC234');
    ch.send({ t: 'hello', protocol: 2, games: {}, name: 'F' + i });
  }
  await flush();
}

test('hello carries the configured games; there is no rematch', async () => {
  const s = scripted();
  const a = fakeChannel();
  s.queue.push(Promise.resolve(a.channel));
  const g = createGuestSession({
    connector: s.connector, roomCode: 'ABC234', name: 'Ana', games: { dice: 1, fish: 3 },
    store: createMemoryStore(), clock: createFakeClock(),
  });
  void g.connect();
  await flush();
  assert.deepEqual(a.sent[0], { t: 'hello', protocol: 2, games: { dice: 1, fish: 3 }, name: 'Ana' });
  assert.equal('rematch' in g, false);
  g.close();
});

test('connect resolves seat, stores token, reports peered', async () => {
  const { host, store, mk } = setup();
  const g = mk();
  const seen: string[] = [];
  g.on('connection', (s) => seen.push(s));
  assert.equal(g.connection(), 'connecting');
  const r = await g.connect();
  assert.deepEqual(r, { ok: true, seat: 'p1' });
  assert.equal(g.connection(), 'peered');
  assert.deepEqual(seen, ['peered']);
  assert.ok(store.dump()['peerplay:guest:ABC234']);
  assert.equal(g.lobby()!.seats.length, 2);
  assert.equal(host.lobby().seats.length, 2);
});

test('move reaches host with the latest turnSeq', async () => {
  const { host, mk } = setup();
  const g = mk();
  await g.connect();
  g.move('place', { cell: 0 });
  assert.equal(g.snapshot(), null);
  host.start();
  await flush();
  host.move('place', { cell: 4 });
  await flush();
  assert.equal(g.snapshot()!.turnSeq, 1);
  g.move('place', { cell: 0 });
  await flush();
  assert.equal(host.snapshot()!.turnSeq, 2);
  assert.equal(g.snapshot()!.turnSeq, 2);
});

test('rejected and presence events fire', async () => {
  const { host, mk } = setup();
  const g = mk();
  await g.connect();
  host.start();
  await flush();
  const codes: string[] = [];
  const pres: unknown[] = [];
  g.on('rejected', (c) => codes.push(c));
  g.on('presence', (from, d) => pres.push([from, d]));
  g.move('place', { cell: 0 });
  await flush();
  assert.deepEqual(codes, ['not_your_turn']);
  host.presence('hi');
  await flush();
  assert.deepEqual(pres, [['p0', 'hi']]);
});

test('drop reconnects after 1000 ms and keeps the seat', async () => {
  const { net, clock, host, mk } = setup();
  const g = mk();
  await g.connect();
  host.start();
  await flush();
  const seen: string[] = [];
  g.on('connection', (s) => seen.push(s));
  net.drop('mem-1');
  await flush();
  assert.equal(g.connection(), 'disconnected');
  g.move('place', { cell: 0 });
  clock.advance(999);
  await flush();
  assert.equal(g.connection(), 'disconnected');
  clock.advance(1);
  await flush();
  assert.equal(g.connection(), 'peered');
  assert.deepEqual(seen, ['disconnected', 'peered']);
  assert.equal(g.snapshot()!.you, 'p1');
  assert.equal(host.lobby().seats.find((s) => s.id === 'p1')!.connected, true);
});

test('failed reconnects back off then repeat the last delay', async () => {
  const { net, clock, host, mk } = setup();
  let calls = 0;
  const inner = net.guest();
  // After the first join the host is away (relay: room known, host offline): every retry fails, none is terminal.
  const g = mk('ABC234', { connect: (r) => (++calls === 1 ? inner.connect(r) : Promise.reject(new Error('failed'))) });
  await g.connect();
  host.start();
  await flush();
  net.drop('mem-1');
  await flush();
  assert.equal(calls, 1);
  let expected = 1;
  for (const d of [1000, 2000, 5000, 10000, 10000]) {
    clock.advance(d - 1);
    await flush();
    assert.equal(calls, expected);
    clock.advance(1);
    await flush();
    expected++;
    assert.equal(calls, expected);
    assert.equal(g.connection(), 'disconnected');
  }
  g.close();
});
test('delay index resets after a successful welcome', async () => {
  const { net, clock, host, mk } = setup();
  const g = mk();
  await g.connect();
  host.start();
  await flush();
  net.drop('mem-1');
  await flush();
  clock.advance(1000);
  await flush();
  assert.equal(g.connection(), 'peered');
  net.drop('mem-2');
  await flush();
  clock.advance(1000);
  await flush();
  assert.equal(g.connection(), 'peered');
});

test('refused resolves with reason and never retries', async () => {
  const { net, clock, mk } = setup();
  const a = mk();
  const refusedEvents: string[] = [];
  await a.connect();
  await fillRoom(net, 4);
  const b = createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'Bo', games: { 'tic-tac-toe': 1 },
    store: createMemoryStore(), clock,
  });
  b.on('refused', (r) => refusedEvents.push(r));
  const r = await b.connect();
  assert.deepEqual(r, { ok: false, reason: 'room_full' });
  assert.deepEqual(refusedEvents, ['room_full']);
  await flush();
  assert.equal(b.connection(), 'disconnected');
  clock.advance(60000);
  await flush();
  assert.equal(b.connection(), 'disconnected');
});

test('first connection failure resolves with the connector error and no retries', async () => {
  const { clock, mk } = setup();
  const g = mk('ZZZ999');
  assert.deepEqual(await g.connect(), { ok: false, reason: 'no_room' });
  assert.equal(g.connection(), 'disconnected');
  clock.advance(60000);
  await flush();
  assert.equal(g.connection(), 'disconnected');
});

test('stored token reclaims the seat after an app restart', async () => {
  const { host, store, net, clock, mk } = setup();
  const g = mk();
  await g.connect();
  host.start();
  await flush();
  net.drop('mem-1');
  await flush();
  g.close();
  const g2 = createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'Ana', games: { 'tic-tac-toe': 1 }, store, clock,
    // scripted hosts stay silent for long stretches; heartbeat is covered in heartbeat.test.ts
    heartbeatTimeoutMs: 1e9, heartbeatIntervalMs: 1e9,
  });
  assert.deepEqual(await g2.connect(), { ok: true, seat: 'p1' });
});

test('close cancels retry, is idempotent, ignores later calls', async () => {
  const { net, clock, host, mk } = setup();
  const g = mk();
  await g.connect();
  net.drop('mem-1');
  await flush();
  g.close();
  g.close();
  clock.advance(60000);
  await flush();
  assert.equal(g.connection(), 'disconnected');
  assert.equal(host.lobby().seats.length, 1);
  const got: unknown[] = [];
  host.on('presence', (...a) => got.push(a));
  g.presence('x');
  await flush();
  assert.deepEqual(got, []);
  assert.deepEqual(await g.connect(), { ok: false, reason: 'closed' });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function fakeChannel() {
  const msgs = new Set<(m: unknown) => void>();
  const closers = new Set<() => void>();
  const sent: unknown[] = [];
  let closed = false;
  const channel: Channel = {
    peerId: 'fake', kind: 'memory',
    send: (m) => { sent.push(m); },
    onMessage: (cb) => { msgs.add(cb); return () => {}; },
    onClose: (cb) => { closers.add(cb); return () => {}; },
    close: () => { closed = true; },
  };
  return {
    channel, sent,
    isClosed: () => closed,
    emit: (m: unknown) => { for (const cb of [...msgs]) cb(m); },
    fireClose: () => { for (const cb of [...closers]) cb(); },
  };
}

const welcome = {
  t: 'welcome', seat: 'p1', token: 'tok',
  lobby: {
    roomCode: 'ABC234', gameId: 'tic-tac-toe', gameVersion: 1, seats: [], options: {}, status: 'none', matchId: null, matchPlayers: [], connectionMode: 'auto',
  },
};

function scripted() {
  const queue: Array<Promise<Channel>> = [];
  let calls = 0;
  const connector: GuestConnector = { connect: () => { calls++; return queue.shift()!; } };
  return { connector, queue, calls: () => calls };
}

test('close while a reconnect is pending closes the late channel', async () => {
  const { net, clock, mk } = setup();
  const inner = net.guest();
  const late = deferred<Channel>();
  let calls = 0;
  const g = mk('ABC234', { connect: (r) => (++calls === 1 ? inner.connect(r) : late.promise) });
  await g.connect();
  net.drop('mem-1');
  await flush();
  clock.advance(1000);
  await flush();
  assert.equal(calls, 2);
  g.close();
  const ch = await inner.connect('ABC234');
  const got: unknown[] = [];
  let closed = false;
  ch.onMessage((m) => got.push(m));
  ch.onClose(() => { closed = true; });
  late.resolve(ch);
  await flush();
  assert.equal(closed, true);
  assert.deepEqual(got, []);
});

test('reconnect answered with refused fires refused and stops retrying', async () => {
  const { net, clock, host, mk } = setup();
  let calls = 0;
  const inner = net.guest();
  const g = mk('ABC234', { connect: (r) => { calls++; return inner.connect(r); } });
  await g.connect();
  const refusals: string[] = [];
  g.on('refused', (r) => refusals.push(r));
  // The old host vanishes without a goodbye (a drop, then the app is gone) and a new one takes the code.
  net.drop('mem-1');
  await flush();
  host.close();
  const host2 = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  await fillRoom(net, 5);
  assert.equal(host2.lobby().seats.length, 6);
  clock.advance(1000);
  await flush();
  assert.deepEqual(refusals, ['room_full']);
  assert.equal(g.connection(), 'disconnected');
  const before = calls;
  clock.advance(60000);
  await flush();
  assert.equal(calls, before);
});

test('late message and close from a replaced channel are ignored', async () => {
  const { clock, mk } = setup();
  const s = scripted();
  const a = fakeChannel();
  const b = fakeChannel();
  s.queue.push(Promise.resolve(a.channel), Promise.resolve(b.channel));
  const g = mk('ABC234', s.connector);
  const p = g.connect();
  await flush();
  a.emit(welcome);
  assert.deepEqual(await p, { ok: true, seat: 'p1' });
  a.fireClose();
  clock.advance(1000);
  await flush();
  b.emit(welcome);
  assert.equal(g.connection(), 'peered');
  const updates: unknown[] = [];
  g.on('update', (x) => updates.push(x));
  a.emit({ t: 'update', snapshot: snapshotFixture({ turnSeq: 9 }), events: [] });
  a.fireClose();
  await flush();
  assert.equal(g.snapshot(), null);
  assert.deepEqual(updates, []);
  assert.equal(g.connection(), 'peered');
  clock.advance(60000);
  await flush();
  assert.equal(s.calls(), 2);
});

test('first connect times out when no welcome arrives', async () => {
  const { clock, mk } = setup();
  const s = scripted();
  const a = fakeChannel();
  s.queue.push(Promise.resolve(a.channel));
  const g = mk('ABC234', s.connector);
  const p = g.connect();
  assert.equal(g.connect(), p);
  await flush();
  clock.advance(9999);
  await flush();
  assert.equal(a.isClosed(), false);
  clock.advance(1);
  assert.deepEqual(await p, { ok: false, reason: 'timeout' });
  assert.equal(a.isClosed(), true);
  assert.equal(g.connection(), 'disconnected');
  clock.advance(60000);
  await flush();
  assert.equal(s.calls(), 1);
});

test('reconnect without welcome times out and schedules the next retry', async () => {
  const { clock, mk } = setup();
  const s = scripted();
  const a = fakeChannel();
  const b = fakeChannel();
  const c = fakeChannel();
  s.queue.push(Promise.resolve(a.channel), Promise.resolve(b.channel), Promise.resolve(c.channel));
  const g = mk('ABC234', s.connector);
  const p = g.connect();
  await flush();
  a.emit(welcome);
  await p;
  a.fireClose();
  clock.advance(1000);
  await flush();
  assert.equal(s.calls(), 2);
  clock.advance(10000);
  await flush();
  assert.equal(b.isClosed(), true);
  assert.equal(g.connection(), 'disconnected');
  clock.advance(1999);
  await flush();
  assert.equal(s.calls(), 2);
  clock.advance(1);
  await flush();
  assert.equal(s.calls(), 3);
  c.emit(welcome);
  assert.equal(g.connection(), 'peered');
  clock.advance(60000);
  await flush();
  assert.equal(c.isClosed(), false);
});

test('connect after a refusal resolves closed', async () => {
  const { net, mk } = setup();
  await mk().connect();
  await fillRoom(net, 4);
  const b = createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'Bo', games: { 'tic-tac-toe': 1 },
    store: createMemoryStore(), clock: createFakeClock(),
  });
  assert.equal((await b.connect()).ok, false);
  assert.deepEqual(await b.connect(), { ok: false, reason: 'closed' });
});
test('a late welcome on a channel that already timed out is ignored', async () => {
  const { clock, store, mk } = setup();
  const s = scripted();
  const a = fakeChannel();
  s.queue.push(Promise.resolve(a.channel));
  const g = mk('ABC234', s.connector);
  const seen: string[] = [];
  g.on('lobby', () => seen.push('lobby'));
  const p = g.connect();
  await flush();
  clock.advance(10000);
  assert.deepEqual(await p, { ok: false, reason: 'timeout' });
  a.emit(welcome);
  await flush();
  assert.deepEqual(seen, []);
  assert.equal(g.lobby(), null);
  assert.equal(g.connection(), 'disconnected');
  assert.equal(store.dump()['peerplay:guest:ABC234'], undefined);
});

test('a lobby with status none clears the snapshot before the lobby event', async () => {
  const s = scripted();
  const a = fakeChannel();
  s.queue.push(Promise.resolve(a.channel));
  const g = createGuestSession({ connector: s.connector, roomCode: 'ABC234', name: 'Ana', games: {}, store: createMemoryStore(), clock: createFakeClock() });
  const p = g.connect();
  await flush();
  a.emit(welcome);
  await p;
  const running = { ...welcome.lobby, status: 'running', matchId: 'm1', matchPlayers: ['p0', 'p1'] };
  a.emit({ t: 'lobby', lobby: running });
  a.emit({ t: 'update', snapshot: snapshotFixture({ matchId: 'm1', turnSeq: 3 }), events: [] });
  assert.equal(g.snapshot()!.turnSeq, 3);
  // Genuine membership of the same match keeps it.
  a.emit({ t: 'lobby', lobby: { ...running, status: 'result' } });
  assert.ok(g.snapshot());
  const seen: unknown[] = [];
  g.on('lobby', () => seen.push(g.snapshot()));
  a.emit({ t: 'lobby', lobby: welcome.lobby });
  assert.deepEqual(seen, [null]);
  assert.equal(g.snapshot(), null);
  g.close();
});

test('a lobby of another match, or one without this seat, clears the snapshot before the lobby event', async () => {
  const s = scripted();
  const a = fakeChannel();
  s.queue.push(Promise.resolve(a.channel));
  const g = createGuestSession({ connector: s.connector, roomCode: 'ABC234', name: 'Ana', games: {}, store: createMemoryStore(), clock: createFakeClock() });
  const p = g.connect();
  await flush();
  a.emit(welcome);
  await p;
  const seen: unknown[] = [];
  g.on('lobby', () => seen.push(g.snapshot()));
  const running = { ...welcome.lobby, status: 'running', matchId: 'm1', matchPlayers: ['p0', 'p1'] };
  a.emit({ t: 'update', snapshot: snapshotFixture({ matchId: 'm1' }), events: [] });
  a.emit({ t: 'lobby', lobby: { ...running, matchId: 'm2' } });
  assert.equal(g.snapshot(), null);
  a.emit({ t: 'update', snapshot: snapshotFixture({ matchId: 'm1' }), events: [] });
  a.emit({ t: 'lobby', lobby: { ...running, matchPlayers: ['p0', 'p2'] } });
  assert.equal(g.snapshot(), null);
  assert.deepEqual(seen, [null, null]);
  g.close();
});

test('a plain host bye is a resumable drop', async () => {
  const { clock } = setup();
  const s = scripted();
  const a = fakeChannel();
  const b = fakeChannel();
  s.queue.push(Promise.resolve(a.channel), Promise.resolve(b.channel));
  const g = createGuestSession({ connector: s.connector, roomCode: 'ABC234', name: 'Ana', games: {}, store: createMemoryStore(), clock });
  const p = g.connect();
  await flush();
  a.emit(welcome);
  await p;
  a.emit({ t: 'bye' });
  assert.equal(g.connection(), 'disconnected');
  assert.equal(g.ended(), null);
  clock.advance(1000);
  await flush();
  assert.equal(s.calls(), 2);
  g.close();
});

function snapshotFixture(patch: Record<string, unknown> = {}) {
  return {
    you: 'p1', matchId: 'm1', seats: [], view: {}, currentPlayers: [], result: null, turnSeq: 0,
    timer: { remainingMs: null, paused: false }, left: [], ...patch,
  };
}

test('a seat listener that closes the session stops the rest of the welcome', async () => {
  const s = scripted();
  const a = fakeChannel();
  s.queue.push(Promise.resolve(a.channel));
  const g = createGuestSession({ connector: s.connector, roomCode: 'ABC234', name: 'Ana', games: {}, store: createMemoryStore(), clock: createFakeClock() });
  const seen: string[] = [];
  g.on('seat', () => { seen.push('seat'); g.close(); });
  g.on('connection', (c) => seen.push(`connection:${c}`));
  g.on('lobby', () => seen.push('lobby'));
  const p = g.connect();
  await flush();
  a.emit(welcome);
  assert.deepEqual(await p, { ok: false, reason: 'closed' });
  assert.deepEqual(seen, ['seat', 'connection:disconnected']);
  assert.equal(g.connection(), 'disconnected');
});