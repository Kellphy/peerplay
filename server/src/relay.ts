import { createHash, randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { effectiveMode, isGameId } from '../../src/relay-protocol.ts';
import type { RoomInfo } from '../../src/relay-protocol.ts';
import { normalizeRoomCode } from '../../src/roomcode.ts';
import type { ConnectionMode } from '../../src/protocol.ts';

const MAX_FRAME_BYTES = 64 * 1024;
const JOIN_TIMEOUT_MS = 10_000;
export const DEFAULT_HOST_GRACE_MS = 180_000;

interface Room {
  /** null while the room is reserved for a host that dropped. */
  host: WebSocket | null;
  hostMode: ConnectionMode;
  secret: string;
  peerToken: string;
  gameId: string | null;
  guests: Map<string, WebSocket>;
  cancelGrace: (() => void) | null;
}

export interface Relay {
  wss: WebSocketServer;
  roomInfo(code: string): RoomInfo | null;
  /** True when `token` is the PeerJS token of an existing room `code`. */
  peerTokenMatches(code: string, token: string): boolean;
  close(): void;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isMode(v: unknown): v is ConnectionMode {
  return v === 'auto' || v === 'peered' || v === 'hosted';
}

function isSecret(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 8 && v.length <= 128;
}

function send(ws: WebSocket, frame: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
}

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

export function createRelay(serverMode: ConnectionMode, heartbeatMs = 30_000, hostGraceMs = DEFAULT_HOST_GRACE_MS): Relay {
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

  function refuse(ws: WebSocket, reason: string): void {
    send(ws, { t: 'error', reason });
    ws.close();
  }

  /** Guests reconnect through their normal retry path once the host is back. */
  function evictGuests(room: Room): void {
    for (const g of room.guests.values()) {
      send(g, { t: 'host-away' });
      g.close();
    }
    room.guests.clear();
  }

  function hostDropped(code: string, room: Room): void {
    room.host = null;
    evictGuests(room);
    const t = setTimeout(() => {
      if (rooms.get(code) === room && room.host === null) rooms.delete(code);
    }, hostGraceMs);
    t.unref();
    room.cancelGrace = () => clearTimeout(t);
  }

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
        if (code === null) return refuse(ws, 'bad_code');
        let room = rooms.get(code);
        if (room) {
          if (frame.secret !== room.secret) return refuse(ws, 'room_taken');
          room.cancelGrace?.();
          room.cancelGrace = null;
          const old = room.host;
          room.host = ws;
          room.hostMode = frame.mode;
          if (isGameId(frame.gameId)) room.gameId = frame.gameId;
          if (old) {
            evictGuests(room);
            old.close();
          }
        } else {
          const secret = isSecret(frame.secret) ? frame.secret : randomUUID();
          room = { host: ws, hostMode: frame.mode, secret, peerToken: sha256Hex(secret),
            gameId: isGameId(frame.gameId) ? frame.gameId : null, guests: new Map(), cancelGrace: null };
          rooms.set(code, room);
        }
        const r = room;
        joined = true;
        clearTimeout(joinTimer);
        send(ws, { t: 'joined', secret: r.secret });
        onFrame = (f) => {
          if (r.host !== ws || typeof f.clientId !== 'string') return;
          const g = r.guests.get(f.clientId);
          if (!g) return;
          if (f.t === 'to') {
            send(g, { t: 'data', data: f.data });
          } else if (f.t === 'kick') {
            r.guests.delete(f.clientId);
            g.close();
          }
        };
        onClose = () => {
          if (rooms.get(code) === r && r.host === ws) hostDropped(code, r);
        };
      } else if (frame.role === 'guest' && typeof frame.clientId === 'string' && frame.clientId !== '') {
        if (code === null) return refuse(ws, 'bad_code');
        const room = rooms.get(code);
        if (!room) return refuse(ws, 'no_room');
        if (effectiveMode(serverMode, room.hostMode) === 'peered') return refuse(ws, 'relay_disabled');
        const host = room.host;
        if (host === null) return refuse(ws, 'host_away');
        joined = true;
        clearTimeout(joinTimer);
        const clientId = frame.clientId;
        const old = room.guests.get(clientId);
        room.guests.set(clientId, ws);
        if (old) old.close();
        send(ws, { t: 'joined' });
        send(host, { t: 'guest-joined', clientId });
        onFrame = (f) => {
          if (f.t === 'data' && room.host === host) send(host, { t: 'from', clientId, data: f.data });
        };
        onClose = () => {
          if (room.guests.get(clientId) !== ws) return;
          room.guests.delete(clientId);
          if (room.host === host) send(host, { t: 'guest-left', clientId });
        };
      }
    });
  });

  const lookup = (input: string) => {
    const code = normalizeRoomCode(input);
    return code === null ? undefined : rooms.get(code);
  };

  return {
    wss,
    roomInfo(input) {
      const room = lookup(input);
      if (!room) return null;
      const info: RoomInfo = { mode: effectiveMode(serverMode, room.hostMode), hostOnline: room.host !== null };
      if (room.gameId !== null) info.gameId = room.gameId;
      return info;
    },
    peerTokenMatches(input, token) {
      const room = lookup(input);
      return room !== undefined && room.peerToken === token;
    },
    close() {
      clearInterval(heartbeat);
      for (const room of rooms.values()) room.cancelGrace?.();
      rooms.clear();
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
