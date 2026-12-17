import { WebSocketServer, type WebSocket } from 'ws';
import { effectiveMode } from '../../src/relay-protocol.ts';
import { normalizeRoomCode } from '../../src/roomcode.ts';
import type { ConnectionMode } from '../../src/protocol.ts';

const MAX_FRAME_BYTES = 64 * 1024;
const JOIN_TIMEOUT_MS = 10_000;

interface Room {
  host: WebSocket;
  hostMode: ConnectionMode;
  guests: Map<string, WebSocket>;
}

export interface Relay {
  wss: WebSocketServer;
  roomMode(code: string): ConnectionMode | null;
  close(): void;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isMode(v: unknown): v is ConnectionMode {
  return v === 'auto' || v === 'peered' || v === 'hosted';
}

function send(ws: WebSocket, frame: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
}

export function createRelay(serverMode: ConnectionMode, heartbeatMs = 30_000): Relay {
  // maxPayload is deliberately above MAX_FRAME_BYTES: ws closes a socket (1009)
  // on an oversized frame, but the contract is to drop it and keep the socket,
  // so the size check happens in the message handler. 1 MiB is only a hard guard.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  const rooms = new Map<string, Room>();
  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const c of wss.clients) {
      if (!alive.has(c)) {
        c.terminate();
        continue;
      }
      alive.delete(c);
      c.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  wss.on('connection', (ws) => {
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    let joined = false;
    const joinTimer = setTimeout(() => { if (!joined) ws.close(); }, JOIN_TIMEOUT_MS);
    let onClose: (() => void) | null = null;
    let onFrame: ((f: Record<string, unknown>) => void) | null = null;

    ws.on('error', () => {});
    ws.on('close', () => {
      clearTimeout(joinTimer);
      onClose?.();
    });
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const buf = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
      if (buf.length > MAX_FRAME_BYTES) return;
      let frame: unknown;
      try {
        frame = JSON.parse(buf.toString('utf8'));
      } catch {
        return;
      }
      if (!isObject(frame)) return;
      if (joined) {
        onFrame?.(frame);
        return;
      }
      if (frame.t !== 'join' || typeof frame.room !== 'string') return;
      const code = normalizeRoomCode(frame.room);
      if (frame.role === 'host' && isMode(frame.mode)) {
        if (code === null || rooms.has(code)) {
          send(ws, { t: 'error', reason: 'room_taken' });
          ws.close();
          return;
        }
        joined = true;
        clearTimeout(joinTimer);
        const room: Room = { host: ws, hostMode: frame.mode, guests: new Map() };
        rooms.set(code, room);
        send(ws, { t: 'joined' });
        onFrame = (f) => {
          if (f.t !== 'to' || typeof f.clientId !== 'string') return;
          const g = room.guests.get(f.clientId);
          if (g) send(g, { t: 'data', data: f.data });
        };
        onClose = () => {
          if (rooms.get(code) === room) rooms.delete(code);
          for (const g of room.guests.values()) {
            send(g, { t: 'host-left' });
            g.close();
          }
          room.guests.clear();
        };
      } else if (frame.role === 'guest' && typeof frame.clientId === 'string' && frame.clientId !== '') {
        const room = code === null ? undefined : rooms.get(code);
        if (!room) {
          send(ws, { t: 'error', reason: 'no_room' });
          ws.close();
          return;
        }
        if (effectiveMode(serverMode, room.hostMode) === 'peered') {
          send(ws, { t: 'error', reason: 'relay_disabled' });
          ws.close();
          return;
        }
        joined = true;
        clearTimeout(joinTimer);
        const clientId = frame.clientId;
        const old = room.guests.get(clientId);
        room.guests.set(clientId, ws);
        if (old) old.close();
        send(ws, { t: 'joined' });
        send(room.host, { t: 'guest-joined', clientId });
        onFrame = (f) => {
          if (f.t === 'data') send(room.host, { t: 'from', clientId, data: f.data });
        };
        onClose = () => {
          if (room.guests.get(clientId) !== ws) return;
          room.guests.delete(clientId);
          send(room.host, { t: 'guest-left', clientId });
        };
      }
    });
  });

  return {
    wss,
    roomMode(input) {
      const code = normalizeRoomCode(input);
      const room = code === null ? undefined : rooms.get(code);
      return room ? effectiveMode(serverMode, room.hostMode) : null;
    },
    close() {
      clearInterval(heartbeat);
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
