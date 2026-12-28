import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import { hostStorageKey, restoreHostSession } from '../src/persist.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import type { LobbyInfo, PlayerSnapshot } from '../src/protocol.ts';
import type { GameDefinition } from '../src/types.ts';
import type { Channel } from '../src/transport.ts';

// Anyone may `bump`; p0's `end` finishes the match. A timer runs while the match does.
const free: GameDefinition<{ n: number; ids: string[]; done: boolean }> = {
  id: 'free', version: 1, minPlayers: 2, maxPlayers: 6,
  options: [
    { kind: 'choice', key: 'mode', label: 'Mode', default: 'plain', choices: [{ value: 'plain', label: 'Plain' }, { value: 'bids', label: 'Bids' }] },
    { kind: 'number', key: 'bid', label: 'Bid', min: 1, max: 9, step: 1, default: null, perPlayer: true, visibleWhen: { key: 'mode', in: ['bids'] } },
  ],
  setup: ({ players }) => ({ n: 0, ids: players.map((p) => p.id), done: false }),
  moves: {
    bump: (s) => ({ state: { ...s, n: s.n + 1 } }),
    end: (s, _a, ctx) => (ctx.player === 'p0' ? { state: { ...s, done: true } } : { rejected: { code: 'host_only' } }),
  },
  view: (s) => s,
  currentPlayers: (s) => s.ids,
  result: (s) => (s.done ? { winners: ['p0'], reason: 'end' } : null),
  turnTimeoutMs: () => 30_000,
};

function room(store = createMemoryStore(), clock = createFakeClock()) {
  const net = createMemoryNetwork();
  const host = createHostSession({
    games: [free], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('free');
  async function join(name: string, extra: Record<string, unknown> = {}) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { free: 1 }, name, ...extra });
    await flush();
    return { ch, got, token: got[0]?.token as string };
  }
  return { net, store, clock, host, join };
}

const lastRejection = (got: any[]) => got.filter((m) => m.t === 'rejected').at(-1)?.code;

test('C1: a delayed move or resign from an ended match cannot reach the next one (backToRoom -> start)', async () => {
  const { host, join } = room();
  const ana = await join('Ana');
  assert.deepEqual(host.start(), { ok: true });
  const first = host.matchState()!.matchId;
  assert.equal(host.lobby().matchId, first);
  assert.equal(host.snapshot()!.matchId, first);
  assert.deepEqual(host.backToRoom(), { ok: true });
  assert.equal(host.lobby().matchId, null);
  assert.deepEqual(host.start(), { ok: true });
  const second = host.matchState()!.matchId;
  assert.notEqual(second, first);
  assert.equal(host.matchState()!.turnSeq, 0);
  ana.ch.send({ t: 'move', matchId: first, name: 'bump', turnSeq: 0 });
  await flush();
  assert.equal(lastRejection(ana.got), 'wrong_match');
  ana.ch.send({ t: 'move', matchId: first, name: 'resign', turnSeq: 0 });
  await flush();
  assert.equal(lastRejection(ana.got), 'wrong_match');
  assert.equal(host.matchState()!.turnSeq, 0);
  assert.deepEqual(host.matchState()!.left, []);
  ana.ch.send({ t: 'move', matchId: second, name: 'bump', turnSeq: 0 });
  await flush();
  assert.equal(host.matchState()!.turnSeq, 1);
});

test('C1: a delayed resign from a finished match cannot reach its replay (playAgain)', async () => {
  const { host, join } = room();
  const ana = await join('Ana');
  host.start();
  const first = host.matchState()!.matchId;
  host.move('end');
  await flush();
  assert.deepEqual(host.playAgain(), { ok: true });
  await flush();
  assert.notEqual(host.matchState()!.matchId, first);
  ana.ch.send({ t: 'move', matchId: first, name: 'resign', turnSeq: 0 });
  await flush();
  assert.equal(lastRejection(ana.got), 'wrong_match');
  assert.deepEqual(host.matchState()!.left, []);
  assert.equal(host.matchState()!.result, null);
  const upd = ana.got.filter((m) => m.t === 'update').at(-1);
  assert.equal(upd.snapshot.matchId, host.matchState()!.matchId);
});

