import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultOptions, validateOptions, isVisible } from '../src/options.ts';
import type { OptionSchema, OptionField, OptionValues } from '../src/options.ts';

const schema: OptionSchema = [
  { kind: 'choice', key: 'mode', label: 'Mode', choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], default: 'a' },
  { kind: 'number', key: 'timer', label: 'Timer', min: 30, max: 180, step: 15, default: null, offLabel: 'Off' },
  { kind: 'choice', key: 'lang', label: 'Language', choices: [{ value: 'en', label: 'EN' }, { value: 'ro', label: 'RO' }], default: 'en', perPlayer: true, visibleWhen: { key: 'mode', in: ['b'] } },
  { kind: 'toggle', key: 'hard', label: 'Hard', default: false },
];
const players = ['p0', 'p1'];
const langField = schema[2]!;

test('defaultOptions', () => {
  assert.deepEqual(defaultOptions(schema, players), {
    mode: 'a', timer: null, lang: { p0: 'en', p1: 'en' }, hard: false,
  });
});

test('validateOptions accepts and fills defaults', () => {
  const r = validateOptions(schema, { timer: 45 }, players);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.values.timer, 45);
    assert.equal(r.values.mode, 'a');
    assert.deepEqual(r.values.lang, { p0: 'en', p1: 'en' });
  }
});

test('validateOptions rejects bad values', () => {
  const cases: OptionValues[] = [{ timer: 40 }, { timer: 200 }, { mode: 'z' }];
  for (const bad of cases) {
    const r = validateOptions(schema, bad, players);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.errors.length, 1);
  }
});

test('null requires offLabel', () => {
  const s: OptionSchema = [{ kind: 'number', key: 'n', label: 'N', min: 1, max: 5, step: 1, default: 1 }];
  assert.equal(validateOptions(s, { n: null }, players).ok, false);
});

test('per-player values validated; hidden fields not validated', () => {
  assert.equal(validateOptions(schema, { mode: 'b', lang: { p0: 'xx' } }, players).ok, false);
  const r = validateOptions(schema, { mode: 'b', lang: { p0: 'ro' } }, players);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.values.lang, { p0: 'ro', p1: 'en' });
  assert.equal(validateOptions(schema, { mode: 'a', lang: { p0: 'xx' } }, players).ok, true);
});

test('isVisible', () => {
  assert.equal(isVisible(langField, { mode: 'b' }), true);
  assert.equal(isVisible(langField, { mode: 'a' }), false);
});

test('all / any conditions', () => {
  const base = { kind: 'toggle', key: 'x', label: 'X', default: false } as const;
  const all: OptionField = { ...base, visibleWhen: { all: [{ key: 'mode', in: ['b'] }, { key: 'hard', in: [true] }] } };
  assert.equal(isVisible(all, { mode: 'b', hard: true }), true);
  assert.equal(isVisible(all, { mode: 'b', hard: false }), false);
  assert.equal(isVisible(all, { mode: 'a', hard: true }), false);
  const any: OptionField = { ...base, visibleWhen: { any: [{ key: 'mode', in: ['a'] }, { key: 'hard', in: [true] }] } };
  assert.equal(isVisible(any, { mode: 'b', hard: false }), false);
  assert.equal(isVisible(any, { mode: 'a', hard: false }), true);
  assert.equal(isVisible(any, { mode: 'b', hard: true }), true);
});

test('fractional steps and non-positive steps', () => {
  const s = (step: number): OptionSchema => [{ kind: 'number', key: 'n', label: 'N', min: 0, max: 1, step, default: 0 }];
  assert.equal(validateOptions(s(0.1), { n: 0.3 }, players).ok, true);
  assert.equal(validateOptions(s(0.1), { n: 0.35 }, players).ok, false);
  assert.equal(validateOptions(s(0), { n: 0 }, players).ok, false);
  assert.equal(validateOptions(s(-1), { n: 0 }, players).ok, false);
});

test('non-object per-player value is an error', () => {
  for (const bad of ['en', 5, null, true, ['en']]) {
    const r = validateOptions(schema, { mode: 'b', lang: bad as never }, players);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  assert.equal(validateOptions(schema, { mode: 'a', lang: 'en' as never }, players).ok, false);
});

test('unknown keys and unknown player entries are dropped', () => {
  const r = validateOptions(schema, { mode: 'b', extra: 1, lang: { p0: 'ro', p9: 'ro' } }, players);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.values, { mode: 'b', timer: null, lang: { p0: 'ro', p1: 'en' }, hard: false });
  }
});

