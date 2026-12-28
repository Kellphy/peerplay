import { createRng } from './rng.ts';
import type { OptionValues } from './options.ts';
import type {
  GameDefinition, GameEvent, MatchResult, MoveOutcome, PlayerId, PlayerInfo, Rejection,
} from './types.ts';

export interface MatchState<S> {
  gameId: string;
  gameVersion: number;
  rngState: number;
  options: OptionValues;
  players: PlayerInfo[];
  state: S;
  result: MatchResult | null;
  turnSeq: number;
  left: PlayerId[];
}

export function createMatch<S>(
  game: GameDefinition<S>,
  init: { seed: number; players: PlayerInfo[]; options: OptionValues },
): MatchState<S> {
  const rng = createRng(init.seed);
  const state = game.setup({ options: init.options, players: init.players, rng });
  return {
    gameId: game.id,
    gameVersion: game.version,
    rngState: rng.state(),
    options: structuredClone(init.options),
    players: init.players.map((p) => ({ ...p })),
    state,
    result: game.result(state, init.players),
    turnSeq: 0,
    left: [],
  };
}

function advance<S>(
  game: GameDefinition<S>,
  match: MatchState<S>,
  rng: ReturnType<typeof createRng>,
  outcome: { state: S; events?: GameEvent[] },
): { match: MatchState<S>; events: GameEvent[] } {
  return {
    match: {
      ...match,
      state: outcome.state,
      rngState: rng.state(),
      result: game.result(outcome.state, match.players),
      turnSeq: match.turnSeq + 1,
    },
    events: outcome.events ?? [],
  };
}

export function applyMove<S>(
  game: GameDefinition<S>,
  match: MatchState<S>,
  player: PlayerId,
  move: { name: string; args?: unknown; turnSeq: number },
  now: number,
): { match: MatchState<S>; events: GameEvent[] } | { rejected: Rejection } {
  if (match.result) return { rejected: { code: 'match_over' } };
  if (move.turnSeq !== match.turnSeq) return { rejected: { code: 'stale' } };
  if (!match.players.some((p) => p.id === player)) return { rejected: { code: 'not_seated' } };
  if (match.left.includes(player)) return { rejected: { code: 'left' } };
  if (move.name === 'resign') {
    if (game.onResign) {
      const rng = createRng(match.rngState);
      const outcome = game.onResign(match.state, {
        player, players: match.players, options: match.options, rng, now,
      });
      if ('rejected' in outcome) return outcome;
      const next = advance(game, match, rng, outcome);
      return {
        match: { ...next.match, left: [...match.left, player] },
        events: [{ type: 'resign', data: { player } }, ...next.events],
      };
    }
    return {
      match: {
        ...match,
        result: { winners: match.players.map((p) => p.id).filter((id) => id !== player), reason: 'resign' },
        turnSeq: match.turnSeq + 1,
      },
      events: [{ type: 'resign', data: { player } }],
    };
  }
  const handler = Object.hasOwn(game.moves, move.name) ? game.moves[move.name] : undefined;
  if (!handler) return { rejected: { code: 'unknown_move' } };
  if (!game.currentPlayers(match.state).includes(player)) return { rejected: { code: 'not_your_turn' } };
  const rng = createRng(match.rngState);
  const outcome: MoveOutcome<S> = handler(match.state, move.args, {
    player, players: match.players, options: match.options, rng, now,
  });
  if ('rejected' in outcome) return outcome;
  return advance(game, match, rng, outcome);
}

export function applyTimeout<S>(
  game: GameDefinition<S>,
  match: MatchState<S>,
  now: number,
): { match: MatchState<S>; events: GameEvent[] } | null {
  if (match.result) return null;
  const ms = game.turnTimeoutMs?.(match.state, match.options);
  if (ms === undefined || ms === null || !game.onTimeout) return null;
  const player = game.currentPlayers(match.state)[0];
  if (player === undefined) return null;
  const rng = createRng(match.rngState);
  const outcome = game.onTimeout(match.state, {
    player, players: match.players, options: match.options, rng, now,
  });
  if ('rejected' in outcome) return null;
  return advance(game, match, rng, outcome);
}

export function viewFor<S>(
  game: GameDefinition<S>,
  match: MatchState<S>,
  viewer: PlayerId,
): { view: unknown; currentPlayers: PlayerId[]; result: MatchResult | null; turnSeq: number } {
  return {
    view: game.view(match.state, viewer, match.players, match.result),
    currentPlayers: match.result ? [] : game.currentPlayers(match.state),
    result: match.result,
    turnSeq: match.turnSeq,
  };
}

export function rematch<S>(game: GameDefinition<S>, match: MatchState<S>, seed: number): MatchState<S> {
  return createMatch(game, { seed, players: match.players, options: match.options });
}
