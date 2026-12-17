import type { PlayerId } from './types.ts';

export type OptionValue = string | number | boolean | null;

export type Condition =
  | { key: string; in: OptionValue[] }
  /** True when the value, or any player's value of a per-player field, is in the list. */
  | { key: string; someIn: OptionValue[] }
  /** True when the value, or every player's value of a per-player field (at least one), is in the list. */
  | { key: string; everyIn: OptionValue[] }
  | { all: Condition[] }
  | { any: Condition[] };

export type OptionField =
  | { kind: 'choice'; key: string; label: string; choices: { value: string; label: string }[]; default: string; perPlayer?: boolean; visibleWhen?: Condition }
  | { kind: 'number'; key: string; label: string; min: number; max: number; step: number; default: number | null; offLabel?: string; perPlayer?: boolean; visibleWhen?: Condition }
  | { kind: 'toggle'; key: string; label: string; default: boolean; visibleWhen?: Condition };

export type OptionSchema = OptionField[];
export type OptionValues = Record<string, OptionValue | Record<PlayerId, OptionValue>>;

/** True for fields that hold one value per player (`perPlayer` choice or number fields). */
export function isPerPlayer(field: OptionField): boolean {
  return field.kind !== 'toggle' && field.perPlayer === true;
}

function isRecord(v: unknown): v is Record<string, OptionValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function holds(cond: Condition, values: OptionValues): boolean {
  if ('all' in cond) return cond.all.every((c) => holds(c, values));
  if ('any' in cond) return cond.any.some((c) => holds(c, values));
  const v = values[cond.key];
  if (v === undefined) return false;
  if ('someIn' in cond) return (isRecord(v) ? Object.values(v) : [v]).some((x) => cond.someIn.includes(x));
  if ('everyIn' in cond) {
    const xs = isRecord(v) ? Object.values(v) : [v];
    return xs.length > 0 && xs.every((x) => cond.everyIn.includes(x));
  }
  if (isRecord(v)) return false;
  return cond.in.includes(v);
}

export function isVisible(field: OptionField, values: OptionValues): boolean {
  return field.visibleWhen === undefined || holds(field.visibleWhen, values);
}

export function defaultOptions(schema: OptionSchema, players: PlayerId[]): OptionValues {
  const out: OptionValues = {};
  for (const f of schema) {
    if (isPerPlayer(f)) {
      out[f.key] = Object.fromEntries(players.map((p) => [p, f.default]));
    } else {
      out[f.key] = f.default;
    }
  }
  return out;
}

function onStep(offset: number, step: number): boolean {
  const q = offset / step;
  return Math.abs(q - Math.round(q)) <= 1e-9 * Math.max(1, Math.abs(q));
}

function checkValue(field: OptionField, v: unknown): string | null {
  const name = field.key;
  switch (field.kind) {
    case 'choice':
      return typeof v === 'string' && field.choices.some((c) => c.value === v)
        ? null : `${name}: unknown choice`;
    case 'toggle':
      return typeof v === 'boolean' ? null : `${name}: must be a boolean`;
    case 'number':
      if (v === null) return field.offLabel !== undefined ? null : `${name}: null not allowed`;
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${name}: must be a number`;
      if (v < field.min || v > field.max) return `${name}: out of range`;
      if (!onStep(v - field.min, field.step)) return `${name}: not on a step`;
      return null;
  }
}

export function validateOptions(
  schema: OptionSchema,
  values: OptionValues,
  players: PlayerId[],
): { ok: true; values: OptionValues } | { ok: false; errors: string[] } {
  const defaults = defaultOptions(schema, players);
  const merged: OptionValues = {};
  const errors: string[] = [];

  for (const f of schema) {
    if (f.kind === 'number' && !(f.step > 0 && Number.isFinite(f.step))) {
      errors.push(`${f.key}: schema step must be positive`);
    }
    const given = values[f.key];
    if (isPerPlayer(f)) {
      if (given !== undefined && !isRecord(given)) {
        errors.push(`${f.key}: must be a per-player object`);
        continue;
      }
      const perPlayer: Record<PlayerId, OptionValue> = {};
      for (const p of players) {
        perPlayer[p] = given !== undefined && Object.hasOwn(given, p) ? given[p]! : (f.default as OptionValue);
      }
      merged[f.key] = perPlayer;
    } else {
      merged[f.key] = given === undefined ? defaults[f.key]! : given;
    }
  }

  for (const f of schema) {
    if (!(f.key in merged) || !isVisible(f, merged)) continue;
    const v = merged[f.key];
    if (isPerPlayer(f)) {
      for (const p of players) {
        const err = checkValue(f, (v as Record<PlayerId, OptionValue>)[p]);
        if (err) errors.push(`${err} (${p})`);
      }
    } else {
      const err = isRecord(v) ? `${f.key}: unexpected per-player value` : checkValue(f, v);
      if (err) errors.push(err);
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, values: merged };
}