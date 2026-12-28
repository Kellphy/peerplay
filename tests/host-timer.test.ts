import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel } from '../src/transport.ts';

async function setup(onError?: (err: unknown) => void) {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1, onError,
  });
  host.chooseGame('tic-tac-toe', { timer: 10 });
  async function join(token?: string) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana', token });
    await flush();
    return { ch, got };
  }
  const guest = await join();
  host.start();
  await flush();
  return { net, clock, host, guest, join };
}

test('timer fires after the full timeout and passes the turn', async () => {
  const { clock, host } = await setup();
  clock.advance(9999);
  assert.deepEqual(host.snapshot()!.currentPlayers, ['p0']);
  clock.advance(1);
  assert.deepEqual(host.snapshot()!.currentPlayers, ['p1']);
  assert.equal(host.snapshot()!.turnSeq, 1);
});

test('disconnect pauses the timer and reconnect resumes with remaining time', async () => {
  const { clock, host, guest, net, join } = await setup();
  const token = guest.got[0].token;
  clock.advance(10000);
  clock.advance(4000);
  assert.equal(host.snapshot()!.timer.remainingMs, 6000);
  net.drop(guest.ch.peerId);
  await flush();
  assert.equal(host.snapshot()!.timer.paused, true);
  clock.advance(60000);
  assert.equal(host.snapshot()!.turnSeq, 1);
  const again = await join(token);
  assert.equal(again.got[0].seat, 'p1');
  assert.equal(host.snapshot()!.timer.paused, false);
  clock.advance(5999);
  assert.equal(host.snapshot()!.turnSeq, 1);
  clock.advance(1);
  assert.equal(host.snapshot()!.turnSeq, 2);
  assert.deepEqual(host.snapshot()!.currentPlayers, ['p0']);
});

test('no timer when the option is off', async () => {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe');
  const ch = await net.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana' });
  await flush();
  host.start();
  clock.advance(1_000_000);
  assert.equal(host.snapshot()!.turnSeq, 0);
  assert.equal(host.snapshot()!.timer.remainingMs, null);
});

test('backToRoom clears a running timer', async () => {
  const errors: unknown[] = [];
  const { clock, host, guest } = await setup((e) => errors.push(e));
  const updates: unknown[] = [];
  host.on('update', (s) => updates.push(s));
  const before = guest.got.length;
  assert.deepEqual(host.backToRoom(), { ok: true });
  await flush();
  clock.advance(60_000);
  await flush();
  assert.equal(updates.length, 0);
  assert.equal(guest.got.slice(before).some((m) => m.t === 'update'), false);
  assert.equal(host.matchState(), null);
  assert.deepEqual(errors, []);
});

test('a waiting seat disconnecting does not pause the timer', async () => {
  const { clock, host, net, join } = await setup();
  clock.advance(4000);
  const late = await join();
  assert.equal(late.got[0].seat, 'p2');
  net.drop(late.ch.peerId);
  await flush();
  assert.equal(host.snapshot()!.timer.paused, false);
  clock.advance(6000);
  assert.equal(host.snapshot()!.turnSeq, 1);
});
