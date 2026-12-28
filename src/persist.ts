import { createHostSession, MAX_SEATS } from './host.ts';
import type { HostConfig, HostSession } from './host.ts';
import type { MatchState } from './match.ts';
import type { ConnectionMode } from './protocol.ts';
import type { OptionValues } from './options.ts';
import type { KeyValueStore, PlayerId } from './types.ts';

export interface StoredHost {
  v: 2;
  roomCode: string;
  connectionMode: ConnectionMode;
  /** Current game of the room (chosen or playing), null = none chosen. */
  gameId: string | null;
  options: OptionValues;
  seats: { id: PlayerId; name: string; token: string | null }[];
  match: MatchState<unknown> | null;
  timerRemainingMs: number | null;
  /** Room part of every match id, and how many matches the room has created: match ids stay unique across restarts. */
  matchEpoch: string;
  matchCount: number;
  /** Relay room secret, so the app can re-open the same room code. */
  hostSecret?: string;
}

export const hostStorageKey = (roomCode: string): string => `peerplay:host:${roomCode}`;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isCount = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0;

function validSeat(s: unknown): boolean {
  if (!isObject(s)) return false;
  return typeof s.id === 'string' && typeof s.name === 'string' && (s.token === null || typeof s.token === 'string');
}

function validPlayer(p: unknown): boolean {
  return isObject(p) && typeof p.id === 'string' && typeof p.name === 'string';
}

/** Shape plus invariants: unique players, all of them saved seats, `left` among them, a valid RNG state. */
function validMatch(m: unknown, seatIds: string[]): boolean {
  if (!isObject(m)) return false;
  const shaped = typeof m.matchId === 'string' && typeof m.gameId === 'string' && typeof m.gameVersion === 'number'
    && isCount(m.turnSeq) && isCount(m.rngState) && m.rngState <= 0xffffffff
    && 'state' in m && Array.isArray(m.players) && m.players.every(validPlayer)
    && Array.isArray(m.left) && m.left.every((id) => typeof id === 'string') && isObject(m.options)
    && (m.result === null || isObject(m.result));
  if (!shaped) return false;
  const ids = (m.players as { id: string }[]).map((p) => p.id);
  return new Set(ids).size === ids.length && ids.every((id) => seatIds.includes(id))
    && (m.left as string[]).every((id) => ids.includes(id));
}

function parseStored(text: string | null, roomCode: string): StoredHost | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as StoredHost;
    if (!isObject(v) || v.v !== 2) return null;
    if (v.roomCode !== roomCode) return null;
    if (v.gameId !== null && typeof v.gameId !== 'string') return null;
    if (!isObject(v.options)) return null;
    if (!Array.isArray(v.seats) || v.seats.length > MAX_SEATS || !v.seats.every(validSeat)) return null;
    const ids = v.seats.map((s) => s.id);
    if (!ids.includes('p0') || new Set(ids).size !== ids.length) return null;
    if (v.match !== null && !validMatch(v.match, ids)) return null;
    if (v.timerRemainingMs !== null && typeof v.timerRemainingMs !== 'number') return null;
    if (typeof v.matchEpoch !== 'string' || !isCount(v.matchCount)) return null;
    if (v.hostSecret !== undefined && typeof v.hostSecret !== 'string') return null;
    return v;
  } catch {
    return null;
  }
}

/** Reads the saved host record for `roomCode` (e.g. to get `hostSecret` before re-opening the room). */
export async function loadStoredHost(store: KeyValueStore, roomCode: string): Promise<StoredHost | null> {
  try {
    return parseStored(await store.get(hostStorageKey(roomCode)), roomCode);
  } catch {
    return null;
  }
}

/** Restores the room; its match only if the match's game and version are in `cfg.games`. */
export async function restoreHostSession(cfg: Omit<HostConfig, 'seed'>): Promise<HostSession | null> {
  const stored = await loadStoredHost(cfg.store, cfg.roomCode);
  if (!stored) return null;
  return createHostSession(cfg, stored);
}
