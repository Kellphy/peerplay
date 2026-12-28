import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession, MAX_SEATS } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import type { GameDefinition } from '../src/types.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel } from '../src/transport.ts';

function setup() {
  const net = createMemoryNetwork();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe');
  async function join(name = 'Ana', gameVersion = 1) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': gameVersion }, name });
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

test('start rules', async () => {
  const { host, join } = setup();
  assert.deepEqual(host.start(), { ok: false, reason: 'too_few_players' });
  await join();
  assert.deepEqual(host.start(), { ok: true });
  assert.deepEqual(host.start(), { ok: false, reason: 'match_running' });
  assert.deepEqual(host.setOptions({}), { ok: false, errors: ['match_running'] });
});

const simple = (id: string, minPlayers: number, maxPlayers: number): GameDefinition<{ n: number }> => ({
  id, version: 1, minPlayers, maxPlayers,
  options: [{ kind: 'number', key: 'rounds', label: 'Rounds', default: 3, min: 1, max: 9, step: 1 }],
  setup: () => ({ n: 0 }),
  moves: { bump: (s) => ({ state: { n: s.n + 1 } }) },
  view: (s) => s,
  currentPlayers: () => ['p0'],
  result: () => null,
});

function room() {
  const net = createMemoryNetwork();
  const games = [simple('dice', 2, 2), simple('fish', 2, 6), simple('solo', 1, 1)];
  const host = createHostSession({
    games, roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  async function join(name: string, gs: Record<string, number> = { dice: 1, fish: 1, solo: 1 }, protocol = PROTOCOL_VERSION) {
    const ch: Channel = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol, games: gs, name });
    await flush();
    return { ch, got };
  }
  return { net, host, join };
}

test('new room has no game', () => {
  const { host } = room();
  const l = host.lobby();
  assert.deepEqual(
    { gameId: l.gameId, gameVersion: l.gameVersion, status: l.status, options: l.options, matchPlayers: l.matchPlayers },
    { gameId: null, gameVersion: null, status: 'none', options: {}, matchPlayers: [] },
  );
});

test('chooseGame sets game and default options and broadcasts', async () => {
  const { host, join } = room();
  const a = await join('A');
  assert.deepEqual(host.chooseGame('fish'), { ok: true });
  await flush();
  const l = a.got.at(-1);
  assert.equal(l.t, 'lobby');
  assert.equal(l.lobby.gameId, 'fish');
  assert.equal(l.lobby.gameVersion, 1);
  assert.deepEqual(host.lobby().options, { rounds: 3 });
});

test('chooseGame unknown id and invalid options', () => {
  const { host } = room();
  assert.deepEqual(host.chooseGame('nope'), { ok: false, reason: 'unknown_game' });
  const r = host.chooseGame('fish', { rounds: 99 });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.reason, 'invalid_options');
  assert.ok(!r.ok && Array.isArray(r.errors) && r.errors.length > 0);
  assert.equal(host.lobby().gameId, null);
});

test('start refusals, lacking and canStart agree with start for every reason', async () => {
  const check = (host: ReturnType<typeof room>['host'], reason: string | null) => {
    const c = host.canStart();
    const s = host.start();
    assert.deepEqual(c, s);
    assert.deepEqual(s, reason === null ? { ok: true } : { ok: false, reason });
  };
  {
    const { host } = room();
    check(host, 'no_game');
    assert.deepEqual(host.canStart('nope'), { ok: false, reason: 'unknown_game' });
  }
  {
    const { host } = room();
    host.chooseGame('fish');
    check(host, 'too_few_players');
  }
  {
    const { host, join } = room();
    await join('A');
    await join('B');
    host.chooseGame('dice');
    check(host, 'too_many_players');
  }
  {
    const { host, join } = room();
    await join('A', { fish: 1 });
    host.chooseGame('dice');
    assert.deepEqual(host.lacking('dice'), ['p1']);
    assert.deepEqual(host.lacking('fish'), []);
    check(host, 'missing_game');
  }
  {
    const { host, join } = room();
    await join('A', { dice: 2 });
    host.chooseGame('dice');
    assert.deepEqual(host.lacking('dice'), ['p1']);
    check(host, 'missing_game');
  }
  {
    const { host } = room();
    host.chooseGame('solo');
    check(host, null);
    assert.deepEqual(host.canStart(), { ok: false, reason: 'match_running' });
    assert.deepEqual(host.chooseGame('fish'), { ok: false, reason: 'match_running' });
    assert.deepEqual(host.setOptions({}), { ok: false, errors: ['match_running'] });
    host.close();
    check(host, 'closed');
  }
});

