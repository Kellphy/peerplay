import type { Clock, KeyValueStore } from './types.ts';

export { createMemoryNetwork } from './transports/memory.ts';
export type { Clock, KeyValueStore } from './types.ts';

export function createFakeClock(start = 0): Clock & { advance(ms: number): void; pending(): number } {
  let time = start;
  let seq = 0;
  const timers = new Map<number, { due: number; cb: () => void }>();
  return {
    now: () => time,
    setTimer(ms, cb) {
      const id = seq++;
      timers.set(id, { due: time + ms, cb });
      return () => {
        timers.delete(id);
      };
    },
    pending: () => timers.size,
    advance(ms) {
      const target = time + ms;
      try {
        for (;;) {
          let next: [number, { due: number; cb: () => void }] | undefined;
          for (const entry of timers) {
            if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) next = entry;
          }
          if (!next) break;
          timers.delete(next[0]);
          time = Math.max(time, next[1].due);
          next[1].cb();
        }
      } finally {
        time = target;
      }
    },
  };
}

export function createMemoryStore(): KeyValueStore & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map),
  };
}

// Yields to the event loop five times so queued microtasks and immediates (memory-transport
// deliveries, async store writes) settle. It does not advance fake clocks.
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
}
