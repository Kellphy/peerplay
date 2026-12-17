import { connectWithFallback, mergeHostTransports } from './net.ts';
import type { ConnectionMode } from './protocol.ts';
import { effectiveMode } from './relay-protocol.ts';
import type { Rng } from './rng.ts';
import { generateRoomCode } from './roomcode.ts';
import type { GuestConnector, HostTransport } from './transport.ts';
import { createPeerConnector, createPeerHost } from './transports/peerjs.ts';
import { createRelayConnector, createRelayHost, fetchRoomMode } from './transports/relay.ts';
import type { NetConfig } from './transports/relay.ts';
import type { Clock } from './types.ts';

const MAX_ATTEMPTS = 5;

export async function openHost(
  cfg: NetConfig,
  opts: { rng: Rng; hostMode: ConnectionMode; serverMode: ConnectionMode; onError?: (err: unknown) => void },
): Promise<{ roomCode: string; transport: HostTransport; effectiveMode: ConnectionMode }> {
  const effective = effectiveMode(opts.serverMode, opts.hostMode);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const roomCode = generateRoomCode(opts.rng);
    let relay: HostTransport;
    try {
      relay = await createRelayHost(cfg, roomCode, opts.hostMode);
    } catch (e) {
      if (e instanceof Error && e.message === 'room_taken') continue;
      throw e;
    }
    if (effective === 'hosted') return { roomCode, transport: relay, effectiveMode: effective };
    try {
      const peer = await createPeerHost(cfg, roomCode, opts.onError);
      return { roomCode, transport: mergeHostTransports(relay, peer), effectiveMode: effective };
    } catch (e) {
      relay.close();
      if (e instanceof Error && e.message === 'room_taken') continue;
      throw e;
    }
  }
  throw new Error('room_taken');
}

export function createGuestConnector(cfg: NetConfig, clock: Clock): GuestConnector {
  return {
    async connect(code) {
      const mode = await fetchRoomMode(cfg, code);
      if (mode === null) throw new Error('no_room');
      return connectWithFallback({
        mode,
        direct: () => createPeerConnector(cfg).connect(code),
        relay: () => createRelayConnector(cfg, clock).connect(code),
        clock,
      });
    },
  };
}

export async function fetchServerMode(cfg: NetConfig): Promise<ConnectionMode> {
  try {
    const res = await fetch(`${cfg.baseUrl}/api/config`);
    if (res.status !== 200) throw new Error('failed');
    const body = (await res.json()) as { mode: ConnectionMode };
    if (body.mode !== 'auto' && body.mode !== 'peered' && body.mode !== 'hosted') throw new Error('failed');
    return body.mode;
  } catch {
    throw new Error('failed');
  }
}
