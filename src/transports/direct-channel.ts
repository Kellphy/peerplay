import type { DataConnection } from 'peerjs';
import { systemClock } from '../transport.ts';
import type { Channel } from '../transport.ts';
import type { Clock } from '../types.ts';
import { watchIce } from './ice-watch.ts';

/** How long a local close() waits before running onCloseExtra, so a last message (bye) can flush. */
export const CLOSE_FLUSH_MS = 250;

type Conn = Pick<DataConnection, 'peer' | 'on' | 'send' | 'close' | 'peerConnection'>;

export class DirectChannel implements Channel {
  readonly kind = 'direct' as const;
  readonly peerId: string;
  private readonly conn: Conn;
  private readonly onCloseExtra: () => void;
  private readonly clock: Clock;
  private messageCbs = new Set<(msg: unknown) => void>();
  private closeCbs = new Set<() => void>();
  private closed = false;
  private closingLocally = false;
  private readonly stopIce: () => void;

  constructor(conn: Conn, onCloseExtra: () => void = () => {}, clock: Clock = systemClock) {
    this.conn = conn;
    this.peerId = conn.peer;
    this.onCloseExtra = onCloseExtra;
    this.clock = clock;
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
    }, clock);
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
    if (this.closingLocally) this.clock.setTimer(CLOSE_FLUSH_MS, this.onCloseExtra);
    else this.onCloseExtra();
  }

  close(): void {
    // Closing the data channel first (flushing) and the peer a bit later gives a final bye a chance to arrive.
    this.closingLocally = true;
    this.conn.close({ flush: true });
    this.markClosed();
  }
}
