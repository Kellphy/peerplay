import type { ConnectionMode } from '../../src/protocol.ts';

export interface ServerConfig {
  port: number;
  mode: ConnectionMode;
  staticDir?: string;
  publicBaseUrl?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const mode = env.CONNECTION_MODE ?? 'auto';
  if (mode !== 'auto' && mode !== 'peered' && mode !== 'hosted') {
    throw new Error(`CONNECTION_MODE must be auto, peered or hosted (got "${mode}")`);
  }
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT "${env.PORT}"`);
  return { port, mode, staticDir: env.STATIC_DIR || undefined, publicBaseUrl: env.PUBLIC_BASE_URL || undefined };
}
