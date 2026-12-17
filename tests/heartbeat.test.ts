import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel } from '../src/transport.ts';

function setup(extra: { heartbeatIntervalMs?: number; heartbeatTimeoutMs?: number } = {}) {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1, options: { timer: 60 }, ...extra,
  });
  const mkGuest = () => createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'Ana', game: { id: 'tic-tac-toe', version: 1 },
    store: createMemoryStore(), clock, ...extra,
  });
  return { net, clock, host, mkGuest };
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
  const { net, clock, mkGuest } = setup();
  const g = mkGuest();
  await g.connect();
  const seen: string[] = [];
  g.on('connection', (s) => seen.push(s));
  const id = 'mem-1';
  net.silence(id);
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

test('configurable intervals', async () => {
  const { net, clock, host } = setup({ heartbeatIntervalMs: 100, heartbeatTimeoutMs: 300 });
  const ch: Channel = await net.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'tic-tac-toe', gameVersion: 1, name: 'Ana' });
  await flush();
  host.start();
  net.silence(ch.peerId);
  clock.advance(300);
  await flush();
  assert.equal(host.lobby().seats[1]!.connected, false);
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