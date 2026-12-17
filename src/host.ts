import { defaultOptions, validateOptions } from './options.ts';
import type { OptionValues } from './options.ts';
import { createMatch, applyMove, applyTimeout, rematch as newRematch, viewFor } from './match.ts';
import { hostStorageKey } from './persist.ts';
import type { StoredHost } from './persist.ts';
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
  /** Saved with the host record so the app can re-open the same relay room after a restart. */
  hostSecret?: string;
  /** A seated guest silent this long is treated as disconnected; defaults to 15000. */
  heartbeatTimeoutMs?: number;
  onError?: (err: unknown) => void;
}

export interface HostSession {
  readonly roomCode: string;
  lobby(): LobbyInfo;
  setOptions(values: OptionValues): { ok: true } | { ok: false; errors: string[] };
  start(): { ok: true } | { ok: false; reason: 'not_enough_players' | 'invalid_options' | 'already_started' | 'closed' };
  move(name: string, args?: unknown): Rejection | null;
  presence(data: unknown): void;
  rematch(): void;
  persistNow(): Promise<void>;
  snapshot(): PlayerSnapshot | null;
  matchState(): MatchState<unknown> | null;
  on(event: 'lobby', cb: (l: LobbyInfo) => void): () => void;
  on(event: 'update', cb: (s: PlayerSnapshot, events: GameEvent[]) => void): () => void;
  on(event: 'presence', cb: (from: PlayerId, data: unknown) => void): () => void;
  /** Saves one last time and stops; the promise resolves after that write (awaiting is optional). */
  close(): Promise<void>;
}

interface Seat {
  id: PlayerId;
  name: string;
  token: string;
  channel: Channel | null;
  connected: boolean;
  watchCancel?: (() => void) | undefined;
}

const HOST_ID: PlayerId = 'p0';
export const MAX_SEATS = 6;
const SAVE_INTERVAL_MS = 2000;
const PENDING_TIMEOUT_MS = 10_000;
const MAX_PENDING = 16;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;