test('start uses connected seats only', async () => {
  const { net, host, join } = room();
  await join('A');
  const b = await join('B');
  host.chooseGame('fish');
  net.drop(b.ch.peerId);
  await flush();
  assert.deepEqual(host.start(), { ok: true });
  assert.deepEqual(host.lobby().matchPlayers, ['p0', 'p1']);
  assert.equal(host.lobby().status, 'running');
});

test('hello checks only protocol', async () => {
  const { net, host, join } = room();
  host.chooseGame('dice');
  const old = await join('Old', { dice: 1 }, 1);
  assert.deepEqual(old.got[0], { t: 'refused', reason: 'version_mismatch' });
  const v1 = await net.guest().connect('ABC234');
  const v1got: any[] = [];
  v1.onMessage((m) => v1got.push(m));
  v1.send({ t: 'hello', protocol: 1, gameId: 'dice', gameVersion: 1, name: 'Old' });
  await flush();
  assert.deepEqual(v1got, [{ t: 'refused', reason: 'version_mismatch' }]);
  const none = await join('None', {});
  assert.equal(none.got[0].t, 'welcome');
  assert.equal(host.lobby().seats.length, 2);
});

test('room cap is 6 whatever game is chosen', async () => {
  const { host, join } = room();
  host.chooseGame('dice');
  for (let i = 0; i < 5; i++) await join('G' + i);
  assert.equal(host.lobby().seats.length, 6);
  const x = await join('late');
  assert.deepEqual(x.got[0], { t: 'refused', reason: 'room_full' });
});

test('duplicate game ids throw', () => {
  const net = createMemoryNetwork();
  assert.throws(() => createHostSession({
    games: [simple('dice', 2, 2), simple('dice', 2, 2)], roomCode: 'ABC234', hostName: 'Host',
    transport: net.host('ABC234'), store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto',
  }));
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

  a.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'place', args: { cell: 0 }, turnSeq: 0 });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'rejected', code: 'stale' });
  assert.equal(host.matchState()!.turnSeq, 1);

  a.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'place', args: { cell: 0 }, turnSeq: 1 });
  a.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'place', args: { cell: 0 }, turnSeq: 1 });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'rejected', code: 'stale' });
  assert.equal(host.matchState()!.turnSeq, 2);
});

test('move before start is rejected', async () => {
  const { host, join } = setup();
  const a = await join();
  assert.deepEqual(host.move('place', { cell: 0 }), { code: 'not_started' });
  a.ch.send({ t: 'move', matchId: 'none', name: 'place', args: { cell: 0 }, turnSeq: 0 });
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


function pickGame(throwOn: number): GameDefinition<{ n: number }> {
  return {
    id: 'pick', version: 1, minPlayers: 2, maxPlayers: 2, options: [],
    setup: () => ({ n: 0 }),
    moves: {
      bump: (s, args) => {
        if ((args as { v: number }).v === throwOn) throw new Error('boom');
        return { state: { n: s.n + 1 } };
      },
    },
    view: (s) => s,
    currentPlayers: () => ['p0', 'p1'],
    result: () => null,
  };
}

function setupWith(game: GameDefinition<any>, extra: Record<string, unknown> = {}) {
  const net = createMemoryNetwork();
  const host = createHostSession({
    games: [game], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1, ...extra,
  });
  host.chooseGame(game.id);
  async function join(name = 'G') {
    const ch = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { [game.id]: 1 }, name });
    await flush();
    return { ch, got };
  }
  return { host, join };
}

test('throwing move handler is rejected as invalid_move, match unchanged', async () => {
  const errors: unknown[] = [];
  const { host, join } = setupWith(pickGame(13), { onError: (e: unknown) => errors.push(e) });
  const a = await join();
  host.start();
  a.ch.send({ t: 'move', matchId: host.matchState()!.matchId, name: 'bump', args: { v: 13 }, turnSeq: 0 });
  await flush();
  assert.deepEqual(a.got.at(-1), { t: 'rejected', code: 'invalid_move' });
  assert.deepEqual(host.move('bump', { v: 13 }), { code: 'invalid_move' });
  assert.equal(host.matchState()!.turnSeq, 0);
  assert.equal(errors.length, 2);
  assert.equal(host.move('bump', { v: 1 }), null);
  assert.equal(host.matchState()!.turnSeq, 1);
});

test('throwing update callback does not starve guests', async () => {
  const { host, join } = setupWith(pickGame(-1));
  const a = await join();
  host.on('update', () => { throw new Error('cb'); });
  host.start();
  await flush();
  assert.equal(a.got.at(-1).t, 'update');
  assert.equal(host.move('bump', { v: 1 }), null);
  await flush();
  assert.equal(a.got.at(-1).snapshot.turnSeq, 1);
});

