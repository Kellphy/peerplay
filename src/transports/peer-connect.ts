import type { Channel } from '../transport.ts';
import type { Clock } from '../types.ts';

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
 * Opens a guest data connection to `targetId`. A failure rejects with `Error('failed')` or
 * `Error('timeout')` whose `cause` names what went wrong: the PeerJS error type
 * (e.g. `peer-unavailable`), `conn-error`, `conn-close` or `timeout`.
 */
export function connectViaPeer<C extends PeerConnLike>(opts: {
  createPeer: () => PeerLike;
  targetId: string;
  wrap: (conn: C, destroyPeer: () => void) => Channel;
  timeoutMs: number;
  clock: Clock;
}): Promise<Channel> {
  const { clock } = opts;
  return new Promise<Channel>((resolve, reject) => {
    const peer = opts.createPeer();
    let settled = false;
    const fail = (message: string, cause: string) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      peer.destroy();
      reject(new Error(message, { cause }));
    };
    const cancelTimer = clock.setTimer(opts.timeoutMs, () => fail('timeout', 'timeout'));
    peer.on('error', (err: { type?: string } | undefined) => fail('failed', err?.type ?? 'peer-error'));
    peer.on('open', () => {
      if (settled) return;
      const c = peer.connect(opts.targetId, { serialization: 'json', reliable: true });
      c.on('open', () => {
        if (settled) return;
        settled = true;
        cancelTimer();
        resolve(opts.wrap(c as C, () => peer.destroy()));
      });
      c.on('error', () => fail('failed', 'conn-error'));
      c.on('close', () => fail('failed', 'conn-close'));
    });
  });
}
