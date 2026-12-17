import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGuestMessage, parseHostMessage, MAX_MESSAGE_BYTES, PROTOCOL_VERSION } from '../src/protocol.ts';

const lobby = { roomCode: 'ABC234', gameId: 'g', gameVersion: 1, seats: [], options: {}, started: false, connectionMode: 'auto' };

test('valid guest messages parse', () => {
  const hello = { t: 'hello', protocol: PROTOCOL_VERSION, gameId: 'g', gameVersion: 1, name: 'A' };
  assert.deepEqual(parseGuestMessage(hello), hello);
  assert.deepEqual(parseGuestMessage(JSON.stringify({ ...hello, token: 'x' })), { ...hello, token: 'x' });
  assert.deepEqual(parseGuestMessage({ t: 'move', name: 'play', args: [1], turnSeq: 0 }), { t: 'move', name: 'play', args: [1], turnSeq: 0 });
  assert.deepEqual(parseGuestMessage({ t: 'presence', data: null }), { t: 'presence', data: null });
  assert.deepEqual(parseGuestMessage({ t: 'rematch' }), { t: 'rematch' });
  assert.deepEqual(parseGuestMessage({ t: 'ping', extra: 1 }), { t: 'ping' });
});

test('invalid guest messages return null', () => {
  assert.equal(parseGuestMessage({ t: 'move', name: 5, turnSeq: 0 }), null);
  assert.equal(parseGuestMessage({ t: 'move', name: 'a', turnSeq: -1 }), null);
  assert.equal(parseGuestMessage({ t: 'move', name: 'a', turnSeq: 1.5 }), null);
  assert.equal(parseGuestMessage({ t: 'presence' }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 1 }), null);
  assert.equal(parseGuestMessage({ t: 'nope' }), null);
  assert.equal(parseGuestMessage('{not json'), null);
  assert.equal(parseGuestMessage(null), null);
  assert.equal(parseGuestMessage(42), null);
  assert.equal(parseGuestMessage([]), null);
});

test('oversized and unserializable messages return null', () => {
  assert.equal(parseGuestMessage({ t: 'presence', data: 'x'.repeat(MAX_MESSAGE_BYTES) }), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: 'presence', data: 'x'.repeat(MAX_MESSAGE_BYTES) })), null);
  const cyc: Record<string, unknown> = { t: 'presence' };
  cyc.data = cyc;
  assert.equal(parseGuestMessage(cyc), null);
  assert.equal(parseGuestMessage({ t: 'presence', data: 1n }), null);
});

test('validates exactly the JSON text, not live object behaviour', () => {
  const sneaky = { t: 'presence', data: 'x'.repeat(70000), toJSON() { return { t: 'ping' }; } };
  assert.deepEqual(parseGuestMessage(sneaky), { t: 'ping' });
  const getter = { get t() { return 'ping'; } };
  assert.deepEqual(parseGuestMessage(getter), { t: 'ping' });
  const msg = parseGuestMessage({ t: 'presence', data: { a: undefined, f() {} } });
  assert.deepEqual(msg, { t: 'presence', data: {} });
});

test('host messages', () => {
  assert.deepEqual(parseHostMessage({ t: 'refused', reason: 'room_full' }), { t: 'refused', reason: 'room_full' });
  assert.equal(parseHostMessage({ t: 'refused', reason: 'other' }), null);
  assert.deepEqual(parseHostMessage({ t: 'pong' }), { t: 'pong' });
  assert.equal(parseHostMessage({ t: 'welcome', seat: 'p1', token: 't', lobby })?.t, 'welcome');
  assert.equal(parseHostMessage({ t: 'welcome', seat: 'p1', token: 't', lobby: { ...lobby, started: 'no' } }), null);
  assert.equal(parseHostMessage({ t: 'lobby', lobby: null }), null);
  assert.equal(parseHostMessage({ t: 'rejected', code: 'stale' })?.t, 'rejected');
  assert.equal(parseHostMessage({ t: 'rejected', code: 3 }), null);
  assert.equal(parseHostMessage({ t: 'presence', from: 'p1', data: 1 })?.t, 'presence');
  const snapshot = { you: 'p1', seats: [], view: {}, currentPlayers: ['p0'], result: null, turnSeq: 2, timer: { remainingMs: null, paused: false } };
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: [] })?.t, 'update');
  assert.equal(parseHostMessage({ t: 'update', snapshot: { ...snapshot, turnSeq: 'x' }, events: [] }), null);
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: {} }), null);
  assert.equal(parseHostMessage({ t: 'nope' }), null);
});
