import type { Clock } from './types.ts';

export interface ReconnectScheduler {
  trigger(): void;
  reset(): void;
  stop(): void;
}

export function createReconnectScheduler(opts: { delays: number[]; clock: Clock; attempt: () => void }): ReconnectScheduler {
  const { delays, clock } = opts;
  let cancel: (() => void) | null = null;
  let attempts = 0;
  let stopped = false;
  const clear = () => {
    cancel?.();
    cancel = null;
  };
  return {
    trigger() {
      if (stopped || cancel) return;
      const delay = delays[Math.min(attempts, delays.length - 1)];
      attempts++;
      cancel = clock.setTimer(delay, () => {
        cancel = null;
        if (!stopped) opts.attempt();
      });
    },
    reset() {
      clear();
      attempts = 0;
    },
    stop() {
      stopped = true;
      clear();
    },
  };
}