test('C1: match ids are fresh random ids; restoring an older record never reissues one', async () => {
  const store = createMemoryStore();
  const a = room(store);
  await a.join('Ana');
  a.host.start();
  const first = a.host.matchState()!.matchId;
  assert.match(first, /^[0-9a-f]{32}$/);
  await a.host.persistNow();
  const older = (await store.get(hostStorageKey('ABC234')))!;
  a.host.backToRoom();
  a.host.start();
  const second = a.host.matchState()!.matchId;
  assert.notEqual(second, first);
  await a.host.close();
  // Killed before the newest save landed: the store still holds the record from the first match.
  await store.set(hostStorageKey('ABC234'), older);
  assert.equal(JSON.parse(older).matchEpoch, undefined);
  const net2 = createMemoryNetwork();
  const restored = (await restoreHostSession({
    games: [free], roomCode: 'ABC234', hostName: 'Host', transport: net2.host('ABC234'),
    store, clock: createFakeClock(), connectionMode: 'auto',
  }))!;
  assert.equal(restored.matchState()!.matchId, first);
  restored.backToRoom();
  const ch = await net2.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { free: 1 }, name: 'Bo' });
  await flush();
  assert.deepEqual(restored.start(), { ok: true });
  const third = restored.matchState()!.matchId;
  assert.equal(new Set([first, second, third]).size, 3);
});

test('I5: options given after a result are checked against the seats that remain (setOptions and chooseGame)', async () => {
  for (const call of ['setOptions', 'chooseGame'] as const) {
    for (const passed of [{ p0: 5, p1: 6 }, { p0: 1, p1: 2, p2: 3 }] as Record<string, number>[]) {
      const { net, host, join } = room();
      await join('Ana');
      const cy = await join('Cy');
      host.chooseGame('free', { mode: 'bids', bid: { p0: 1, p1: 2, p2: 3 } });
      host.start();
      host.move('end');
      await flush();
      net.drop(cy.ch.peerId);
      await flush();
      const v = { mode: 'bids', bid: passed };
      // Connected-only bids are enough, and a departed player's bid passed back in is dropped with its seat.
      assert.deepEqual(call === 'setOptions' ? host.setOptions(v) : host.chooseGame('free', v), { ok: true }, call);
      assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0', 'p1']);
      await join('Di');
      assert.deepEqual(host.lobby().options, { mode: 'bids', bid: { p0: passed.p0, p1: passed.p1, p2: null } }, call);
    }
  }
});

test('I1: a reconnect spanning two matches gets a new seat, drops the old snapshot first, cannot move while waiting', async () => {
  const { net, clock, host, join } = room();
  const g = createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'Gil', games: { free: 1 }, store: createMemoryStore(), clock,
    heartbeatTimeoutMs: 1e9, heartbeatIntervalMs: 1e9,
  });
  const seats: string[] = [];
  g.on('seat', (s) => seats.push(s));
  assert.deepEqual(await g.connect(), { ok: true, seat: 'p1' });
  assert.equal(g.seat(), 'p1');
  host.start();
  await flush();
  assert.equal(g.snapshot()!.you, 'p1');
  net.drop('mem-1');
  await flush();
  // Match 1 ends without Gil, whose offline seat goes; Bo takes p1 and match 2 starts.
  host.backToRoom();
  await join('Bo');
  assert.deepEqual(host.start(), { ok: true });
  const seen: Array<[string, PlayerSnapshot | null, string | null]> = [];
  g.on('connection', (c) => seen.push([`connection:${c}`, g.snapshot(), g.seat()]));
  g.on('lobby', () => seen.push(['lobby', g.snapshot(), g.seat()]));
  clock.advance(1000);
  await flush();
  assert.equal(g.connection(), 'peered');
  assert.equal(g.seat(), 'p2');
  assert.deepEqual(seats, ['p1', 'p2']);
  assert.deepEqual(seen[0], ['connection:peered', null, 'p2']);
  assert.deepEqual(seen.slice(1).map((x) => x[0]), seen.slice(1).map(() => 'lobby'));
  assert.ok(seen.every(([, snap, seat]) => snap === null && seat === 'p2'));
  assert.equal(g.lobby()!.status, 'running');
  assert.deepEqual(g.lobby()!.matchPlayers, ['p0', 'p1']);
  const rejected: string[] = [];
  g.on('rejected', (c) => rejected.push(c));
  g.move('bump');
  await flush();
  assert.equal(host.matchState()!.turnSeq, 0);
  assert.deepEqual(rejected, []);
  g.close();
});

