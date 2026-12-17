import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server/src/app.ts';
import { WsClient } from '../../server/src/ws-client.ts';
import type { ConnectionMode } from '../../src/protocol.ts';

type App = ReturnType<typeof createApp>;
const apps: App[] = [];
const sockets: WebSocket[] = [];

async function start(mode: ConnectionMode, staticDir?: string, heartbeatMs?: number, hostGraceMs?: number) {
  const app = createApp({ mode, staticDir, heartbeatMs, hostGraceMs });
  apps.push(app);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const port = (app.server.address() as AddressInfo).port;
  return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/relay` };
}

class Client {
  ws: WebSocket;
  msgs: any[] = [];
  closed = false;
  private waiters: (() => void)[] = [];
  constructor(url: string) {
    this.ws = new WebSocket(url);
    sockets.push(this.ws);
    this.ws.onmessage = (e) => {
      this.msgs.push(JSON.parse(String(e.data)));
      this.waiters.splice(0).forEach((w) => w());
    };
    this.ws.onclose = () => {
      this.closed = true;
      this.waiters.splice(0).forEach((w) => w());
    };
  }
  open() {
    return new Promise<void>((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = () => rej(new Error('ws error'));
    });
  }
  send(o: unknown) { this.ws.send(JSON.stringify(o)); }
  async next(): Promise<any> {
    const deadline = Date.now() + 3000;
    while (this.msgs.length === 0) {
      if (Date.now() > deadline) throw new Error('timeout waiting for message');
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 100);
      });
    }
    return this.msgs.shift();
  }
  async waitClosed() {
    const deadline = Date.now() + 3000;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error('timeout waiting for close');
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 100); });
    }
  }
}

async function connect(url: string, first: unknown) {
  const c = new Client(url);
  await c.open();
  c.send(first);
  return c;
}
const host = (url: string, mode: ConnectionMode = 'auto', room = 'ABCD23', secret?: string) =>
  connect(url, secret === undefined ? { t: 'join', room, role: 'host', mode } : { t: 'join', room, role: 'host', mode, secret });
const sha256 = async (s: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('hex');
async function joinedSecret(c: Client): Promise<string> {
  const m = await c.next();
  assert.equal(m.t, 'joined');
  assert.equal(typeof m.secret, 'string');
  return m.secret;
}
const guest = (url: string, clientId = 'g1', room = 'ABCD23') =>
  connect(url, { t: 'join', room, role: 'guest', clientId });

after(async () => {
  for (const s of sockets) s.close();
  for (const a of apps) await a.close();
});

test('healthz and config', async () => {
  const s = await start('auto');
  const h = await fetch(`${s.http}/healthz`);
  assert.equal(h.status, 200);
  assert.equal(await h.text(), 'ok');
  assert.deepEqual(await (await fetch(`${s.http}/api/config`)).json(), { mode: 'auto' });
});

test('api carries CORS header for the Android origin', async () => {
  const s = await start('auto');
  const r = await fetch(`${s.http}/api/config`, { headers: { Origin: 'https://localhost' } });
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
});

test('host registers a room; second host gets room_taken', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await joinedSecret(h);
  const r = await fetch(`${s.http}/api/rooms/ABCD23`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { mode: 'auto', hostOnline: true });
  const h2 = await host(s.ws);
  assert.deepEqual(await h2.next(), { t: 'error', reason: 'room_taken' });
  await h2.waitClosed();
  assert.equal((await fetch(`${s.http}/api/rooms/ABCD23`)).status, 200);
});

test('invalid room code on the API is 404', async () => {
  const s = await start('auto');
  assert.equal((await fetch(`${s.http}/api/rooms/OOOO11`)).status, 404);
});

test('guest and host exchange data', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await h.next();
  const g = await guest(s.ws, 'g1');
  assert.deepEqual(await g.next(), { t: 'joined' });
  assert.deepEqual(await h.next(), { t: 'guest-joined', clientId: 'g1' });
  g.send({ t: 'data', data: { x: 1 } });
  assert.deepEqual(await h.next(), { t: 'from', clientId: 'g1', data: { x: 1 } });
  h.send({ t: 'to', clientId: 'g1', data: { y: 2 } });
  assert.deepEqual(await g.next(), { t: 'data', data: { y: 2 } });
});

test('guest with the same clientId replaces the old socket', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await h.next();
  const g1 = await guest(s.ws, 'g1');
  await g1.next();
  await h.next();
  const g2 = await guest(s.ws, 'g1');
  assert.deepEqual(await g2.next(), { t: 'joined' });
  await g1.waitClosed();
  h.send({ t: 'to', clientId: 'g1', data: 'hi' });
  assert.deepEqual(await g2.next(), { t: 'data', data: 'hi' });
});

test('host mode peered disables relay', async () => {
  const s = await start('auto');
  const h = await host(s.ws, 'peered');
  await h.next();
  assert.deepEqual(await (await fetch(`${s.http}/api/rooms/ABCD23`)).json(), { mode: 'peered', hostOnline: true });
  const g = await guest(s.ws);
  assert.deepEqual(await g.next(), { t: 'error', reason: 'relay_disabled' });
});

test('guest to a missing room gets no_room', async () => {
  const s = await start('auto');
  const g = await guest(s.ws);
  assert.deepEqual(await g.next(), { t: 'error', reason: 'no_room' });
  await g.waitClosed();
});

test('server mode hosted overrides host mode peered', async () => {
  const s = await start('hosted');
  const h = await host(s.ws, 'peered');
  await h.next();
  assert.deepEqual(await (await fetch(`${s.http}/api/rooms/ABCD23`)).json(), { mode: 'hosted', hostOnline: true });
  const g = await guest(s.ws);
  assert.deepEqual(await g.next(), { t: 'joined' });
  assert.deepEqual(await h.next(), { t: 'guest-joined', clientId: 'g1' });
});

test('oversized frame is dropped and socket stays usable', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await h.next();
  const g = await guest(s.ws);
  await g.next();
  await h.next();
  g.send({ t: 'data', data: 'x'.repeat(70000) });
  g.send({ t: 'data', data: 'ok' });
  assert.deepEqual(await h.next(), { t: 'from', clientId: 'g1', data: 'ok' });
  assert.equal(g.closed, false);
});

test('malformed frames are ignored', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await h.next();
  const g = await guest(s.ws);
  await g.next();
  await h.next();
  g.ws.send('not json');
  g.send({ t: 'bogus' });
  g.send({ t: 'data', data: 1 });
  assert.deepEqual(await h.next(), { t: 'from', clientId: 'g1', data: 1 });
});

test('guest leaving notifies host; host leaving sends host-away, closes guests and reserves the room', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await h.next();
  const g = await guest(s.ws);
  await g.next();
  await h.next();
  const g2 = await guest(s.ws, 'g2');
  await g2.next();
  await h.next();
  g2.ws.close();
  assert.deepEqual(await h.next(), { t: 'guest-left', clientId: 'g2' });
  h.ws.close();
  assert.deepEqual(await g.next(), { t: 'host-away' });
  await g.waitClosed();
  const r = await fetch(`${s.http}/api/rooms/ABCD23`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { mode: 'auto', hostOnline: false });
  const g3 = await guest(s.ws, 'g3');
  assert.deepEqual(await g3.next(), { t: 'error', reason: 'host_away' });
  await g3.waitClosed();
});

test('host re-joins a reserved room only with its secret', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  const secret = await joinedSecret(h);
  h.ws.close();
  await h.waitClosed();
  const thief = await host(s.ws, 'auto', 'ABCD23');
  assert.deepEqual(await thief.next(), { t: 'error', reason: 'room_taken' });
  const wrong = await host(s.ws, 'auto', 'ABCD23', 'not-the-secret');
  assert.deepEqual(await wrong.next(), { t: 'error', reason: 'room_taken' });
  const back = await host(s.ws, 'auto', 'ABCD23', secret);
  assert.deepEqual(await back.next(), { t: 'joined', secret });
  assert.deepEqual(await (await fetch(`${s.http}/api/rooms/ABCD23`)).json(), { mode: 'auto', hostOnline: true });
  const g = await guest(s.ws);
  assert.deepEqual(await g.next(), { t: 'joined' });
  assert.deepEqual(await back.next(), { t: 'guest-joined', clientId: 'g1' });
});

test('host with the secret replaces a still-open host socket', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  const secret = await joinedSecret(h);
  const h2 = await host(s.ws, 'auto', 'ABCD23', secret);
  assert.deepEqual(await h2.next(), { t: 'joined', secret });
  await h.waitClosed();
  const g = await guest(s.ws);
  assert.deepEqual(await g.next(), { t: 'joined' });
  assert.deepEqual(await h2.next(), { t: 'guest-joined', clientId: 'g1' });
});

const roomInfo = async (http: string) => (await fetch(`${http}/api/rooms/ABCD23`)).json();

test('room info includes the host\'s game id', async () => {
  const s = await start('auto');
  const h = await connect(s.ws, { t: 'join', room: 'ABCD23', role: 'host', mode: 'auto', gameId: 'duma' });
  await joinedSecret(h);
  assert.deepEqual(await roomInfo(s.http), { mode: 'auto', hostOnline: true, gameId: 'duma' });
});

test('reserved room keeps its game id', async () => {
  const s = await start('auto');
  const h = await connect(s.ws, { t: 'join', room: 'ABCD23', role: 'host', mode: 'auto', gameId: 'duma' });
  await joinedSecret(h);
  const g = await guest(s.ws);
  await g.next();
  await h.next();
  h.ws.close();
  assert.deepEqual(await g.next(), { t: 'host-away' });
  assert.deepEqual(await roomInfo(s.http), { mode: 'auto', hostOnline: false, gameId: 'duma' });
});

test('host without game id → no gameId field', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await joinedSecret(h);
  assert.deepEqual(await roomInfo(s.http), { mode: 'auto', hostOnline: true });
});

test('invalid game id is ignored', async () => {
  const s = await start('auto');
  const h = await connect(s.ws, { t: 'join', room: 'ABCD23', role: 'host', mode: 'auto', gameId: 'Bad Id!' });
  await joinedSecret(h);
  assert.deepEqual(await roomInfo(s.http), { mode: 'auto', hostOnline: true });
});

test('re-join with the secret updates the game id when given and keeps it when omitted', async () => {
  const s = await start('auto');
  const h = await connect(s.ws, { t: 'join', room: 'ABCD23', role: 'host', mode: 'auto', gameId: 'duma' });
  const secret = await joinedSecret(h);
  const h2 = await connect(s.ws, { t: 'join', room: 'ABCD23', role: 'host', mode: 'auto', secret, gameId: 'other-game' });
  assert.deepEqual(await h2.next(), { t: 'joined', secret });
  assert.deepEqual(await roomInfo(s.http), { mode: 'auto', hostOnline: true, gameId: 'other-game' });
  const h3 = await host(s.ws, 'auto', 'ABCD23', secret);
  assert.deepEqual(await h3.next(), { t: 'joined', secret });
  assert.deepEqual(await roomInfo(s.http), { mode: 'auto', hostOnline: true, gameId: 'other-game' });
});

test('a free code accepts a host-provided secret', async () => {
  const s = await start('auto');
  const h = await host(s.ws, 'auto', 'ABCD23', 'my-saved-secret-1234');
  assert.deepEqual(await h.next(), { t: 'joined', secret: 'my-saved-secret-1234' });
});

test('reserved room is deleted when the grace period ends', async () => {
  const s = await start('auto', undefined, undefined, 100);
  const h = await host(s.ws);
  await h.next();
  h.ws.close();
  await h.waitClosed();
  const deadline = Date.now() + 3000;
  let status = 200;
  while (status !== 404 && Date.now() < deadline) {
    status = (await fetch(`${s.http}/api/rooms/ABCD23`)).status;
    if (status !== 404) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(status, 404);
  const h2 = await host(s.ws);
  await joinedSecret(h2);
});

test('invalid code gets bad_code for host and guest', async () => {
  const s = await start('auto');
  const h = await host(s.ws, 'auto', 'OOOO11');
  assert.deepEqual(await h.next(), { t: 'error', reason: 'bad_code' });
  const g = await guest(s.ws, 'g1', 'OOOO11');
  assert.deepEqual(await g.next(), { t: 'error', reason: 'bad_code' });
});

test('PeerJS room ids need the room peer token', async () => {
  const s = await start('auto');
  const base = s.ws.replace('/relay', '');
  const url = (token: string) => `${base}/peerjs/peerjs?key=peerjs&id=peerplay-ABCD23&token=${token}`;
  const early = new Client(url('x'));
  early.ws.onerror = () => {};
  await early.waitClosed();
  assert.equal(early.msgs.length, 0);
  const h = await host(s.ws);
  const secret = await joinedSecret(h);
  const wrong = new Client(url('x'));
  wrong.ws.onerror = () => {};
  await wrong.waitClosed();
  assert.equal(wrong.msgs.length, 0);
  const ok = new Client(url(await sha256(secret)));
  assert.deepEqual(await ok.next(), { type: 'OPEN' });
});

test('PeerServer is mounted and does not break /relay upgrades', async () => {
  const s = await start('auto');
  const r = await fetch(`${s.http}/peerjs/peerjs/id`);
  assert.equal(r.status, 200);
  assert.notEqual((await r.text()).length, 0);
  const h = await host(s.ws);
  await joinedSecret(h);
});

test('static files, SPA fallback and assetlinks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peerplay-static-'));
  try {
    writeFileSync(join(dir, 'index.html'), '<h1>spa</h1>');
    mkdirSync(join(dir, '.well-known'));
    writeFileSync(join(dir, '.well-known', 'assetlinks.json'), '[]');
    const s = await start('auto', dir);
    const j = await fetch(`${s.http}/j/ABCD23`);
    assert.equal(j.status, 200);
    assert.equal(await j.text(), '<h1>spa</h1>');
    const a = await fetch(`${s.http}/.well-known/assetlinks.json`);
    assert.equal(a.status, 200);
    assert.match(a.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(await a.text(), '[]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-byte frame over 64 KiB (UTF-8 bytes) is dropped; socket stays usable', async () => {
  const s = await start('auto');
  const h = await host(s.ws);
  await h.next();
  const g = await guest(s.ws);
  await g.next();
  await h.next();
  g.send({ t: 'data', data: 'é'.repeat(35000) });
  g.send({ t: 'data', data: 'ok' });
  assert.deepEqual(await h.next(), { t: 'from', clientId: 'g1', data: 'ok' });
  assert.equal(g.closed, false);
});

test('PeerServer websocket via the upgrade router sends OPEN', async () => {
  const s = await start('auto');
  const c = new Client(`${s.ws.replace('/relay', '')}/peerjs/peerjs?key=peerjs&id=abc123&token=tok`);
  assert.deepEqual(await c.next(), { type: 'OPEN' });
});

test('PeerServer websocket with a bad key gets its error payload', async () => {
  const s = await start('auto');
  const c = new Client(`${s.ws.replace('/relay', '')}/peerjs/peerjs?key=wrong&id=abc123&token=tok`);
  const m = await c.next();
  assert.equal(m.type, 'ERROR');
  assert.equal(typeof m.payload.msg, 'string');
  await c.waitClosed();
});

test('upgrade to an unknown path is refused', async () => {
  const s = await start('auto');
  for (const path of ['/nope', '/peerjs/other']) {
    const c = new Client(`${s.ws.replace('/relay', '')}${path}`);
    c.ws.onerror = () => {};
    await c.waitClosed();
    assert.equal(c.msgs.length, 0);
  }
});

test('relay terminates a socket that stops answering pings', async () => {
  const s = await start('auto', undefined, 50);
  const raw = new WsClient(s.ws, { autoPong: false });
  const closed = new Promise<void>((res) => raw.on('close', () => res()));
  await new Promise<void>((res) => raw.on('open', () => res()));
  await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('not terminated')), 3000))]);
});

test('dotfiles outside .well-known are not served', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peerplay-static-'));
  try {
    writeFileSync(join(dir, 'index.html'), '<h1>spa</h1>');
    writeFileSync(join(dir, '.env'), 'SECRET=1');
    mkdirSync(join(dir, '.well-known'));
    writeFileSync(join(dir, '.well-known', 'assetlinks.json'), '[]');
    const s = await start('auto', dir);
    assert.equal((await fetch(`${s.http}/.env`)).status, 404);
    assert.equal((await fetch(`${s.http}/.well-known/assetlinks.json`)).status, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});