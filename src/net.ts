import type { ConnectionMode } from './protocol.ts';
import type { Channel, HostTransport } from './transport.ts';
import type { Clock } from './types.ts';

/**
 * How long Auto waits for the direct link before it also starts the relay. Phone to phone over
 * cellular a direct link needs the PeerJS /id fetch, the PeerServer WebSocket, STUN, two
 * signalling round trips and ICE/DTLS: about 3-6 s, so less than 6 s gives up on working links.
 */
export const DEFAULT_DIRECT_TIMEOUT_MS = 6000;

/** The `cause` of a direct-connect error (a PeerJS error type, `conn-close`, `timeout`, ...), else its message. */
export function directFailureCause(e: unknown): string {
  if (e instanceof Error) return typeof e.cause === 'string' ? e.cause : e.message;
  return String(e);
}

export function connectWithFallback(opts: {
  mode: ConnectionMode;
  direct: () => Promise<Channel>;
  relay: () => Promise<Channel>;
  /** Auto only: start the relay after this many ms without a direct link. Default DEFAULT_DIRECT_TIMEOUT_MS. */
  directTimeoutMs?: number;
  /** Called with the cause whenever the direct attempt fails (for logging); errors it throws are ignored. */
  onDirectFailed?: (cause: string) => void;
  clock: Clock;
}): Promise<Channel> {
  const { mode, relay, clock } = opts;
  const direct = () => opts.direct().catch((e: unknown) => {
    try { opts.onDirectFailed?.(directFailureCause(e)); } catch { /* ignored */ }
    throw e;
  });
  if (mode === 'hosted') return relay();
  if (mode === 'peered') return direct().catch(() => Promise.reject(new Error('failed')));

  return new Promise<Channel>((resolve, reject) => {
    let settled = false;
    let relayStarted = false;
    const cancelTimer = clock.setTimer(opts.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS, () => startRelay());

    function startRelay() {
      if (relayStarted || settled) return;
      relayStarted = true;
      relay().then(
        (ch) => {
          if (settled) {
            ch.close();
            return;
          }
          settled = true;
          cancelTimer();
          resolve(ch);
        },
        (e) => {
          if (settled) return;
          settled = true;
          cancelTimer();
          reject(e instanceof Error ? e : new Error('failed'));
        },
      );
    }

    direct().then(
      (ch) => {
        if (settled) {
          ch.close();
          return;
        }
        settled = true;
        cancelTimer();
        resolve(ch);
      },
      () => {
        startRelay();
      },
    );
  });
}

export function mergeHostTransports(...transports: HostTransport[]): HostTransport {
  return {
    onChannel(cb) {
      const offs = transports.map((t) => t.onChannel(cb));
      return () => offs.forEach((off) => off());
    },
    close() {
      transports.forEach((t) => t.close());
    },
  };
}

