import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server/src/app.ts';
import { createRelayHost, createRelayConnector, fetchRoomMode } from '../../src/transports/relay.ts';
import { createServer } from 'node:net';
import { createFakeClock } from '../../src/testing.ts';
import type { Channel } from '../../src/transport.ts';

const apps: ReturnType<typeof createApp>[] = [];
after(async () => { for (const a of apps) await a.close(); });

async function start() {
  const app = createApp({ mode: 'auto' });
  apps.push(app);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

const nextMsg = (ch: Channel) => new Promise<unknown>((res) => { const off = ch.onMessage((m) => { off(); res(m); }); });

test('host and guest exchange messages through the relay', async () => {
  const cfg = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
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
  assert.equal(await fetchRoomMode(cfg, 'ABCD23'), 'auto');
  const closed = new Promise<void>((res) => g.onClose(res));
  host.close();
  await closed;
});

test('unknown room rejects no_room; fetchRoomMode is null', async () => {
  const cfg = await start();
  await assert.rejects(createRelayConnector(cfg).connect('ABCD23'), { message: 'no_room' });
  assert.equal(await fetchRoomMode(cfg, 'ABCD23'), null);
});

test('second host gets room_taken', async () => {
  const cfg = await start();
  const host = await createRelayHost(cfg, 'ABCD23', 'auto');
  await assert.rejects(createRelayHost(cfg, 'ABCD23', 'auto'), { message: 'room_taken' });
  host.close();
});

test('host rejects timeout when the server never answers joined', async () => {
  const silent = createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const clock = createFakeClock();
  const p = createRelayHost({ baseUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` }, 'ABCD23', 'auto', clock);
  clock.advance(10000);
  await assert.rejects(p, { message: 'timeout' });
  silent.close();
});

test('unreachable server rejects failed', async () => {
  const cfg = { baseUrl: 'http://127.0.0.1:1' };
  await assert.rejects(createRelayHost(cfg, 'ABCD23', 'auto'), { message: 'failed' });
  await assert.rejects(fetchRoomMode(cfg, 'ABCD23'), { message: 'failed' });
});

