import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { createHostSession } from '../src/host.ts';
import { createGuestSession } from '../src/guest.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';
import type { Channel, GuestConnector } from '../src/transport.ts';

function setup() {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe', { timer: 60 });
  const sent: unknown[] = [];
  const closes: number[] = [];
  const ids: string[] = [];
  // Records what the guest sends; close() stays local so only an explicit bye can tell the host.
  const connector: GuestConnector = {
    async connect(code) {
      const ch = await net.guest().connect(code);
      ids.push(ch.peerId);
      const wrapped: Channel = {
        peerId: ch.peerId,
        kind: ch.kind,
        send(msg) { sent.push(msg); ch.send(msg); },
        onMessage: (cb) => ch.onMessage(cb),
        onClose: (cb) => ch.onClose(cb),
        close() { closes.push(sent.length); queueMicrotask(() => net.silence(ch.peerId)); },
      };
      return wrapped;
    },
  };
  const mkGuest = () => createGuestSession({
    connector, roomCode: 'ABC234', name: 'Ana', games: { 'tic-tac-toe': 1 },
    store: createMemoryStore(), clock,
  });
  return { net, clock, host, mkGuest, sent, closes, ids };
}

async function hello(net: ReturnType<typeof createMemoryNetwork>, token?: string): Promise<Channel> {
  const ch = await net.guest().connect('ABC234');
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana', ...(token ? { token } : {}) });
  await flush();
  return ch;
}

test('host treats bye as an immediate disconnect during a match', async () => {
  const { net, host } = setup();
  const ch = await hello(net);
  let closed = false;
  ch.onClose(() => { closed = true; });
  host.start();
  await flush();
  ch.send({ t: 'bye' });
  await flush();
  assert.equal(host.lobby().seats[1]!.connected, false);
  assert.equal(host.snapshot()!.timer.paused, true);
  assert.equal(closed, true);
});

test('host frees the seat on bye before the match starts', async () => {
  const { net, host } = setup();
  const ch = await hello(net);
  assert.equal(host.lobby().seats.length, 2);
  ch.send({ t: 'bye' });
  await flush();
  assert.equal(host.lobby().seats.length, 1);
});

test('bye from an unseated channel is ignored', async () => {
  const { net, host } = setup();
  const ch = await net.guest().connect('ABC234');
  ch.send({ t: 'bye' });
  await flush();
  assert.equal(host.lobby().seats.length, 1);
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana' });
  await flush();
  assert.equal(host.lobby().seats.length, 2);
});

test('guest close() sends bye before closing the channel', async () => {
  const { host, mkGuest, sent, closes } = setup();
  const g = mkGuest();
  await g.connect();
  host.start();
  await flush();
  g.close();
  assert.deepEqual(sent.at(-1), { t: 'bye' });
  assert.deepEqual(closes, [sent.length]);
  await flush();
  assert.equal(host.lobby().seats[1]!.connected, false);
});

test('guest close() before welcome sends no bye', async () => {
  const { mkGuest, sent } = setup();
  const g = mkGuest();
  const p = g.connect();
  g.close();
  await p;
  await flush();
  assert.ok(!sent.some((m) => (m as { t: string }).t === 'bye'));
});

