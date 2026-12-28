import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { hostStorageKey } from '../src/persist.ts';
import type { GameDefinition } from '../src/types.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import type { Channel } from '../src/transport.ts';

// One `bump` by p0 finishes the match.
const simple = (id: string, minPlayers: number, maxPlayers: number): GameDefinition<{ n: number }> => ({
  id, version: 1, minPlayers, maxPlayers,
  options: [{ kind: 'number', key: 'rounds', label: 'Rounds', default: 3, min: 1, max: 9, step: 1 }],
  setup: () => ({ n: 0 }),
  moves: { bump: (s) => ({ state: { n: s.n + 1 } }) },
  view: (s) => s,
  currentPlayers: () => ['p0'],
  result: (s) => (s.n >= 1 ? { winners: ['p0'], reason: 'bump' } : null),
});

function room() {
  const net = createMemoryNetwork();
  const store = createMemoryStore();
  const clock = createFakeClock();
  const games = [simple('dice', 2, 2), simple('fish', 2, 6)];
  const host = createHostSession({
    games, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto', seed: 1,
  });
  async function join(name: string, gs: Record<string, number> = { dice: 1, fish: 1 }) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: gs, name });
    await flush();
    return { ch, got };
  }
  const lobbies: any[] = [];
  host.on('lobby', (l) => lobbies.push(l));
  return { net, store, clock, host, join, lobbies };
}

async function running() {
  const r = room();
  r.host.chooseGame('fish', { rounds: 5 });
  const ana = await r.join('Ana');
  assert.deepEqual(r.host.start(), { ok: true });
  await flush();
  return { ...r, ana };
}

test('late join during a match waits', async () => {
  const { host, join } = await running();
  const bo = await join('Bo');
  assert.equal(bo.got[0].t, 'welcome');
  assert.equal(bo.got[0].seat, 'p2');
  assert.equal(bo.got[0].lobby.status, 'running');
  assert.deepEqual(bo.got[0].lobby.matchPlayers, ['p0', 'p1']);
  bo.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'bump', turnSeq: 0 });
  await flush();
  assert.deepEqual(bo.got.at(-1), { t: 'rejected', code: 'not_seated' });
  host.move('bump');
  await flush();
  assert.equal(bo.got.some((m) => m.t === 'update'), false);
});

test('waiting seat move is not_seated', async () => {
  const { host, join } = await running();
  const bo = await join('Bo');
  bo.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'bump', turnSeq: 0 });
  await flush();
  assert.deepEqual(bo.got.at(-1), { t: 'rejected', code: 'not_seated' });
});

test('waiting seat leaving during a match is removed', async () => {
  const { host, join, net, ana } = await running();
  const bo = await join('Bo');
  const before = ana.got.filter((m) => m.t === 'update').length;
  net.drop(bo.ch.peerId);
  await flush();
  assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0', 'p1']);
  assert.equal(host.lobby().status, 'running');
  assert.equal(ana.got.filter((m) => m.t === 'update').length, before);
});

test('playAgain', async () => {
  const { host, join } = await running();
  assert.deepEqual(host.playAgain(), { ok: false, reason: 'no_result' });
  const bo = await join('Bo');
  host.move('bump');
  await flush();
  assert.equal(host.lobby().status, 'result');
  assert.deepEqual(host.playAgain(), { ok: true });
  await flush();
  const m = host.matchState()!;
  assert.equal(m.turnSeq, 0);
  assert.equal(m.gameId, 'fish');
  assert.equal((m.options as any).rounds, 5);
  assert.deepEqual(m.players.map((p) => p.id), ['p0', 'p1', 'p2']);
  assert.equal(bo.got.some((x) => x.t === 'update'), true);
});

test('playAgain refusals from the latecomer', async () => {
  const r = room();
  r.host.chooseGame('dice');
  await r.join('Ana');
  r.host.start();
  await r.join('Bo');
  r.host.move('bump');
  await flush();
  assert.deepEqual(r.host.playAgain(), { ok: false, reason: 'too_many_players' });

  const s = room();
  s.host.chooseGame('fish');
  await s.join('Ana');
  s.host.start();
  await s.join('Bo', { dice: 1 });
  s.host.move('bump');
  await flush();
  assert.deepEqual(s.host.playAgain(), { ok: false, reason: 'missing_game' });
});

test('backToRoom after result', async () => {
  const { host, join, net, store, lobbies, ana } = await running();
  const bo = await join('Bo');
  host.move('bump');
  await flush();
  net.drop(ana.ch.peerId);
  await flush();
  const n = lobbies.length;
  assert.deepEqual(host.backToRoom(), { ok: true });
  await flush();
  assert.equal(lobbies.length, n + 1);
  const l = host.lobby();
  assert.equal(l.status, 'none');
  assert.deepEqual(l.matchPlayers, []);
  assert.equal(l.gameId, 'fish');
  assert.deepEqual(l.seats.map((s) => s.id), ['p0', 'p2']);
  assert.equal(bo.got.at(-1).t, 'lobby');
  const rec = JSON.parse((await store.get(hostStorageKey('ABC234')))!);
  assert.equal(rec.match, null);
});

