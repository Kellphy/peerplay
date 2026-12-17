import type { Channel, GuestConnector, HostTransport } from '../transport.ts';

interface End {
  channel: Channel;
  closeEnd(): void;
}

interface Connection {
  host: End;
  guest: End;
}

function createEnd(peerId: string, getPeer: () => End, onClosed: () => void): End {
  const messageCbs = new Set<(msg: unknown) => void>();
  const closeCbs = new Set<() => void>();
  let closed = false;
  const closeEnd = () => {
    if (closed) return;
    closed = true;
    for (const cb of [...closeCbs]) cb();
  };
  const channel: Channel = {
    peerId,
    kind: 'memory',
    send(msg) {
      if (closed) return;
      const copy = structuredClone(msg);
      const peer = getPeer();
      queueMicrotask(() => {
        if (peer.channel && !isClosed(peer)) for (const cb of [...peerCbs(peer)]) cb(copy);
      });
    },
    onMessage(cb) {
      messageCbs.add(cb);
      return () => messageCbs.delete(cb);
    },
    onClose(cb) {
      closeCbs.add(cb);
      return () => closeCbs.delete(cb);
    },
    close() {
      if (closed) return;
      onClosed();
    },
  };
  const end: End = { channel, closeEnd };
  cbRegistry.set(end, { messageCbs, isClosed: () => closed });
  return end;
}

const cbRegistry = new WeakMap<End, { messageCbs: Set<(msg: unknown) => void>; isClosed: () => boolean }>();
const peerCbs = (e: End) => cbRegistry.get(e)!.messageCbs;
const isClosed = (e: End) => cbRegistry.get(e)!.isClosed();

export function createMemoryNetwork(): {
  host(roomCode: string): HostTransport;
  guest(): GuestConnector;
  drop(peerId: string): void;
} {
  interface Room {
    channelCbs: Set<(ch: Channel) => void>;
    connections: Set<Connection>;
  }
  const rooms = new Map<string, Room>();
  const connections = new Map<string, Connection>();
  let counter = 0;

  const closeConnection = (id: string) => {
    const conn = connections.get(id);
    if (!conn) return;
    connections.delete(id);
    conn.host.closeEnd();
    conn.guest.closeEnd();
  };

  return {
    host(roomCode) {
      if (rooms.has(roomCode)) throw new Error('room_taken');
      const room: Room = { channelCbs: new Set(), connections: new Set() };
      rooms.set(roomCode, room);
      return {
        onChannel(cb) {
          room.channelCbs.add(cb);
          return () => room.channelCbs.delete(cb);
        },
        close() {
          if (rooms.get(roomCode) === room) rooms.delete(roomCode);
          for (const conn of [...room.connections]) closeConnection(conn.host.channel.peerId);
          room.connections.clear();
        },
      };
    },
    guest() {
      return {
        async connect(roomCode) {
          const room = rooms.get(roomCode);
          if (!room) throw new Error('no_room');
          const id = `mem-${++counter}`;
          const conn = {} as Connection;
          const close = () => closeConnection(id);
          conn.host = createEnd(id, () => conn.guest, close);
          conn.guest = createEnd(id, () => conn.host, close);
          connections.set(id, conn);
          room.connections.add(conn);
          for (const cb of [...room.channelCbs]) cb(conn.host.channel);
          return conn.guest.channel;
        },
      };
    },
    drop: closeConnection,
  };
}
