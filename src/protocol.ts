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
  /** Players of the current match; `[]` when status is 'none'. Seats not listed are waiting. */
  matchPlayers: PlayerId[];
  seats: SeatInfo[];
  connectionMode: ConnectionMode;
}
export interface TimerInfo { remainingMs: number | null; paused: boolean }
export interface PlayerSnapshot {
  you: PlayerId;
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
  | { t: 'move'; name: string; args?: unknown; turnSeq: number }
  | { t: 'presence'; data: unknown }
  | { t: 'ping' }
  | { t: 'bye' };

export type HostMessage =
  | { t: 'welcome'; seat: PlayerId; token: string; lobby: LobbyInfo }
  | { t: 'refused'; reason: 'version_mismatch' | 'room_full' | 'bad_hello' }
  | { t: 'lobby'; lobby: LobbyInfo }
  | { t: 'update'; snapshot: PlayerSnapshot; events: GameEvent[] }
  | { t: 'rejected'; code: string }
  | { t: 'presence'; from: PlayerId; data: unknown }
  | { t: 'pong' }
  | { t: 'bye' };

const REFUSAL_REASONS = ['version_mismatch', 'room_full', 'bad_hello'];
const STATUSES = ['none', 'running', 'result'];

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

function validSeats(v: unknown): v is SeatInfo[] {
  return Array.isArray(v)
    && v.every((s) => isObj(s) && isStr(s.id) && isStr(s.name) && typeof s.connected === 'boolean');
}

function validLobby(v: unknown): v is LobbyInfo {
  return isObj(v) && isStr(v.roomCode) && validSeats(v.seats)
    && isStr(v.status) && STATUSES.includes(v.status)
    && (v.gameId === null || isStr(v.gameId)) && Array.isArray(v.matchPlayers);
}

function validSnapshot(v: unknown): v is PlayerSnapshot {
  return isObj(v) && isStr(v.you) && isNum(v.turnSeq) && Array.isArray(v.currentPlayers) && validSeats(v.seats)
    && Array.isArray(v.left);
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
      if (!isStr(m.name) || !Number.isInteger(m.turnSeq) || (m.turnSeq as number) < 0) return null;
      return Object.hasOwn(m, 'args')
        ? { t: 'move', name: m.name, args: m.args, turnSeq: m.turnSeq as number }
        : { t: 'move', name: m.name, turnSeq: m.turnSeq as number };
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
      return { t: 'refused', reason: m.reason as Extract<HostMessage, { t: 'refused' }>['reason'] };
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
      return { t: 'bye' };
    default:
      return null;
  }
}
