import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconnectScheduler } from '../src/reconnect.ts';
import { createFakeClock } from '../src/testing.ts';

const delays = [0, 1000, 2000, 5000, 10_000];

function setup() {
  const clock = createFakeClock();
  let calls = 0;
  const s = createReconnectScheduler({ delays, clock, attempt: () => { calls++; } });
  return { clock, s, calls: () => calls };
}

test('repeated trigger while pending arms one timer', () => {
  const { clock, s, calls } = setup();
  s.trigger(); s.trigger(); s.trigger();
  clock.advance(0);
  assert.equal(calls(), 1);
});

test('delays follow the backoff and repeat the last', () => {
  const { clock, s, calls } = setup();
  for (const d of [0, 1000, 2000, 5000, 10_000, 10_000]) {
    const before = calls();
    s.trigger();
    if (d > 0) {
      clock.advance(d - 1);
      assert.equal(calls(), before);
    }
    clock.advance(1);
    assert.equal(calls(), before + 1, `delay ${d}`);
  }
});

test('reset restarts the sequence', () => {
  const { clock, s, calls } = setup();
  s.trigger(); clock.advance(0);
  s.trigger(); clock.advance(999);
  assert.equal(calls(), 1);
  s.reset();
  s.trigger(); clock.advance(0);
  assert.equal(calls(), 2);
});

test('stop prevents further attempts', () => {
  const { clock, s, calls } = setup();
  s.trigger();
  s.stop();
  clock.advance(100_000);
  s.trigger();
  clock.advance(100_000);
  assert.equal(calls(), 0);
});

test('an attempt that throws does not block the next trigger', () => {
  const clock = createFakeClock();
  let calls = 0;
  const s = createReconnectScheduler({
    delays, clock,
    attempt: () => { calls++; if (calls === 1) throw new Error('sync boom'); },
  });
  s.trigger();
  assert.throws(() => clock.advance(0), { message: 'sync boom' });
  s.trigger();
  clock.advance(1000);
  assert.equal(calls, 2);
});