test('backToRoom drops offline seats', async () => {
  const { host, net, ana } = await running();
  host.move('bump');
  await flush();
  net.drop(ana.ch.peerId);
  await flush();
  assert.deepEqual(host.lobby().seats.map((s) => [s.id, s.connected]), [['p0', true], ['p1', false]]);
  assert.deepEqual(host.backToRoom(), { ok: true });
  assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0']);
});

test('clearing a finished match by chooseGame drops offline seats too', async () => {
  const { host, net, ana } = await running();
  host.move('bump');
  await flush();
  net.drop(ana.ch.peerId);
  await flush();
  assert.deepEqual(host.chooseGame('dice'), { ok: true });
  assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0']);
});

test('backToRoom while running is End game', async () => {
  const { host, ana, store } = await running();
  const before = ana.got.filter((m) => m.t === 'update').length;
  assert.deepEqual(host.backToRoom(), { ok: true });
  await flush();
  assert.equal(host.matchState(), null);
  assert.equal(ana.got.filter((m) => m.t === 'update').length, before);
  assert.equal(ana.got.at(-1).t, 'lobby');
  assert.equal(ana.got.at(-1).lobby.status, 'none');
  assert.deepEqual(ana.got.at(-1).lobby.matchPlayers, []);
  const rec = JSON.parse((await store.get(hostStorageKey('ABC234')))!);
  assert.equal(rec.match, null);
});

test('backToRoom with no match', async () => {
  const { host } = room();
  assert.deepEqual(host.backToRoom(), { ok: false, reason: 'no_match' });
});

test('two games in a row in one room', async () => {
  const { host, join } = room();
  host.chooseGame('dice');
  await join('Ana');
  assert.deepEqual(host.start(), { ok: true });
  assert.deepEqual(host.backToRoom(), { ok: true });
  assert.deepEqual(host.chooseGame('fish'), { ok: true });
  assert.deepEqual(host.start(), { ok: true });
  assert.equal(host.matchState()!.gameId, 'fish');
});

test('presence works without a match', async () => {
  const { host, join } = room();
  const ana = await join('Ana');
  assert.equal(host.lobby().status, 'none');
  host.presence({ hi: 1 });
  await flush();
  assert.deepEqual(ana.got.at(-1), { t: 'presence', from: 'p0', data: { hi: 1 } });
});

const counter: GameDefinition<{ n: number }> = {
  id: 'count', version: 1, minPlayers: 2, maxPlayers: 6, options: [],
  setup: () => ({ n: 0 }),
  moves: { bump: (s) => ({ state: { n: s.n + 1 } }) },
  view: (s) => s,
  currentPlayers: () => ['p0'],
  result: () => null,
};

test('waiting seat in an advanced running match gets not_seated, not stale', async () => {
  const net = createMemoryNetwork();
  const host = createHostSession({
    games: [counter], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('count');
  const join = async (name: string) => {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { count: 1 }, name });
    await flush();
    return { ch, got };
  };
  await join('Ana');
  host.start();
  host.move('bump');
  host.move('bump');
  assert.equal(host.matchState()!.turnSeq, 2);
  const bo = await join('Bo');
  bo.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'bump', turnSeq: 0 });
  await flush();
  assert.deepEqual(bo.got.at(-1), { t: 'rejected', code: 'not_seated' });
});

// `bid` is per-player and only checked while `mode` is 'bids'; null is not allowed.
const bidding: GameDefinition<{ n: number }> = {
  ...simple('bid', 2, 6),
  options: [
    { kind: 'choice', key: 'mode', label: 'Mode', default: 'plain', choices: [{ value: 'plain', label: 'Plain' }, { value: 'bids', label: 'Bids' }] },
    { kind: 'number', key: 'bid', label: 'Bid', min: 1, max: 9, step: 1, default: null, perPlayer: true, visibleWhen: { key: 'mode', in: ['bids'] } },
  ],
};

