import type { ConnectionMode } from '../protocol.ts';
import { createReconnectScheduler } from '../reconnect.ts';
import { isGameId } from '../relay-protocol.ts';
import type { ClientToServer, RoomInfo, ServerToGuest, ServerToHost } from '../relay-protocol.ts';
import { systemClock } from '../transport.ts';
import type { Channel, GuestConnector, HostTransport, NetConfig } from '../transport.ts';
import type { Clock } from '../types.ts';

export type { NetConfig };

export type RelayHostStatus = 'online' | 'reconnecting';

export interface RelayHostOptions {
  clock?: Clock;
  /** The room's host secret from an earlier session; without it the server issues a new one. */
  secret?: string;
  /** The game this room plays, sent on every (re)join: lowercase letters, digits and dashes, 1-32 chars; other values are ignored by the service. */
  gameId?: string;
  onStatus?: (s: RelayHostStatus) => void;
  /** Called when the transport gives up (e.g. `room_taken` after the grace period ended). */
  onError?: (err: unknown) => void;
}

export interface RelayHostTransport extends HostTransport {
  /** The room's host secret: persist it with the room code to re-open the room later. */
  readonly secret: string;
}

const JOIN_TIMEOUT_MS = 10_000;
const RECONNECT_BACKOFF_MS = [0, 1000, 2000, 5000, 10_000];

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

/** Channels are unbuffered: attach onMessage/onClose synchronously in onChannel. */
export function createRelayHost(
  cfg: NetConfig,
  roomCode: string,
  mode: ConnectionMode,
  opts: RelayHostOptions = {},
): Promise<RelayHostTransport> {
  const clock = opts.clock ?? systemClock;
  return new Promise((resolve, reject) => {
    const channels = new Map<string, RelayChannel>();
    const cbs = new Set<(ch: Channel) => void>();
    let secret = opts.secret;
    let ws: WebSocket | null = null;
    let resolved = false;
    let online = false;
    let closed = false;
    const scheduler = createReconnectScheduler({ delays: RECONNECT_BACKOFF_MS, clock, attempt: () => open() });

    const dropChannels = () => {
      for (const ch of [...channels.values()]) ch.markClosed();
      channels.clear();
    };
    const stop = () => {
      closed = true;
      scheduler.stop();
      ws?.close();
      dropChannels();
    };
    const transport: RelayHostTransport = {
      get secret() {
        return secret ?? '';
      },
      onChannel(cb) {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      close() {
        if (!closed) stop();
      },
    };

    function open(): void {
      if (closed) return;
      const sock = new WebSocket(wsUrl(cfg));
      ws = sock;
      let ended = false;
      const cancelTimer = clock.setTimer(JOIN_TIMEOUT_MS, () => end(new Error('timeout')));

      function end(err: Error): void {
        if (ended) return;
        ended = true;
        cancelTimer();
        sock.close();
        dropChannels();
        if (closed) return;
        if (!resolved) {
          stop();
          return reject(err);
        }
        if (err.message === 'room_taken' || err.message === 'bad_code') {
          stop();
          return opts.onError?.(err);
        }
        if (online) {
          online = false;
          opts.onStatus?.('reconnecting');
        }
        scheduler.trigger();
      }

      sock.onopen = () => sendFrame(sock, {
        t: 'join', room: roomCode, role: 'host', mode,
        ...(secret === undefined ? {} : { secret }),
        ...(opts.gameId === undefined ? {} : { gameId: opts.gameId }),
      });
      sock.onmessage = (e) => {
        if (ended) return;
        const f = parse<ServerToHost>(e.data);
        if (!f) return;
        if (f.t === 'joined') {
          if (online || typeof f.secret !== 'string') return;
          cancelTimer();
          secret = f.secret;
          online = true;
          scheduler.reset();
          if (resolved) return opts.onStatus?.('online');
          resolved = true;
          resolve(transport);
        } else if (f.t === 'error') {
          end(new Error(f.reason));
        } else if (f.t === 'guest-joined') {
          const id = f.clientId;
          const old = channels.get(id);
          if (old) old.markClosed();
          const ch = new RelayChannel(id, sock, (data) => ({ t: 'to', clientId: id, data }), () => {
            if (channels.get(id) === ch) channels.delete(id);
            sendFrame(sock, { t: 'kick', clientId: id });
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
      sock.onerror = () => end(new Error('failed'));
      sock.onclose = () => end(new Error('failed'));
    }

    open();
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
            // The room exists but its host is reconnecting: a retryable failure.
            fail(new Error(f.reason === 'host_away' ? 'failed' : f.reason));
          } else if (f.t === 'data') {
            channel.deliver(f.data);
          } else if (f.t === 'host-away') {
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

export async function fetchRoomInfo(cfg: NetConfig, roomCode: string): Promise<RoomInfo | null> {
  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}/api/rooms/${encodeURIComponent(roomCode)}`);
  } catch {
    throw new Error('failed');
  }
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error('failed');
  let body: Partial<RoomInfo>;
  try {
    body = (await res.json()) as Partial<RoomInfo>;
  } catch {
    throw new Error('failed');
  }
  const { mode, hostOnline, gameId } = body ?? {};
  if ((mode !== 'auto' && mode !== 'peered' && mode !== 'hosted') || typeof hostOnline !== 'boolean') {
    throw new Error('failed');
  }
  return isGameId(gameId) ? { mode, hostOnline, gameId } : { mode, hostOnline };
}

