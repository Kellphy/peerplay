import { defaultOptions, isPerPlayer, validateOptions } from './options.ts';
import type { OptionValues } from './options.ts';
import { createMatch, applyMove, applyTimeout, viewFor } from './match.ts';
import { hostStorageKey } from './persist.ts';
import type { StoredHost } from './persist.ts';
import type { MatchState } from './match.ts';
import { PROTOCOL_VERSION, parseGuestMessage } from './protocol.ts';
import type {
  ConnectionMode, GameVersions, HostMessage, LobbyInfo, MatchStatus, PlayerSnapshot, RefusalReason, SeatInfo,
} from './protocol.ts';
import type { HostTransport, Channel } from './transport.ts';
import { randomSeed } from './rng.ts';
import type {
  Clock, GameDefinition, GameEvent, KeyValueStore, PlayerId, Rejection,
} from './types.ts';

export interface HostConfig {
  /** Games this room can play; ids must be unique. */
  games: GameDefinition<any>[];
  roomCode: string;
  hostName: string;
  transport: HostTransport;
  store: KeyValueStore;
  clock: Clock;
  connectionMode: ConnectionMode;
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
  /** Picks the room's current game; options default per field. Refused while a match runs. */
  chooseGame(gameId: string, options?: OptionValues):
    { ok: true } | { ok: false; reason: StartRefusal; errors?: string[] };
  setOptions(values: OptionValues): { ok: true } | { ok: false; errors: string[] };
  /** Exactly what `start` would answer for `gameId` (defaults to the current game). */
  canStart(gameId?: string): { ok: true } | { ok: false; reason: StartRefusal };
  /** Exactly what `playAgain` would answer now (same game, the options shown in `lobby().options`). */
  canPlayAgain(): { ok: true } | { ok: false; reason: StartRefusal | 'no_result' };
  /** Connected guests whose hello lacks `gameId` at the host's version. */
  lacking(gameId: string): PlayerId[];
  start(): { ok: true } | { ok: false; reason: StartRefusal };
  /** After a result: a fresh match of the same game and the room's options with everyone connected. */
  playAgain(): { ok: true } | { ok: false; reason: StartRefusal | 'no_result' };
  /** From a result: back to the room. While running: ends the game early (no result is sent). */
  backToRoom(): { ok: true } | { ok: false; reason: 'closed' | 'no_match' };
  move(name: string, args?: unknown): Rejection | null;
  presence(data: unknown): void;
  persistNow(): Promise<void>;
  snapshot(): PlayerSnapshot | null;
  matchState(): MatchState<unknown> | null;
  on(event: 'lobby', cb: (l: LobbyInfo) => void): () => void;
  on(event: 'update', cb: (s: PlayerSnapshot, events: GameEvent[]) => void): () => void;
  on(event: 'presence', cb: (from: PlayerId, data: unknown) => void): () => void;
  /** Saves one last time and stops; the promise resolves after that write (awaiting is optional). */
  close(): Promise<void>;
}

export type StartRefusal = 'closed' | 'match_running' | 'no_game' | 'unknown_game' | 'invalid_options'
  | 'too_few_players' | 'too_many_players' | 'missing_game';

