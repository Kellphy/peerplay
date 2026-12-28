import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { loadStoredHost, restoreHostSession } from '../src/persist.ts';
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
  assert.equal(stored.v, 2);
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
  b.ch.send({ t: 'move', matchId: restored.matchState()!.matchId, name: 'place', args: { cell: 0 }, turnSeq: 1 });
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

async function savedMatch(store: ReturnType<typeof createMemoryStore>) {
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store), seed: 1 });
  host.chooseGame('tic-tac-toe');
  await connect(net);
  host.start();
  host.move('place', { cell: 4 });
  await host.persistNow();
  host.close();
  await flush();
  return JSON.parse(store.dump()[KEY]!);
}

test('restores a room with no match', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store), seed: 1 });
  host.chooseGame('tic-tac-toe', { timer: 10 });
  const a = await connect(net);
  await host.persistNow();
  host.close();
  await flush();
  const stored = JSON.parse(store.dump()[KEY]!);
  assert.equal(stored.v, 2);
  assert.equal(stored.gameId, 'tic-tac-toe');
  assert.equal(stored.match, null);

  const net2 = createMemoryNetwork();
  const restored = (await restoreHostSession(base(net2, store)))!;
  const l = restored.lobby();
  assert.equal(l.status, 'none');
  assert.equal(l.gameId, 'tic-tac-toe');
  assert.equal(l.options.timer, 10);
  assert.deepEqual(l.seats.map((s) => [s.id, s.connected]), [['p0', true], ['p1', false]]);
  const b = await connect(net2, a.got[0].token);
  assert.equal(b.got[0].seat, 'p1');
});

test('drops the match when its game is not in games or has another version', async () => {
  const store = createMemoryStore();
  const good = await savedMatch(store);
  for (const bad of [
    { ...good, gameId: 'other', match: { ...good.match, gameId: 'other' } },
    { ...good, match: { ...good.match, gameVersion: 2 } },
  ]) {
    await store.set(KEY, JSON.stringify(bad));
    const r = (await restoreHostSession(base(createMemoryNetwork(), store)))!;
    assert.ok(r);
    assert.equal(r.lobby().status, 'none');
    assert.equal(r.snapshot(), null);
    assert.equal(r.lobby().gameId, null);
    assert.deepEqual(r.lobby().options, {});
    r.close();
    await flush();
  }
});

test('a finished match is not saved: restore lands in the room', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store), seed: 1 });
  host.chooseGame('tic-tac-toe');
  const a = await connect(net);
  host.start();
  const starter = host.snapshot()!.currentPlayers[0];
  const second = starter === 'p0' ? 'p1' : 'p0';
  // The starter takes the top row while the other plays the middle row.
  const seq: Array<[string, number]> = [[starter!, 0], [second, 3], [starter!, 1], [second, 4], [starter!, 2]];
  for (const [who, cell] of seq) {
    if (who === 'p0') host.move('place', { cell });
    else { a.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'place', args: { cell }, turnSeq: host.snapshot()!.turnSeq }); await flush(); }
  }
  assert.equal(host.lobby().status, 'result');
  await host.persistNow();
  assert.equal(JSON.parse(store.dump()[KEY]!).match, null);
  host.close();
  await flush();
  const r = (await restoreHostSession(base(createMemoryNetwork(), store)))!;
  assert.equal(r.lobby().status, 'none');
  assert.equal(r.lobby().gameId, 'tic-tac-toe');
  assert.equal(r.snapshot(), null);
});

test('six-seat restore: a new guest still joins and a game can start', async () => {
  const store = createMemoryStore();
  const good = await savedMatch(store);
  const seats = [good.seats[0], ...[1, 2, 3, 4, 5].map((i) => ({ id: `p${i}`, name: `n${i}`, token: `t${i}` }))];
  await store.set(KEY, JSON.stringify({ ...good, match: null, timerRemainingMs: null, seats }));
  const net = createMemoryNetwork();
  const r = (await restoreHostSession(base(net, store)))!;
  assert.equal(r.lobby().seats.length, 6);
  const b = await connect(net);
  assert.equal(b.got[0].t, 'welcome');
  // The lowest-numbered offline seat (p1) was evicted; its id is reused.
  assert.deepEqual(r.lobby().seats.map((s) => s.id), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
  assert.equal(b.got[0].seat, 'p1');
  assert.deepEqual(r.canStart(), { ok: true });
  assert.deepEqual(r.start(), { ok: true });
  const c = await connect(net, 't3');
  assert.equal(c.got[0].seat, 'p3');
});

test('a running match player who is offline still blocks a join', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store), seed: 1 });
  host.chooseGame('tic-tac-toe');
  const a = await connect(net);
  assert.deepEqual(host.start(), { ok: true });
  for (let i = 0; i < 4; i++) await connect(net);
  a.ch.close();
  await flush();
  const late = await connect(net);
  assert.equal(late.got[0].t, 'refused');
  assert.equal(late.got[0].reason, 'room_full');
});

