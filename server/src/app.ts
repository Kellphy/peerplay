import http from 'node:http';
import { join } from 'node:path';
import express from 'express';
import { ExpressPeerServer } from 'peer';
import { WebSocketServer } from 'ws';
import { createRelay } from './relay.ts';
import type { ConnectionMode } from '../../src/protocol.ts';

export function createApp(cfg: { mode: ConnectionMode; staticDir?: string; heartbeatMs?: number }): {
  server: http.Server;
  close(): Promise<void>;
} {
  const app = express();
  const server = http.createServer(app);
  const relay = createRelay(cfg.mode, cfg.heartbeatMs);

  // PeerServer gets a manual (noServer) socket server so its listener never
  // sees, and never aborts, upgrades for other paths such as /relay.
  const peerSockets: WebSocketServer[] = [];
  const peerServer = ExpressPeerServer(server, {
    path: '/',
    proxied: true,
    corsOptions: { origin: true },
    createWebSocketServer: (options) => {
      const { server: _server, path: _path, ...rest } = options;
      const wss = new WebSocketServer({ ...rest, noServer: true });
      peerSockets.push(wss);
      return wss;
    },
  });
  peerServer.on('error', () => {});

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    socket.on('error', () => {});
    if (pathname === '/relay') {
      relay.wss.handleUpgrade(req, socket, head, (ws) => relay.wss.emit('connection', ws, req));
    } else if (pathname === '/peerjs/peerjs' && peerSockets[0]) {
      const wss = peerSockets[0];
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });

  app.get('/healthz', (_req, res) => { res.type('text/plain').send('ok'); });
  app.use('/api', (_req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    next();
  });
  app.get('/api/config', (_req, res) => { res.json({ mode: cfg.mode }); });
  app.get('/api/rooms/:code', (req, res) => {
    const mode = relay.roomMode(req.params.code);
    if (mode === null) res.status(404).json({ error: 'no_room' });
    else res.json({ mode });
  });
  app.use('/peerjs', peerServer);

  if (cfg.staticDir) {
    const dir = cfg.staticDir;
    app.use('/.well-known', express.static(join(dir, '.well-known'), { dotfiles: 'allow' }));
    app.use(express.static(dir));
    app.get('/j/:code', (_req, res) => { res.sendFile('index.html', { root: dir }); });
  }

  return {
    server,
    close() {
      relay.close();
      for (const w of peerSockets) {
        for (const c of w.clients) c.terminate();
        w.close();
      }
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
