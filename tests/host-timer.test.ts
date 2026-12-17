import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel } from '../src/transport.ts';

async function setup() {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1, options: { timer: 10 },
  });
  async function join(token?: string) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'tic-tac-toe', gameVersion: 1, name: 'Ana', token });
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
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  const ch = await net.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'tic-tac-toe', gameVersion: 1, name: 'Ana' });
  await flush();
  host.start();
  clock.advance(1_000_000);
  assert.equal(host.snapshot()!.turnSeq, 0);
  assert.equal(host.snapshot()!.timer.remainingMs, null);
});

test('rematch needs every connected player; votes before the end are ignored', async () => {
  const { host, guest } = await setup();
  const hostUpdates: any[] = [];
  host.on('update', (s) => hostUpdates.push(s));
  guest.ch.send({ t: 'rematch' });
  await flush();
  assert.equal(host.snapshot()!.rematchVotes.length, 0);
  const cells = [0, 3, 1, 4, 2];
  for (let i = 0; i < cells.length; i++) {
    if (i % 2 === 0) host.move('place', { cell: cells[i] });
    else guest.ch.send({ t: 'move', name: 'place', args: { cell: cells[i] }, turnSeq: i });
    await flush();
  }
  assert.ok(host.snapshot()!.result);
  guest.ch.send({ t: 'rematch' });
  await flush();
  const up = guest.got.at(-1);
  assert.equal(up.t, 'update');
  assert.deepEqual(up.snapshot.rematchVotes, ['p1']);
  assert.ok(up.snapshot.result);
  host.rematch();
  await flush();
  const up2 = guest.got.at(-1);
  assert.equal(up2.snapshot.turnSeq, 0);
  assert.equal(up2.snapshot.result, null);
  assert.deepEqual(up2.snapshot.rematchVotes, []);
  assert.equal(host.snapshot()!.turnSeq, 0);
  assert.equal(hostUpdates.at(-1).turnSeq, 0);
  assert.equal(hostUpdates.at(-1).result, null);
});
