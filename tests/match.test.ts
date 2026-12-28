import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatch, applyMove, applyTimeout, viewFor, rematch } from '../src/index.ts';
import type { MatchState, MatchResult, GameDefinition } from '../src/index.ts';
import { ticTacToe, type TttState } from '../examples/tic-tac-toe.ts';

const players = [{ id: 'p0', name: 'A' }, { id: 'p1', name: 'B' }];
const fresh = (timer: number | null = null) => createMatch(ticTacToe, { seed: 1, players, options: { timer } });
const place = (m: MatchState<TttState>, p: string, cell: unknown, turnSeq = m.turnSeq) =>
  applyMove(ticTacToe, m, p, { name: 'place', args: { cell }, turnSeq }, 0);
function ok(r: ReturnType<typeof applyMove<TttState>>): MatchState<TttState> {
  assert.ok('match' in r, JSON.stringify(r));
  return r.match;
}

test('valid move advances turn', () => {
  const m = ok(place(fresh(), 'p0', 0));
  assert.equal(m.turnSeq, 1);
  assert.deepEqual(viewFor(ticTacToe, m, 'p0').currentPlayers, ['p1']);
});

test('rejections', () => {
  const m0 = fresh();
  const m = ok(place(m0, 'p0', 0));
  assert.deepEqual(place(m, 'p0', 1), { rejected: { code: 'not_your_turn' } });
  assert.deepEqual(place(m, 'p1', 0, 0), { rejected: { code: 'stale' } });
  assert.deepEqual(applyMove(ticTacToe, m, 'p1', { name: 'fly', turnSeq: 1 }, 0), { rejected: { code: 'unknown_move' } });
  assert.deepEqual(place(m, 'p1', 0), { rejected: { code: 'cell_taken' } });
  assert.deepEqual(place(m, 'p1', 'x'), { rejected: { code: 'bad_cell' } });
  assert.deepEqual(place(m, 'p9', 1), { rejected: { code: 'not_seated' } });
  assert.equal(m0.turnSeq, 0);
  assert.equal(m0.state.board[0], null);
});

test('win then match_over', () => {
  let m = fresh();
  const seq: [string, number][] = [['p0', 0], ['p1', 3], ['p0', 1], ['p1', 4], ['p0', 2]];
  for (const [p, c] of seq) m = ok(place(m, p, c));
  assert.deepEqual(m.result, { winners: ['p0'], reason: 'line' });
  assert.deepEqual(place(m, 'p1', 5), { rejected: { code: 'match_over' } });
});

test('draw', () => {
  let m = fresh();
  const cells = [0, 1, 2, 4, 3, 5, 7, 6, 8];
  cells.forEach((c, i) => { m = ok(place(m, i % 2 === 0 ? 'p0' : 'p1', c)); });
  assert.deepEqual(m.result, { winners: [], reason: 'draw' });
});

test('resign', () => {
  const m = ok(place(fresh(), 'p0', 0));
  const r = applyMove(ticTacToe, m, 'p1', { name: 'resign', turnSeq: 1 }, 0);
  assert.ok('match' in r);
  assert.deepEqual(r.match.result, { winners: ['p0'], reason: 'resign' });
  assert.deepEqual(r.events, [{ type: 'resign', data: { player: 'p1' } }]);
});

test('timeout', () => {
  const r = applyTimeout(ticTacToe, fresh(10), 0);
  assert.ok(r);
  assert.equal(r.match.turnSeq, 1);
  assert.deepEqual(viewFor(ticTacToe, r.match, 'p0').currentPlayers, ['p1']);
  assert.deepEqual(r.events, [{ type: 'timeout', data: { player: 'p0' } }]);
  assert.equal(applyTimeout(ticTacToe, fresh(null), 0), null);
});

test('JSON round trip behaves identically', () => {
  const m = ok(place(fresh(), 'p0', 4));
  const copy = JSON.parse(JSON.stringify(m)) as MatchState<TttState>;
  assert.deepEqual(place(copy, 'p1', 0), place(m, 'p1', 0));
});

test('rematch', () => {
  const m = ok(place(fresh(10), 'p0', 4));
  const r = rematch(ticTacToe, m, 2);
  assert.equal(r.turnSeq, 0);
  assert.deepEqual(r.players, players);
  assert.deepEqual(r.options, m.options);
  assert.ok(r.state.board.every((c) => c === null));
});

