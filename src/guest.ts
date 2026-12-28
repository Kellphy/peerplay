import { PROTOCOL_VERSION, parseHostMessage } from './protocol.ts';
import type { GameVersions, LobbyInfo, PlayerSnapshot } from './protocol.ts';
import type { Channel, GuestConnector } from './transport.ts';
import type { Clock, GameEvent, KeyValueStore, PlayerId } from './types.ts';

export interface GuestConfig {
  connector: GuestConnector;
  roomCode: string;
  name: string;
  games: GameVersions;
  store: KeyValueStore;
  clock: Clock;
  retryDelaysMs?: number[];
  /** Ping period while connected; defaults to 5000. */
  heartbeatIntervalMs?: number;
  /** The host is considered dead after this much silence; defaults to 15000. */
  heartbeatTimeoutMs?: number;
}

export type GuestConnection = 'connecting' | 'peered' | 'hosted' | 'disconnected';
export type GuestEvent = 'lobby' | 'update' | 'rejected' | 'presence' | 'connection' | 'refused' | 'seat' | 'ended';
/** Why the session ended for good: the host closed the room, or the room no longer exists on the relay. */
export type GuestEnd = 'closed' | 'expired';

export interface GuestSession {
  connect(): Promise<{ ok: true; seat: PlayerId } | { ok: false; reason: string }>;
  move(name: string, args?: unknown): void;
  presence(data: unknown): void;
  lobby(): LobbyInfo | null;
  snapshot(): PlayerSnapshot | null;
  connection(): GuestConnection;
  /** This guest's seat id, set by every welcome (a reconnect may get a new one); null before the first. */
  seat(): PlayerId | null;
  /** Set once the session ended for good (see the 'ended' event); null while it is live or retrying. */
  ended(): GuestEnd | null;
  on(event: GuestEvent, cb: (...args: any[]) => void): () => void;
  close(): void;
}

const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 5000, 10000];
const MAX_RETRY_DELAY_MS = 10000;
const WELCOME_TIMEOUT_MS = 10000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15000;

