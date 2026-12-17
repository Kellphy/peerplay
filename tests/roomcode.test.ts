import test from 'node:test';
import assert from 'node:assert/strict';
import { createRng } from '../src/rng.ts';
import { generateRoomCode, normalizeRoomCode, inviteLink, parseInviteLink } from '../src/roomcode.ts';

test('generated codes use the alphabet and length 6', () => {
  const code = generateRoomCode(createRng(3));
  assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
});
test('normalizeRoomCode', () => {
  assert.equal(normalizeRoomCode(' ab-c d2 3 '), 'ABCD23');
  assert.equal(normalizeRoomCode('ABCDE'), null);
  assert.equal(normalizeRoomCode('ABCDE0'), null);
});
test('invite links round-trip', () => {
  assert.equal(inviteLink('https://play.kellphy.com', 'ABCD23'), 'https://play.kellphy.com/j/ABCD23');
  assert.equal(parseInviteLink('https://play.kellphy.com/j/abcd23'), 'ABCD23');
  assert.equal(parseInviteLink('https://example.com/x'), null);
});

test('parseInviteLink only matches a path that is /j/<code>', () => {
  assert.equal(parseInviteLink('https://x/foo/j/ABCD23'), null);
  assert.equal(parseInviteLink('https://x/j/ABCD23/'), 'ABCD23');
  assert.equal(parseInviteLink('https://x/j/ABCD23?a=1'), 'ABCD23');
  assert.equal(parseInviteLink('https://x/j/ABCD23#f'), 'ABCD23');
  assert.equal(parseInviteLink('https://x/j/abc'), null);
  assert.equal(parseInviteLink('https://x/j/ABCD234'), null);
  assert.equal(parseInviteLink('/j/ABCD23'), 'ABCD23');
  for (const ch of 'ILO01') assert.equal(parseInviteLink('https://x/j/ABCD2' + ch), null);
});