test('seats capped at 6 engine-wide', async () => {
  const big = { ...pickGame(-1), maxPlayers: 8 };
  const { host, join } = setupWith(big);
  for (let i = 0; i < 5; i++) await join('G' + i);
  assert.equal(host.lobby().seats.length, 6);
  const x = await join('late');
  assert.deepEqual(x.got[0], { t: 'refused', reason: 'room_full' });
  assert.equal(MAX_SEATS, 6);
});

test('long names are capped at 32 chars', async () => {
  const { host, join } = setup();
  await join('  ' + 'x'.repeat(50));
  assert.equal(host.lobby().seats[1]!.name.length, 32);
});

test('after close, start/move/setOptions do nothing', () => {
  const { host } = setup();
  host.close();
  host.close();
  assert.equal(host.start().ok, false);
  assert.equal(host.move('place', { cell: 0 })!.code, 'closed');
  assert.equal(host.setOptions({}).ok, false);
});

test('event to filter and hidden info', async () => {
  const game: GameDefinition<{ secrets: Record<string, string> }> = {
    id: 'sec', version: 1, minPlayers: 3, maxPlayers: 3, options: [],
    setup: ({ players }) => ({ secrets: Object.fromEntries(players.map((p) => [p.id, 's-' + p.id])) }),
    moves: { go: (s) => ({ state: s, events: [{ type: 'all' }, { type: 'only1', to: ['p1'] }] }) },
    view: (s, viewer) => ({ mine: s.secrets[viewer] }),
    currentPlayers: () => ['p0'],
    result: () => null,
  };
  const { host, join } = setupWith(game);
  const a = await join('A');
  const b = await join('B');
  const hostEvents: string[][] = [];
  host.on('update', (_s, e) => hostEvents.push(e.map((x) => x.type)));
  host.start();
  await flush();
  assert.deepEqual(a.got.at(-1).snapshot.view, { mine: 's-p1' });
  assert.deepEqual(b.got.at(-1).snapshot.view, { mine: 's-p2' });
  assert.ok(!JSON.stringify(a.got.at(-1)).includes('s-p2'));
  host.move('go');
  await flush();
  assert.deepEqual(a.got.at(-1).events.map((e: any) => e.type), ['all', 'only1']);
  assert.deepEqual(b.got.at(-1).events.map((e: any) => e.type), ['all']);
  assert.deepEqual(hostEvents.at(-1), ['all']);
});

test('guest presence is relayed to other guests', async () => {
  const game = { ...pickGame(-1), minPlayers: 3, maxPlayers: 3 };
  const { join } = setupWith(game);
  const a = await join('A');
  const b = await join('B');
  a.ch.send({ t: 'presence', data: 'hey' });
  await flush();
  assert.deepEqual(b.got.at(-1), { t: 'presence', from: 'p1', data: 'hey' });
  assert.notEqual(a.got.at(-1).t, 'presence');
});

test('seats report the transport their guest is attached through, updated on reconnect', async () => {
  const net = createMemoryNetwork();
  const inner = net.host('ABC234');
  let kind: 'direct' | 'relay' = 'direct';
  const transport = {
    onChannel: (cb: (ch: Channel) => void) => inner.onChannel((ch) => cb({ ...ch, kind })),
    close: () => inner.close(),
  };
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport,
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe');
  const ch = await net.guest().connect('ABC234');
  const got: any[] = [];
  ch.onMessage((m) => got.push(m));
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana' });
  await flush();
  assert.equal(host.lobby().seats[0]!.transport, undefined);
  assert.equal(host.lobby().seats[1]!.transport, 'direct');
  assert.equal(got[0].lobby.seats[1].transport, 'direct');
  host.start();
  net.drop(ch.peerId);
  await flush();
  assert.equal(host.lobby().seats[1]!.transport, undefined);
  kind = 'relay';
  const ch2 = await net.guest().connect('ABC234');
  ch2.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana', token: got[0].token });
  await flush();
  assert.equal(host.lobby().seats[1]!.transport, 'relay');
  assert.equal(host.snapshot()!.seats[1]!.transport, 'relay');
});

test('memory channels leave seat transport unset', async () => {
  const { host, join } = setup();
  await join();
  assert.equal('transport' in host.lobby().seats[1]!, false);
});

