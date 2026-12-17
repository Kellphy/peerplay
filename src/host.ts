import { defaultOptions, validateOptions } from './options.ts';
import type { OptionValues } from './options.ts';
import { createMatch, applyMove, viewFor } from './match.ts';
import type { MatchState } from './match.ts';
import { PROTOCOL_VERSION, parseGuestMessage } from './protocol.ts';
import type {
  ConnectionMode, HostMessage, LobbyInfo, PlayerSnapshot, SeatInfo,
} from './protocol.ts';
import type { HostTransport, Channel } from './transport.ts';
import { randomSeed } from './rng.ts';
import type {
  Clock, GameDefinition, GameEvent, KeyValueStore, PlayerId, Rejection,
} from './types.ts';

export interface HostConfig<S> {
  game: GameDefinition<S>;
  roomCode: string;
  hostName: string;
  transport: HostTransport;
  store: KeyValueStore;
  clock: Clock;
  connectionMode: ConnectionMode;
  options?: OptionValues;
  seed?: number;
  makeToken?: () => string;
  onError?: (err: unknown) => void;
}

export interface HostSession {
  readonly roomCode: string;
  lobby(): LobbyInfo;
  setOptions(values: OptionValues): { ok: true } | { ok: false; errors: string[] };
  start(): { ok: true } | { ok: false; reason: 'not_enough_players' | 'invalid_options' | 'already_started' };
  move(name: string, args?: unknown): Rejection | null;
  presence(data: unknown): void;
  rematch(): void;
  snapshot(): PlayerSnapshot | null;
  matchState(): MatchState<unknown> | null;
  on(event: 'lobby', cb: (l: LobbyInfo) => void): () => void;
  on(event: 'update', cb: (s: PlayerSnapshot, events: GameEvent[]) => void): () => void;
  on(event: 'presence', cb: (from: PlayerId, data: unknown) => void): () => void;
  close(): void;
}

interface Seat {
  id: PlayerId;
  name: string;
  token: string;
  channel: Channel | null;
  connected: boolean;
}

const HOST_ID: PlayerId = 'p0';
export const MAX_SEATS = 6;

