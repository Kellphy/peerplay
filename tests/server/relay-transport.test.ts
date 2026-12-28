import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server/src/app.ts';
import { createRelayHost, createRelayConnector, fetchRoomInfo } from '../../src/transports/relay.ts';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { createFakeClock } from '../../src/testing.ts';
import type { Channel } from '../../src/transport.ts';
import { ROOM_ID } from '../../src/index.ts';

const apps: ReturnType<typeof createApp>[] = [];
after(async () => { for (const a of apps) await a.close(); });

async function start(hostGraceMs?: number) {
  const app = createApp({ mode: 'auto', hostGraceMs });
  apps.push(app);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  return { app, cfg: { baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` } };
}

const nextMsg = (ch: Channel) => new Promise<unknown>((res) => { const off = ch.onMessage((m) => { off(); res(m); }); });
const dropAll = (app: ReturnType<typeof createApp>) => { for (const c of app.relay.wss.clients) c.terminate(); };

async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('host and guest exchange messages through the relay', async () => {
  const { cfg } = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  assert.equal(typeof host.secret, 'string');
  const hostChan = new Promise<Channel>((res) => host.onChannel(res));
  const g = await createRelayConnector(cfg).connect('ABCD23');
  const h = await hostChan;
  assert.equal(g.kind, 'relay');
  assert.equal(h.kind, 'relay');
  const atHost = nextMsg(h);
  g.send({ hello: 1 });
  assert.deepEqual(await atHost, { hello: 1 });
  const atGuest = nextMsg(g);
  h.send({ back: 2 });
  assert.deepEqual(await atGuest, { back: 2 });
  assert.deepEqual(await fetchRoomInfo(cfg, 'ABCD23'), { mode: 'auto', hostOnline: true, gameId: 'room' });
  const closed = new Promise<void>((res) => g.onClose(res));
  host.close();
  await closed;
});

test('unknown room rejects no_room; fetchRoomInfo is null', async () => {
  const { cfg } = await start();
  await assert.rejects(createRelayConnector(cfg).connect('ABCD23'), { message: 'no_room' });
  assert.equal(await fetchRoomInfo(cfg, 'ABCD23'), null);
});

test('second host gets room_taken', async () => {
  const { cfg } = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  await assert.rejects(createRelayHost(cfg, 'ABCD23', 'auto'), { message: 'room_taken' });
  host.close();
});

test('invalid code rejects bad_code for host and guest', async () => {
  const { cfg } = await start();
  await assert.rejects(createRelayHost(cfg, 'OOOO11', 'auto'), { message: 'bad_code' });
  await assert.rejects(createRelayConnector(cfg).connect('OOOO11'), { message: 'bad_code' });
});

test('host transport reconnects after its socket drops; guests are dropped and can rejoin', async () => {
  const { app, cfg } = await start();
  const statuses: string[] = [];
  const host = await createRelayHost(cfg, 'ABCD23', 'auto', { onStatus: (s) => statuses.push(s) });
  const first = new Promise<Channel>((res) => { const off = host.onChannel((ch) => { off(); res(ch); }); });
  const g = await createRelayConnector(cfg).connect('ABCD23');
  const h = await first;
  const gClosed = new Promise<void>((res) => g.onClose(res));
  const hClosed = new Promise<void>((res) => h.onClose(res));
  dropAll(app);
  await gClosed;
  await hClosed;
  await until(() => statuses.includes('online'), 'online');
  assert.deepEqual(statuses, ['reconnecting', 'online']);
  assert.deepEqual(await fetchRoomInfo(cfg, 'ABCD23'), { mode: 'auto', hostOnline: true, gameId: 'room' });
  const second = new Promise<Channel>((res) => host.onChannel(res));
  const g2 = await createRelayConnector(cfg).connect('ABCD23');
  const h2 = await second;
  const atHost = nextMsg(h2);
  g2.send({ again: true });
  assert.deepEqual(await atHost, { again: true });
  host.close();
});

test('a host can re-open its room with the saved secret', async () => {
  const { cfg } = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  const secret = host.secret;
  host.close();
  await until(async () => (await fetchRoomInfo(cfg, 'ABCD23'))?.hostOnline === false, 'host away');
  await assert.rejects(createRelayConnector(cfg).connect('ABCD23'), { message: 'failed' });
  await assert.rejects(createRelayHost(cfg, 'ABCD23', 'auto'), { message: 'room_taken' });
  const again = await createRelayHost(cfg, 'ABCD23', 'auto', { secret });
  assert.equal(again.secret, secret);
  again.close();
});

test('re-join that finds the code taken reports room_taken and stops', async () => {
  const { app, cfg } = await start(0);
  const clock = createFakeClock();
  const errors: unknown[] = [];
  const host = await createRelayHost(cfg, 'ABCD23', 'auto', { clock, onError: (e) => errors.push(e) });
  dropAll(app);
  await until(async () => (await fetchRoomInfo(cfg, 'ABCD23')) === null, 'room deleted');
  const thief = await createRelayHost(cfg, 'ABCD23', 'auto');
  clock.advance(0);
  await until(() => errors.length > 0, 'onError');
  assert.equal((errors[0] as Error).message, 'room_taken');
  clock.advance(60_000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(errors.length, 1);
  host.close();
  thief.close();
});

test('host rejects timeout when the server never answers joined', async () => {
  const silent = createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const clock = createFakeClock();
  const p = createRelayHost({ baseUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` }, 'ABCD23', 'auto', { clock });
  clock.advance(10000);
  await assert.rejects(p, { message: 'timeout' });
  silent.close();
});

