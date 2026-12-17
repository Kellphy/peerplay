import type { ConnectionMode } from './protocol.ts';

export type JoinFrame =
  | { t: 'join'; room: string; role: 'host'; mode: ConnectionMode }
  | { t: 'join'; room: string; role: 'guest'; clientId: string };

export type ClientToServer = JoinFrame | { t: 'to'; clientId: string; data: unknown } | { t: 'data'; data: unknown };

export type ServerToHost =
  | { t: 'joined' }
  | { t: 'guest-joined'; clientId: string }
  | { t: 'guest-left'; clientId: string }
  | { t: 'from'; clientId: string; data: unknown }
  | { t: 'error'; reason: 'room_taken' };

export type ServerToGuest =
  | { t: 'joined' }
  | { t: 'data'; data: unknown }
  | { t: 'host-left' }
  | { t: 'error'; reason: 'no_room' | 'relay_disabled' };

/** The server's mode wins unless it is `auto`. */
export function effectiveMode(serverMode: ConnectionMode, hostMode: ConnectionMode): ConnectionMode {
  return serverMode === 'auto' ? hostMode : serverMode;
}
