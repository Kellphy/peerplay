import type { Channel } from '../transport.ts';
import type { Clock } from '../types.ts';

/** Backoff before re-dialling a host whose PeerJS id is not registered (yet). */
export const PEER_UNAVAILABLE_RETRY_MS = [500, 1000];

export interface PeerConnLike {
  on(event: string, cb: (...args: any[]) => void): unknown;
  close(): void;
}

export interface PeerLike {
  on(event: string, cb: (...args: any[]) => void): unknown;
  connect(id: string, opts: { serialization: 'json'; reliable: boolean }): PeerConnLike;
  destroy(): void;
}

/**
 * Opens a guest data connection to `targetId`. `peer-unavailable` (the host's id is not
 * registered yet) is retried with PEER_UNAVAILABLE_RETRY_MS while the deadline allows; any
 * other error fails at once.
 */
export function connectViaPeer<C extends PeerConnLike>(opts: {
  createPeer: () => PeerLike;
  targetId: string;
  wrap: (conn: C, destroyPeer: () => void) => Channel;
  timeoutMs: number;
  clock: Clock;
  retryDelaysMs?: number[];
}): Promise<Channel> {
  const { clock, timeoutMs } = opts;
  const delays = opts.retryDelaysMs ?? PEER_UNAVAILABLE_RETRY_MS;
  return new Promise<Channel>((resolve, reject) => {
    const peer = opts.createPeer();
    const start = clock.now();
    let settled = false;
    let retries = 0;
    let conn: PeerConnLike | null = null;
    let cancelRetry = () => {};
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      cancelRetry();
      peer.destroy();
      reject(e);
    };
    const cancelTimer = clock.setTimer(timeoutMs, () => fail(new Error('timeout')));

    const dial = () => {
      if (settled) return;
      const c = peer.connect(opts.targetId, { serialization: 'json', reliable: true });
      conn = c;
      c.on('open', () => {
        if (settled || conn !== c) return;
        settled = true;
        cancelTimer();
        resolve(opts.wrap(c as C, () => peer.destroy()));
      });
      c.on('error', () => { if (conn === c) fail(new Error('failed')); });
      c.on('close', () => { if (conn === c) fail(new Error('failed')); });
    };

    peer.on('error', (err: { type?: string } | undefined) => {
      if (settled) return;
      const delay = delays[retries];
      if (err?.type !== 'peer-unavailable' || conn === null || delay === undefined
        || clock.now() - start + delay >= timeoutMs) {
        fail(new Error('failed'));
        return;
      }
      retries++;
      const old = conn;
      conn = null;
      try { old.close(); } catch { /* ignored */ }
      cancelRetry = clock.setTimer(delay, dial);
    });
    peer.on('open', dial);
  });
}
