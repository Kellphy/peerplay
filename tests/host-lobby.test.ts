import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel } from '../src/transport.ts';

function setup() {
  const net = createMemoryNetwork();
  const host = createHostSession({
    game: ticTacToe, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  async function join(name = 'Ana', gameVersion = 1) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'tic-tac-toe', gameVersion, name });
    await flush();
    return { ch, got };
  }
  return { net, host, join };
}

test('guest joins and gets seat p1', async () => {
  const { host, join } = setup();
  const a = await join();
  assert.equal(a.got[0].t, 'welcome');
  assert.equal(a.got[0].seat, 'p1');
  assert.deepEqual(host.lobby().seats.map((s) => [s.id, s.connected]), [['p0', true], ['p1', true]]);
});

test('full room and version mismatch are refused', async () => {
  const { host, join } = setup();
  await join();
  const c = await join('Cy');
  assert.deepEqual(c.got[0], { t: 'refused', reason: 'room_full' });
  const d = await join('Di', 99);
  assert.deepEqual(d.got[0], { t: 'refused', reason: 'version_mismatch' });
  assert.equal(host.lobby().seats.length, 2);
});

test('start rules', async () => {
  const { host, join } = setup();
  assert.deepEqual(host.start(), { ok: false, reason: 'not_enough_players' });
  await join();
  assert.deepEqual(host.start(), { ok: true });
  assert.deepEqual(host.start(), { ok: false, reason: 'already_started' });
  assert.deepEqual(host.setOptions({}), { ok: false, errors: ['already_started'] });
});

test('stranger after start is refused', async () => {
  const { host, join } = setup();
  await join();
  host.start();
  const s = await join('Zed');
  assert.deepEqual(s.got[0], { t: 'refused', reason: 'match_started' });
});

test('host move updates both sides; stale and duplicate moves rejected', async () => {
  const { host, join } = setup();
  const a = await join();
  host.start();
  await flush();
  assert.equal(a.got.at(-1).t, 'update');
  assert.equal(host.move('place', { cell: 4 }), null);
  await flush();
  const up = a.got.at(-1);
  assert.equal(up.t, 'update');
  assert.equal(up.snapshot.turnSeq, 1);
  assert.equal(up.snapshot.you, 'p1');
  assert.equal(host.snapshot()!.turnSeq, 1);

  a.ch.send({ t: 'move', name: 'place', args: { cell: 0 }, turnSeq: 0 });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'rejected', code: 'stale' });
  assert.equal(host.matchState()!.turnSeq, 1);

  a.ch.send({ t: 'move', name: 'place', args: { cell: 0 }, turnSeq: 1 });
  a.ch.send({ t: 'move', name: 'place', args: { cell: 0 }, turnSeq: 1 });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'rejected', code: 'stale' });
  assert.equal(host.matchState()!.turnSeq, 2);
});

test('move before start is rejected', async () => {
  const { host, join } = setup();
  const a = await join();
  assert.deepEqual(host.move('place', { cell: 0 }), { code: 'not_started' });
  a.ch.send({ t: 'move', name: 'place', args: { cell: 0 }, turnSeq: 0 });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'rejected', code: 'not_started' });
});

test('presence is forwarded', async () => {
  const { host, join } = setup();
  const a = await join();
  const seen: unknown[] = [];
  host.on('presence', (from, data) => seen.push([from, data]));
  a.ch.send({ t: 'presence', data: { draft: 'ab' } });
  await flush();
  assert.deepEqual(seen, [['p1', { draft: 'ab' }]]);
  host.presence('hi');
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'presence', from: 'p0', data: 'hi' });
});

test('garbage and oversized messages are ignored', async () => {
  const { host, join } = setup();
  const a = await join();
  const n = a.got.length;
  a.ch.send('{garbage');
  a.ch.send({ t: 'presence', data: 'x'.repeat(70000) });
  await flush();
  assert.equal(a.got.length, n);
  a.ch.send({ t: 'ping' });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'pong' });
  assert.equal(host.start().ok, true);
});

test('pre-start leave frees seat; post-start leave keeps it disconnected', async () => {
  const { net, host, join } = setup();
  const a = await join();
  a.ch.close();
  await flush();
  assert.equal(host.lobby().seats.length, 1);
  const b = await join('Bo');
  assert.equal(b.got[0].seat, 'p1');
  host.start();
  net.drop('mem-2');
  await flush();
  assert.deepEqual(host.lobby().seats.map((s) => s.connected), [true, false]);
});

