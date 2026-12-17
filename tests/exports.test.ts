import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as root from '../src/index.ts';
import type { RoomInfo } from '../src/index.ts';

test('RoomInfo is exported from the package root', () => {
  const info: RoomInfo = { mode: 'auto', hostOnline: true, gameId: 'tic-tac-toe' };
  const fromFetch: Awaited<ReturnType<typeof root.fetchRoomInfo>> = info;
  assert.equal(fromFetch?.hostOnline, true);
});