interface Seat {
  id: PlayerId;
  games: GameVersions;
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

/** A fresh 128-bit random id (hex): independent of saved state, so a restore from an older record cannot reissue one. */
function newMatchId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createHostSession(cfg: HostConfig, restored?: StoredHost): HostSession {
  const registry = new Map<string, GameDefinition<any>>();
  for (const g of cfg.games) {
    if (registry.has(g.id)) throw new Error(`duplicate game id: ${g.id}`);
    registry.set(g.id, g);
  }
  const allGames = (): GameVersions => Object.fromEntries(cfg.games.map((g) => [g.id, g.version]));
  const makeToken = cfg.makeToken ?? (() => crypto.randomUUID());
  const restoredMatch = restored?.match ?? null;
  const matchGame = restoredMatch ? registry.get(restoredMatch.gameId) : undefined;
  const matchOk = restoredMatch !== null && matchGame !== undefined && matchGame.version === restoredMatch.gameVersion;
  // Only running matches are saved; a finished one (if present) restores as the room.
  let match: MatchState<any> | null = matchOk && restoredMatch.result === null ? restoredMatch : null;
  // With a restored match, saved seats outside it were waiting seats; they are not kept.
  const keptSeats = restored
    ? restored.seats.filter((s) => s.id === HOST_ID || !match || match.players.some((p) => p.id === s.id))
    : [];
  const seats: Seat[] = restored
    ? keptSeats.map((s) => ({
      id: s.id, name: s.name, token: s.token ?? makeToken(), channel: null, connected: s.id === HOST_ID,
      games: s.id === HOST_ID ? allGames() : {},
    }))
    : [{ id: HOST_ID, name: cfg.hostName, token: makeToken(), channel: null, connected: true, games: allGames() }];
  const heartbeatTimeoutMs = cfg.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const bySeatChannel = new Map<Channel, Seat>();
  /** Pre-hello channels in arrival order, with the cancel for their expiry timer. */
  const pending = new Map<Channel, () => void>();
  const offs: Array<() => void> = [];
  // A saved match that fails the compatibility check also clears the current game and its options.
  let current: GameDefinition<any> | null = match
    ? matchGame!
    : restoredMatch && !matchOk ? null
    : restored?.gameId != null ? registry.get(restored.gameId) ?? null : null;
  let optionValues: OptionValues = current ? restored!.options : {};
  let closed = false;
  const hostSecret = cfg.hostSecret ?? restored?.hostSecret;

  let timerRemaining: number | null = match ? restored!.timerRemainingMs : null;
  let timerDeadline: number | null = null;
  let timerCancel: (() => void) | null = null;
  let saveCancel: (() => void) | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const lobbyCbs = new Set<(l: LobbyInfo) => void>();
  const updateCbs = new Set<(s: PlayerSnapshot, e: GameEvent[]) => void>();
  const presenceCbs = new Set<(from: PlayerId, data: unknown) => void>();

  const seatIds = () => seats.map((s) => s.id);
  const connectedIds = () => seats.filter((s) => s.connected).map((s) => s.id);
  /** The definition a match was created with (looked up by the match's own game id). */
  const gameFor = (m: MatchState<any>): GameDefinition<any> => registry.get(m.gameId)!;
  const running = () => match !== null && match.result === null;
  const inMatch = (id: PlayerId) => match !== null && match.players.some((p) => p.id === id);
  const seatInfo = (s: Seat): SeatInfo => {
    const info: SeatInfo = { id: s.id, name: s.name, connected: s.connected };
    const kind = s.connected ? s.channel?.kind : undefined;
    if (kind === 'direct' || kind === 'relay') info.transport = kind;
    return info;
  };
  const seatInfos = (): SeatInfo[] => seats.map(seatInfo);
  /** The match's players with their current connection; a player whose room seat is gone shows offline. */
  const matchSeatInfos = (m: MatchState<any>): SeatInfo[] => m.players.map((p) => {
    const s = seats.find((x) => x.id === p.id);
    return s ? { ...seatInfo(s), name: p.name } : { id: p.id, name: p.name, connected: false };
  });

  /** Drops per-player option values of players not in `ids`, so a reused seat id never inherits them. */
  function pruneOptions(values: OptionValues, ids: PlayerId[]): OptionValues {
    if (!current) return values;
    const out: OptionValues = { ...values };
    for (const f of current.options) {
      const v = out[f.key];
      if (!isPerPlayer(f) || typeof v !== 'object' || v === null) continue;
      out[f.key] = Object.fromEntries(Object.entries(v).filter(([id]) => ids.includes(id)));
    }
    return out;
  }
  optionValues = pruneOptions(optionValues, seatIds());

  /** Removes a seat from the room; its per-player option values go with it. */
  function removeSeat(s: Seat): void {
    s.watchCancel?.();
    s.watchCancel = undefined;
    seats.splice(seats.indexOf(s), 1);
    optionValues = pruneOptions(optionValues, seatIds());
  }

  /** The current game's options for the players a start or replay would seat (the connected seats). */
  function currentOptions(): OptionValues {
    if (running()) return match!.options;
    if (!current) return {};
    const ids = connectedIds();
    const v = validateOptions(current.options, optionValues, ids);
    if (v.ok) return v.values;
    // Invalid for this roster (e.g. a newcomer without a required per-player value): show it as it would be checked.
    const out = defaultOptions(current.options, ids);
    for (const [k, x] of Object.entries(pruneOptions(optionValues, ids))) {
      const d = out[k];
      out[k] = typeof x === 'object' && x !== null && typeof d === 'object' && d !== null ? { ...d, ...x } : x;
    }
    return out;
  }

  function lobby(): LobbyInfo {
    const status: MatchStatus = !match ? 'none' : match.result ? 'result' : 'running';
    return {
      roomCode: cfg.roomCode,
      gameId: current ? current.id : null,
      gameVersion: current ? current.version : null,
      options: currentOptions(),
      status,
      matchId: match ? match.matchId : null,
      matchPlayers: match ? match.players.map((p) => p.id) : [],
      seats: seatInfos(),
      connectionMode: cfg.connectionMode,
    };
  }

  /** Only active match players pause the timer; waiting seats and players who left never do. */
  const anyGuestDown = () => seats.some((s) => s.id !== HOST_ID && !s.connected && inMatch(s.id) && !match!.left.includes(s.id));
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
      const ms = gameFor(match).turnTimeoutMs?.(match.state, match.options);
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
    let out: ReturnType<typeof applyTimeout<any>> = null;
    try {
      out = applyTimeout(gameFor(match), match, cfg.clock.now());
    } catch (err) {
      guard(() => { throw err; });
    }
    // Game has no timeout move for this state: the timer stays off until the next change.
    if (!out) return;
    const finished = match.result === null && out.match.result !== null;
    match = out.match;
    batch(() => {
      resetTimer();
      persist();
      broadcastUpdate(out.events);
      if (finished) broadcastLobby();
    });
  }