test('conditions on per-player keys never hold; null accepted with offLabel; wrong types rejected', () => {
  const f: OptionField = { kind: 'toggle', key: 'x', label: 'X', default: false, visibleWhen: { key: 'lang', in: ['en'] } };
  assert.equal(isVisible(f, { lang: { p0: 'en' } }), false);
  assert.equal(validateOptions(schema, { timer: null }, players).ok, true);
  assert.equal(validateOptions(schema, { hard: 'yes' as never }, players).ok, false);
  assert.equal(validateOptions(schema, { timer: '45' as never }, players).ok, false);
});

test('isPerPlayer is exported and only true for perPlayer choice/number fields', async () => {
  const { isPerPlayer } = await import('../src/index.ts');
  assert.equal(isPerPlayer(langField), true);
  assert.equal(isPerPlayer(schema[0]!), false);
  assert.equal(isPerPlayer({ kind: 'number', key: 'n', label: 'N', min: 0, max: 1, step: 1, default: 0, perPlayer: true }), true);
  assert.equal(isPerPlayer({ kind: 'toggle', key: 't', label: 'T', default: false, perPlayer: true } as unknown as OptionField), false);
});

test('visibleWhen someIn and everyIn look inside per-player values', () => {
  const lang = { lang: { p0: 'en', p1: 'ro' } } as OptionValues;
  const f = (visibleWhen: OptionField['visibleWhen']): OptionField =>
    ({ kind: 'toggle', key: 'x', label: 'X', default: false, visibleWhen });
  assert.equal(isVisible(f({ key: 'lang', in: ['ro'] }), lang), false);
  assert.equal(isVisible(f({ key: 'lang', someIn: ['ro'] }), lang), true);
  assert.equal(isVisible(f({ key: 'lang', someIn: ['de'] }), lang), false);
  assert.equal(isVisible(f({ key: 'lang', everyIn: ['ro'] }), lang), false);
  assert.equal(isVisible(f({ key: 'lang', everyIn: ['ro', 'en'] }), lang), true);
  assert.equal(isVisible(f({ key: 'lang', everyIn: ['ro'] }), { lang: {} }), false);
  assert.equal(isVisible(f({ key: 'mode', someIn: ['b'] }), { mode: 'b' }), true);
  assert.equal(isVisible(f({ key: 'mode', everyIn: ['b'] }), { mode: 'a' }), false);
  assert.equal(isVisible(f({ key: 'missing', someIn: ['b'] }), {}), false);
  assert.equal(isVisible(f({ key: 'missing', everyIn: ['b'] }), {}), false);
  const both = { mode: 'b', ...lang };
  assert.equal(isVisible(f({ all: [{ key: 'mode', in: ['b'] }, { key: 'lang', someIn: ['ro'] }] }), both), true);
  assert.equal(isVisible(f({ all: [{ key: 'mode', in: ['a'] }, { key: 'lang', someIn: ['ro'] }] }), both), false);
  assert.equal(isVisible(f({ any: [{ key: 'mode', in: ['a'] }, { key: 'lang', everyIn: ['en'] }] }), both), false);
  assert.equal(isVisible(f({ any: [{ key: 'mode', in: ['a'] }, { all: [{ key: 'lang', someIn: ['en'] }] }] }), both), true);
});

test('validateOptions skips a field hidden by a per-player condition', () => {
  const s: OptionSchema = [
    { kind: 'choice', key: 'lang', label: 'L', choices: [{ value: 'en', label: 'EN' }, { value: 'ro', label: 'RO' }], default: 'en', perPlayer: true },
    { kind: 'number', key: 'dia', label: 'D', min: 0, max: 2, step: 1, default: 0, visibleWhen: { key: 'lang', someIn: ['ro'] } },
  ];
  assert.equal(validateOptions(s, { dia: 9 }, players).ok, true);
  const r = validateOptions(s, { lang: { p1: 'ro' }, dia: 9 }, players);
  assert.equal(r.ok, false);
});
