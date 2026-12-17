import test from 'node:test';
import assert from 'node:assert/strict';
import { createRng } from '../src/rng.ts';

test('same seed gives same sequence', () => {
  const a = createRng(42), b = createRng(42);
  assert.deepEqual([a.next(), a.next(), a.int(10)], [b.next(), b.next(), b.int(10)]);
});
test('state() resumes the sequence', () => {
  const a = createRng(7); a.next(); a.next();
  const b = createRng(a.state());
  assert.equal(a.next(), b.next());
});
test('int stays in range and shuffle keeps elements', () => {
  const r = createRng(1);
  for (let i = 0; i < 1000; i++) { const v = r.int(6); assert.ok(v >= 0 && v < 6 && Number.isInteger(v)); }
  assert.deepEqual(r.shuffle([1, 2, 3, 4]).sort(), [1, 2, 3, 4]);
});

test('int rejects non-positive and non-integer bounds', () => {
  const r = createRng(1);
  for (const bad of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => r.int(bad), RangeError);
  assert.equal(r.int(1), 0);
});