test('I4: snapshot seats list the match players only; finished-match names survive their seat eviction', async () => {
  const { net, host, join } = room();
  const ana = await join('Ana');
  host.start();
  host.move('end');
  await flush();
  net.drop(ana.ch.peerId);
  await flush();
  const bo = await join('Bo');
  assert.deepEqual(host.playAgain(), { ok: true });
  await flush();
  assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0', 'p1', 'p2']);
  assert.deepEqual(host.snapshot()!.seats.map((s) => s.id), ['p0', 'p2']);
  assert.deepEqual(bo.got.filter((m) => m.t === 'update').at(-1).snapshot.seats.map((s: any) => s.id), ['p0', 'p2']);

  // Finish the replay with Bo offline, then fill the room until Bo's seat is evicted.
  host.move('end');
  await flush();
  net.drop(bo.ch.peerId);
  await flush();
  // C, D, E fill the room; F evicts Ana's old seat p1 and G evicts Bo's p2 (a match id, so G gets p6).
  for (const n of ['C', 'D', 'E', 'F', 'G']) await join(n);
  assert.deepEqual(host.lobby().seats.map((s) => s.id), ['p0', 'p1', 'p3', 'p4', 'p5', 'p6']);
  assert.deepEqual(host.snapshot()!.seats, [
    { id: 'p0', name: 'Host', connected: true },
    { id: 'p2', name: 'Bo', connected: false },
  ]);
});

test('I5: per-player values leave with their seat; lobby, canPlayAgain, playAgain and the save agree', async () => {
  const { net, store, host, join } = room();
  await join('Ana');
  const cy = await join('Cy');
  assert.deepEqual(host.chooseGame('free', { mode: 'bids', bid: { p0: 1, p1: 2, p2: 3 } }), { ok: true });
  net.drop(cy.ch.peerId);
  await flush();
  // Before any match: a newcomer reusing p2 does not inherit Cy's bid.
  const di = await join('Di');
  assert.deepEqual(host.lobby().options, { mode: 'bids', bid: { p0: 1, p1: 2, p2: null } });
  assert.deepEqual(host.canStart(), { ok: false, reason: 'invalid_options' });
  net.drop(di.ch.peerId);
  await flush();
  await host.persistNow();
  assert.deepEqual(JSON.parse((await store.get(hostStorageKey('ABC234')))!).options, { mode: 'bids', bid: { p0: 1, p1: 2 } });

  assert.deepEqual(host.start(), { ok: true });
  host.move('end');
  await flush();
  assert.deepEqual(host.canPlayAgain(), { ok: true });
  const eli = await join('Eli');
  assert.equal(eli.got[0].seat, 'p2');
  assert.deepEqual(host.lobby().options, { mode: 'bids', bid: { p0: 1, p1: 2, p2: null } });
  assert.deepEqual(host.canPlayAgain(), { ok: false, reason: 'invalid_options' });
  const before = host.matchState();
  assert.deepEqual(host.playAgain(), { ok: false, reason: 'invalid_options' });
  assert.equal(host.matchState(), before);
  assert.deepEqual(host.setOptions({ mode: 'bids', bid: { p0: 1, p1: 2, p2: 4 } }), { ok: true });
  assert.deepEqual(host.start(), { ok: true });
  assert.deepEqual(host.matchState()!.options, { mode: 'bids', bid: { p0: 1, p1: 2, p2: 4 } });
  await host.persistNow();
  const net2 = createMemoryNetwork();
  const restored = (await restoreHostSession({
    games: [free], roomCode: 'ABC234', hostName: 'Host', transport: net2.host('ABC234'),
    store, clock: createFakeClock(), connectionMode: 'auto',
  }))!;
  assert.deepEqual(restored.lobby().options, { mode: 'bids', bid: { p0: 1, p1: 2, p2: 4 } });
});

test('I5: canPlayAgain answers exactly like playAgain', async () => {
  const { host, join } = room();
  assert.deepEqual(host.canPlayAgain(), { ok: false, reason: 'no_result' });
  await join('Ana');
  host.start();
  assert.deepEqual(host.canPlayAgain(), { ok: false, reason: 'no_result' });
  host.move('end');
  assert.deepEqual(host.canPlayAgain(), { ok: true });
  assert.deepEqual(host.playAgain(), { ok: true });
  await host.close();
  assert.deepEqual(host.canPlayAgain(), { ok: false, reason: 'closed' });
});

test('I6: a returning match player without the running game is refused game_mismatch; the room carries on', async () => {
  const { net, host, join } = room();
  const ana = await join('Ana');
  host.start();
  await flush();
  net.drop(ana.ch.peerId);
  await flush();
  const paused = host.snapshot()!.timer;
  assert.equal(paused.paused, true);
  const back = await join('Ana', { token: ana.token, games: {} });
  assert.deepEqual(back.got, [{ t: 'refused', reason: 'game_mismatch' }]);
  const old = await join('Ana', { token: ana.token, games: { free: 2 } });
  assert.deepEqual(old.got, [{ t: 'refused', reason: 'game_mismatch' }]);
  assert.deepEqual(host.lobby().seats.map((s) => [s.id, s.connected]), [['p0', true], ['p1', false]]);
  assert.deepEqual(host.snapshot()!.timer, paused);
  assert.deepEqual(host.backToRoom(), { ok: true });
  // Without a running match the same token-less-game hello is welcome (as a new seat: the offline one left with the match).
  const later = await join('Ana', { token: ana.token, games: {} });
  assert.equal(later.got[0].t, 'welcome');
});

