import { createHostSession } from './host.ts';
import type { HostConfig, HostSession } from './host.ts';
import type { MatchState } from './match.ts';
import type { ConnectionMode } from './protocol.ts';
import type { OptionValues } from './options.ts';
import type { KeyValueStore, PlayerId } from './types.ts';

export interface StoredHost {
  v: 1;
  gameId: string | null;
  gameVersion: number | null;
  roomCode: string;
  connectionMode: ConnectionMode;
  options: OptionValues;
  started: boolean;
  seats: { id: PlayerId; name: string; token: string | null }[];
  match: MatchState<unknown> | null;
  timerRemainingMs: number | null;
  /** Relay room secret, so the app can re-open the same room code (absent in older records). */
  hostSecret?: string;
}

export const hostStorageKey = (roomCode: string): string => `peerplay:host:${roomCode}`;

function validSeat(s: unknown): boolean {
  if (typeof s !== 'object' || s === null) return false;
  const o = s as Record<string, unknown>;
  return typeof o.id === 'string' && typeof o.name === 'string' && (o.token === null || typeof o.token === 'string');
}

function validMatch(m: unknown): boolean {
  if (typeof m !== 'object' || m === null) return false;
  const o = m as Record<string, unknown>;
  return typeof o.turnSeq === 'number' && 'state' in o;
}

function parseStored(text: string | null): StoredHost | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as StoredHost;
    if (typeof v !== 'object' || v === null || v.v !== 1) return null;
    if (v.gameId !== null && typeof v.gameId !== 'string') return null;
    if (v.gameVersion !== null && typeof v.gameVersion !== 'number') return null;
    if (!Array.isArray(v.seats) || !v.seats.every(validSeat) || !v.seats.some((s) => s.id === 'p0')) return null;
    if (v.match !== null && !validMatch(v.match)) return null;
    if (v.started && v.match === null) return null;
    if (v.hostSecret !== undefined && typeof v.hostSecret !== 'string') return null;
    return v;
  } catch {
    return null;
  }
}

/** Reads the saved host record for `roomCode` (e.g. to get `hostSecret` before re-opening the room). */
export async function loadStoredHost(store: KeyValueStore, roomCode: string): Promise<StoredHost | null> {
  try {
    return parseStored(await store.get(hostStorageKey(roomCode)));
  } catch {
    return null;
  }
}

export async function restoreHostSession(cfg: Omit<HostConfig, 'seed'>): Promise<HostSession | null> {
  const stored = await loadStoredHost(cfg.store, cfg.roomCode);
  if (!stored) return null;
  if (stored.gameId !== null && !cfg.games.some((g) => g.id === stored.gameId && g.version === stored.gameVersion)) {
    return null;
  }
  return createHostSession(cfg, stored);
}
