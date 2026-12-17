import { connectWithFallback, mergeHostTransports } from './net.ts';
import type { ConnectionMode } from './protocol.ts';
import { effectiveMode, peerTokenFor } from './relay-protocol.ts';
import type { Rng } from './rng.ts';
import { parseServerMode } from './server-info.ts';
import { generateRoomCode } from './roomcode.ts';
import type { GuestConnector, HostTransport } from './transport.ts';
import { createPeerConnector, createPeerHost } from './transports/peerjs.ts';
import { createRelayConnector, createRelayHost, fetchRoomInfo } from './transports/relay.ts';
import type { NetConfig, RelayHostStatus, RelayHostTransport } from './transports/relay.ts';
import type { Clock } from './types.ts';

const MAX_ATTEMPTS = 5;

export interface OpenHostOptions {
  rng: Rng;
  hostMode: ConnectionMode;
  serverMode: ConnectionMode;
  /** Re-open this room (e.g. after an app restart) instead of generating a new code. */
  roomCode?: string;
  /** The host secret saved with `roomCode`. */
  hostSecret?: string;
  /** The game this room plays: lowercase letters, digits and dashes, 1-32 chars; other values are ignored by the service. */
  gameId?: string;
  onError?: (err: unknown) => void;
  onStatus?: (s: RelayHostStatus) => void;
}

export async function openHost(
  cfg: NetConfig,
  opts: OpenHostOptions,
): Promise<{ roomCode: string; transport: HostTransport; effectiveMode: ConnectionMode; hostSecret: string }> {
  const effective = effectiveMode(opts.serverMode, opts.hostMode);
  const attempts = opts.roomCode === undefined ? MAX_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const roomCode = opts.roomCode ?? generateRoomCode(opts.rng);
    let relay: RelayHostTransport;
    try {
      relay = await createRelayHost(cfg, roomCode, opts.hostMode, {
        secret: opts.hostSecret, gameId: opts.gameId, onError: opts.onError, onStatus: opts.onStatus,
      });
    } catch (e) {
      if (e instanceof Error && e.message === 'room_taken' && opts.roomCode === undefined) continue;
      throw e;
    }
    const hostSecret = relay.secret;
    if (effective === 'hosted') return { roomCode, transport: relay, effectiveMode: effective, hostSecret };
    try {
      const peer = await createPeerHost(cfg, roomCode, await peerTokenFor(hostSecret), opts.onError);
      return { roomCode, transport: mergeHostTransports(relay, peer), effectiveMode: effective, hostSecret };
    } catch (e) {
      relay.close();
      throw e;
    }
  }
  throw new Error('room_taken');
}

export interface GuestConnectorOptions {
  /** Auto rooms: start the relay after this many ms without a direct link. Default 6000 (DEFAULT_DIRECT_TIMEOUT_MS). */
  directTimeoutMs?: number;
  /** Called with the cause when a direct attempt fails, e.g. `peer-unavailable`, `conn-close`, `timeout`. */
  onDirectFailed?: (cause: string) => void;
}

export function createGuestConnector(cfg: NetConfig, clock: Clock, opts: GuestConnectorOptions = {}): GuestConnector {
  return {
    async connect(code) {
      const room = await fetchRoomInfo(cfg, code);
      if (room === null) throw new Error('no_room');
      // The host is reconnecting: retryable, unlike a code that never existed.
      if (!room.hostOnline) throw new Error('failed');
      return connectWithFallback({
        mode: room.mode,
        direct: () => createPeerConnector(cfg).connect(code),
        relay: () => createRelayConnector(cfg, clock).connect(code),
        directTimeoutMs: opts.directTimeoutMs,
        onDirectFailed: opts.onDirectFailed,
        clock,
      });
    },
  };
}

export async function fetchServerMode(cfg: NetConfig): Promise<ConnectionMode> {
  try {
    const res = await fetch(`${cfg.baseUrl}/api/config`);
    if (res.status !== 200) throw new Error('failed');
    return parseServerMode(await res.json());
  } catch {
    throw new Error('failed');
  }
}
