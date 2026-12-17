import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import type { Channel } from '../src/transport.ts';

async function setup() {
  const net = createMemoryNetwork();
  const host = net.host('ABC234');
  const hostChans: Channel[] = [];
  host.onChannel((c) => hostChans.push(c));
  const g = await net.guest().connect('ABC234');
  return { net, host, hostChans, g };
}

test('guest connect gives host a channel with shared id', async () => {
  const { hostChans, g } = await setup();
  assert.equal(hostChans.length, 1);
  assert.equal(g.peerId, hostChans[0]!.peerId);
  assert.equal(g.kind, 'memory');
});

test('messages flow both ways, cloned', async () => {
  const { hostChans, g } = await setup();
  const h = hostChans[0]!;
  const gotH: unknown[] = [], gotG: unknown[] = [];
  h.onMessage((m) => gotH.push(m));
  g.onMessage((m) => gotG.push(m));
  const obj = { a: 1 };
  g.send(obj);
  h.send('hi');
  assert.equal(gotH.length, 0);
  await flush();
  assert.deepEqual(gotH, [{ a: 1 }]);
  assert.notEqual(gotH[0], obj);
  assert.deepEqual(gotG, ['hi']);
});

test('unknown room rejects no_room; duplicate host throws room_taken', async () => {
  const { net } = await setup();
  await assert.rejects(net.guest().connect('ZZZZZZ'), { message: 'no_room' });
  assert.throws(() => net.host('ABC234'), { message: 'room_taken' });
});

test('drop closes both ends once; send after close is no-op', async () => {
  const { net, hostChans, g } = await setup();
  const h = hostChans[0]!;
  let hc = 0, gc = 0;
  h.onClose(() => hc++);
  g.onClose(() => gc++);
  const got: unknown[] = [];
  h.onMessage((m) => got.push(m));
  net.drop(h.peerId);
  net.drop(h.peerId);
  g.send('x');
  await flush();
  assert.equal(hc, 1);
  assert.equal(gc, 1);
  assert.deepEqual(got, []);
});

test('host close unregisters room and closes channels', async () => {
  const { net, host, hostChans, g } = await setup();
  let closed = 0;
  g.onClose(() => closed++);
  host.close();
  await flush();
  assert.equal(closed, 1);
  assert.equal(hostChans.length, 1);
  await assert.rejects(net.guest().connect('ABC234'), { message: 'no_room' });
  net.host('ABC234');
});

test('unsubscribe stops delivery', async () => {
  const { hostChans, g } = await setup();
  const got: unknown[] = [];
  const off = hostChans[0]!.onMessage((m) => got.push(m));
  off();
  g.send(1);
  await flush();
  assert.deepEqual(got, []);
});

test('fake clock fires in order only after advance; cancel works', () => {
  const c = createFakeClock(100);
  const log: string[] = [];
  c.setTimer(50, () => log.push('b@' + c.now()));
  c.setTimer(20, () => {
    log.push('a@' + c.now());
    c.setTimer(10, () => log.push('n@' + c.now()));
  });
  const cancel = c.setTimer(30, () => log.push('x'));
  cancel();
  assert.deepEqual(log, []);
  c.advance(60);
  assert.deepEqual(log, ['a@120', 'n@130', 'b@150']);
  assert.equal(c.now(), 160);
});

test('memory store', async () => {
  const s = createMemoryStore();
  assert.equal(await s.get('k'), null);
  await s.set('k', 'v');
  assert.deepEqual(s.dump(), { k: 'v' });
  await s.remove('k');
  assert.equal(await s.get('k'), null);
});

test('message sent before close is delivered, then onClose', async () => {
  const { hostChans, g } = await setup();
  const h = hostChans[0]!;
  const log: string[] = [];
  g.onMessage((m) => log.push('msg:' + m));
  g.onClose(() => log.push('close'));
  h.send('refused');
  h.close();
  h.send('late');
  await flush();
  assert.deepEqual(log, ['msg:refused', 'close']);
});

test('drop is abrupt: in-flight messages are lost, both ends close', async () => {
  const { net, hostChans, g } = await setup();
  const h = hostChans[0]!;
  const log: string[] = [];
  g.onMessage((m) => log.push('msg:' + m));
  g.onClose(() => log.push('close'));
  h.send('lost');
  net.drop(h.peerId);
  await flush();
  assert.deepEqual(log, ['close']);
});

test('a throwing callback does not skip the others', async (t) => {
  const err = t.mock.method(console, 'error', () => {});
  const { net, host, hostChans, g } = await setup();
  const h = hostChans[0]!;
  const log: string[] = [];
  h.onMessage(() => { throw new Error('boom'); });
  h.onMessage((m) => log.push('msg:' + m));
  g.onClose(() => { throw new Error('boom'); });
  g.onClose(() => log.push('gclose'));
  const seen: string[] = [];
  host.onChannel(() => { throw new Error('boom'); });
  host.onChannel((c) => seen.push(c.peerId));
  await net.guest().connect('ABC234');
  g.send('hi');
  await flush();
  net.drop(h.peerId);
  assert.deepEqual(log, ['msg:hi', 'gclose']);
  assert.equal(seen.length, 1);
  assert.equal(err.mock.callCount(), 3);
});

test('fake clock advance ends at the target even if a callback throws', () => {
  const c = createFakeClock(0);
  const log: string[] = [];
  c.setTimer(10, () => { throw new Error('boom'); });
  c.setTimer(20, () => log.push('later'));
  assert.throws(() => c.advance(50), { message: 'boom' });
  assert.equal(c.now(), 50);
  c.advance(0);
  assert.deepEqual(log, ['later']);
});

test('onClose fires exactly once for close-then-drop and drop-then-close', async () => {
  for (const order of ['close-drop', 'drop-close']) {
    const { net, hostChans, g } = await setup();
    const h = hostChans[0]!;
    let hc = 0, gc = 0;
    h.onClose(() => hc++);
    g.onClose(() => gc++);
    if (order === 'close-drop') { h.close(); net.drop(h.peerId); } else { net.drop(h.peerId); h.close(); g.close(); }
    await flush();
    assert.equal(hc, 1, order);
    assert.equal(gc, 1, order);
  }
});
