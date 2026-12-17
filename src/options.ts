import type { PlayerId } from './types.ts';

export type OptionValue = string | number | boolean | null;

export type Condition =
  | { key: string; in: OptionValue[] }
  | { all: Condition[] }
  | { any: Condition[] };

export type OptionField =
  | { kind: 'choice'; key: string; label: string; choices: { value: string; label: string }[]; default: string; perPlayer?: boolean; visibleWhen?: Condition }
  | { kind: 'number'; key: string; label: string; min: number; max: number; step: number; default: number | null; offLabel?: string; perPlayer?: boolean; visibleWhen?: Condition }
  | { kind: 'toggle'; key: string; label: string; default: boolean; visibleWhen?: Condition };

export type OptionSchema = OptionField[];
export type OptionValues = Record<string, OptionValue | Record<PlayerId, OptionValue>>;

function isPerPlayer(field: OptionField): boolean {
  return field.kind !== 'toggle' && field.perPlayer === true;
}

function isRecord(v: unknown): v is Record<string, OptionValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function holds(cond: Condition, values: OptionValues): boolean {
  if ('all' in cond) return cond.all.every((c) => holds(c, values));
  if ('any' in cond) return cond.any.some((c) => holds(c, values));
  const v = values[cond.key];
  if (isRecord(v)) return false;
  return v !== undefined && cond.in.includes(v);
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
      if ((v - field.min) % field.step !== 0) return `${name}: not on a step`;
      return null;
  }
}

export function validateOptions(
  schema: OptionSchema,
  values: OptionValues,
  players: PlayerId[],
): { ok: true; values: OptionValues } | { ok: false; errors: string[] } {
  const defaults = defaultOptions(schema, players);
  const merged: OptionValues = { ...values };
  const errors: string[] = [];

  for (const f of schema) {
    const given = values[f.key];
    if (isPerPlayer(f)) {
      const perPlayer: Record<PlayerId, OptionValue> = isRecord(given) ? { ...given } : {};
      for (const p of players) {
        if (!(p in perPlayer)) perPlayer[p] = f.default as OptionValue;
      }
      merged[f.key] = perPlayer;
    } else if (given === undefined) {
      merged[f.key] = defaults[f.key]!;
    }
  }

  for (const f of schema) {
    if (!isVisible(f, merged)) continue;
    const v = merged[f.key];
    if (isPerPlayer(f)) {
      if (!isRecord(v)) {
        errors.push(`${f.key}: must be a per-player object`);
        continue;
      }
      for (const p of players) {
        const err = checkValue(f, v[p]);
        if (err) errors.push(`${err} (${p})`);
      }
    } else {
      const err = isRecord(v) ? `${f.key}: unexpected per-player value` : checkValue(f, v);
      if (err) errors.push(err);
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, values: merged };
}
