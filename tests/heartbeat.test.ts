import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel } from '../src/transport.ts';

function setup(hostExtra: { heartbeatTimeoutMs?: number } = {}, guestExtra: { heartbeatIntervalMs?: number; heartbeatTimeoutMs?: number } = {}) {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1, options: { timer: 60 }, ...hostExtra,
  });
  const ids: string[] = [];
  const mkGuest = () => createGuestSession({
    connector: { async connect(code) { const ch = await net.guest().connect(code); ids.push(ch.peerId); return ch; } }, roomCode: 'ABC234', name: 'Ana', game: { id: 'tic-tac-toe', version: 1 },
    store: createMemoryStore(), clock, ...guestExtra,
  });
  return { net, clock, host, mkGuest, ids };
}

async function tick(clock: { advance(ms: number): void }, total: number, step = 1000) {
  for (let t = 0; t < total; t += step) {
    clock.advance(step);
    await flush();
  }
}

test('host marks a silent guest disconnected after 15 s and pauses the timer', async () => {
  const { net, clock, host } = setup();
  const ch: Channel = await net.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'tic-tac-toe', gameVersion: 1, name: 'Ana' });
  await flush();
  host.start();
  await flush();
  net.silence(ch.peerId);
  await tick(clock, 14000);
  assert.equal(host.lobby().seats[1]!.connected, true);
  assert.equal(host.snapshot()!.timer.paused, false);
  await tick(clock, 1000);
  assert.equal(host.lobby().seats[1]!.connected, false);
  assert.equal(host.snapshot()!.timer.paused, true);
  const left = host.snapshot()!.timer.remainingMs;
  await tick(clock, 120000, 10000);
  assert.equal(host.snapshot()!.timer.remainingMs, left);
  assert.equal(host.snapshot()!.turnSeq, 0);
});

test('guest detects a silent host after 15 s and starts reconnecting', async () => {
  const { net, clock, mkGuest, ids } = setup();
  const g = mkGuest();
  await g.connect();
  const seen: string[] = [];
  g.on('connection', (s) => seen.push(s));
  net.silence(ids[0]!);
  await tick(clock, 14000);
  assert.equal(g.connection(), 'peered');
  await tick(clock, 1000);
  assert.equal(g.connection(), 'disconnected');
  assert.deepEqual(seen, ['disconnected']);
  await tick(clock, 1000);
  await flush();
  assert.equal(g.connection(), 'peered');
  g.close();
});

test('normal play with pings never trips the timeout', async () => {
  const { clock, host, mkGuest } = setup();
  const g = mkGuest();
  await g.connect();
  host.start();
  await flush();
  await tick(clock, 120000);
  assert.equal(g.connection(), 'peered');
  assert.equal(host.lobby().seats[1]!.connected, true);
  g.close();
});

test('host timeout is configurable', async () => {
  const { net, clock, host } = setup({ heartbeatTimeoutMs: 300 });
  const ch: Channel = await net.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'tic-tac-toe', gameVersion: 1, name: 'Ana' });
  await flush();
  host.start();
  net.silence(ch.peerId);
  clock.advance(299);
  await flush();
  assert.equal(host.lobby().seats[1]!.connected, true);
  clock.advance(1);
  await flush();
  assert.equal(host.lobby().seats[1]!.connected, false);
});

test('guest interval and timeout are configurable', async () => {
  const { net, clock, mkGuest, ids } = setup({}, { heartbeatIntervalMs: 100, heartbeatTimeoutMs: 300 });
  const g = mkGuest();
  await g.connect();
  net.silence(ids[0]!);
  clock.advance(299);
  await flush();
  assert.equal(g.connection(), 'peered');
  clock.advance(1);
  await flush();
  assert.equal(g.connection(), 'disconnected');
  g.close();
});

test('started match: silent guest is dropped, then reclaims the same seat and the timer resumes', async () => {
  const { net, clock, host, mkGuest, ids } = setup();
  const g = mkGuest();
  await g.connect();
  host.start();
  await flush();
  net.silence(ids[0]!);
  await tick(clock, 15000);
  assert.equal(host.lobby().seats[1]!.connected, false);
  assert.equal(host.snapshot()!.timer.paused, true);
  await tick(clock, 1000);
  await flush();
  assert.equal(g.connection(), 'peered');
  assert.equal(g.snapshot()!.you, 'p1');
  assert.equal(host.lobby().seats.length, 2);
  assert.equal(host.lobby().seats[1]!.id, 'p1');
  assert.equal(host.lobby().seats[1]!.connected, true);
  assert.equal(host.snapshot()!.timer.paused, false);
  g.close();
});

test('suspend/resume: both sides silent past the timeout, guest returns to its seat unaided', async () => {
  const { net, clock, host, mkGuest, ids } = setup();
  const g = mkGuest();
  await g.connect();
  host.start();
  await flush();
  net.silence(ids[0]!);
  clock.advance(40000);
  await flush();
  await tick(clock, 20000);
  assert.equal(g.connection(), 'peered');
  assert.equal(g.snapshot()!.you, 'p1');
  assert.equal(host.lobby().seats.length, 2);
  assert.equal(host.lobby().seats[1]!.connected, true);
  assert.equal(host.snapshot()!.timer.paused, false);
  g.close();
});
test('heartbeat timers are cancelled on close()', async () => {
  const { clock, host, mkGuest } = setup();
  const base = clock.pending();
  const g = mkGuest();
  await g.connect();
  assert.ok(clock.pending() > base);
  g.close();
  await host.close();
  await flush();
  assert.equal(clock.pending(), 0);
});
