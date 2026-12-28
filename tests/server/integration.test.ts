import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { WebSocket as WsSocket } from 'ws';
import { createApp } from '../../server/src/app.ts';
import { createRelayHost, createRelayConnector } from '../../src/transports/relay.ts';
import { createHostSession } from '../../src/host.ts';
import type { HostSession } from '../../src/host.ts';
import { createGuestSession } from '../../src/guest.ts';
import type { GuestSession } from '../../src/guest.ts';
import { loadStoredHost, restoreHostSession } from '../../src/persist.ts';
import { systemClock } from '../../src/transport.ts';
import { createMemoryStore } from '../../src/testing.ts';
import { ticTacToe } from '../../examples/tic-tac-toe.ts';

const CODE = 'ABCD23';
const apps: ReturnType<typeof createApp>[] = [];
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const c of cleanups) await c();
  for (const a of apps) await a.close();
});

async function start() {
  const app = createApp({ mode: 'auto' });
  apps.push(app);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  return { app, cfg: { baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` } };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Runs `fn` and returns the relay socket(s) that the server accepted meanwhile. */
async function newSockets(app: ReturnType<typeof createApp>, fn: () => Promise<unknown>): Promise<WsSocket[]> {
  const before = new Set(app.relay.wss.clients);
  await fn();
  return [...app.relay.wss.clients].filter((c) => !before.has(c));
}

function guestFor(cfg: { baseUrl: string }, store = createMemoryStore()): GuestSession {
  const g = createGuestSession({
    connector: createRelayConnector(cfg), roomCode: CODE, name: 'Ana',
    games: { [ticTacToe.id]: ticTacToe.version }, store, clock: systemClock, retryDelaysMs: [50, 100],
  });
  cleanups.push(() => g.close());
  return g;
}

const seatUp = (host: HostSession) => host.lobby().seats.find((s) => s.id === 'p1')?.connected === true;

/** Waits until the guest went down and came back, with the host seeing seat p1 connected. */
async function waitRejoin(host: HostSession, guest: GuestSession, drop: () => void): Promise<void> {
  const states: string[] = [];
  const off = guest.on('connection', (s: string) => states.push(s));
  drop();
  await until(() => states.includes('disconnected') && guest.connection() === 'hosted' && seatUp(host), 'guest rejoin');
  off();
}

test('relay end to end: moves survive guest and host socket drops', async () => {
  const { app, cfg } = await start();
  let relay!: Awaited<ReturnType<typeof createRelayHost>>;
  const [hostSock] = await newSockets(app, async () => { relay = await createRelayHost(cfg, CODE, 'auto'); });
  const host = createHostSession({
    games: [ticTacToe], roomCode: CODE, hostName: 'Host', transport: relay, store: createMemoryStore(),
    clock: systemClock, connectionMode: 'auto', seed: 1, hostSecret: relay.secret,
  });
  host.chooseGame(ticTacToe.id);
  cleanups.push(() => host.close());
  const guest = guestFor(cfg);
  let guestSock: WsSocket | undefined;
  [guestSock] = await newSockets(app, async () => {
    assert.deepEqual(await guest.connect(), { ok: true, seat: 'p1' });
  });

  assert.deepEqual(host.start(), { ok: true });
  assert.equal(host.move('place', { cell: 4 }), null);
  await until(() => guest.snapshot()?.turnSeq === 1, 'first move at guest');

  await waitRejoin(host, guest, () => guestSock!.terminate());
  guest.move('place', { cell: 0 });
  await until(() => host.snapshot()?.turnSeq === 2, 'guest move after reconnect');

  await waitRejoin(host, guest, () => hostSock!.terminate());
  assert.equal(host.move('place', { cell: 8 }), null);
  await until(() => guest.snapshot()?.turnSeq === 3, 'host move after host reconnect');
  guest.move('place', { cell: 2 });
  await until(() => host.snapshot()?.turnSeq === 4, 'guest move after host reconnect');
});

test('killed host app restores the match on the same code and the guest gets its seat back', async () => {
  const { cfg } = await start();
  const store = createMemoryStore();
  const relay1 = await createRelayHost(cfg, CODE, 'auto');
  const host1 = createHostSession({
    games: [ticTacToe], roomCode: CODE, hostName: 'Host', transport: relay1, store,
    clock: systemClock, connectionMode: 'auto', seed: 1, hostSecret: relay1.secret,
  });
  host1.chooseGame(ticTacToe.id);
  const guest = guestFor(cfg);
  assert.deepEqual(await guest.connect(), { ok: true, seat: 'p1' });
  host1.start();
  host1.move('place', { cell: 4 });
  await until(() => guest.snapshot()?.turnSeq === 1, 'move at guest');
  await host1.persistNow();
  const saved = JSON.stringify(store.dump());

  // The app is killed: its socket goes away, the session never runs close().
  relay1.close();
  await until(() => guest.connection() === 'disconnected', 'guest notices');
  const dump = JSON.parse(saved) as Record<string, string>;
  for (const [k, v] of Object.entries(dump)) await store.set(k, v);

  await assert.rejects(createRelayHost(cfg, CODE, 'auto'), { message: 'room_taken' });

  const secret = (await loadStoredHost(store, CODE))!.hostSecret!;
  const relay2 = await createRelayHost(cfg, CODE, 'auto', { secret });
  const host2 = (await restoreHostSession({
    games: [ticTacToe], roomCode: CODE, hostName: 'Host', transport: relay2, store,
    clock: systemClock, connectionMode: 'auto',
  }))!;
  cleanups.push(() => host2.close());
  assert.equal(host2.snapshot()!.turnSeq, 1);
  await until(() => guest.connection() === 'hosted' && seatUp(host2), 'guest back on restored host');
  assert.equal(guest.snapshot()!.you, 'p1');
  guest.move('place', { cell: 0 });
  await until(() => host2.snapshot()?.turnSeq === 2, 'guest move on restored host');
});