  function persist(): void {
    if (closed) return;
    let json: string;
    try {
      const data: StoredHost = {
        v: 2,
        roomCode: cfg.roomCode,
        connectionMode: cfg.connectionMode,
        gameId: current ? current.id : null,
        options: optionValues,
        seats: seats.map((s) => ({ id: s.id, name: s.name, token: s.token })),
        match: running() ? match as MatchState<unknown> : null,
        timerRemainingMs: running() ? timerNow() : null,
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
    const v = viewFor(gameFor(match), match, id);
    const remaining = timerNow();
    return {
      you: id, matchId: match.matchId, seats: matchSeatInfos(match), view: v.view, currentPlayers: v.currentPlayers,
      result: v.result, turnSeq: v.turnSeq,
      timer: { remainingMs: remaining, paused: remaining !== null && !timerRunning() },
      left: [...match.left],
    };
  }


  function lacking(gameId: string): PlayerId[] {
    const g = registry.get(gameId);
    if (!g) return [];
    return seats.filter((s) => s.id !== HOST_ID && s.connected && s.games[gameId] !== g.version).map((s) => s.id);
  }

  /** Drops a finished match so the room shows only the current game (choosing or setting options after a result). */
  function clearFinished(): boolean {
    if (!match || !match.result) return false;
    clearMatch();
    return true;
  }

  /** After a refused option change that already cleared a finished match: publish and save the cleared room. */
  function publishCleared(cleared: boolean): void {
    if (!cleared) return;
    broadcastLobby();
    persist();
  }

  /** Ends the match (if any) and drops offline guests, whose seats only existed for that match. */
  function clearMatch(): void {
    stopTimer();
    timerRemaining = null;
    match = null;
    for (let i = seats.length - 1; i >= 0; i--) {
      const s = seats[i]!;
      if (s.id === HOST_ID || s.connected) continue;
      removeSeat(s);
    }
  }

  function canStart(gameId?: string): { ok: true } | { ok: false; reason: StartRefusal } {
    const id = gameId ?? current?.id;
    const g = id === undefined ? undefined : registry.get(id);
    return eligible(id, g && g === current ? optionValues : {});
  }

  function canPlayAgain(): { ok: true } | { ok: false; reason: StartRefusal | 'no_result' } {
    if (closed) return { ok: false, reason: 'closed' };
    if (!match?.result) return { ok: false, reason: 'no_result' };
    // The room's options are the finished match's options (minus players who left the room), as the lobby shows them.
    return eligible(match.gameId, optionValues);
  }

  /** Shared by start and playAgain: `values` are the options that match would be created with. */
  function eligible(id: string | undefined, values: OptionValues): { ok: true } | { ok: false; reason: StartRefusal } {
    if (closed) return { ok: false, reason: 'closed' };
    if (running()) return { ok: false, reason: 'match_running' };
    if (id === undefined) return { ok: false, reason: 'no_game' };
    const g = registry.get(id);
    if (!g) return { ok: false, reason: 'unknown_game' };
    const players = connectedIds();
    if (players.length < g.minPlayers) return { ok: false, reason: 'too_few_players' };
    if (players.length > g.maxPlayers) return { ok: false, reason: 'too_many_players' };
    if (lacking(id).length > 0) return { ok: false, reason: 'missing_game' };
    if (!validateOptions(g.options, values, players).ok) return { ok: false, reason: 'invalid_options' };
    return { ok: true };
  }

  function startWith(g: GameDefinition<any>, values: OptionValues): { ok: true } | { ok: false; reason: StartRefusal } {
    const players = seats.filter((s) => s.connected);
    const v = validateOptions(g.options, values, players.map((s) => s.id));
    if (!v.ok) return { ok: false, reason: 'invalid_options' };
    current = g;
    optionValues = v.values;
    match = createMatch(g, {
      seed: cfg.seed ?? randomSeed(),
      players: players.map((s) => ({ id: s.id, name: s.name })),
      options: v.values,
      matchId: newMatchId(),
    });
    batch(() => {
      resetTimer();
      persist();
      broadcastLobby();
      broadcastUpdate([]);
    });
    return { ok: true };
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

  // Local listeners run from a queue: guests get every message as soon as the state changes, and a listener
  // that changes the room (e.g. backToRoom from an update) only runs after the whole transition was published.
  const notifications: Array<() => void> = [];
  let batchDepth = 0;
  let draining = false;

  function drain(): void {
    if (draining || batchDepth > 0) return;
    draining = true;
    try {
      while (notifications.length > 0) guard(notifications.shift()!);
    } finally {
      draining = false;
    }
  }

  function batch(fn: () => void): void {
    batchDepth++;
    try {
      fn();
    } finally {
      batchDepth--;
      drain();
    }
  }

  function broadcastLobby(): void {
    guard(() => {
      const l = lobby();
      for (const s of seats) if (s.channel && s.connected) send(s.channel, { t: 'lobby', lobby: l });
      notifications.push(() => { for (const cb of [...lobbyCbs]) guard(() => cb(l)); });
    });
    drain();
  }

  function broadcastUpdate(events: GameEvent[]): void {
    if (!match) return;
    for (const s of seats) {
      const ch = s.channel;
      if (s.id === HOST_ID || !ch || !s.connected || !inMatch(s.id)) continue;
      guard(() => send(ch, { t: 'update', snapshot: snapshotFor(s.id)!, events: eventsFor(events, s.id) }));
    }
    guard(() => {
      const snap = snapshotFor(HOST_ID)!;
      const own = eventsFor(events, HOST_ID);
      notifications.push(() => { for (const cb of [...updateCbs]) guard(() => cb(snap, own)); });
    });
    drain();
  }

  function refuse(ch: Channel, reason: RefusalReason): void {
    send(ch, { t: 'refused', reason });
    ch.close();
  }

  function handleHello(ch: Channel, m: Extract<ReturnType<typeof parseGuestMessage>, { t: 'hello' }>): void {
    if (m.protocol !== PROTOCOL_VERSION) return refuse(ch, 'version_mismatch');
    if (m.name.trim() === '') return refuse(ch, 'bad_hello');
    if (m.token !== undefined) {
      const owner = seats.find((s) => s.id !== HOST_ID && s.token === m.token);
      if (owner) {
        // A returning player of the running match needs its game: refuse rather than seat a player who cannot play.
        if (running() && inMatch(owner.id) && m.games[match!.gameId] !== match!.gameVersion) {
          return refuse(ch, 'game_mismatch');
        }
        const old = owner.channel;
        if (old) bySeatChannel.delete(old);
        owner.channel = ch;
        owner.connected = true;
        owner.games = { ...m.games };
        unpend(ch);
        bySeatChannel.set(ch, owner);
        watch(owner, ch);
        old?.close();
        guard(() => send(ch, { t: 'welcome', seat: owner.id, token: owner.token, lobby: lobby() }));
        batch(() => {
          reconcileTimer();
          broadcastLobby();
          if (match) {
            // Every player's snapshot lists this seat's connected/transport, so update all players.
            broadcastUpdate([]);
            persist();
          }
        });
        return;
      }
    }
    if (seats.length >= MAX_SEATS) {
      // An offline seat that is not a member of a running match (resigned members included) never blocks a join:
      // evict the lowest-numbered such seat. Its token stops working.
      const spare = seats.find((s) => s.id !== HOST_ID && !s.connected && !(running() && inMatch(s.id)));
      if (!spare) return refuse(ch, 'room_full');
      removeSeat(spare);
    }
    let n = 1;
    // Ids still named by the match (e.g. an evicted player of a finished match) are not reused.
    while (seats.some((s) => s.id === `p${n}`) || match?.players.some((p) => p.id === `p${n}`)) n++;
    const seat: Seat = {
      id: `p${n}`, name: m.name.trim().slice(0, 32), token: makeToken(), channel: ch, connected: true, games: { ...m.games },
    };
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
        const rejected = applyFrom(seat.id, m.matchId, m.name, m.args, m.turnSeq);
        if (rejected) send(ch, { t: 'rejected', code: rejected.code });
        return;
      }
    }
  }

  function applyFrom(player: PlayerId, matchId: string, name: string, args: unknown, turnSeq: number): Rejection | null {
    if (!match) return { code: 'not_started' };
    // A late move from an earlier match (its turnSeq may well match again) never reaches this one.
    if (matchId !== match.matchId) return { code: 'wrong_match' };
    if (!inMatch(player)) return { code: 'not_seated' };
    let out: ReturnType<typeof applyMove<any>>;
    try {
      out = applyMove(gameFor(match), match, player, { name, args, turnSeq }, cfg.clock.now());
    } catch (err) {
      guard(() => { throw err; });
      return { code: 'invalid_move' };
    }
    if ('rejected' in out) return out.rejected;
    const finished = match.result === null && out.match.result !== null;
    match = out.match;
    batch(() => {
      resetTimer();
      persist();
      broadcastUpdate(out.events);
      if (finished) broadcastLobby();
    });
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
    batch(() => {
      if (!inMatch(seat.id)) {
        removeSeat(seat);
        broadcastLobby();
        persist();
      } else {
        seat.connected = false;
        seat.channel = null;
        reconcileTimer();
        persist();
        broadcastLobby();
        broadcastUpdate([]);
      }
    });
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
  // A fresh room is saved at once, so it can be restored even if nothing else happens before the app is killed.
  if (!restored) persist();

  function on(event: string, cb: (...a: never[]) => void): () => void {
    const set = (event === 'lobby' ? lobbyCbs : event === 'update' ? updateCbs : presenceCbs) as Set<unknown>;
    set.add(cb);
    return () => set.delete(cb);
  }

  return {
    roomCode: cfg.roomCode,
    lobby,
    chooseGame(gameId, options) {
      if (closed) return { ok: false, reason: 'closed' };
      if (running()) return { ok: false, reason: 'match_running' };
      const g = registry.get(gameId);
      if (!g) return { ok: false, reason: 'unknown_game' };
      // A finished match is cleared first (its offline seats go), so values are checked against the remaining seats.
      const cleared = clearFinished();
      const v = validateOptions(g.options, options ?? {}, seatIds());
      if (!v.ok) {
        publishCleared(cleared);
        return { ok: false, reason: 'invalid_options', errors: v.errors };
      }
      current = g;
      optionValues = v.values;
      broadcastLobby();
      persist();
      return { ok: true };
    },
    setOptions(values) {
      if (closed) return { ok: false, errors: ['closed'] };
      if (running()) return { ok: false, errors: ['match_running'] };
      if (!current) return { ok: false, errors: ['no_game'] };
      const cleared = clearFinished();
      const v = validateOptions(current.options, values, seatIds());
      if (!v.ok) {
        publishCleared(cleared);
        return v;
      }
      optionValues = v.values;
      broadcastLobby();
      persist();
      return { ok: true };
    },
    canStart,
    canPlayAgain,
    lacking,
    start() {
      const check = canStart();
      if (!check.ok) return check;
      return startWith(current!, optionValues);
    },
    playAgain() {
      const check = canPlayAgain();
      if (!check.ok) return check;
      return startWith(gameFor(match!), optionValues);
    },
    backToRoom() {
      if (closed) return { ok: false, reason: 'closed' };
      if (!match) return { ok: false, reason: 'no_match' };
      clearMatch();
      persist();
      broadcastLobby();
      return { ok: true };
    },
    move(name, args) {
      if (closed) return { code: 'closed' };
      if (!match) return { code: 'not_started' };
      return applyFrom(HOST_ID, match.matchId, name, args, match.turnSeq);
    },
    presence(data) {
      for (const s of seats) {
        if (s.id !== HOST_ID && s.channel && s.connected) send(s.channel, { t: 'presence', from: HOST_ID, data });
      }
    },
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
      // Tells guests the room is gone for good, so they stop reconnecting.
      for (const ch of bySeatChannel.keys()) {
        try { ch.send({ t: 'bye', reason: 'closed' }); } catch { /* best-effort */ }
      }
      for (const ch of [...pending.keys(), ...bySeatChannel.keys()]) ch.close();
      cfg.transport.close();
      return writeChain;
    },
  };
}
