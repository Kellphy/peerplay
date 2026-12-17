import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeClock } from '../src/testing.ts';
import { watchIce } from '../src/transports/ice-watch.ts';

function fakePc() {
  const pc = new EventTarget() as EventTarget & { iceConnectionState: string; connectionState: string };
  pc.iceConnectionState = 'connected';
  pc.connectionState = 'connected';
  const set = (ice: string, conn = ice) => {
    pc.iceConnectionState = ice;
    pc.connectionState = conn;
    pc.dispatchEvent(new Event('iceconnectionstatechange'));
    pc.dispatchEvent(new Event('connectionstatechange'));
  };
  return { pc, set };
}

test('failed closes immediately, once', () => {
  const clock = createFakeClock();
  const { pc, set } = fakePc();
  let dead = 0;
  watchIce(pc, () => dead++, clock);
  set('failed');
  assert.equal(dead, 1);
  set('failed');
  assert.equal(dead, 1);
});

test('connectionState failed alone is enough', () => {
  const clock = createFakeClock();
  const { pc, set } = fakePc();
  let dead = 0;
  watchIce(pc, () => dead++, clock);
  set('connected', 'failed');
  assert.equal(dead, 1);
});

test('disconnected closes after the grace period', () => {
  const clock = createFakeClock();
  const { pc, set } = fakePc();
  let dead = 0;
  watchIce(pc, () => dead++, clock);
  set('disconnected');
  clock.advance(2999);
  assert.equal(dead, 0);
  clock.advance(1);
  assert.equal(dead, 1);
});

test('disconnected that recovers within the grace does not close', () => {
  const clock = createFakeClock();
  const { pc, set } = fakePc();
  let dead = 0;
  watchIce(pc, () => dead++, clock, 3000);
  set('disconnected');
  clock.advance(2000);
  set('connected');
  clock.advance(10000);
  assert.equal(dead, 0);
  assert.equal(clock.pending(), 0);
});

test('stop removes listeners and the grace timer', () => {
  const clock = createFakeClock();
  const { pc, set } = fakePc();
  let dead = 0;
  const stop = watchIce(pc, () => dead++, clock);
  set('disconnected');
  stop();
  assert.equal(clock.pending(), 0);
  set('failed');
  assert.equal(dead, 0);
});

test('a missing peer connection is a no-op', () => {
  const clock = createFakeClock();
  const stop = watchIce(undefined, () => assert.fail('should not fire'), clock);
  stop();
  watchIce(null, () => assert.fail('should not fire'), clock)();
});
