import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';

function setup() {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  const store = createMemoryStore();
  const mk = (roomCode = 'ABC234') => createGuestSession({
    connector: net.guest(), roomCode, name: 'Ana', game: { id: 'tic-tac-toe', version: 1 }, store, clock,
  });
  return { net, clock, host, store, mk };
}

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
  const g = mk();
  await g.connect();
  host.start();
  await flush();
  host.close();
  net.drop('mem-1');
  await flush();
  for (const d of [1000, 2000, 5000, 10000, 10000]) {
    clock.advance(d - 1);
    await flush();
    assert.equal(g.connection(), 'disconnected');
    clock.advance(1);
    await flush();
  }
  g.close();
  assert.equal(g.connection(), 'disconnected');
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
  const b = createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'Bo', game: { id: 'tic-tac-toe', version: 1 },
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
    connector: net.guest(), roomCode: 'ABC234', name: 'Ana', game: { id: 'tic-tac-toe', version: 1 }, store, clock,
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
  g.presence('x');
  g.rematch();
});

test('rematch vote reaches the host', async () => {
  const { host, mk } = setup();
  const g = mk();
  await g.connect();
  host.start();
  await flush();
  host.move('place', { cell: 0 });
  await flush();
  for (const [p, c] of [['g', 3], ['h', 1], ['g', 4], ['h', 2]] as const) {
    if (p === 'g') g.move('place', { cell: c }); else host.move('place', { cell: c });
    await flush();
  }
  assert.ok(host.snapshot()!.result);
  g.rematch();
  await flush();
  assert.deepEqual(host.snapshot()!.rematchVotes, ['p1']);
  assert.deepEqual(g.snapshot()!.rematchVotes, ['p1']);
});
