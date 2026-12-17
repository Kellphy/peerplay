import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const cfg = loadConfig(process.env);
const app = createApp({ mode: cfg.mode, staticDir: cfg.staticDir, hostGraceMs: cfg.hostGraceMs });
app.server.listen(cfg.port, () => {
  console.log(`peerplay server listening on :${cfg.port} (mode ${cfg.mode})`);
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { void app.close().then(() => process.exit(0)); });
}
