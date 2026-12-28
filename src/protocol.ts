import type { PlayerId, GameEvent, MatchResult } from './types.ts';
import type { OptionValues } from './options.ts';

export const PROTOCOL_VERSION = 2;
export const MAX_MESSAGE_BYTES = 65536;

export type ConnectionMode = 'auto' | 'peered' | 'hosted';
/** Games a client can play, as `{ [gameId]: version }`. */
export type GameVersions = Record<string, number>;
export type MatchStatus = 'none' | 'running' | 'result';

export interface SeatInfo {
  id: PlayerId;
  name: string;
  connected: boolean;
  /** How this connected guest reaches the host; unset for the host seat, disconnected seats and in-memory links. */
  transport?: 'direct' | 'relay';
}
export interface LobbyInfo {
  roomCode: string;
  /** Current game (chosen or playing); null when none is chosen. */
  gameId: string | null;
  gameVersion: number | null;
  /** Current game's options; `{}` when no game is chosen. */
  options: OptionValues;
  status: MatchStatus;
  /** Id of the current match (running or result); null when status is 'none'. A new id means a new match. */
  matchId: string | null;
  /** Players of the current match; `[]` when status is 'none'. Seats not listed are waiting. */
  matchPlayers: PlayerId[];
  /** The whole room roster (match players and waiting seats). */
  seats: SeatInfo[];
  connectionMode: ConnectionMode;
}
export interface TimerInfo { remainingMs: number | null; paused: boolean }
export interface PlayerSnapshot {
  you: PlayerId;
  /** The match this snapshot belongs to; moves are sent with it. */
  matchId: string;
  /** The match's players only (in match order), with their current connection; not the room roster. */
  seats: SeatInfo[];
  view: unknown;
  currentPlayers: PlayerId[];
  result: MatchResult | null;
  turnSeq: number;
  timer: TimerInfo;
  left: PlayerId[];
}

export type GuestMessage =
  | { t: 'hello'; protocol: number; games: GameVersions; name: string; token?: string }
  | { t: 'move'; matchId: string; name: string; args?: unknown; turnSeq: number }
  | { t: 'presence'; data: unknown }
  | { t: 'ping' }
  | { t: 'bye' };

/**
 * Why a hello was refused. `game_mismatch`: a returning player of the running match whose hello lacks
 * that match's game at its version (e.g. an app update removed or changed it).
 */
export type RefusalReason = 'version_mismatch' | 'room_full' | 'bad_hello' | 'game_mismatch';

export type HostMessage =
  | { t: 'welcome'; seat: PlayerId; token: string; lobby: LobbyInfo }
  | { t: 'refused'; reason: RefusalReason }
  | { t: 'lobby'; lobby: LobbyInfo }
  | { t: 'update'; snapshot: PlayerSnapshot; events: GameEvent[] }
  | { t: 'rejected'; code: string }
  | { t: 'presence'; from: PlayerId; data: unknown }
  | { t: 'pong' }
  /** `reason: 'closed'`: the host closed the room for good; without a reason the drop is resumable. */
  | { t: 'bye'; reason?: 'closed' };

const REFUSAL_REASONS = ['version_mismatch', 'room_full', 'bad_hello', 'game_mismatch'];
const STATUSES = ['none', 'running', 'result'];
const MODES = ['auto', 'peered', 'hosted'];