export function createHostSession<S>(cfg: HostConfig<S>, restored?: StoredHost): HostSession {
  const { game } = cfg;
  const makeToken = cfg.makeToken ?? (() => crypto.randomUUID());
  const seats: Seat[] = restored
    ? restored.seats.map((s) => ({
      id: s.id, name: s.name, token: s.token ?? makeToken(), channel: null, connected: s.id === HOST_ID,
    }))
    : [{ id: HOST_ID, name: cfg.hostName, token: makeToken(), channel: null, connected: true }];
  const heartbeatTimeoutMs = cfg.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const bySeatChannel = new Map<Channel, Seat>();
  /** Pre-hello channels in arrival order, with the cancel for their expiry timer. */
  const pending = new Map<Channel, () => void>();
  const offs: Array<() => void> = [];
  let optionValues: OptionValues = restored?.options ?? cfg.options ?? {};
  let match: MatchState<S> | null = restored?.started ? (restored.match as MatchState<S>) : null;
  let closed = false;
  let rematchVotes: PlayerId[] = [];
  const hostSecret = cfg.hostSecret ?? restored?.hostSecret;

  let timerRemaining: number | null = restored ? restored.timerRemainingMs : null;
  let timerDeadline: number | null = null;
  let timerCancel: (() => void) | null = null;
  let saveCancel: (() => void) | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const lobbyCbs = new Set<(l: LobbyInfo) => void>();
  const updateCbs = new Set<(s: PlayerSnapshot, e: GameEvent[]) => void>();
  const presenceCbs = new Set<(from: PlayerId, data: unknown) => void>();

  const seatIds = () => seats.map((s) => s.id);
  const seatInfos = (): SeatInfo[] => seats.map((s) => {
    const info: SeatInfo = { id: s.id, name: s.name, connected: s.connected };
    const kind = s.connected ? s.channel?.kind : undefined;
    if (kind === 'direct' || kind === 'relay') info.transport = kind;
    return info;
  });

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

  const anyGuestDown = () => seats.some((s) => s.id !== HOST_ID && !s.connected);
  const timerRunning = () => timerDeadline !== null;
  const timerNow = (): number | null =>
    timerDeadline !== null ? Math.max(0, timerDeadline - cfg.clock.now()) : timerRemaining;

  function stopTimer(): void {
    if (timerDeadline !== null) timerRemaining = Math.max(0, timerDeadline - cfg.clock.now());
    timerCancel?.();
    timerCancel = null;
    saveCancel?.();
    saveCancel = null;
    timerDeadline = null;
  }

  function armSaver(): void {
    saveCancel = cfg.clock.setTimer(SAVE_INTERVAL_MS, () => {
      saveCancel = null;
      if (timerDeadline === null) return;
      persist();
      armSaver();
    });
  }

  function reconcileTimer(): void {
    if (!match || match.result || timerRemaining === null || closed) {
      stopTimer();
      if (!match || match.result) timerRemaining = null;
      return;
    }
    if (anyGuestDown()) return stopTimer();
    if (timerRunning()) return;
    timerDeadline = cfg.clock.now() + timerRemaining;
    timerCancel = cfg.clock.setTimer(timerRemaining, onTimerFire);
    armSaver();
  }

  function resetTimer(): void {
    stopTimer();
    timerRemaining = null;
    if (match && !match.result) {
      const ms = game.turnTimeoutMs?.(match.state, match.options);
      if (typeof ms === 'number' && ms > 0) timerRemaining = ms;
    }
    reconcileTimer();
  }

  function onTimerFire(): void {
    saveCancel?.();
    saveCancel = null;
    timerCancel = null;
    timerDeadline = null;
    timerRemaining = null;
    if (!match || closed) return;
    let out: ReturnType<typeof applyTimeout<S>> = null;
    try {
      out = applyTimeout(game, match, cfg.clock.now());
    } catch (err) {
      guard(() => { throw err; });
    }
    // Game has no timeout move for this state: the timer stays off until the next change.
    if (!out) return;
    match = out.match;
    rematchVotes = [];
    resetTimer();
    persist();
    broadcastUpdate(out.events);
  }

  function persist(): void {
    if (closed) return;
    let json: string;
    try {
      const data: StoredHost = {
        v: 1,
        gameId: game.id,
        gameVersion: game.version,
        roomCode: cfg.roomCode,
        connectionMode: cfg.connectionMode,
        options: match ? match.options : optionValues,
        started: match !== null,
        seats: seats.map((s) => ({ id: s.id, name: s.name, token: s.token })),
        match: match as MatchState<unknown> | null,
        timerRemainingMs: match ? timerNow() : null,
        ...(hostSecret === undefined ? {} : { hostSecret }),
      };
      json = JSON.stringify(data);
    } catch (err) {
      return guard(() => { throw err; });
    }
    writeChain = writeChain
      .then(() => cfg.store.set(hostStorageKey(cfg.roomCode), json))
      .catch((err) => { guard(() => { throw err; }); });
  }

  function snapshotFor(id: PlayerId): PlayerSnapshot | null {
    if (!match) return null;
    const v = viewFor(game, match, id);
    const remaining = timerNow();
    return {
      you: id, seats: seatInfos(), view: v.view, currentPlayers: v.currentPlayers,
      result: v.result, turnSeq: v.turnSeq,
      timer: { remainingMs: remaining, paused: remaining !== null && !timerRunning() },
      rematchVotes: [...rematchVotes],
    };
  }

  function voteRematch(id: PlayerId): void {
    if (closed || !match || !match.result || rematchVotes.includes(id)) return;
    rematchVotes.push(id);
    if (!maybeStartRematch()) broadcastUpdate([]);
  }

  /** Starts the rematch once every connected seat voted and enough seats are connected. */
  function maybeStartRematch(): boolean {
    if (closed || !match || !match.result || rematchVotes.length === 0) return false;
    const online = seats.filter((s) => s.connected);
    if (online.length < game.minPlayers || !online.every((s) => rematchVotes.includes(s.id))) return false;
    match = newRematch(game, match, randomSeed());
    rematchVotes = [];
    resetTimer();
    persist();
    broadcastUpdate([]);
    return true;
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
    guard(() => {
      const l = lobby();
      for (const s of seats) if (s.channel && s.connected) send(s.channel, { t: 'lobby', lobby: l });
      for (const cb of [...lobbyCbs]) guard(() => cb(l));
    });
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
    if (m.token !== undefined) {
      const owner = seats.find((s) => s.id !== HOST_ID && s.token === m.token);
      if (owner) {
        const old = owner.channel;
        if (old) bySeatChannel.delete(old);
        owner.channel = ch;
        owner.connected = true;
        unpend(ch);
        bySeatChannel.set(ch, owner);
        watch(owner, ch);
        old?.close();
        guard(() => send(ch, { t: 'welcome', seat: owner.id, token: owner.token, lobby: lobby() }));
        reconcileTimer();
        broadcastLobby();
        if (match) {
          // Everyone's snapshot lists this seat's connected/transport, so update all players.
          broadcastUpdate([]);
          persist();
        }
        return;
      }
    }
    if (match) return refuse(ch, 'match_started');
    if (seats.length >= Math.min(game.maxPlayers, MAX_SEATS)) return refuse(ch, 'room_full');
    let n = 1;
    while (seats.some((s) => s.id === `p${n}`)) n++;
    const seat: Seat = { id: `p${n}`, name: m.name.trim().slice(0, 32), token: makeToken(), channel: ch, connected: true };
    seats.push(seat);
    seats.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    unpend(ch);
    bySeatChannel.set(ch, seat);
    watch(seat, ch);
    guard(() => send(ch, { t: 'welcome', seat: seat.id, token: seat.token, lobby: lobby() }));
    broadcastLobby();
    persist();
  }

  /** (Re)starts the silence watchdog for a seated channel; expiry closes it like a disconnect. */
  function watch(seat: Seat, ch: Channel): void {
    seat.watchCancel?.();
    seat.watchCancel = cfg.clock.setTimer(heartbeatTimeoutMs, () => {
      seat.watchCancel = undefined;
      if (closed || seat.channel !== ch) return;
      ch.close();
      handleClose(ch);
    });
  }

  function handleMessage(ch: Channel, raw: unknown): void {
    if (closed) return;
    const m = parseGuestMessage(raw);
    if (!m) return;
    const seat = bySeatChannel.get(ch);
    if (seat) watch(seat, ch);
    if (!seat) {
      if (m.t === 'hello' && pending.has(ch)) handleHello(ch, m);
      return;
    }
    switch (m.t) {
      case 'hello':
        return;
      case 'rematch':
        return voteRematch(seat.id);
      case 'ping':
        return send(ch, { t: 'pong' });
      case 'bye':
        ch.close();
        return handleClose(ch);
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
    rematchVotes = [];
    resetTimer();
    persist();
    broadcastUpdate(out.events);
    return null;
  }

  function handleClose(ch: Channel): void {
    unpend(ch);
    const seat = bySeatChannel.get(ch);
    if (!seat) return;
    bySeatChannel.delete(ch);
    if (seat.channel === ch) {
      seat.watchCancel?.();
      seat.watchCancel = undefined;
    }
    if (closed) return;
    if (!match) {
      seats.splice(seats.indexOf(seat), 1);
      broadcastLobby();
      persist();
    } else {
      seat.connected = false;
      seat.channel = null;
      reconcileTimer();
      persist();
      broadcastLobby();
      if (!maybeStartRematch()) broadcastUpdate([]);
    }
  }

  function unpend(ch: Channel): void {
    pending.get(ch)?.();
    pending.delete(ch);
  }

  offs.push(cfg.transport.onChannel((ch) => {
    if (closed) return ch.close();
    if (pending.size >= MAX_PENDING) {
      const oldest = pending.keys().next().value!;
      unpend(oldest);
      oldest.close();
    }
    pending.set(ch, cfg.clock.setTimer(PENDING_TIMEOUT_MS, () => {
      if (pending.has(ch)) ch.close();
    }));
    ch.onMessage((raw) => handleMessage(ch, raw));
    ch.onClose(() => handleClose(ch));
  }));

  reconcileTimer();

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
      persist();
      return { ok: true };
    },
    start() {
      if (closed) return { ok: false, reason: 'closed' };
      if (match) return { ok: false, reason: 'already_started' };
      if (seats.length < game.minPlayers) return { ok: false, reason: 'not_enough_players' };
      const v = validateOptions(game.options, optionValues, seatIds());
      if (!v.ok) return { ok: false, reason: 'invalid_options' };
      match = createMatch(game, {
        seed: cfg.seed ?? randomSeed(),
        players: seats.map((s) => ({ id: s.id, name: s.name })),
        options: v.values,
      });
      resetTimer();
      persist();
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
    rematch: () => voteRematch(HOST_ID),
    persistNow() {
      persist();
      return writeChain;
    },
    snapshot: () => snapshotFor(HOST_ID),
    matchState: () => match as MatchState<unknown> | null,
    on: on as HostSession['on'],
    close() {
      if (closed) return writeChain;
      persist();
      closed = true;
      stopTimer();
      for (const off of offs) off();
      for (const cancel of pending.values()) cancel();
      for (const s of seats) {
        s.watchCancel?.();
        s.watchCancel = undefined;
      }
      // Tells guests the host left, so they need not wait for the heartbeat timeout.
      for (const ch of bySeatChannel.keys()) {
        try { ch.send({ t: 'bye' }); } catch { /* best-effort */ }
      }
      for (const ch of [...pending.keys(), ...bySeatChannel.keys()]) ch.close();
      cfg.transport.close();
      return writeChain;
    },
  };
}
