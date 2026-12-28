import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { restoreHostSession } from '../src/persist.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';

const KEY = 'peerplay:host:ABC234';

function base(net: ReturnType<typeof createMemoryNetwork>, store: ReturnType<typeof createMemoryStore>, clock = createFakeClock()) {
  return {
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto' as const,
  };
}

async function connect(net: ReturnType<typeof createMemoryNetwork>, token?: string) {
  const ch = await net.guest().connect('ABC234');
  const got: any[] = [];
  ch.onMessage((m) => got.push(m));
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana', token });
  await flush();
  return { ch, got };
}

test('killed host restores match, seats, tokens and remaining timer', async () => {
  const store = createMemoryStore();
  const clock = createFakeClock();
  const net1 = createMemoryNetwork();
  const host = createHostSession({ ...base(net1, store, clock), seed: 1 });
  host.chooseGame('tic-tac-toe', { timer: 10 });
  const a = await connect(net1);
  const token = a.got[0].token;
  host.start();
  host.move('place', { cell: 4 });
  clock.advance(3000);
  await flush();
  host.close();
  await flush();

  const stored = JSON.parse(store.dump()[KEY]!);
  assert.equal(stored.v, 1);
  assert.equal(stored.timerRemainingMs, 7000);

  const net2 = createMemoryNetwork();
  const clock2 = createFakeClock();
  const restored = (await restoreHostSession({ ...base(net2, store, clock2) }))!;
  assert.equal(restored.snapshot()!.turnSeq, 1);
  assert.deepEqual(restored.lobby().seats.map((s) => [s.id, s.connected]), [['p0', true], ['p1', false]]);
  assert.equal(restored.snapshot()!.timer.paused, true);
  assert.equal(restored.snapshot()!.timer.remainingMs, 7000);

  const b = await connect(net2, token);
  assert.equal(b.got[0].seat, 'p1');
  assert.equal(b.got.at(-1).snapshot.turnSeq, 1);
  assert.equal(restored.snapshot()!.timer.paused, false);
  b.ch.send({ t: 'move', name: 'place', args: { cell: 0 }, turnSeq: 1 });
  await flush();
  assert.equal(restored.snapshot()!.turnSeq, 2);
});

test('reconnect with a token replaces a live channel', async () => {
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, createMemoryStore()), seed: 1 });
  host.chooseGame('tic-tac-toe');
  const a = await connect(net);
  let aClosed = false;
  a.ch.onClose(() => { aClosed = true; });
  const b = await connect(net, a.got[0].token);
  assert.equal(aClosed, true);
  assert.equal(b.got[0].seat, 'p1');
  assert.equal(host.lobby().seats.length, 2);
  assert.equal(host.lobby().seats[1]!.connected, true);
});

test('missing data or different gameVersion restores null', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null);
  const host = createHostSession({ ...base(net, store), seed: 1 });
  host.chooseGame('tic-tac-toe');
  await flush();
  await connect(net);
  await flush();
  host.close();
  await flush();
  const data = JSON.parse(store.dump()[KEY]!);
  data.gameVersion = 2;
  await store.set(KEY, JSON.stringify(data));
  assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null);
});

test('restore rejects corrupt or mismatched data', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store), seed: 1 });
  host.chooseGame('tic-tac-toe');
  await connect(net);
  await flush();
  host.close();
  await flush();
  const good = JSON.parse(store.dump()[KEY]!);
  for (const bad of [{ ...good, gameId: 'other' }, { ...good, seats: [{}] }, { ...good, seats: [{ id: 'p1', name: 'x', token: null }] }]) {
    await store.set(KEY, JSON.stringify(bad));
    assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null);
  }
  await store.set(KEY, '{not json');
  assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null);
});

test('killed host (no close) restores at most one save interval of stale time', async () => {
  const store = createMemoryStore();
  const clock = createFakeClock();
  const net1 = createMemoryNetwork();
  const host = createHostSession({ ...base(net1, store, clock), seed: 1 });
  host.chooseGame('tic-tac-toe', { timer: 10 });
  await connect(net1);
  host.start();
  clock.advance(4500);
  await flush();

  const restored = (await restoreHostSession({ ...base(createMemoryNetwork(), store) }))!;
  const snap = restored.snapshot()!;
  assert.ok(snap.timer.remainingMs! <= 6000 && snap.timer.remainingMs! > 0);
  assert.equal(snap.timer.paused, true);
});

test('persistNow writes immediately', async () => {
  const store = createMemoryStore();
  const clock = createFakeClock();
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store, clock), seed: 1 });
  host.chooseGame('tic-tac-toe', { timer: 10 });
  await connect(net);
  host.start();
  clock.advance(1000);
  await host.persistNow();
  assert.equal(JSON.parse(store.dump()[KEY]!).timerRemainingMs, 9000);
});
test('a store whose set rejects reports to onError and the session continues', async () => {
  const errors: unknown[] = [];
  const store = createMemoryStore();
  let failing = true;
  const flaky = {
    ...store,
    async set(key: string, value: string) {
      if (failing) throw new Error('disk full');
      return store.set(key, value);
    },
  };
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, flaky), seed: 1, onError: (e) => errors.push(e) });
  host.chooseGame('tic-tac-toe');
  await connect(net);
  host.start();
  await host.persistNow();
  assert.ok(errors.length >= 1);
  assert.equal((errors[0] as Error).message, 'disk full');
  assert.equal(host.move('place', { cell: 4 }), null);
  failing = false;
  await host.persistNow();
  assert.equal(JSON.parse(store.dump()[KEY]!).match.turnSeq, 1);
});

test('overlapping writes: the last state wins', async () => {
  const store = createMemoryStore();
  const slow = {
    ...store,
    async set(key: string, value: string) {
      const turn = JSON.parse(value).match?.turnSeq ?? -1;
      await new Promise<void>((r) => setTimeout(r, turn === 0 ? 30 : 1));
      return store.set(key, value);
    },
  };
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, slow), seed: 1 });
  host.chooseGame('tic-tac-toe');
  const a = await connect(net);
  host.start();
  host.move('place', { cell: 4 });
  a.ch.send({ t: 'move', name: 'place', args: { cell: 0 }, turnSeq: 1 });
  await flush();
  await host.persistNow();
  assert.equal(JSON.parse(store.dump()[KEY]!).match.turnSeq, 2);
});
