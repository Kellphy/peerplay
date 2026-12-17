import { Peer, PeerErrorType } from 'peerjs';
import type { DataConnection, PeerOptions } from 'peerjs';
import { createReconnectScheduler } from '../reconnect.ts';
import { systemClock } from '../transport.ts';
import type { Channel, GuestConnector, HostTransport } from '../transport.ts';
import type { NetConfig } from './relay.ts';
import { watchIce } from './ice-watch.ts';

export const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];

const CONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_BACKOFF_MS = [0, 1000, 2000, 5000, 10_000];

function peerOptions(cfg: NetConfig): PeerOptions {
  const u = new URL(cfg.baseUrl);
  const secure = u.protocol === 'https:';
  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : secure ? 443 : 80,
    secure,
    path: '/peerjs',
    key: 'peerjs',
    config: { iceServers: ICE_SERVERS },
    debug: 0,
  };
}

const peerIdFor = (roomCode: string) => 'peerplay-' + roomCode;

class DirectChannel implements Channel {
  readonly kind = 'direct' as const;
  readonly peerId: string;
  private readonly conn: DataConnection;
  private readonly onCloseExtra: () => void;
  private messageCbs = new Set<(msg: unknown) => void>();
  private closeCbs = new Set<() => void>();
  private closed = false;
  private readonly stopIce: () => void;

  constructor(conn: DataConnection, onCloseExtra: () => void = () => {}) {
    this.conn = conn;
    this.peerId = conn.peer;
    this.onCloseExtra = onCloseExtra;
    conn.on('data', (data) => {
      if (this.closed || !data || typeof data !== 'object') return;
      for (const cb of [...this.messageCbs]) cb(data);
    });
    conn.on('close', () => this.markClosed());
    conn.on('error', () => {
      this.markClosed();
      conn.close();
    });
    // A vanished peer often never fires 'close'; ICE failure is the quicker signal.
    this.stopIce = watchIce(conn.peerConnection, () => {
      this.markClosed();
      conn.close();
    }, systemClock);
  }

  send(msg: unknown): void {
    if (this.closed) return;
    this.conn.send(msg);
  }

  onMessage(cb: (msg: unknown) => void): () => void {
    this.messageCbs.add(cb);
    return () => this.messageCbs.delete(cb);
  }

  onClose(cb: () => void): () => void {
    this.closeCbs.add(cb);
    return () => this.closeCbs.delete(cb);
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopIce();
    for (const cb of [...this.closeCbs]) cb();
    this.onCloseExtra();
  }

  close(): void {
    this.conn.close();
    this.markClosed();
  }
}

/** Channels are unbuffered: attach onMessage/onClose synchronously in onChannel. */
export function createPeerHost(
  cfg: NetConfig,
  roomCode: string,
  token: string,
  onError?: (err: unknown) => void,
): Promise<HostTransport> {
  return new Promise((resolve, reject) => {
    const peer = new Peer(peerIdFor(roomCode), { ...peerOptions(cfg), token });
    const cbs = new Set<(ch: Channel) => void>();
    let opened = false;
    let closed = false;
    const scheduler = createReconnectScheduler({
      delays: RECONNECT_BACKOFF_MS,
      clock: systemClock,
      attempt: () => {
        if (closed || peer.destroyed || !peer.disconnected) return;
        try {
          peer.reconnect();
        } catch (e) {
          onError?.(e);
          scheduler.trigger();
        }
      },
    });
    const transport: HostTransport = {
      onChannel(cb) {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      close() {
        closed = true;
        scheduler.stop();
        peer.destroy();
      },
    };
    peer.on('open', () => {
      scheduler.reset();
      if (opened) return;
      opened = true;
      resolve(transport);
    });
    peer.on('disconnected', () => {
      if (!opened || closed || peer.destroyed) return;
      scheduler.trigger();
    });
    peer.on('error', (err) => {
      if (!opened) {
        peer.destroy();
        reject(new Error(err.type === PeerErrorType.UnavailableID ? 'room_taken' : 'failed'));
        return;
      }
      onError?.(err);
      if (!closed && !peer.destroyed && peer.disconnected) scheduler.trigger();
    });
    peer.on('connection', (conn) => {
      // The protocol is JSON objects; other serializations would deliver data the host drops.
      if (conn.serialization !== 'json') {
        conn.close();
        return;
      }
      const timer = setTimeout(() => conn.close(), CONNECT_TIMEOUT_MS);
      conn.on('open', () => {
        clearTimeout(timer);
        const ch = new DirectChannel(conn);
        for (const cb of [...cbs]) cb(ch);
      });
      conn.on('close', () => clearTimeout(timer));
      conn.on('error', () => clearTimeout(timer));
    });
  });
}
/** Channels are unbuffered: attach onMessage/onClose right after connect() resolves. */
export function createPeerConnector(cfg: NetConfig): GuestConnector {
  return {
    connect(roomCode) {
      return new Promise<Channel>((resolve, reject) => {
        const peer = new Peer(peerOptions(cfg));
        let settled = false;
        const fail = (e: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          peer.destroy();
          reject(e);
        };
        const timer = setTimeout(() => fail(new Error('timeout')), CONNECT_TIMEOUT_MS);
        peer.on('error', () => fail(new Error('failed')));
        peer.on('open', () => {
          const conn = peer.connect(peerIdFor(roomCode), { serialization: 'json', reliable: true });
          conn.on('open', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(new DirectChannel(conn, () => peer.destroy()));
          });
          conn.on('error', () => fail(new Error('failed')));
          conn.on('close', () => fail(new Error('failed')));
        });
      });
    },
  };
}
