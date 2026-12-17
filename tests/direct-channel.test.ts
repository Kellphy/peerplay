import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeClock } from '../src/testing.ts';
import { DirectChannel, CLOSE_FLUSH_MS } from '../src/transports/direct-channel.ts';

function fakeConn() {
  const handlers = new Map<string, Array<(...a: unknown[]) => void>>();
  const pc = new EventTarget() as EventTarget & { iceConnectionState: string; connectionState: string };
  pc.iceConnectionState = 'connected';
  pc.connectionState = 'connected';
  const conn = {
    peer: 'peer-1',
    peerConnection: pc,
    closes: [] as unknown[],
    sent: [] as unknown[],
    on(ev: string, cb: (...a: unknown[]) => void) { handlers.set(ev, [...(handlers.get(ev) ?? []), cb]); return conn; },
    send(m: unknown) { conn.sent.push(m); },
    close(opts?: unknown) { conn.closes.push(opts); },
    emit(ev: string, ...a: unknown[]) { for (const cb of handlers.get(ev) ?? []) cb(...a); },
  };
  const setIce = (s: string) => {
    pc.iceConnectionState = s;
    pc.dispatchEvent(new Event('iceconnectionstatechange'));
  };
  return { conn, pc, setIce };
}

test('DirectChannel closes on ICE failed', () => {
  const clock = createFakeClock();
  const { conn, setIce } = fakeConn();
  let extra = 0;
  const ch = new DirectChannel(conn as never, () => extra++, clock);
  let closed = 0;
  ch.onClose(() => closed++);
  setIce('failed');
  assert.equal(closed, 1);
  assert.equal(extra, 1);
  assert.equal(conn.closes.length, 1);
  ch.send({ t: 'x' });
  assert.equal(conn.sent.length, 0);
});

test('markClosed stops the ICE watch', () => {
  const clock = createFakeClock();
  const { conn, setIce } = fakeConn();
  const ch = new DirectChannel(conn as never, () => {}, clock);
  let closed = 0;
  ch.onClose(() => closed++);
  setIce('disconnected');
  assert.equal(clock.pending(), 1);
  conn.emit('close');
  assert.equal(closed, 1);
  assert.equal(clock.pending(), 0);
  setIce('failed');
  assert.equal(conn.closes.length, 0);
});

test('local close flushes the data channel and delays onCloseExtra', () => {
  const clock = createFakeClock();
  const { conn } = fakeConn();
  let extra = 0;
  const ch = new DirectChannel(conn as never, () => extra++, clock);
  ch.send({ t: 'bye' });
  ch.close();
  assert.deepEqual(conn.closes, [{ flush: true }]);
  assert.equal(extra, 0);
  clock.advance(CLOSE_FLUSH_MS);
  assert.equal(extra, 1);
});

test('DirectChannel without a peerConnection still works', () => {
  const clock = createFakeClock();
  const { conn } = fakeConn();
  (conn as { peerConnection?: unknown }).peerConnection = undefined;
  const ch = new DirectChannel(conn as never, () => {}, clock);
  let closed = 0;
  ch.onClose(() => closed++);
  conn.emit('close');
  assert.equal(closed, 1);
});
