import type { Channel, GuestConnector, HostTransport } from '../transport.ts';

function callAll<A extends unknown[]>(cbs: Iterable<(...args: A) => void>, ...args: A): void {
  for (const cb of [...cbs]) {
    try {
      cb(...args);
    } catch (err) {
      console.error('memory transport: callback threw', err);
    }
  }
}

interface End {
  channel: Channel;
  peer: End;
  messageCbs: Set<(msg: unknown) => void>;
  closeCbs: Set<() => void>;
  // own onClose has fired: nothing more is received or sent
  closed: boolean;
  // close() was called locally: later sends are no-ops
  sendClosed: boolean;
  // silenced: nothing is delivered in either direction and no close fires
  silenced: boolean;
  fireClose(): void;
}

function createEnd(peerId: string, onClosed: () => void): End {
  const end = {
    messageCbs: new Set<(msg: unknown) => void>(),
    closeCbs: new Set<() => void>(),
    closed: false,
    sendClosed: false,
    silenced: false,
  } as End;
  end.fireClose = () => {
    if (end.closed) return;
    end.closed = true;
    end.sendClosed = true;
    callAll(end.closeCbs);
  };
  end.channel = {
    peerId,
    kind: 'memory',
    send(msg) {
      if (end.sendClosed || end.silenced || end.peer.silenced) return;
      const copy = structuredClone(msg);
      const peer = end.peer;
      queueMicrotask(() => {
        if (!peer.closed && !peer.silenced) callAll(peer.messageCbs, copy);
      });
    },
    onMessage(cb) {
      end.messageCbs.add(cb);
      return () => end.messageCbs.delete(cb);
    },
    onClose(cb) {
      end.closeCbs.add(cb);
      return () => end.closeCbs.delete(cb);
    },
    close() {
      if (end.sendClosed) return;
      end.sendClosed = true;
      onClosed();
      // peer hears about it after messages already queued
      queueMicrotask(() => end.peer.fireClose());
      end.fireClose();
    },
  };
  return end;
}

export function createMemoryNetwork(): {
  host(roomCode: string): HostTransport;
  guest(): GuestConnector;
  drop(peerId: string): void;
  silence(peerId: string): void;
} {
  interface Room {
    channelCbs: Set<(ch: Channel) => void>;
    ends: Set<End>;
  }
  const rooms = new Map<string, Room>();
  const connections = new Map<string, { host: End; guest: End; room: Room }>();
  let counter = 0;

  return {
    host(roomCode) {
      if (rooms.has(roomCode)) throw new Error('room_taken');
      const room: Room = { channelCbs: new Set(), ends: new Set() };
      rooms.set(roomCode, room);
      return {
        onChannel(cb) {
          room.channelCbs.add(cb);
          return () => room.channelCbs.delete(cb);
        },
        close() {
          if (rooms.get(roomCode) === room) rooms.delete(roomCode);
          for (const end of [...room.ends]) end.channel.close();
        },
      };
    },
    guest() {
      return {
        async connect(roomCode) {
          const room = rooms.get(roomCode);
          if (!room) throw new Error('no_room');
          const id = `mem-${++counter}`;
          const forget = () => {
            const conn = connections.get(id);
            if (!conn) return;
            connections.delete(id);
            room.ends.delete(conn.host);
          };
          const host = createEnd(id, forget);
          const guest = createEnd(id, forget);
          host.peer = guest;
          guest.peer = host;
          connections.set(id, { host, guest, room });
          room.ends.add(host);
          callAll(room.channelCbs, host.channel);
          return guest.channel;
        },
      };
    },
    // Models a dead peer: the channel stays open but delivers nothing and never fires close.
    silence(peerId) {
      const conn = connections.get(peerId);
      if (!conn) return;
      conn.host.silenced = true;
      conn.guest.silenced = true;
    },
    // Models abrupt network loss: both ends close immediately and
    // in-flight messages may be lost.
    drop(peerId) {
      const conn = connections.get(peerId);
      if (!conn) return;
      connections.delete(peerId);
      conn.room.ends.delete(conn.host);
      conn.host.fireClose();
      conn.guest.fireClose();
    },
  };
}