test('fetchRoomInfo rejects failed on a malformed room body', async () => {
  for (const body of [{ mode: 'weird', hostOnline: true }, { mode: 'auto' }, null]) {
    const srv = httpServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const cfg = { baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
    await assert.rejects(fetchRoomInfo(cfg, 'ABCD23'), { message: 'failed' });
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('host join frame carries gameId room', async () => {
  const { app, cfg } = await start();
  const frames: unknown[] = [];
  app.relay.wss.on('connection', (ws) => ws.on('message', (raw) => frames.push(JSON.parse(String(raw)))));
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  assert.deepEqual(frames, [{ t: 'join', room: 'ABCD23', role: 'host', mode: 'auto', gameId: ROOM_ID }]);
  assert.equal(ROOM_ID, 'room');
  host.close();
});

test('fetchRoomInfo returns gameId room, also after a host re-join', async () => {
  const { app, cfg } = await start();
  const statuses: string[] = [];
  const host = await createRelayHost(cfg, 'ABCD23', 'auto', { onStatus: (s) => statuses.push(s) });
  assert.deepEqual(await fetchRoomInfo(cfg, 'ABCD23'), { mode: 'auto', hostOnline: true, gameId: 'room' });
  dropAll(app);
  await until(() => statuses.includes('online'), 'online');
  assert.deepEqual(await fetchRoomInfo(cfg, 'ABCD23'), { mode: 'auto', hostOnline: true, gameId: 'room' });
  host.close();
});

test('fetchRoomInfo drops an invalid gameId', async () => {
  const srv = httpServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ mode: 'auto', hostOnline: true, gameId: 'Bad Id!' }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const cfg = { baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
  assert.deepEqual(await fetchRoomInfo(cfg, 'ABCD23'), { mode: 'auto', hostOnline: true });
  await new Promise<void>((r) => srv.close(() => r()));
});

test('unreachable server rejects failed', async () => {
  const cfg = { baseUrl: 'http://127.0.0.1:1' };
  await assert.rejects(createRelayHost(cfg, 'ABCD23', 'auto'), { message: 'failed' });
  await assert.rejects(fetchRoomInfo(cfg, 'ABCD23'), { message: 'failed' });
});

test('closing a host-side channel closes that guest only', async () => {
  const { cfg } = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  const chans: Channel[] = [];
  host.onChannel((c) => chans.push(c));
  const g1 = await createRelayConnector(cfg).connect('ABCD23');
  const g2 = await createRelayConnector(cfg).connect('ABCD23');
  await until(() => chans.length === 2, 'two host channels');
  const closed1 = new Promise<void>((res) => g1.onClose(res));
  let g2Closed = false;
  g2.onClose(() => { g2Closed = true; });
  const hostSideClosed: string[] = [];
  chans[0]!.onClose(() => hostSideClosed.push('c0'));
  chans[0]!.close();
  await closed1;
  assert.deepEqual(hostSideClosed, ['c0']);
  assert.equal(g2Closed, false);
  const atHost = new Promise<unknown>((res) => chans[1]!.onMessage(res));
  g2.send('still here');
  assert.equal(await atHost, 'still here');
  host.close();
});

test('a message sent right before the host closes the channel is still delivered', async () => {
  const { cfg } = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  const hostChan = new Promise<Channel>((res) => host.onChannel(res));
  const g = await createRelayConnector(cfg).connect('ABCD23');
  const h = await hostChan;
  const log: string[] = [];
  g.onMessage((m) => log.push('msg:' + String(m)));
  const closed = new Promise<void>((res) => g.onClose(() => { log.push('close'); res(); }));
  h.send('refused');
  h.close();
  await closed;
  assert.deepEqual(log, ['msg:refused', 'close']);
  host.close();
});
