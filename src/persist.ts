import { createHostSession } from './host.ts';
import type { HostConfig, HostSession } from './host.ts';
import type { MatchState } from './match.ts';
import type { ConnectionMode } from './protocol.ts';
import type { OptionValues } from './options.ts';
import type { PlayerId } from './types.ts';

export interface StoredHost {
  v: 1;
  gameId: string;
  gameVersion: number;
  roomCode: string;
  connectionMode: ConnectionMode;
  options: OptionValues;
  started: boolean;
  seats: { id: PlayerId; name: string; token: string | null }[];
  match: MatchState<unknown> | null;
  timerRemainingMs: number | null;
}

export const hostStorageKey = (roomCode: string): string => `peerplay:host:${roomCode}`;

function parseStored(text: string | null): StoredHost | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as StoredHost;
    if (typeof v !== 'object' || v === null || v.v !== 1) return null;
    if (typeof v.gameId !== 'string' || typeof v.gameVersion !== 'number') return null;
    if (!Array.isArray(v.seats) || v.seats.length === 0) return null;
    if (v.started && (typeof v.match !== 'object' || v.match === null)) return null;
    return v;
  } catch {
    return null;
  }
}

export async function restoreHostSession<S>(
  cfg: Omit<HostConfig<S>, 'options' | 'seed'>,
): Promise<HostSession | null> {
  const stored = parseStored(await cfg.store.get(hostStorageKey(cfg.roomCode)));
  if (!stored || stored.gameId !== cfg.game.id || stored.gameVersion !== cfg.game.version) return null;
  return createHostSession(cfg, stored);
}
