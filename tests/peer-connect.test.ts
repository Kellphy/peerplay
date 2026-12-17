import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectViaPeer } from '../src/transports/peer-connect.ts';
import type { PeerConnLike, PeerLike } from '../src/transports/peer-connect.ts';
import { createFakeClock, flush } from '../src/testing.ts';
import type { Channel } from '../src/transport.ts';

type Cb = (...args: any[]) => void;
class Emitter {
  cbs = new Map<string, Cb[]>();
  on(ev: string, cb: Cb) { this.cbs.set(ev, [...(this.cbs.get(ev) ?? []), cb]); return this; }
  emit(ev: string, ...a: unknown[]) { for (const cb of this.cbs.get(ev) ?? []) cb(...a); }
}
class FakeConn extends Emitter implements PeerConnLike { close() {} }
class FakePeer extends Emitter implements PeerLike {
  conns: FakeConn[] = [];
  destroyed = false;
  connect() { const c = new FakeConn(); this.conns.push(c); return c; }
  destroy() { this.destroyed = true; }
}

function setup(timeoutMs = 10_000) {
  const clock = createFakeClock();
  const peer = new FakePeer();
  const s = { clock, peer, outcome: undefined as unknown };
  connectViaPeer({
    createPeer: () => peer, targetId: 'peerplay-ABC234', timeoutMs, clock,
    wrap: () => ({ peerId: 'x', kind: 'direct' } as unknown as Channel),
  }).then((ch) => { s.outcome = ch; }, (e) => { s.outcome = e; });
  return s;
}

test('opens once the data connection opens', async () => {
  const s = setup();
  s.peer.emit('open');
  s.peer.conns[0]!.emit('open');
  await flush();
  assert.equal((s.outcome as Channel).kind, 'direct');
  assert.equal(s.peer.destroyed, false);
});

test('a PeerJS error rejects at once with its type as cause and no retry', async () => {
  const s = setup();
  s.peer.emit('open');
  s.peer.emit('error', { type: 'peer-unavailable' });
  await flush();
  const e = s.outcome as Error;
  assert.equal(e.message, 'failed');
  assert.equal(e.cause, 'peer-unavailable');
  assert.equal(s.peer.conns.length, 1);
  assert.equal(s.peer.destroyed, true);
});

test('a data connection close rejects with cause conn-close', async () => {
  const s = setup();
  s.peer.emit('open');
  s.peer.conns[0]!.emit('close');
  await flush();
  assert.equal((s.outcome as Error).cause, 'conn-close');
});

test('times out at the deadline with cause timeout', async () => {
  const s = setup();
  s.clock.advance(10_000);
  await flush();
  assert.equal((s.outcome as Error).message, 'timeout');
  assert.equal((s.outcome as Error).cause, 'timeout');
  assert.equal(s.peer.destroyed, true);
});
