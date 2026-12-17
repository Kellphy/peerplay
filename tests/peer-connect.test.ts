import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectViaPeer, PEER_UNAVAILABLE_RETRY_MS } from '../src/transports/peer-connect.ts';
import type { PeerConnLike, PeerLike } from '../src/transports/peer-connect.ts';
import { createFakeClock, flush } from '../src/testing.ts';
import type { Channel } from '../src/transport.ts';

type Cb = (...args: any[]) => void;
class Emitter {
  cbs = new Map<string, Cb[]>();
  on(ev: string, cb: Cb) { this.cbs.set(ev, [...(this.cbs.get(ev) ?? []), cb]); return this; }
  emit(ev: string, ...a: unknown[]) { for (const cb of this.cbs.get(ev) ?? []) cb(...a); }
}
class FakeConn extends Emitter implements PeerConnLike { closed = false; close() { this.closed = true; } }
class FakePeer extends Emitter implements PeerLike {
  conns: FakeConn[] = [];
  destroyed = false;
  connect() { const c = new FakeConn(); this.conns.push(c); return c; }
  destroy() { this.destroyed = true; }
}

function setup(timeoutMs = 4000) {
  const clock = createFakeClock();
  const peer = new FakePeer();
  let outcome: Channel | Error | undefined;
  connectViaPeer({
    createPeer: () => peer, targetId: 'peerplay-ABC234', timeoutMs, clock,
    wrap: (conn) => ({ peerId: 'x', kind: 'direct', conn } as unknown as Channel),
  }).then((ch) => { outcome = ch; }, (e) => { outcome = e; });
  return { clock, peer, get outcome() { return outcome; } };
}

test('retry delays are 500 ms then 1000 ms', () => {
  assert.deepEqual(PEER_UNAVAILABLE_RETRY_MS, [500, 1000]);
});

test('peer-unavailable retries connect with backoff and then succeeds', async () => {
  const s = setup();
  s.peer.emit('open');
  assert.equal(s.peer.conns.length, 1);
  s.peer.emit('error', { type: 'peer-unavailable' });
  s.peer.conns[0]!.emit('close');
  await flush();
  assert.equal(s.outcome, undefined);
  s.clock.advance(499);
  assert.equal(s.peer.conns.length, 1);
  s.clock.advance(1);
  assert.equal(s.peer.conns.length, 2);
  s.peer.emit('error', { type: 'peer-unavailable' });
  s.clock.advance(1000);
  assert.equal(s.peer.conns.length, 3);
  s.peer.conns[2]!.emit('open');
  await flush();
  assert.ok(s.outcome && !((s.outcome as object) instanceof Error));
  assert.equal(s.peer.destroyed, false);
});

test('peer-unavailable fails after the retries are used up', async () => {
  const s = setup();
  s.peer.emit('open');
  s.peer.emit('error', { type: 'peer-unavailable' });
  s.clock.advance(500);
  s.peer.emit('error', { type: 'peer-unavailable' });
  s.clock.advance(1000);
  s.peer.emit('error', { type: 'peer-unavailable' });
  await flush();
  assert.equal((s.outcome as Error).message, 'failed');
  assert.equal(s.peer.conns.length, 3);
  assert.equal(s.peer.destroyed, true);
});

test('no retry is scheduled past the deadline', async () => {
  const s = setup(800);
  s.peer.emit('open');
  s.clock.advance(400);
  s.peer.emit('error', { type: 'peer-unavailable' });
  await flush();
  assert.equal((s.outcome as Error).message, 'failed');
  assert.equal(s.peer.conns.length, 1);
});

test('other errors fail immediately without retry', async () => {
  const s = setup();
  s.peer.emit('open');
  s.peer.emit('error', { type: 'network' });
  await flush();
  assert.equal((s.outcome as Error).message, 'failed');
  assert.equal(s.peer.conns.length, 1);
  assert.equal(s.peer.destroyed, true);
});

test('connection close without peer-unavailable fails immediately', async () => {
  const s = setup();
  s.peer.emit('open');
  s.peer.conns[0]!.emit('close');
  await flush();
  assert.equal((s.outcome as Error).message, 'failed');
});

test('times out at the deadline', async () => {
  const s = setup();
  s.clock.advance(4000);
  await flush();
  assert.equal((s.outcome as Error).message, 'timeout');
  assert.equal(s.peer.destroyed, true);
});
