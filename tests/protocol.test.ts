import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGuestMessage, parseHostMessage, MAX_MESSAGE_BYTES, PROTOCOL_VERSION } from '../src/protocol.ts';

const lobby = {
  roomCode: 'ABC234', gameId: 'g', gameVersion: 1, seats: [], options: {}, status: 'none', matchId: null, matchPlayers: [], connectionMode: 'auto',
};

test('protocol version is 2', () => {
  assert.equal(PROTOCOL_VERSION, 2);
});

test('hello carries the guest games', () => {
  const hello = { t: 'hello', protocol: 2, games: { dice: 1 }, name: 'B' };
  assert.deepEqual(parseGuestMessage(hello), hello);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2, name: 'B' }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2, games: 'dice', name: 'B' }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2, games: [1], name: 'B' }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2, games: { dice: 1.5 }, name: 'B' }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2, games: { dice: '1' }, name: 'B' }), null);
  assert.equal(parseGuestMessage({ t: 'rematch' }), null);
});

test('v2 host messages', () => {
  assert.equal(parseHostMessage({ t: 'refused', reason: 'match_started' }), null);
  assert.equal(parseHostMessage({ t: 'lobby', lobby: { ...lobby, gameId: null, gameVersion: null } })?.t, 'lobby');
  assert.equal(parseHostMessage({ t: 'lobby', lobby: { ...lobby, status: 'started' } }), null);
  assert.equal(parseHostMessage({ t: 'lobby', lobby: { ...lobby, gameId: 3 } }), null);
  const snapshot = { you: 'p1', matchId: 'm', seats: [], view: {}, currentPlayers: [], result: null, turnSeq: 0, timer: { remainingMs: null, paused: false } };
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: [] }), null);
  assert.equal(parseHostMessage({ t: 'update', snapshot: { ...snapshot, left: [] }, events: [] })?.t, 'update');
});

test('valid guest messages parse', () => {
  const hello = { t: 'hello', protocol: PROTOCOL_VERSION, games: { g: 1 }, name: 'A' };
  assert.deepEqual(parseGuestMessage(hello), hello);
  assert.deepEqual(parseGuestMessage(JSON.stringify({ ...hello, token: 'x' })), { ...hello, token: 'x' });
  assert.deepEqual(parseGuestMessage({ t: 'move', matchId: 'm', name: 'play', args: [1], turnSeq: 0 }), { t: 'move', matchId: 'm', name: 'play', args: [1], turnSeq: 0 });
  assert.deepEqual(parseGuestMessage({ t: 'presence', data: null }), { t: 'presence', data: null });
  assert.deepEqual(parseGuestMessage({ t: 'ping', extra: 1 }), { t: 'ping' });
  assert.deepEqual(parseGuestMessage({ t: 'bye', extra: 1 }), { t: 'bye' });
  assert.deepEqual(parseGuestMessage('{"t":"bye"}'), { t: 'bye' });
});

test('invalid guest messages return null', () => {
  assert.equal(parseGuestMessage({ t: 'move', matchId: 'm', name: 5, turnSeq: 0 }), null);
  assert.equal(parseGuestMessage({ t: 'move', matchId: 'm', name: 'a', turnSeq: -1 }), null);
  assert.equal(parseGuestMessage({ t: 'move', matchId: 'm', name: 'a', turnSeq: 1.5 }), null);
  assert.equal(parseGuestMessage({ t: 'presence' }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2 }), null);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: '1' }), null);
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
  assert.equal(parseHostMessage({ t: 'welcome', seat: 'p1', token: 't', lobby: { ...lobby, status: 'no' } }), null);
  assert.equal(parseHostMessage({ t: 'lobby', lobby: null }), null);
  assert.equal(parseHostMessage({ t: 'rejected', code: 'stale' })?.t, 'rejected');
  assert.equal(parseHostMessage({ t: 'rejected', code: 3 }), null);
  assert.equal(parseHostMessage({ t: 'presence', from: 'p1', data: 1 })?.t, 'presence');
  const snapshot = { you: 'p1', matchId: 'm', seats: [], view: {}, currentPlayers: ['p0'], result: null, turnSeq: 2, timer: { remainingMs: null, paused: false }, left: [] };
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: [] })?.t, 'update');
  assert.equal(parseHostMessage({ t: 'update', snapshot: { ...snapshot, turnSeq: 'x' }, events: [] }), null);
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: {} }), null);
  assert.equal(parseHostMessage({ t: 'nope' }), null);
});

test('size limit is exact in bytes', () => {
  const at = (pad: number) => JSON.stringify({ t: 'presence', data: 'x'.repeat(pad) });
  const overhead = at(0).length;
  const fit = at(MAX_MESSAGE_BYTES - overhead);
  assert.equal(new TextEncoder().encode(fit).length, MAX_MESSAGE_BYTES);
  assert.equal(parseGuestMessage(fit)?.t, 'presence');
  const over = at(MAX_MESSAGE_BYTES - overhead + 1);
  assert.equal(new TextEncoder().encode(over).length, MAX_MESSAGE_BYTES + 1);
  assert.equal(parseGuestMessage(over), null);
});

test('multibyte payload is measured in bytes, not characters', () => {
  const text = JSON.stringify({ t: 'presence', data: 'é'.repeat(33000) });
  assert.ok(text.length < MAX_MESSAGE_BYTES);
  assert.ok(new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES);
  assert.equal(parseGuestMessage(text), null);
});