test('a guest reconnecting during a match sends a fresh update to every player', async () => {
  const net = createMemoryNetwork();
  const inner = net.host('ABC234');
  let kind: 'direct' | 'relay' = 'direct';
  const transport = {
    onChannel: (cb: (ch: Channel) => void) => inner.onChannel((ch) => cb({ ...ch, kind })),
    close: () => inner.close(),
  };
  const game = { ...ticTacToe, maxPlayers: 3 };
  const host = createHostSession({
    games: [game], roomCode: 'ABC234', hostName: 'Host', transport,
    store: createMemoryStore(), clock: createFakeClock(), connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe');
  const join = async (name: string, token?: string) => {
    const ch = await net.guest().connect('ABC234');
    const got: any[] = [];
    ch.onMessage((m) => got.push(m));
    ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name, ...(token ? { token } : {}) });
    await flush();
    return { ch, got };
  };
  const a = await join('Ana');
  const b = await join('Bo');
  host.start();
  await flush();
  const hostSnaps: any[] = [];
  host.on('update', (s) => hostSnaps.push(s));
  net.drop(a.ch.peerId);
  await flush();
  kind = 'relay';
  b.got.length = 0;
  hostSnaps.length = 0;
  await join('Ana', a.got[0].token);
  const bUpdate = b.got.filter((m) => m.t === 'update').at(-1);
  assert.ok(bUpdate, 'other guest got an update');
  assert.equal(bUpdate.snapshot.seats[1].transport, 'relay');
  assert.equal(bUpdate.snapshot.seats[1].connected, true);
  assert.equal(hostSnaps.at(-1)?.seats[1].transport, 'relay');
});

const ender = (id: string, timer: boolean): GameDefinition<{ done: boolean }> => ({
  id, version: 1, minPlayers: 2, maxPlayers: 2, options: [],
  setup: () => ({ done: false }),
  moves: { end: () => ({ state: { done: true } }) },
  view: (s) => s,
  currentPlayers: () => ['p0'],
  result: (s) => (s.done ? { winners: ['p0'], reason: 'end' } : null),
  ...(timer ? { turnTimeoutMs: () => 1000, onTimeout: () => ({ state: { done: true } }) } : {}),
});

function resultRoom() {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const store = createMemoryStore();
  const host = createHostSession({
    games: [ender('a', false), ender('b', true)], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto', seed: 1,
  });
  const guest = createGuestSession({
    connector: net.guest(), roomCode: 'ABC234', name: 'G', games: { a: 1, b: 1 }, store: createMemoryStore(), clock,
  });
  const hostLobbies: string[] = [];
  host.on('lobby', (l) => hostLobbies.push(l.status));
  return { host, guest, clock, store, hostLobbies };
}

test('a finishing move broadcasts the lobby with status result', async () => {
  const { host, guest, hostLobbies } = resultRoom();
  await guest.connect();
  host.chooseGame('a');
  host.start();
  await flush();
  assert.equal(guest.lobby()!.status, 'running');
  host.move('end');
  await flush();
  assert.equal(hostLobbies.at(-1), 'result');
  assert.equal(guest.lobby()!.status, 'result');
  guest.close();
});

test('a finishing timeout broadcasts the lobby with status result', async () => {
  const { host, guest, clock, hostLobbies } = resultRoom();
  await guest.connect();
  host.chooseGame('b');
  host.start();
  await flush();
  clock.advance(1000);
  await flush();
  assert.equal(host.matchState()!.result?.reason, 'end');
  assert.equal(hostLobbies.at(-1), 'result');
  assert.equal(guest.lobby()!.status, 'result');
  guest.close();
});

test('choosing a game after a result clears the finished match', async () => {
  const { host, guest, store } = resultRoom();
  await guest.connect();
  host.chooseGame('a');
  host.start();
  host.move('end');
  await flush();
  assert.deepEqual(host.chooseGame('b'), { ok: true });
  await flush();
  const l = host.lobby();
  assert.deepEqual([l.gameId, l.status, l.matchPlayers], ['b', 'none', []]);
  assert.equal(host.snapshot(), null);
  assert.equal(host.matchState(), null);
  assert.equal(guest.lobby()!.status, 'none');
  assert.equal(guest.snapshot(), null);
  await host.persistNow();
  const saved = JSON.parse(store.dump()['peerplay:host:ABC234']!);
  assert.equal(saved.gameId, 'b');
  assert.equal(saved.match, null);
  guest.close();
});

test('setOptions after a result clears the finished match', async () => {
  const { host, guest } = resultRoom();
  await guest.connect();
  host.chooseGame('a');
  host.start();
  host.move('end');
  assert.deepEqual(host.setOptions({}), { ok: true });
  assert.equal(host.lobby().status, 'none');
  assert.equal(host.matchState(), null);
  guest.close();
});
