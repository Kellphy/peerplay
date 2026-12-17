import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatch, applyMove, applyTimeout, viewFor, rematch } from '../src/index.ts';
import type { MatchState, MatchResult } from '../src/index.ts';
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
