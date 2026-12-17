import type { Clock } from './types.ts';

export type ChannelKind = 'direct' | 'relay' | 'memory';

export interface Channel {
  readonly peerId: string;
  readonly kind: ChannelKind;
  send(msg: unknown): void;
  onMessage(cb: (msg: unknown) => void): () => void;
  onClose(cb: () => void): () => void;
  close(): void;
}

export interface HostTransport {
  onChannel(cb: (ch: Channel) => void): () => void;
  close(): void;
}

export interface GuestConnector {
  connect(roomCode: string): Promise<Channel>;
}

export interface NetConfig {
  baseUrl: string;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer(ms, cb) {
    const t = setTimeout(cb, ms);
    return () => clearTimeout(t);
  },
};