test('pagehide sends bye; the guest reconnects to the same seat afterwards', async () => {
  const win = new EventTarget();
  (globalThis as { window?: unknown }).window = win;
  try {
    const { net, clock, host, mkGuest, sent } = setup();
    const g = mkGuest();
    await g.connect();
    host.start();
    await flush();
    win.dispatchEvent(new Event('pagehide'));
    assert.deepEqual(sent.at(-1), { t: 'bye' });
    await flush();
    assert.equal(host.lobby().seats[1]!.connected, false);
    assert.equal(g.connection(), 'disconnected');
    clock.advance(1000);
    await flush();
    await flush();
    assert.equal(g.connection(), 'peered');
    assert.equal(g.snapshot()!.you, 'p1');
    assert.equal(host.lobby().seats.length, 2);
    assert.equal(host.lobby().seats[1]!.connected, true);
    assert.equal(host.snapshot()!.timer.paused, false);
    g.close();
    const before = sent.length;
    win.dispatchEvent(new Event('pagehide'));
    assert.equal(sent.length, before);
    void net;
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test('a refused guest removes its pagehide listener', async () => {
  let listeners = 0;
  const win = {
    addEventListener(type: string) { if (type === 'pagehide') listeners++; },
    removeEventListener(type: string) { if (type === 'pagehide') listeners--; },
  };
  (globalThis as { window?: unknown }).window = win;
  try {
    const net = createMemoryNetwork();
    const clock = createFakeClock();
    createHostSession({
      games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
      store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
    });
    for (let i = 0; i < 5; i++) await hello(net);
    const g = createGuestSession({
      connector: net.guest(), roomCode: 'ABC234', name: 'Ana', games: { 'tic-tac-toe': 1 },
      store: createMemoryStore(), clock,
    });
    assert.equal(listeners, 1);
    const r = await g.connect();
    assert.deepEqual(r, { ok: false, reason: 'room_full' });
    assert.equal(listeners, 0);
    g.close();
    assert.equal(listeners, 0);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test('a raw channel can resume its seat with the token after bye', async () => {
  const { net, host } = setup();
  const ch = await net.guest().connect('ABC234');
  let token = '';
  ch.onMessage((m) => { if ((m as { t: string }).t === 'welcome') token = (m as { token: string }).token; });
  ch.send({ t: 'hello', protocol: PROTOCOL_VERSION, games: { 'tic-tac-toe': 1 }, name: 'Ana' });
  await flush();
  host.start();
  await flush();
  ch.send({ t: 'bye' });
  await flush();
  assert.equal(host.lobby().seats[1]!.connected, false);
  await hello(net, token);
  assert.equal(host.lobby().seats[1]!.connected, true);
  assert.equal(host.lobby().seats.length, 2);
});

test('host close sends a terminal bye to seated guests before closing their channels', async () => {
  const { net, host } = setup();
  const ch = await hello(net);
  const got: unknown[] = [];
  ch.onMessage((m) => got.push(typeof m === 'string' ? JSON.parse(m) : m));
  await host.close();
  await flush();
  assert.deepEqual(got.at(-1), { t: 'bye', reason: 'closed' });
});

test('host close ends the guest for good: closed, no retries', async () => {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  host.chooseGame('tic-tac-toe', { timer: 60 });
  let attempts = 0;
  // Hides channel close events, so only the bye message can tell the guest the host left.
  const connector: GuestConnector = {
    async connect(code) {
      attempts++;
      const ch = await net.guest().connect(code);
      return { peerId: ch.peerId, kind: ch.kind, send: (m) => ch.send(m), onMessage: (cb) => ch.onMessage(cb), onClose: () => () => {}, close: () => {} };
    },
  };
  const guest = createGuestSession({
    connector, roomCode: 'ABC234', name: 'Ana', games: { 'tic-tac-toe': 1 },
    store: createMemoryStore(), clock, retryDelaysMs: [1000],
  });
  assert.equal((await guest.connect()).ok, true);
  const ended: string[] = [];
  const states: string[] = [];
  guest.on('ended', (r) => ended.push(r));
  guest.on('connection', (s) => states.push(s));
  await host.close();
  await flush();
  assert.equal(guest.connection(), 'disconnected');
  assert.deepEqual(states, ['disconnected']);
  assert.deepEqual(ended, ['closed']);
  assert.equal(guest.ended(), 'closed');
  clock.advance(60_000);
  await flush();
  assert.equal(attempts, 1);
  assert.deepEqual(await guest.connect(), { ok: false, reason: 'closed' });
});

test('after a welcome, a relay no_room while reconnecting ends the guest as expired', async () => {
  const net = createMemoryNetwork();
  const clock = createFakeClock();
  const host = createHostSession({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store: createMemoryStore(), clock, connectionMode: 'auto', seed: 1,
  });
  let attempts = 0;
  const inner = net.guest();
  const guest = createGuestSession({
    connector: { connect: (c) => { attempts++; return inner.connect(c); } }, roomCode: 'ABC234', name: 'Ana',
    games: { 'tic-tac-toe': 1 }, store: createMemoryStore(), clock, retryDelaysMs: [1000],
  });
  assert.equal((await guest.connect()).ok, true);
  const ended: string[] = [];
  guest.on('ended', (r) => ended.push(r));
  // An ordinary drop is resumable...
  net.drop('mem-1');
  await flush();
  assert.equal(guest.ended(), null);
  // ...but the room is gone before the retry (relay expiry: the lookup answers no_room).
  void host.close();
  await flush();
  clock.advance(1000);
  await flush();
  assert.equal(attempts, 2);
  assert.deepEqual(ended, ['expired']);
  assert.equal(guest.ended(), 'expired');
  assert.equal(guest.connection(), 'disconnected');
  clock.advance(60_000);
  await flush();
  assert.equal(attempts, 2);
});