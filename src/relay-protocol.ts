import type { ConnectionMode } from './protocol.ts';

/** The id every host registers with the relay: a room is not bound to one game. */
export const ROOM_ID = 'room';

export type JoinFrame =
  | { t: 'join'; room: string; role: 'host'; mode: ConnectionMode; secret?: string; gameId?: string }
  | { t: 'join'; room: string; role: 'guest'; clientId: string };

/** kick: host asks the server to close that guest's socket (used when the host closes a channel). */
export type ClientToServer =
  | JoinFrame
  | { t: 'to'; clientId: string; data: unknown }
  | { t: 'kick'; clientId: string }
  | { t: 'data'; data: unknown };

export type ServerToHost =
  | { t: 'joined'; secret: string }
  | { t: 'guest-joined'; clientId: string }
  | { t: 'guest-left'; clientId: string }
  | { t: 'from'; clientId: string; data: unknown }
  | { t: 'error'; reason: 'room_taken' | 'bad_code' };

export type ServerToGuest =
  | { t: 'joined' }
  | { t: 'data'; data: unknown }
  | { t: 'host-away' }
  | { t: 'error'; reason: 'no_room' | 'relay_disabled' | 'host_away' | 'bad_code' };

/** Body of `GET /api/rooms/:code` when the room exists (online or reserved for its host). */
export interface RoomInfo {
  mode: ConnectionMode;
  hostOnline: boolean;
  gameId?: string;
}

/** The id a host registers with the relay (`ROOM_ID` today): lowercase letters, digits and dashes. */
export function isGameId(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z0-9-]{1,32}$/.test(v);
}

/** The server's mode wins unless it is `auto`. */
export function effectiveMode(serverMode: ConnectionMode, hostMode: ConnectionMode): ConnectionMode {
  return serverMode === 'auto' ? hostMode : serverMode;
}

/** PeerJS `token` for the host peer id `peerplay-<CODE>`: SHA-256 hex of the room's host secret. */
export async function peerTokenFor(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
