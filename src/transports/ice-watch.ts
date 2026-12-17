import type { Clock } from '../types.ts';

export const ICE_DISCONNECT_GRACE_MS = 3000;

type WatchedConnection = Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {
  readonly iceConnectionState?: string;
  readonly connectionState?: string;
};

/**
 * Calls onDead once when the peer connection fails, or stays disconnected longer than graceMs.
 * Returns a stop function. A missing connection is a no-op.
 */
export function watchIce(
  pc: WatchedConnection | null | undefined,
  onDead: () => void,
  clock: Clock,
  graceMs = ICE_DISCONNECT_GRACE_MS,
): () => void {
  if (!pc || typeof pc.addEventListener !== 'function') return () => {};
  let done = false;
  let cancelGrace: (() => void) | null = null;
  const clearGrace = () => {
    cancelGrace?.();
    cancelGrace = null;
  };
  const stop = () => {
    done = true;
    clearGrace();
    pc.removeEventListener('iceconnectionstatechange', check);
    pc.removeEventListener('connectionstatechange', check);
  };
  const dead = () => {
    if (done) return;
    stop();
    onDead();
  };
  function check(): void {
    if (done) return;
    const states = [pc!.iceConnectionState, pc!.connectionState];
    if (states.includes('failed') || states.includes('closed')) return dead();
    if (states.includes('disconnected')) {
      cancelGrace ??= clock.setTimer(graceMs, dead);
    } else {
      clearGrace();
    }
  }
  pc.addEventListener('iceconnectionstatechange', check);
  pc.addEventListener('connectionstatechange', check);
  check();
  return stop;
}