function toObject(raw: unknown): Record<string, unknown> | null {
  let text: string;
  let value: unknown;
  try {
    if (typeof raw === 'string') {
      text = raw;
    } else {
      const json = JSON.stringify(raw);
      if (typeof json !== 'string') return null;
      text = json;
    }
    if (new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES) return null;
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

function validSeats(v: unknown): v is SeatInfo[] {
  return Array.isArray(v)
    && v.every((s) => isObj(s) && isStr(s.id) && isStr(s.name) && typeof s.connected === 'boolean'
      && (s.transport === undefined || s.transport === 'direct' || s.transport === 'relay'));
}

function validLobby(v: unknown): v is LobbyInfo {
  return isObj(v) && isStr(v.roomCode) && validSeats(v.seats)
    && isStr(v.status) && STATUSES.includes(v.status)
    && (v.gameId === null || isStr(v.gameId))
    && (v.gameVersion === null || Number.isInteger(v.gameVersion))
    && isObj(v.options)
    && (v.matchId === null || isStr(v.matchId))
    && isStrArray(v.matchPlayers)
    && isStr(v.connectionMode) && MODES.includes(v.connectionMode);
}

function validTimer(v: unknown): boolean {
  return isObj(v) && (v.remainingMs === null || isNum(v.remainingMs)) && typeof v.paused === 'boolean';
}

function validSnapshot(v: unknown): v is PlayerSnapshot {
  return isObj(v) && isStr(v.you) && isStr(v.matchId) && Number.isInteger(v.turnSeq) && (v.turnSeq as number) >= 0
    && isStrArray(v.currentPlayers) && validSeats(v.seats) && isStrArray(v.left)
    && (v.result === null || (isObj(v.result) && isStrArray(v.result.winners) && isStr(v.result.reason))) && validTimer(v.timer);
}

function validGames(v: unknown): v is GameVersions {
  return isObj(v) && Object.values(v).every((n) => Number.isInteger(n));
}

export function parseGuestMessage(raw: unknown): GuestMessage | null {
  const m = toObject(raw);
  if (!m) return null;
  switch (m.t) {
    case 'hello':
      if (!isNum(m.protocol)) return null;
      // Any other protocol is answered with version_mismatch; its fields are not interpreted.
      if (m.protocol !== PROTOCOL_VERSION) return { t: 'hello', protocol: m.protocol, games: {}, name: '' };
      if (!validGames(m.games) || !isStr(m.name)) return null;
      if (m.token !== undefined && !isStr(m.token)) return null;
      return m.token === undefined
        ? { t: 'hello', protocol: m.protocol, games: m.games, name: m.name }
        : { t: 'hello', protocol: m.protocol, games: m.games, name: m.name, token: m.token };
    case 'move':
      if (!isStr(m.matchId) || !isStr(m.name) || !Number.isInteger(m.turnSeq) || (m.turnSeq as number) < 0) return null;
      return Object.hasOwn(m, 'args')
        ? { t: 'move', matchId: m.matchId, name: m.name, args: m.args, turnSeq: m.turnSeq as number }
        : { t: 'move', matchId: m.matchId, name: m.name, turnSeq: m.turnSeq as number };
    case 'presence':
      return Object.hasOwn(m, 'data') ? { t: 'presence', data: m.data } : null;
    case 'ping':
      return { t: 'ping' };
    case 'bye':
      return { t: 'bye' };
    default:
      return null;
  }
}

export function parseHostMessage(raw: unknown): HostMessage | null {
  const m = toObject(raw);
  if (!m) return null;
  switch (m.t) {
    case 'welcome':
      if (!isStr(m.seat) || !isStr(m.token) || !validLobby(m.lobby)) return null;
      return { t: 'welcome', seat: m.seat, token: m.token, lobby: m.lobby };
    case 'refused':
      if (!isStr(m.reason) || !REFUSAL_REASONS.includes(m.reason)) return null;
      return { t: 'refused', reason: m.reason as RefusalReason };
    case 'lobby':
      return validLobby(m.lobby) ? { t: 'lobby', lobby: m.lobby } : null;
    case 'update':
      if (!validSnapshot(m.snapshot) || !Array.isArray(m.events)) return null;
      if (!m.events.every((e) => isObj(e) && isStr(e.type))) return null;
      return { t: 'update', snapshot: m.snapshot, events: m.events as GameEvent[] };
    case 'rejected':
      return isStr(m.code) ? { t: 'rejected', code: m.code } : null;
    case 'presence':
      return isStr(m.from) && Object.hasOwn(m, 'data') ? { t: 'presence', from: m.from, data: m.data } : null;
    case 'pong':
      return { t: 'pong' };
    case 'bye':
      return m.reason === 'closed' ? { t: 'bye', reason: 'closed' } : { t: 'bye' };
    default:
      return null;
  }
}
