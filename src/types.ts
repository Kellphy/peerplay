import type { Rng } from './rng.ts';
import type { OptionSchema, OptionValues } from './options.ts';

export type PlayerId = string;

export interface PlayerInfo { id: PlayerId; name: string }
export interface Rejection { code: string }
export interface GameEvent { type: string; data?: unknown; to?: PlayerId[] }
export type MoveOutcome<S> = { state: S; events?: GameEvent[] } | { rejected: Rejection };

export interface MoveContext {
  player: PlayerId;
  players: PlayerInfo[];
  options: OptionValues;
  rng: Rng;
  now: number;
}

export interface MatchResult { winners: PlayerId[]; reason: string }

export interface GameDefinition<S> {
  id: string;
  version: number;
  minPlayers: number;
  maxPlayers: number;
  options: OptionSchema;
  setup(input: { options: OptionValues; players: PlayerInfo[]; rng: Rng }): S;
  moves: Record<string, (state: S, args: unknown, ctx: MoveContext) => MoveOutcome<S>>;
  view(state: S, viewer: PlayerId, players: PlayerInfo[], result?: MatchResult | null): unknown;
  currentPlayers(state: S): PlayerId[];
  result(state: S, players: PlayerInfo[]): MatchResult | null;
  turnTimeoutMs?(state: S, options: OptionValues): number | null;
  onTimeout?(state: S, ctx: MoveContext): MoveOutcome<S>;
  onResign?(state: S, ctx: MoveContext): MoveOutcome<S>;
}

export interface Clock {
  now(): number;
  setTimer(ms: number, cb: () => void): () => void;
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}
