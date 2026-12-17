import type { ConnectionMode } from '../../src/protocol.ts';

export interface ServerConfig {
  port: number;
  mode: ConnectionMode;
  staticDir?: string;
  publicBaseUrl?: string;
  hostGraceMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const mode = env.CONNECTION_MODE ?? 'auto';
  if (mode !== 'auto' && mode !== 'peered' && mode !== 'hosted') {
    throw new Error(`CONNECTION_MODE must be auto, peered or hosted (got "${mode}")`);
  }
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT "${env.PORT}"`);
  const hostGraceMs = Number(env.HOST_GRACE_MS ?? 180_000);
  if (!Number.isInteger(hostGraceMs) || hostGraceMs < 0) throw new Error(`Invalid HOST_GRACE_MS "${env.HOST_GRACE_MS}"`);
  return {
    port, mode, staticDir: env.STATIC_DIR || undefined, publicBaseUrl: env.PUBLIC_BASE_URL || undefined, hostGraceMs,
  };
}
