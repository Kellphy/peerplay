import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServerMode } from '../src/server-info.ts';

test('parseServerMode accepts the three modes', () => {
  for (const mode of ['auto', 'peered', 'hosted'] as const) assert.equal(parseServerMode({ mode }), mode);
});

test('parseServerMode rejects anything else with failed', () => {
  for (const bad of [null, undefined, 'auto', 3, [], {}, { mode: 'other' }, { mode: 1 }, { Mode: 'auto' }]) {
    assert.throws(() => parseServerMode(bad), { message: 'failed' }, JSON.stringify(bad));
  }
});