interface TriState { order: string[]; turn: number }
const tri: GameDefinition<TriState> = {
  id: 'tri', version: 1, minPlayers: 2, maxPlayers: 3, options: [],
  setup: ({ players: ps }) => ({ order: ps.map((p) => p.id), turn: 0 }),
  moves: { pass: (s) => ({ state: { ...s, turn: (s.turn + 1) % s.order.length } }) },
  view: (s) => s,
  currentPlayers: (s) => (s.order.length > 1 ? [s.order[s.turn]!] : []),
  result: (s) => (s.order.length === 1 ? { winners: [...s.order], reason: 'last' } : null),
  onResign: (s, ctx) => {
    if (ctx.player === 'bad') return { rejected: { code: 'x' } };
    const order = s.order.filter((id) => id !== ctx.player);
    return { state: { order, turn: s.turn % order.length }, events: [{ type: 'gone', data: ctx.player }] };
  },
};
const tri3 = [{ id: 'p0', name: 'A' }, { id: 'p1', name: 'B' }, { id: 'p2', name: 'C' }];
const triFresh = () => createMatch(tri, { seed: 1, players: tri3, options: {} });
const resign = <S>(g: GameDefinition<S>, m: MatchState<S>, p: string) =>
  applyMove(g, m, p, { name: 'resign', turnSeq: m.turnSeq }, 0);

test('createMatch sets left to []', () => {
  assert.deepEqual(fresh().left, []);
});

test('resign without onResign ends the match, others win', () => {
  const r = resign(ticTacToe, fresh(), 'p0');
  assert.ok('match' in r);
  assert.deepEqual(r.match.result, { winners: ['p1'], reason: 'resign' });
  assert.deepEqual(r.match.left, []);
});

test('resign with onResign keeps the match going', () => {
  const m = triFresh();
  const r = resign(tri, m, 'p1');
  assert.ok('match' in r);
  assert.equal(r.match.result, null);
  assert.deepEqual(r.match.left, ['p1']);
  assert.equal(r.match.turnSeq, m.turnSeq + 1);
  assert.deepEqual(r.events, [{ type: 'resign', data: { player: 'p1' } }, { type: 'gone', data: 'p1' }]);
  assert.deepEqual(viewFor(tri, r.match, 'p0').currentPlayers, ['p0']);
});

test('onResign may end the match', () => {
  const r1 = resign(tri, triFresh(), 'p1');
  assert.ok('match' in r1);
  const r2 = resign(tri, r1.match, 'p0');
  assert.ok('match' in r2);
  assert.deepEqual(r2.match.result, { winners: ['p2'], reason: 'last' });
  assert.deepEqual(r2.match.left, ['p1', 'p0']);
});

test('left player cannot move or resign again', () => {
  let m = triFresh();
  const r = resign(tri, m, 'p0');
  assert.ok('match' in r);
  m = r.match;
  assert.deepEqual(applyMove(tri, m, 'p0', { name: 'pass', turnSeq: m.turnSeq }, 0), { rejected: { code: 'left' } });
  assert.deepEqual(resign(tri, m, 'p0'), { rejected: { code: 'left' } });
});

test('onResign rejection is returned', () => {
  const m = createMatch(tri, { seed: 1, players: [...tri3, { id: 'bad', name: 'D' }], options: {} });
  assert.deepEqual(resign(tri, m, 'bad'), { rejected: { code: 'x' } });
});

test('createMatch copies players and options', () => {
  const opts = { timer: 10 };
  const ps = [{ id: 'p0', name: 'A' }, { id: 'p1', name: 'B' }];
  const m = createMatch(ticTacToe, { seed: 1, players: ps, options: opts });
  assert.notEqual(m.players, ps);
  assert.notEqual(m.players[0], ps[0]);
  assert.notEqual(m.options, opts);
  ps[0]!.name = 'changed'; opts.timer = 99;
  assert.equal(m.players[0]!.name, 'A');
  assert.equal(m.options.timer, 10);
});

test('JSON round trip after a successful move keeps state and rngState', () => {
  const m = ok(place(fresh(), 'p0', 4));
  const copy = JSON.parse(JSON.stringify(m)) as MatchState<TttState>;
  assert.deepEqual(copy, m);
  assert.equal(copy.rngState, m.rngState);
});

test('view receives the match result (built-in resign)', () => {
  const game = { ...ticTacToe, view: (_s: TttState, _v: string, _p: unknown, result?: MatchResult | null | undefined) => ({ over: result !== null && result !== undefined }) };
  const m = createMatch(game, { seed: 1, players, options: { timer: null } });
  assert.equal((viewFor(game, m, 'p0').view as { over: boolean }).over, false);
  const r = applyMove(game, m, 'p1', { name: 'resign', turnSeq: m.turnSeq }, 0);
  assert.ok('match' in r);
  assert.equal((viewFor(game, r.match, 'p0').view as { over: boolean }).over, true);
});