test('I6: a returning waiting seat is not checked against the running game', async () => {
  const { host, join } = room();
  await join('Ana');
  host.start();
  const bo = await join('Bo');
  const again = await join('Bo', { token: bo.token, games: {} });
  assert.equal(again.got[0].t, 'welcome');
  assert.equal(again.got[0].seat, 'p2');
});

test('I7: a host update listener that returns to the room still publishes the result first', async () => {
  const { host, join } = room();
  const ana = await join('Ana');
  host.start();
  await flush();
  const lobbies: LobbyInfo[] = [];
  host.on('lobby', (l) => lobbies.push(l));
  host.on('update', (s) => { if (s.result) host.backToRoom(); });
  const from = ana.got.length;
  host.move('end');
  await flush();
  assert.deepEqual(lobbies.map((l) => l.status), ['result', 'none']);
  const after = ana.got.slice(from).map((m) => (m.t === 'lobby' ? `lobby:${m.lobby.status}` : m.t === 'update' ? `update:${m.snapshot.result ? 'result' : 'play'}` : m.t));
  assert.deepEqual(after, ['update:result', 'lobby:result', 'lobby:none']);
});

test('I7: a host update listener that replays at once still publishes the result first', async () => {
  const { host, join } = room();
  const ana = await join('Ana');
  host.start();
  await flush();
  const first = host.matchState()!.matchId;
  const lobbies: LobbyInfo[] = [];
  const updates: PlayerSnapshot[] = [];
  host.on('lobby', (l) => lobbies.push(l));
  let replayed = false;
  host.on('update', (s) => {
    updates.push(s);
    if (s.result && !replayed) { replayed = true; assert.deepEqual(host.playAgain(), { ok: true }); }
  });
  const from = ana.got.length;
  host.move('end');
  await flush();
  const second = host.matchState()!.matchId;
  assert.deepEqual(lobbies.map((l) => [l.status, l.matchId]), [['result', first], ['running', second]]);
  assert.deepEqual(updates.map((u) => [u.matchId, u.result !== null]), [[first, true], [second, false]]);
  const after = ana.got.slice(from).map((m) => (m.t === 'lobby' ? `lobby:${m.lobby.status}` : m.t === 'update' ? `update:${m.snapshot.matchId === first ? 1 : 2}` : m.t));
  assert.deepEqual(after, ['update:1', 'lobby:result', 'lobby:running', 'update:2']);
});

test('a fresh room is saved at creation', async () => {
  const store = createMemoryStore();
  const net = createMemoryNetwork();
  createHostSession({
    games: [free], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  await flush();
  const restored = await restoreHostSession({
    games: [free], roomCode: 'ABC234', hostName: 'Host', transport: createMemoryNetwork().host('ABC234'),
    store, clock: createFakeClock(), connectionMode: 'auto',
  });
  assert.ok(restored);
  assert.deepEqual(restored.lobby().seats.map((s) => s.id), ['p0']);
});

test('a refused option change after a result still publishes the cleared match', async () => {
  for (const call of ['chooseGame', 'setOptions'] as const) {
    const { store, host, join } = room();
    const ana = await join('Ana');
    host.start();
    host.move('end');
    await flush();
    assert.equal(ana.got.filter((m) => m.t === 'lobby').at(-1).lobby.status, 'result');
    const from = ana.got.length;
    const bad = { mode: 'nope' };
    const r = call === 'chooseGame' ? host.chooseGame('free', bad) : host.setOptions(bad);
    assert.equal(r.ok, false, call);
    if (call === 'chooseGame') assert.equal((r as any).reason, 'invalid_options');
    assert.equal(host.lobby().status, 'none');
    await flush();
    assert.equal(ana.got.filter((m) => m.t === 'lobby').at(-1).lobby.status, 'none', call);
    const rec = JSON.parse((await store.get(hostStorageKey('ABC234')))!);
    assert.equal(rec.match, null);
    assert.equal(ana.got.slice(from).filter((m) => m.t === 'lobby').length, 1, call);
  }
});