test('playAgain checks the match options against the new roster', async () => {
  const net = createMemoryNetwork();
  const host = createHostSession({
    games: [bidding], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  const join = async (name: string) => {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { bid: 1 }, name });
    await flush();
    return { ch, got };
  };
  await join('Ana');
  const cy = await join('Cy');
  // Chosen while p2 (Cy) is present, so the room's values hold a bid for p2.
  assert.deepEqual(host.chooseGame('bid', { mode: 'bids', bid: { p0: 1, p1: 2, p2: 3 } }), { ok: true });
  net.drop(cy.ch.peerId);
  await flush();
  assert.deepEqual(host.start(), { ok: true });
  assert.deepEqual(Object.keys((host.matchState()!.options as any).bid), ['p0', 'p1']);
  host.move('bump');
  await flush();
  // A newcomer takes id p2; the finished match has no bid for p2.
  await join('Di');
  const before = host.matchState();
  assert.deepEqual(host.playAgain(), { ok: false, reason: 'invalid_options' });
  assert.equal(host.matchState(), before);
});

const timedGame = (): GameDefinition<{ cur: number; out: string[] }> => {
  const order = ['p0', 'p1', 'p2'];
  const next = (s: { cur: number; out: string[] }) => {
    let c = s.cur;
    do c = (c + 1) % 3; while (s.out.includes(order[c]!));
    return c;
  };
  return {
    id: 'trio', version: 1, minPlayers: 2, maxPlayers: 6, options: [],
    setup: () => ({ cur: 0, out: [] }),
    moves: { pass: (s) => ({ state: { ...s, cur: next(s) } }) },
    view: (s) => s,
    currentPlayers: (s) => [order[s.cur]!],
    result: () => null,
    turnTimeoutMs: () => 10_000,
    onTimeout: (s) => ({ state: { ...s, cur: next(s) } }),
    onResign: (s, ctx) => {
      const out = [...s.out, ctx.player];
      const st = { cur: s.cur, out };
      return { state: order[s.cur] === ctx.player ? { ...st, cur: next(st) } : st };
    },
  };
};

test('a resigned player who disconnects does not pause the timer; an active one does', async () => {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [timedGame()], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('trio');
  const join = async (name: string) => {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { trio: 1 }, name });
    await flush();
    return { ch, got };
  };
  const ana = await join('Ana');
  const bo = await join('Bo');
  assert.deepEqual(host.start(), { ok: true });
  await flush();
  bo.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'resign', turnSeq: 0 });
  await flush();
  assert.deepEqual(host.matchState()!.left, ['p2']);
  net.drop(bo.ch.peerId);
  await flush();
  assert.equal(host.snapshot()!.timer.paused, false);
  const seq = host.matchState()!.turnSeq;
  clock.advance(10_000);
  assert.equal(host.matchState()!.turnSeq, seq + 1);
  net.drop(ana.ch.peerId);
  await flush();
  assert.equal(host.snapshot()!.timer.paused, true);
  clock.advance(60_000);
  assert.equal(host.matchState()!.turnSeq, seq + 1);
});

test('a resigned offline player of a running match keeps their seat at capacity', async () => {
  const net = createMemoryNetwork();
  const host = createHostSession({
    games: [timedGame()], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('trio');
  const join = async (name: string) => {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { trio: 1 }, name });
    await flush();
    return { ch, got };
  };
  await join('Ana');
  const bo = await join('Bo');
  assert.deepEqual(host.start(), { ok: true });
  await flush();
  bo.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'resign', turnSeq: 0 });
  await flush();
  net.drop(bo.ch.peerId);
  await flush();
  for (const n of ['W1', 'W2', 'W3']) await join(n);
  assert.equal(host.lobby().seats.length, 6);
  const late = await join('Late');
  assert.deepEqual([late.got[0].t, late.got[0].reason], ['refused', 'room_full']);
  assert.ok(host.lobby().seats.some((s) => s.id === 'p2'));
});

test('a retained offline non-player does not pause the replayed match timer', async () => {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const timed: GameDefinition<{ n: number }> = { ...simple('tfish', 2, 6), turnTimeoutMs: () => 10_000 };
  const host = createHostSession({
    games: [timed], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tfish');
  const join = async (name: string) => {
    const ch: Channel = await net.guest().connect('ABC234');
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { tfish: 1 }, name });
    await flush();
    return { ch };
  };
  const ana = await join('Ana');
  host.start();
  host.move('bump');
  net.drop(ana.ch.peerId);
  await flush();
  await join('Bo');
  assert.deepEqual(host.playAgain(), { ok: true });
  assert.deepEqual(host.lobby().seats.map((s) => [s.id, s.connected]), [['p0', true], ['p1', false], ['p2', true]]);
  assert.deepEqual(host.lobby().matchPlayers, ['p0', 'p2']);
  assert.equal(host.snapshot()!.timer.paused, false);
  clock.advance(4000);
  assert.equal(host.snapshot()!.timer.remainingMs, 6000);
});

test('clearing a finished match by setOptions drops offline seats too', async () => {
  const { host, net, ana } = await running();
  host.move('bump');
  await flush();
  net.drop(ana.ch.peerId);
  await flush();
  assert.deepEqual(host.setOptions({ rounds: 2 }), { ok: true });
  assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0']);
});