export function createGuestSession(cfg: GuestConfig): GuestSession {
  const delays = cfg.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const pingMs = cfg.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const deadMs = cfg.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const tokenKey = `peerplay:guest:${cfg.roomCode.toUpperCase()}`;
  const listeners = new Map<GuestEvent, Set<(...args: any[]) => void>>();

  let state: GuestConnection = 'connecting';
  let channel: Channel | null = null;
  let channelOffs: Array<() => void> = [];
  let lobbyInfo: LobbyInfo | null = null;
  let snap: PlayerSnapshot | null = null;
  let seatId: PlayerId | null = null;
  let endedWith: GuestEnd | null = null;
  let welcomed = false;
  let stopped = false;
  let retryIndex = 0;
  let cancelRetry: (() => void) | null = null;
  let cancelWelcomeTimer: (() => void) | null = null;
  let cancelPing: (() => void) | null = null;
  let cancelWatchdog: (() => void) | null = null;
  let pendingConnect: Promise<{ ok: true; seat: PlayerId } | { ok: false; reason: string }> | null = null;
  let settle: ((r: { ok: true; seat: PlayerId } | { ok: false; reason: string }) => void) | null = null;

  function emit(event: GuestEvent, ...args: unknown[]): void {
    for (const cb of [...(listeners.get(event) ?? [])]) {
      try { cb(...args); } catch { /* listener errors must not break the session */ }
    }
  }

  function setState(next: GuestConnection): void {
    if (state === next) return;
    state = next;
    emit('connection', next);
  }

  function resolveConnect(r: { ok: true; seat: PlayerId } | { ok: false; reason: string }): void {
    const s = settle;
    settle = null;
    pendingConnect = null;
    s?.(r);
  }

  function clearWelcomeTimer(): void {
    cancelWelcomeTimer?.();
    cancelWelcomeTimer = null;
  }

  function stopHeartbeat(): void {
    cancelPing?.();
    cancelPing = null;
    cancelWatchdog?.();
    cancelWatchdog = null;
  }

  function armWatchdog(ch: Channel): void {
    cancelWatchdog?.();
    cancelWatchdog = cfg.clock.setTimer(deadMs, () => {
      cancelWatchdog = null;
      if (ch !== channel || stopped) return;
      detach();
      ch.close();
      onDropped();
    });
  }

  function startHeartbeat(ch: Channel): void {
    stopHeartbeat();
    armWatchdog(ch);
    const loop = (): void => {
      cancelPing = cfg.clock.setTimer(pingMs, () => {
        cancelPing = null;
        if (ch !== channel || stopped) return;
        try { ch.send({ t: 'ping' }); } catch { /* a dead channel is caught by the watchdog */ }
        loop();
      });
    };
    loop();
  }

  function detach(): void {
    stopHeartbeat();
    clearWelcomeTimer();
    for (const off of channelOffs) off();
    channelOffs = [];
    channel = null;
  }

  function scheduleRetry(): void {
    if (stopped) return;
    const ms = delays[Math.min(retryIndex, delays.length - 1)] ?? MAX_RETRY_DELAY_MS;
    retryIndex++;
    cancelRetry = cfg.clock.setTimer(ms, () => {
      cancelRetry = null;
      void attempt();
    });
  }

  function onDropped(): void {
    detach();
    if (stopped) return;
    if (!welcomed) {
      setState('disconnected');
      return resolveConnect({ ok: false, reason: 'closed' });
    }
    setState('disconnected');
    scheduleRetry();
  }

  /** Terminal: no more retries; the app should leave the room. */
  function end(reason: GuestEnd): void {
    if (stopped) return;
    stopped = true;
    endedWith = reason;
    unlisten();
    cancelRetry?.();
    cancelRetry = null;
    const ch = channel;
    detach();
    ch?.close();
    setState('disconnected');
    emit('ended', reason);
    resolveConnect({ ok: false, reason });
  }

  /** Drops the snapshot when the room no longer shows this guest playing that match. */
  function applyLobby(l: LobbyInfo): void {
    lobbyInfo = l;
    if (snap && (l.status === 'none' || l.matchId !== snap.matchId || seatId === null || !l.matchPlayers.includes(seatId))) {
      snap = null;
    }
  }

  function handle(ch: Channel, raw: unknown): void {
    if (ch !== channel || stopped) return;
    if (welcomed && cancelWatchdog) armWatchdog(ch);
    const m = parseHostMessage(raw);
    if (!m) return;
    switch (m.t) {
      case 'welcome': {
        clearWelcomeTimer();
        welcomed = true;
        retryIndex = 0;
        const seatChanged = seatId !== m.seat;
        seatId = m.seat;
        applyLobby(m.lobby);
        // best-effort: a failed write only costs the seat reclaim after an app restart
        void cfg.store.set(tokenKey, m.token).catch(() => {});
        startHeartbeat(ch);
        if (seatChanged) {
          emit('seat', m.seat);
          // A seat listener may have closed the session or replaced the channel.
          if (stopped || ch !== channel) return;
        }
        setState(ch.kind === 'relay' ? 'hosted' : 'peered');
        emit('lobby', m.lobby);
        resolveConnect({ ok: true, seat: m.seat });
        return;
      }
      case 'refused':
        stopped = true;
        unlisten();
        detach();
        ch.close();
        setState('disconnected');
        emit('refused', m.reason);
        resolveConnect({ ok: false, reason: m.reason });
        return;
      case 'lobby':
        applyLobby(m.lobby);
        emit('lobby', m.lobby);
        return;
      case 'update':
        snap = m.snapshot;
        emit('update', m.snapshot, m.events as GameEvent[]);
        return;
      case 'rejected':
        emit('rejected', m.code);
        return;
      case 'presence':
        emit('presence', m.from, m.data);
        return;
      case 'pong':
        return;
      case 'bye':
        if (m.reason === 'closed') return end('closed');
        detach();
        ch.close();
        onDropped();
        return;
    }
  }

  async function attempt(): Promise<void> {
    if (stopped) return;
    let ch: Channel;
    let token: string | null = null;
    try {
      token = await cfg.store.get(tokenKey);
    } catch { /* no stored token: join as a new player */ }
    try {
      if (stopped) return;
      ch = await cfg.connector.connect(cfg.roomCode);
    } catch (err) {
      if (stopped) return;
      if (!welcomed) {
        setState('disconnected');
        return resolveConnect({ ok: false, reason: err instanceof Error ? err.message : String(err) });
      }
      // The relay says the room does not exist (it expired or was closed): retrying cannot help.
      if (err instanceof Error && err.message === 'no_room') return end('expired');
      return scheduleRetry();
    }
    if (stopped) return ch.close();
    channel = ch;
    channelOffs = [ch.onMessage((raw) => handle(ch, raw)), ch.onClose(() => {
      if (ch === channel) onDropped();
    })];
    cancelWelcomeTimer = cfg.clock.setTimer(WELCOME_TIMEOUT_MS, () => {
      cancelWelcomeTimer = null;
      if (ch !== channel || stopped) return;
      detach();
      ch.close();
      if (!welcomed) {
        setState('disconnected');
        return resolveConnect({ ok: false, reason: 'timeout' });
      }
      scheduleRetry();
    });
    ch.send(token === null
      ? { t: 'hello', protocol: PROTOCOL_VERSION, games: { ...cfg.games }, name: cfg.name }
      : { t: 'hello', protocol: PROTOCOL_VERSION, games: { ...cfg.games }, name: cfg.name, token });
  }

  const isUp = () => !stopped && (state === 'peered' || state === 'hosted') && channel !== null;

  // Tells the host we are leaving, so it need not wait for the heartbeat timeout.
  function sayBye(): void {
    if (!isUp()) return;
    try { channel!.send({ t: 'bye' }); } catch { /* best-effort */ }
  }

  const win = (globalThis as { window?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> }).window;
  const canListen = typeof win?.addEventListener === 'function';
  if (canListen) win!.addEventListener('pagehide', sayBye);
  function unlisten(): void {
    if (canListen) win!.removeEventListener('pagehide', sayBye);
  }

  return {
    connect() {
      if (stopped) return Promise.resolve({ ok: false, reason: 'closed' });
      if (pendingConnect) return pendingConnect;
      pendingConnect = new Promise((resolve) => {
        settle = resolve;
        void attempt();
      });
      return pendingConnect;
    },
    move(name, args) {
      if (!isUp() || !snap) return;
      const { matchId, turnSeq } = snap;
      channel!.send(args === undefined
        ? { t: 'move', matchId, name, turnSeq }
        : { t: 'move', matchId, name, args, turnSeq });
    },
    presence(data) {
      if (isUp()) channel!.send({ t: 'presence', data });
    },
    lobby: () => lobbyInfo,
    snapshot: () => snap,
    connection: () => state,
    seat: () => seatId,
    ended: () => endedWith,
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, set = new Set());
      set.add(cb);
      return () => set.delete(cb);
    },
    close() {
      if (stopped) return;
      sayBye();
      unlisten();
      stopped = true;
      cancelRetry?.();
      cancelRetry = null;
      const ch = channel;
      detach();
      ch?.close();
      setState('disconnected');
      resolveConnect({ ok: false, reason: 'closed' });
    },
  };
}