test('host messages: seats and events elements are validated', () => {
  const seat = { id: 'p0', name: 'A', connected: true };
  const snapshot = { you: 'p0', matchId: 'm', seats: [seat], view: {}, currentPlayers: [], result: null, turnSeq: 0, timer: { remainingMs: null, paused: false }, left: [] };
  const badSeats = [[1], [null], [{ id: 'p0', name: 'A' }], [{ id: 1, name: 'A', connected: true }], [{ id: 'p0', name: 2, connected: true }], 'x'];
  for (const seats of badSeats) {
    assert.equal(parseHostMessage({ t: 'lobby', lobby: { ...lobby, seats } }), null, JSON.stringify(seats));
    assert.equal(parseHostMessage({ t: 'update', snapshot: { ...snapshot, seats }, events: [] }), null);
  }
  assert.equal(parseHostMessage({ t: 'lobby', lobby: { ...lobby, seats: [seat] } })?.t, 'lobby');
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: [{ type: 'e' }] })?.t, 'update');
  for (const events of [[1], [null], [{}], [{ type: 3 }], [[]]]) {
    assert.equal(parseHostMessage({ t: 'update', snapshot, events }), null, JSON.stringify(events));
  }
});

test('parseHostMessage accepts bye', () => {
  assert.deepEqual(parseHostMessage({ t: 'bye' }), { t: 'bye' });
});
test('a v1 hello parses far enough to be refused', () => {
  const m = parseGuestMessage({ t: 'hello', protocol: 1, gameId: 'g', gameVersion: 1, name: 'A' });
  assert.equal(m?.t, 'hello');
  assert.equal(m?.t === 'hello' && m.protocol, 1);
  assert.equal(parseGuestMessage({ t: 'hello', protocol: 2, gameId: 'g', gameVersion: 1, name: 'A' }), null);
});

test('v2 fields of host messages are validated', () => {
  const okSnap = { you: 'p1', matchId: 'm', seats: [], view: {}, currentPlayers: [], result: null, turnSeq: 0, timer: { remainingMs: null, paused: false }, left: [] };
  assert.equal(parseHostMessage({ t: 'lobby', lobby })?.t, 'lobby');
  assert.equal(parseHostMessage({ t: 'update', snapshot: okSnap, events: [] })?.t, 'update');
  const badLobbies: Record<string, unknown>[] = [
    { gameVersion: '1' }, { gameVersion: 1.5 }, { gameVersion: undefined },
    { options: null }, { options: [] }, { options: undefined },
    { connectionMode: 'p2p' }, { connectionMode: undefined },
    { matchPlayers: [1] }, { matchPlayers: 'p1' },
    { matchId: 3 }, { matchId: undefined },
    { seats: [{ id: 'p0', name: 'A', connected: true, transport: 'pigeon' }] },
  ];
  for (const patch of badLobbies) {
    assert.equal(parseHostMessage({ t: 'lobby', lobby: { ...lobby, ...patch } }), null, JSON.stringify(patch));
    assert.equal(parseHostMessage({ t: 'welcome', seat: 'p1', token: 't', lobby: { ...lobby, ...patch } }), null);
  }
  const badSnaps: Record<string, unknown>[] = [
    { matchId: undefined }, { matchId: 1 },
    { left: [1] }, { left: 'p1' }, { currentPlayers: [null] },
    { turnSeq: -1 }, { turnSeq: 0.5 },
    { result: 'win' }, { result: undefined }, { result: {} }, { result: { winners: 42, reason: 'x' } },
    { result: { winners: [1], reason: 'x' } }, { result: { winners: ['p0'] } }, { result: { winners: ['p0'], reason: 3 } },
    { timer: null }, { timer: { remainingMs: 'x', paused: false } }, { timer: { remainingMs: null } },
  ];
  for (const patch of badSnaps) {
    assert.equal(parseHostMessage({ t: 'update', snapshot: { ...okSnap, ...patch }, events: [] }), null, JSON.stringify(patch));
  }
});

test('moves must name their match', () => {
  assert.equal(parseGuestMessage({ t: 'move', name: 'a', turnSeq: 0 }), null);
  assert.equal(parseGuestMessage({ t: 'move', matchId: 7, name: 'a', turnSeq: 0 }), null);
  assert.deepEqual(parseGuestMessage({ t: 'move', matchId: 'm', name: 'a', turnSeq: 0 }), { t: 'move', matchId: 'm', name: 'a', turnSeq: 0 });
});

test('game_mismatch refusal and the terminal bye parse', () => {
  assert.deepEqual(parseHostMessage({ t: 'refused', reason: 'game_mismatch' }), { t: 'refused', reason: 'game_mismatch' });
  assert.deepEqual(parseHostMessage({ t: 'bye', reason: 'closed' }), { t: 'bye', reason: 'closed' });
  assert.deepEqual(parseHostMessage({ t: 'bye', reason: 'other' }), { t: 'bye' });
});
test('a well-formed result passes', () => {
  const snapshot = { you: 'p1', matchId: 'm', seats: [], view: {}, currentPlayers: [], result: { winners: ['p0'], reason: 'end' }, turnSeq: 0, timer: { remainingMs: null, paused: false }, left: [] };
  assert.equal(parseHostMessage({ t: 'update', snapshot, events: [] })?.t, 'update');
});