export function createHostSession<S>(cfg: HostConfig<S>): HostSession {
  const { game } = cfg;
  const makeToken = cfg.makeToken ?? (() => crypto.randomUUID());
  const seats: Seat[] = [
    { id: HOST_ID, name: cfg.hostName, token: makeToken(), channel: null, connected: true },
  ];
  const bySeatChannel = new Map<Channel, Seat>();
  const pending = new Set<Channel>();
  const offs: Array<() => void> = [];
  let optionValues: OptionValues = cfg.options ?? {};
  let match: MatchState<S> | null = null;
  let closed = false;

  const lobbyCbs = new Set<(l: LobbyInfo) => void>();
  const updateCbs = new Set<(s: PlayerSnapshot, e: GameEvent[]) => void>();
  const presenceCbs = new Set<(from: PlayerId, data: unknown) => void>();

  const seatIds = () => seats.map((s) => s.id);
  const seatInfos = (): SeatInfo[] => seats.map((s) => ({ id: s.id, name: s.name, connected: s.connected }));

  function currentOptions(): OptionValues {
    if (match) return match.options;
    const v = validateOptions(game.options, optionValues, seatIds());
    return v.ok ? v.values : { ...defaultOptions(game.options, seatIds()), ...optionValues };
  }

  function lobby(): LobbyInfo {
    return {
      roomCode: cfg.roomCode,
      gameId: game.id,
      gameVersion: game.version,
      seats: seatInfos(),
      options: currentOptions(),
      started: match !== null,
      connectionMode: cfg.connectionMode,
    };
  }

  function snapshotFor(id: PlayerId): PlayerSnapshot | null {
    if (!match) return null;
    const v = viewFor(game, match, id);
    return {
      you: id, seats: seatInfos(), view: v.view, currentPlayers: v.currentPlayers,
      result: v.result, turnSeq: v.turnSeq, timer: { remainingMs: null, paused: false },
    };
  }

  const eventsFor = (events: GameEvent[], id: PlayerId) =>
    events.filter((e) => e.to === undefined || e.to.includes(id));

  function guard(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      try { cfg.onError?.(err); } catch { /* ignored */ }
    }
  }

  function send(ch: Channel, msg: HostMessage): void {
    guard(() => ch.send(msg));
  }

  function broadcastLobby(): void {
    const l = lobby();
    for (const s of seats) if (s.channel && s.connected) send(s.channel, { t: 'lobby', lobby: l });
    for (const cb of [...lobbyCbs]) guard(() => cb(l));
  }

  function broadcastUpdate(events: GameEvent[]): void {
    if (!match) return;
    for (const s of seats) {
      const ch = s.channel;
      if (s.id === HOST_ID || !ch || !s.connected) continue;
      guard(() => send(ch, { t: 'update', snapshot: snapshotFor(s.id)!, events: eventsFor(events, s.id) }));
    }
    guard(() => {
      const snap = snapshotFor(HOST_ID)!;
      const own = eventsFor(events, HOST_ID);
      for (const cb of [...updateCbs]) guard(() => cb(snap, own));
    });
  }

  function refuse(ch: Channel, reason: Extract<HostMessage, { t: 'refused' }>['reason']): void {
    send(ch, { t: 'refused', reason });
    ch.close();
  }

  function handleHello(ch: Channel, m: Extract<ReturnType<typeof parseGuestMessage>, { t: 'hello' }>): void {
    if (m.name.trim() === '') return refuse(ch, 'bad_hello');
    if (m.protocol !== PROTOCOL_VERSION || m.gameId !== game.id || m.gameVersion !== game.version) {
      return refuse(ch, 'version_mismatch');
    }
    if (match) return refuse(ch, 'match_started');
    if (seats.length >= Math.min(game.maxPlayers, MAX_SEATS)) return refuse(ch, 'room_full');
    let n = 1;
    while (seats.some((s) => s.id === `p${n}`)) n++;
    const seat: Seat = { id: `p${n}`, name: m.name.trim().slice(0, 32), token: makeToken(), channel: ch, connected: true };
    seats.push(seat);
    seats.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    pending.delete(ch);
    bySeatChannel.set(ch, seat);
    send(ch, { t: 'welcome', seat: seat.id, token: seat.token, lobby: lobby() });
    broadcastLobby();
  }

  function handleMessage(ch: Channel, raw: unknown): void {
    if (closed) return;
    const m = parseGuestMessage(raw);
    if (!m) return;
    const seat = bySeatChannel.get(ch);
    if (!seat) {
      if (m.t === 'hello' && pending.has(ch)) handleHello(ch, m);
      return;
    }
    switch (m.t) {
      case 'hello':
      case 'rematch':
        return;
      case 'ping':
        return send(ch, { t: 'pong' });
      case 'presence':
        for (const s of seats) {
          if (s !== seat && s.id !== HOST_ID && s.channel && s.connected) {
            send(s.channel, { t: 'presence', from: seat.id, data: m.data });
          }
        }
        for (const cb of [...presenceCbs]) guard(() => cb(seat.id, m.data));
        return;
      case 'move': {
        const rejected = applyFrom(seat.id, m.name, m.args, m.turnSeq);
        if (rejected) send(ch, { t: 'rejected', code: rejected.code });
        return;
      }
    }
  }

  function applyFrom(player: PlayerId, name: string, args: unknown, turnSeq: number): Rejection | null {
    if (!match) return { code: 'not_started' };
    let out: ReturnType<typeof applyMove<S>>;
    try {
      out = applyMove(game, match, player, { name, args, turnSeq }, cfg.clock.now());
    } catch (err) {
      guard(() => { throw err; });
      return { code: 'invalid_move' };
    }
    if ('rejected' in out) return out.rejected;
    match = out.match;
    broadcastUpdate(out.events);
    return null;
  }

  function handleClose(ch: Channel): void {
    pending.delete(ch);
    const seat = bySeatChannel.get(ch);
    if (!seat) return;
    bySeatChannel.delete(ch);
    if (closed) return;
    if (!match) {
      seats.splice(seats.indexOf(seat), 1);
      broadcastLobby();
    } else {
      seat.connected = false;
      seat.channel = null;
      broadcastLobby();
      broadcastUpdate([]);
    }
  }

  offs.push(cfg.transport.onChannel((ch) => {
    if (closed) return ch.close();
    pending.add(ch);
    ch.onMessage((raw) => handleMessage(ch, raw));
    ch.onClose(() => handleClose(ch));
  }));

  function on(event: string, cb: (...a: never[]) => void): () => void {
    const set = (event === 'lobby' ? lobbyCbs : event === 'update' ? updateCbs : presenceCbs) as Set<unknown>;
    set.add(cb);
    return () => set.delete(cb);
  }

  return {
    roomCode: cfg.roomCode,
    lobby,
    setOptions(values) {
      if (closed) return { ok: false, errors: ['closed'] };
      if (match) return { ok: false, errors: ['already_started'] };
      const v = validateOptions(game.options, values, seatIds());
      if (!v.ok) return v;
      optionValues = v.values;
      broadcastLobby();
      return { ok: true };
    },
    start() {
      if (closed) return { ok: false, reason: 'already_started' };
      if (match) return { ok: false, reason: 'already_started' };
      if (seats.length < game.minPlayers) return { ok: false, reason: 'not_enough_players' };
      const v = validateOptions(game.options, optionValues, seatIds());
      if (!v.ok) return { ok: false, reason: 'invalid_options' };
      match = createMatch(game, {
        seed: cfg.seed ?? randomSeed(),
        players: seats.map((s) => ({ id: s.id, name: s.name })),
        options: v.values,
      });
      broadcastLobby();
      broadcastUpdate([]);
      return { ok: true };
    },
    move(name, args) {
      if (closed) return { code: 'closed' };
      if (!match) return { code: 'not_started' };
      return applyFrom(HOST_ID, name, args, match.turnSeq);
    },
    presence(data) {
      for (const s of seats) {
        if (s.id !== HOST_ID && s.channel && s.connected) send(s.channel, { t: 'presence', from: HOST_ID, data });
      }
    },
    rematch() {},
    snapshot: () => snapshotFor(HOST_ID),
    matchState: () => match as MatchState<unknown> | null,
    on: on as HostSession['on'],
    close() {
      if (closed) return;
      closed = true;
      for (const off of offs) off();
      for (const ch of [...pending, ...bySeatChannel.keys()]) ch.close();
      cfg.transport.close();
    },
  };
}
