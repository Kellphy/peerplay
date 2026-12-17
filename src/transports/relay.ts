import type { ConnectionMode } from '../protocol.ts';
import type { ClientToServer, ServerToGuest, ServerToHost } from '../relay-protocol.ts';
import { systemClock } from '../transport.ts';
import type { Channel, GuestConnector, HostTransport } from '../transport.ts';
import type { Clock } from '../types.ts';

export interface NetConfig {
  baseUrl: string;
}

const JOIN_TIMEOUT_MS = 10_000;

function wsUrl(cfg: NetConfig): string {
  const u = new URL(cfg.baseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/relay';
  u.search = '';
  u.hash = '';
  return u.toString();
}

function parse<T>(data: unknown): T | null {
  if (typeof data !== 'string') return null;
  try {
    const v = JSON.parse(data);
    return v && typeof v === 'object' ? (v as T) : null;
  } catch {
    return null;
  }
}

function sendFrame(ws: WebSocket, frame: ClientToServer): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
}

class RelayChannel implements Channel {
  readonly kind = 'relay' as const;
  readonly peerId: string;
  private readonly wrap: (data: unknown) => ClientToServer;
  private readonly ws: WebSocket;
  private readonly onCloseExtra: () => void;
  private messageCbs = new Set<(msg: unknown) => void>();
  private closeCbs = new Set<() => void>();
  private closed = false;

  constructor(peerId: string, ws: WebSocket, wrap: (data: unknown) => ClientToServer, onCloseExtra: () => void) {
    this.peerId = peerId;
    this.ws = ws;
    this.wrap = wrap;
    this.onCloseExtra = onCloseExtra;
  }

  send(msg: unknown): void {
    if (this.closed) return;
    sendFrame(this.ws, this.wrap(msg));
  }

  onMessage(cb: (msg: unknown) => void): () => void {
    this.messageCbs.add(cb);
    return () => this.messageCbs.delete(cb);
  }

  onClose(cb: () => void): () => void {
    this.closeCbs.add(cb);
    return () => this.closeCbs.delete(cb);
  }

  deliver(data: unknown): void {
    if (this.closed) return;
    for (const cb of [...this.messageCbs]) cb(data);
  }

  /** Marks the channel closed and notifies listeners (no socket action). */
  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of [...this.closeCbs]) cb();
  }

  close(): void {
    if (this.closed) return;
    this.markClosed();
    this.onCloseExtra();
  }
}

/** Channels are unbuffered: attach onMessage/onClose synchronously in onChannel, or right after connect() resolves. */
export function createRelayHost(cfg: NetConfig, roomCode: string, mode: ConnectionMode, clock: Clock = systemClock): Promise<HostTransport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(cfg));
    const channels = new Map<string, RelayChannel>();
    const cbs = new Set<(ch: Channel) => void>();
    let joined = false;
    let settled = false;
    const cancelTimer = clock.setTimer(JOIN_TIMEOUT_MS, () => fail(new Error('timeout')));
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      cancelTimer();
      ws.close();
      reject(e);
    };
    const transport: HostTransport = {
      onChannel(cb) {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      close() {
        ws.close();
      },
    };
    ws.onopen = () => sendFrame(ws, { t: 'join', room: roomCode, role: 'host', mode });
    ws.onmessage = (e) => {
      const f = parse<ServerToHost>(e.data);
      if (!f) return;
      if (f.t === 'joined') {
        joined = true;
        if (settled) return;
        settled = true;
        cancelTimer();
        resolve(transport);
      } else if (f.t === 'error') {
        fail(new Error(f.reason));
      } else if (f.t === 'guest-joined') {
        const id = f.clientId;
        const old = channels.get(id);
        if (old) old.markClosed();
        const ch = new RelayChannel(id, ws, (data) => ({ t: 'to', clientId: id, data }), () => {
          if (channels.get(id) === ch) channels.delete(id);
        });
        channels.set(id, ch);
        for (const cb of [...cbs]) cb(ch);
      } else if (f.t === 'from') {
        channels.get(f.clientId)?.deliver(f.data);
      } else if (f.t === 'guest-left') {
        const ch = channels.get(f.clientId);
        channels.delete(f.clientId);
        ch?.markClosed();
      }
    };
    const onEnd = () => {
      if (!joined) fail(new Error('failed'));
      for (const ch of [...channels.values()]) ch.markClosed();
      channels.clear();
    };
    ws.onerror = onEnd;
    ws.onclose = onEnd;
  });
}

/** Channels are unbuffered: attach onMessage/onClose right after connect() resolves. */
export function createRelayConnector(cfg: NetConfig, clock: Clock = systemClock): GuestConnector {
  return {
    connect(roomCode) {
      return new Promise<Channel>((resolve, reject) => {
        const clientId = crypto.randomUUID();
        const ws = new WebSocket(wsUrl(cfg));
        const channel = new RelayChannel(roomCode, ws, (data) => ({ t: 'data', data }), () => ws.close());
        let joined = false;
        let settled = false;
        const cancelTimer = clock.setTimer(JOIN_TIMEOUT_MS, () => {
          if (settled) return;
          settled = true;
          ws.close();
          reject(new Error('timeout'));
        });
        const fail = (e: Error) => {
          if (settled) return;
          settled = true;
          cancelTimer();
          ws.close();
          reject(e);
        };
        ws.onopen = () => sendFrame(ws, { t: 'join', room: roomCode, role: 'guest', clientId });
        ws.onmessage = (e) => {
          const f = parse<ServerToGuest>(e.data);
          if (!f) return;
          if (f.t === 'joined') {
            if (settled) return;
            joined = true;
            settled = true;
            cancelTimer();
            resolve(channel);
          } else if (f.t === 'error') {
            fail(new Error(f.reason));
          } else if (f.t === 'data') {
            channel.deliver(f.data);
          } else if (f.t === 'host-left') {
            channel.markClosed();
          }
        };
        const onEnd = () => {
          if (!joined) fail(new Error('failed'));
          channel.markClosed();
        };
        ws.onerror = onEnd;
        ws.onclose = onEnd;
      });
    },
  };
}

export async function fetchRoomMode(cfg: NetConfig, roomCode: string): Promise<ConnectionMode | null> {
  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}/api/rooms/${roomCode}`);
  } catch {
    throw new Error('failed');
  }
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error('failed');
  try {
    const body = (await res.json()) as { mode: ConnectionMode };
    return body.mode;
  } catch {
    throw new Error('failed');
  }
}