test('restore without cfg.hostSecret keeps the saved one', async () => {
  const store = createMemoryStore();
  const host = createHostSession({ ...base(createMemoryNetwork(), store), seed: 1, hostSecret: 'sec' });
  await host.persistNow();
  host.close();
  await flush();
  const r = (await restoreHostSession(base(createMemoryNetwork(), store)))!;
  await r.persistNow();
  assert.equal((await loadStoredHost(store, 'ABC234'))!.hostSecret, 'sec');
});

test('record with v other than 2 is ignored', async () => {
  const store = createMemoryStore();
  const good = await savedMatch(store);
  for (const v of [3, undefined]) {
    await store.set(KEY, JSON.stringify({ ...good, v }));
    assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null);
  }
});

test('a match without left, or more than 6 seats, makes the record ignored', async () => {
  const store = createMemoryStore();
  const good = await savedMatch(store);
  const { left: _l, ...noLeft } = good.match;
  const many = Array.from({ length: 7 }, (_, i) => ({ id: `p${i}`, name: `n${i}`, token: `t${i}` }));
  for (const bad of [
    { ...good, match: noLeft },
    { ...good, match: null, seats: many },
    { ...good, match: { ...good.match, players: [null] } },
  ]) {
    await store.set(KEY, JSON.stringify(bad));
    assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null);
  }
});

test('the reader enforces record invariants', async () => {
  const store = createMemoryStore();
  const good = await savedMatch(store);
  await store.set(KEY, JSON.stringify(good));
  assert.ok(await restoreHostSession(base(createMemoryNetwork(), store)));
  const { matchEpoch: _e, ...noEpoch } = good;
  const { matchId: _m, ...noMatchId } = good.match;
  for (const bad of [
    { ...good, roomCode: 'XYZ789' },
    { ...good, seats: [...good.seats, { ...good.seats[1], token: 'other' }] },
    { ...good, seats: good.seats.filter((s: any) => s.id !== 'p1') },
    { ...good, match: { ...good.match, players: [...good.match.players, good.match.players[0]] } },
    { ...good, match: { ...good.match, left: ['p9'] } },
    { ...good, match: { ...good.match, rngState: -1 } },
    { ...good, match: { ...good.match, rngState: 2 ** 32 } },
    { ...good, match: { ...good.match, rngState: 1.5 } },
    { ...good, match: noMatchId },
    noEpoch,
    { ...good, matchCount: -1 },
  ]) {
    await store.set(KEY, JSON.stringify(bad));
    assert.equal(await restoreHostSession(base(createMemoryNetwork(), store)), null, JSON.stringify(bad).slice(0, 200));
  }
});

test('restore keeps only match seats when a match is restored', async () => {
  const store = createMemoryStore();
  const good = await savedMatch(store);
  const seats = [...good.seats, { id: 'p2', name: 'Late', token: 'tl' }];
  await store.set(KEY, JSON.stringify({ ...good, seats }));
  const r = (await restoreHostSession(base(createMemoryNetwork(), store)))!;
  assert.deepEqual(r.lobby().seats.map((s) => s.id), ['p0', 'p1']);
  r.close();
  await flush();
  // Match dropped: the room keeps every saved seat so guests can reclaim them.
  await store.set(KEY, JSON.stringify({ ...good, seats, match: { ...good.match, gameVersion: 9 } }));
  const r2 = (await restoreHostSession(base(createMemoryNetwork(), store)))!;
  assert.deepEqual(r2.lobby().seats.map((s) => s.id), ['p0', 'p1', 'p2']);
});

test('backToRoom record has match null and loadStoredHost returns hostSecret', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  const host = createHostSession({ ...base(net, store), seed: 1, hostSecret: 'sec' });
  host.chooseGame('tic-tac-toe');
  await connect(net);
  host.start();
  host.backToRoom();
  await host.persistNow();
  const stored = (await loadStoredHost(store, 'ABC234'))!;
  assert.equal(stored.v, 2);
  assert.equal(stored.match, null);
  assert.equal(stored.timerRemainingMs, null);
  assert.equal(stored.hostSecret, 'sec');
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
  for (const bad of [{ ...good, gameId: 7 }, { ...good, seats: [{}] }, { ...good, seats: [{ id: 'p1', name: 'x', token: null }] }]) {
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
  a.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'place', args: { cell: 0 }, turnSeq: 1 });
  await flush();
  await host.persistNow();
  assert.equal(JSON.parse(store.dump()[KEY]!).match.turnSeq, 2);
});
