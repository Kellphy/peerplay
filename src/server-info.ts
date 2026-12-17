import type { ConnectionMode } from './protocol.ts';

/** Validates the JSON body of `GET /api/config`; throws `failed` when it is not a valid server config. */
export function parseServerMode(body: unknown): ConnectionMode {
  const mode = typeof body === 'object' && body !== null ? (body as { mode?: unknown }).mode : undefined;
  if (mode !== 'auto' && mode !== 'peered' && mode !== 'hosted') throw new Error('failed');
  return mode;
}
