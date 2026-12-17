import type { GameDefinition, MatchResult, PlayerId } from '../src/types.ts';

export interface TttState {
  board: (PlayerId | null)[];
  turn: PlayerId;
}

const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

function winner(board: (PlayerId | null)[]): PlayerId | null {
  for (const [a, b, c] of LINES) {
    const v = board[a!];
    if (v && v === board[b!] && v === board[c!]) return v;
  }
  return null;
}

function other(players: { id: PlayerId }[], id: PlayerId): PlayerId {
  return players.find((p) => p.id !== id)!.id;
}

export const ticTacToe: GameDefinition<TttState> = {
  id: 'tic-tac-toe',
  version: 1,
  minPlayers: 2,
  maxPlayers: 2,
  options: [
    { kind: 'number', key: 'timer', label: 'Turn timer', min: 10, max: 60, step: 10, default: null, offLabel: 'Off' },
  ],
  setup: ({ players }) => ({ board: Array<PlayerId | null>(9).fill(null), turn: players[0]!.id }),
  moves: {
    place(state, args, ctx) {
      const cell = (args as { cell?: unknown } | null)?.cell;
      if (typeof cell !== 'number' || !Number.isInteger(cell) || cell < 0 || cell > 8) {
        return { rejected: { code: 'bad_cell' } };
      }
      if (state.board[cell] !== null) return { rejected: { code: 'cell_taken' } };
      const board = state.board.slice();
      board[cell] = ctx.player;
      return { state: { board, turn: other(ctx.players, ctx.player) } };
    },
  },
  view: (state) => state,
  currentPlayers: (state) => [state.turn],
  result(state): MatchResult | null {
    const w = winner(state.board);
    if (w) return { winners: [w], reason: 'line' };
    if (state.board.every((c) => c !== null)) return { winners: [], reason: 'draw' };
    return null;
  },
  turnTimeoutMs: (_state, options) => (typeof options.timer === 'number' ? options.timer * 1000 : null),
  onTimeout: (state, ctx) => ({
    state: { board: state.board, turn: other(ctx.players, ctx.player) },
    events: [{ type: 'timeout', data: { player: ctx.player } }],
  }),
};
