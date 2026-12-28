import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHostSession, restoreHostSession } from '../src/index.ts';
import { createMemoryNetwork, createFakeClock, createMemoryStore, flush } from '../src/testing.ts';
import { ticTacToe } from '../examples/tic-tac-toe.ts';

test('restoreHostSession is exported from the package root and resumes a saved match', async () => {
  const store = createMemoryStore();
  const clock = createFakeClock();
  const cfg = (net: ReturnType<typeof createMemoryNetwork>) => ({
    games: [ticTacToe], roomCode: 'ABC234', hostName: 'Host', transport: net.host('ABC234'),
    store, clock, connectionMode: 'auto' as const,
  });
  const net1 = createMemoryNetwork();
  const host = createHostSession({ ...cfg(net1), seed: 1 });
  host.chooseGame('tic-tac-toe');
  const guest = await net1.guest().connect('ABC234');
  guest.send({ t: 'hello', protocol: 2, games: { 'tic-tac-toe': 1 }, name: 'Ana' });
  await flush();
  host.start();
  host.move('place', { cell: 4 });
  await host.persistNow();
  host.close();
  await flush();

  const restored = await restoreHostSession(cfg(createMemoryNetwork()));
  assert.ok(restored);
  assert.equal((restored.snapshot()!.view as { board: unknown[] }).board[4], 'p0');
  restored.close();
});
