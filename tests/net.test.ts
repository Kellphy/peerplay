import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectWithFallback, DEFAULT_DIRECT_TIMEOUT_MS, mergeHostTransports } from '../src/net.ts';
import { createFakeClock, flush } from '../src/testing.ts';
import type { Channel, HostTransport } from '../src/transport.ts';

function fakeChannel(kind: 'direct' | 'relay'): Channel {
  return { peerId: kind, kind, send() {}, onMessage: () => () => {}, onClose: () => () => {}, close() {} };
}

test('hosted never calls direct', async () => {
  const clock = createFakeClock();
  let directCalls = 0;
  const relay = fakeChannel('relay');
  const ch = await connectWithFallback({ mode: 'hosted', clock, direct: () => { directCalls++; return Promise.reject(new Error('x')); }, relay: async () => relay });
  assert.equal(ch, relay);
  assert.equal(directCalls, 0);
});

test('peered with failing direct rejects failed and never calls relay', async () => {
  const clock = createFakeClock();
  let relayCalls = 0;
  await assert.rejects(
    connectWithFallback({ mode: 'peered', clock, direct: () => Promise.reject(new Error('boom')), relay: async () => { relayCalls++; return fakeChannel('relay'); } }),
    { message: 'failed' },
  );
  assert.equal(relayCalls, 0);
});

test('auto returns direct when it opens in time', async () => {
  const clock = createFakeClock();
  const direct = fakeChannel('direct');
  let resolveDirect!: (c: Channel) => void;
  const p = connectWithFallback({ mode: 'auto', clock, direct: () => new Promise((r) => { resolveDirect = r; }), relay: async () => fakeChannel('relay') });
  clock.advance(3000);
  resolveDirect(direct);
  assert.equal(await p, direct);
});

test('auto falls back to relay after the direct timeout and closes a late direct channel', async () => {
  const clock = createFakeClock();
  const relay = fakeChannel('relay');
  let resolveDirect!: (c: Channel) => void;
  const p = connectWithFallback({ mode: 'auto', clock, direct: () => new Promise((r) => { resolveDirect = r; }), relay: async () => relay });
  clock.advance(10000);
  assert.equal(await p, relay);
  let closed = false;
  const late = { ...fakeChannel('direct'), close() { closed = true; } };
  resolveDirect(late);
  await flush();
  assert.equal(closed, true);
});

test('auto starts the relay after DEFAULT_DIRECT_TIMEOUT_MS (6000 ms) by default', async () => {
  assert.equal(DEFAULT_DIRECT_TIMEOUT_MS, 6000);
  const clock = createFakeClock();
  let relayCalls = 0;
  const p = connectWithFallback({ mode: 'auto', clock, direct: () => new Promise(() => {}), relay: async () => { relayCalls++; return fakeChannel('relay'); } });
  clock.advance(5999);
  assert.equal(relayCalls, 0);
  clock.advance(1);
  assert.equal(relayCalls, 1);
  assert.equal((await p).kind, 'relay');
});

test('auto directTimeoutMs overrides the default', async () => {
  const clock = createFakeClock();
  let relayCalls = 0;
  const p = connectWithFallback({ mode: 'auto', clock, directTimeoutMs: 7000, direct: () => new Promise(() => {}), relay: async () => { relayCalls++; return fakeChannel('relay'); } });
  clock.advance(6999);
  assert.equal(relayCalls, 0);
  clock.advance(1);
  assert.equal(relayCalls, 1);
  await p;
});

test('auto with direct rejecting at once returns relay without waiting', async () => {
  const clock = createFakeClock();
  const relay = fakeChannel('relay');
  assert.equal(await connectWithFallback({ mode: 'auto', clock, direct: () => Promise.reject(new Error('x')), relay: async () => relay }), relay);
});

test('auto with both failing rejects with the relay error', async () => {
  const clock = createFakeClock();
  await assert.rejects(
    connectWithFallback({ mode: 'auto', clock, direct: () => Promise.reject(new Error('d')), relay: () => Promise.reject(new Error('no_room')) }),
    { message: 'no_room' },
  );
});

test('mergeHostTransports fans in channels and closes all', () => {
  const make = () => {
    const cbs: ((c: Channel) => void)[] = [];
    let closed = false;
    const t: HostTransport = { onChannel: (cb) => { cbs.push(cb); return () => {}; }, close: () => { closed = true; } };
    return { t, emit: (c: Channel) => cbs.forEach((cb) => cb(c)), isClosed: () => closed };
  };
  const a = make(), b = make();
  const merged = mergeHostTransports(a.t, b.t);
  const seen: Channel[] = [];
  merged.onChannel((c) => seen.push(c));
  const c1 = fakeChannel('direct'), c2 = fakeChannel('relay');
  a.emit(c1); b.emit(c2);
  assert.deepEqual(seen, [c1, c2]);
  merged.close();
  assert.ok(a.isClosed() && b.isClosed());
});

test('auto rejects with the relay error when relay fails while direct never settles', async () => {
  const clock = createFakeClock();
  const p = connectWithFallback({ mode: 'auto', clock, direct: () => new Promise<Channel>(() => {}), relay: () => Promise.reject(new Error('no_room')) });
  clock.advance(10000);
  await assert.rejects(p, { message: 'no_room' });
});

test('auto: a direct channel resolving after the relay already rejected is closed and nothing else happens', async () => {
  const clock = createFakeClock();
  let relayCalls = 0;
  let resolveDirect!: (c: Channel) => void;
  const p = connectWithFallback({
    mode: 'auto', clock,
    direct: () => new Promise<Channel>((r) => { resolveDirect = r; }),
    relay: () => { relayCalls++; return Promise.reject(new Error('no_room')); },
  });
  clock.advance(10000);
  await assert.rejects(p, { message: 'no_room' });
  let closed = 0;
  resolveDirect({ ...fakeChannel('direct'), close() { closed++; } });
  await flush();
  clock.advance(60000);
  await flush();
  assert.equal(closed, 1);
  assert.equal(relayCalls, 1);
});

test('onDirectFailed reports the direct failure cause (auto and peered)', async () => {
  const clock = createFakeClock();
  const causes: string[] = [];
  const relay = fakeChannel('relay');
  const fail = () => Promise.reject(new Error('failed', { cause: 'peer-unavailable' }));
  assert.equal(await connectWithFallback({ mode: 'auto', clock, direct: fail, relay: async () => relay, onDirectFailed: (c) => causes.push(c) }), relay);
  await assert.rejects(connectWithFallback({ mode: 'peered', clock, direct: () => Promise.reject(new Error('timeout')), relay: async () => relay, onDirectFailed: (c) => causes.push(c) }), { message: 'failed' });
  assert.deepEqual(causes, ['peer-unavailable', 'timeout']);
});

test('a throwing onDirectFailed does not break the fallback', async () => {
  const clock = createFakeClock();
  const relay = fakeChannel('relay');
  assert.equal(await connectWithFallback({ mode: 'auto', clock, direct: () => Promise.reject(new Error('x')), relay: async () => relay, onDirectFailed: () => { throw new Error('boom'); } }), relay);
});