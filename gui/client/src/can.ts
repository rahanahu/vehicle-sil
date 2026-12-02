/**
 * Live CAN trace client (`client.can` / `front.can`).
 *
 * Opt-in over WebSocket (`watch_can` / `unwatch_can`), maintains a bounded client-side ring buffer
 * (`MAX_CLIENT_CAN_FRAMES = 10_000`), automatically re-subscribes across reconnects and run switches,
 * and exposes a framework-independent `state()` / `subscribe()` snapshot.
 */

import { J1939Decoded, decodeJ1939Id, formatCanDataHex, formatCanIdHex } from './can-j1939';
import { CanLatestAccumulator, CanLatestEntry, MAX_CAN_LATEST_KEYS } from './can-latest';
import type { ConnectionState } from './connection';
import {
  CanDropCounts,
  CanFramesMessage,
  CanNetworkDrops,
  CanServerLimits,
  CanState,
  CanStatusMessage,
  CanSummary,
  WatchCanMessage,
  readServerMessage,
} from './protocol';
import { ErrorSink, Readable, Writable, rethrowLater } from './values';

export type { CanDropCounts, CanNetworkDrops, CanState, CanSummary };

/** Maximum number of CAN frames retained in the client-side ring buffer per run. */
export const MAX_CLIENT_CAN_FRAMES = 10_000;

/** Default WebSocket batching period requested by `watch()` when omitted (ms). */
export const CAN_WATCH_PERIOD_MS = 100;

const DEFAULT_CAN_PERIOD_MIN = 50;
const DEFAULT_CAN_PERIOD_MAX = 5000;

/** Decoded live CAN frame held in `CanSnapshot.frames`. */
export interface CanFrame {
  /** Monotonic 1-based server frame sequence number within the current run. */
  seq: number;
  /** Virtual timestamp in milliseconds, or `null` when the frame has no virtual timestamp. */
  atMs: number | null;
  /**
   * Sequential virtual-time delta in milliseconds (`atMs - prevAtMs`) relative to the previous timed
   * frame received in this client buffer; `null` for the first timed frame (or after `clear()`) and
   * for untimed frames (`atMs === null`).
   */
  deltaMs: number | null;
  /** Network name resolved from the batch network table. */
  network: string;
  /** Raw CAN arbitration identifier (11-bit standard or 29-bit extended). */
  id: number;
  /** Uppercase hex CAN identifier (`0x123` for standard, `0x0CF00400` for extended). */
  idHex: string;
  /** True for 29-bit extended frames (`flags & 1`). */
  extended: boolean;
  /** True for remote transmission requests (`flags & 2`). */
  rtr: boolean;
  /** True for CAN FD frames (`flags & 4`). */
  fd: boolean;
  /** Payload length in bytes (`0..64`). */
  dlc: number;
  /** Compact hex payload string as sent on the wire (e.g. `"010203"`). */
  dataHex: string;
  /** Uppercase space-separated byte pairs for display (e.g. `"01 02 03"`). */
  dataSpaced: string;
  /** Stateless 29-bit SAE J1939 decode for extended frames; `null` for 11-bit standard frames. */
  j1939: J1939Decoded | null;
}

/** Options passed to `ClientCan.watch()`. */
export interface CanWatchOptions {
  /** Requested server batching interval in milliseconds (clamped to server `limits.can.ws_period_ms_min..max`). */
  periodMs?: number;
  /** Optional starting sequence cursor (`>= 0`); defaults to the client's current `latestSeq`. */
  afterSeq?: number;
}

/** High-level UI visibility state derived from connection state and server `CanSummary`. */
export type CanVisibilityState = 'unattached' | 'not-recording' | 'waiting' | 'recording' | 'ended';

/** Immutable snapshot published by `ClientCan.state()` and `ClientCan.subscribe()`. */
export interface CanSnapshot {
  /** Active or last session's run ID (`null` when no session exists). */
  runId: string | null;
  /** Derived capture visibility state for screens. */
  visibility: CanVisibilityState;
  /** Latest server CAN trace summary for the run (`null` when no session exists). */
  summary: CanSummary | null;
  /** Bounded ring of received CAN frames (newest last, at most `MAX_CLIENT_CAN_FRAMES`). */
  frames: readonly CanFrame[];
  /** Incremental per-`(network, extended, id)` latest entries decoupled from ring eviction. */
  latest: readonly CanLatestEntry[];
  /** Unseen keys skipped once `MAX_CAN_LATEST_KEYS` distinct entries are tracked in this run. */
  latestOverflow: number;
  /** Highest finite virtual timestamp (`atMs`) observed in the current run, decoupled from ring eviction. */
  maxAtMs: number | null;
  /** Cumulative frames skipped for this slow WS client across `can_frames` batches in the current run. */
  clientDropped: number;
  /** Number of oldest frames evicted from the client-side ring buffer in the current run. */
  clientEvicted: number;
  /** Whether at least one caller currently holds an active `watch()` handle. */
  watching: boolean;
  /** Highest `frame_seq` observed from the server in the current run (`0` before any frames). */
  latestSeq: number;
}

/** Public live CAN trace interface (`client.can` / `front.can`). */
export interface ClientCan {
  /** Returns the current immutable CAN trace snapshot. */
  state(): CanSnapshot;
  /** Subscribes to snapshot changes (does not fire immediately). Returns an unsubscribe function. */
  subscribe(listener: (snapshot: CanSnapshot) => void): () => void;
  /**
   * Opts in to live CAN frame streaming over WebSocket. Multiple callers are ref-counted; the shortest
   * active `periodMs` wins. Automatically re-watches on reconnect and on run switches. Returns a
   * stop function that sends `unwatch_can` when the last watcher stops.
   */
  watch(options?: CanWatchOptions): () => void;
  /**
   * Clears the client-side frame buffer and resets `deltaMs` continuity without unwatching or
   * rewinding `latestSeq` (already-received frames are not re-fetched).
   */
  clear(): void;
}

/** Transport link used by `CanFeed` (mirrors `VariablesLink`). */
export interface CanLink {
  send(message: WatchCanMessage): boolean;
  onBatch(listener: (batch: readonly unknown[], current: () => boolean) => void): () => void;
}

interface WatcherEntry {
  id: number;
  periodMs: number | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function runIdOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function deriveVisibility(
  connected: boolean,
  runId: string | null,
  summary: CanSummary | null,
): CanVisibilityState {
  if (!connected || runId === null || summary === null) return 'unattached';
  switch (summary.state) {
    case 'off':
      return 'not-recording';
    case 'waiting':
      return 'waiting';
    case 'recording':
      return 'recording';
    case 'ended':
      return 'ended';
    default:
      return 'not-recording';
  }
}

function cloneSummary(summary: CanSummary): CanSummary {
  const byNetwork: Record<string, CanNetworkDrops> = {};
  for (const [net, counts] of Object.entries(summary.dropped.by_network)) {
    byNetwork[net] = { ...counts };
  }
  return {
    ...summary,
    networks: [...summary.networks],
    dropped: {
      ...summary.dropped,
      by_network: byNetwork,
    },
  };
}

/**
 * Internal implementation of `ClientCan`, wired into `SessionFeed` and `Connection` in `client.ts`.
 */
export class CanFeed implements ClientCan {
  private instanceId: string | null = null;
  private runId: string | null = null;
  private summary: CanSummary | null = null;
  private frames: CanFrame[] = [];
  private readonly latestAccumulator = new CanLatestAccumulator(MAX_CAN_LATEST_KEYS);
  private maxAtMs: number | null = null;
  private latestSeq = 0;
  private clientDropped = 0;
  private clientEvicted = 0;
  private lastTimedAtMs: number | null = null;
  private connected: boolean;
  private helloReceived: boolean;
  private pendingAfterSeq: number | undefined;
  private nextWatcherId = 0;
  private readonly watchers = new Map<number, WatcherEntry>();
  private sentPeriodMs: number | null = null;
  private readonly snapshotValue: Writable<CanSnapshot>;
  private readonly stopConnectionSub?: () => void;

  constructor(
    private readonly link: CanLink,
    onError: ErrorSink = rethrowLater,
    private readonly limits: () => Partial<CanServerLimits> = () => ({}),
    connectionState?: Readable<ConnectionState>,
    private readonly maxFrames: number = MAX_CLIENT_CAN_FRAMES,
  ) {
    this.connected = connectionState ? connectionState.get() === 'open' : true;
    this.helloReceived = connectionState === undefined;
    this.snapshotValue = new Writable<CanSnapshot>(this.buildSnapshot(), Object.is, onError);
    link.onBatch((batch, current) => this.receive(batch, current));
    if (connectionState) {
      this.stopConnectionSub = connectionState.subscribe((state) => {
        const nextConnected = state === 'open';
        if (!nextConnected) {
          this.helloReceived = false;
          this.sentPeriodMs = null;
        }
        if (nextConnected === this.connected) return;
        this.connected = nextConnected;
        this.publish();
      });
    }
  }

  state(): CanSnapshot {
    return this.snapshotValue.get();
  }

  subscribe(listener: (snapshot: CanSnapshot) => void): () => void {
    return this.snapshotValue.subscribe(listener);
  }

  watch(options?: CanWatchOptions): () => void {
    const id = ++this.nextWatcherId;
    const entry: WatcherEntry = { id, periodMs: options?.periodMs };
    const wasWatching = this.watchers.size > 0;
    this.watchers.set(id, entry);

    const periodMs = this.effectivePeriodMs();
    const explicitAfterSeq =
      options?.afterSeq !== undefined &&
      Number.isSafeInteger(options.afterSeq) &&
      options.afterSeq >= 0
        ? options.afterSeq
        : undefined;

    if (!this.helloReceived) {
      if (explicitAfterSeq !== undefined) {
        this.pendingAfterSeq = explicitAfterSeq;
      }
    } else if (!wasWatching || explicitAfterSeq !== undefined || periodMs !== this.sentPeriodMs) {
      const afterSeq = explicitAfterSeq !== undefined ? explicitAfterSeq : this.latestSeq;
      this.sendWatch(afterSeq);
    }
    if (!wasWatching) {
      this.publish();
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.watchers.delete(id);
      if (this.watchers.size === 0) {
        this.sentPeriodMs = null;
        this.pendingAfterSeq = undefined;
        if (this.helloReceived) {
          this.link.send({ type: 'unwatch_can' });
        }
        this.publish();
        return;
      }
      if (this.helloReceived) {
        const nextPeriod = this.effectivePeriodMs();
        if (nextPeriod !== this.sentPeriodMs) {
          this.sendWatch(this.latestSeq);
        }
      }
    };
  }

  clear(): void {
    if (
      this.frames.length === 0 &&
      this.lastTimedAtMs === null &&
      this.clientEvicted === 0 &&
      this.latestAccumulator.entries().length === 0 &&
      this.latestAccumulator.overflowCount() === 0 &&
      this.maxAtMs === null
    ) {
      return;
    }
    this.frames = [];
    this.lastTimedAtMs = null;
    this.clientEvicted = 0;
    this.latestAccumulator.reset();
    this.maxAtMs = null;
    this.publish();
  }

  // --- Connection & Run Lifecycle Hooks --------------------------------------------------------

  /**
   * Handles server `hello`: resets run state if `instance` or `runId` changed, and sends `watch_can`
   * with `after_seq: 0` on change or `this.latestSeq` only when reconnecting to the same instance + run.
   */
  onHello(instance: string, runId: string | null): boolean {
    const instanceChanged = this.instanceId !== null && this.instanceId !== instance;
    this.instanceId = instance;
    const switchedRun = instanceChanged || runId !== this.runId;
    this.helloReceived = true;
    if (switchedRun) {
      this.resetRunState(runId);
    }
    const pendingAfterSeq = this.pendingAfterSeq;
    this.pendingAfterSeq = undefined;
    if (this.watchers.size > 0) {
      const afterSeq = switchedRun
        ? 0
        : pendingAfterSeq !== undefined
          ? pendingAfterSeq
          : this.latestSeq;
      this.sendWatch(afterSeq);
    }
    return switchedRun;
  }

  dispose(): void {
    this.stopConnectionSub?.();
  }

  beforeRunSwitch(
    beforeBatch: readonly unknown[],
    _skippedBatch: readonly unknown[],
    current: () => boolean = () => true,
  ): void {
    const preSwitch: unknown[] = [];
    for (const message of beforeBatch) {
      if (isObject(message) && message['type'] !== 'resync') {
        preSwitch.push(message);
      }
    }
    if (preSwitch.length > 0) {
      this.receive(preSwitch, current);
    }
  }

  stageRunSwitch(
    instance: string | null,
    sessionId: string | null,
    instanceChanged: boolean,
  ): () => void {
    if (instance !== null) this.instanceId = instance;
    const changed = instanceChanged || sessionId !== this.runId;
    if (!changed) return () => undefined;
    this.resetRunState(sessionId);
    return this.snapshotValue.setDeferred(this.buildSnapshot());
  }

  // --- Incoming Message Handling ---------------------------------------------------------------

  private receive(batch: readonly unknown[], current: () => boolean = () => true): void {
    let dirty = false;
    for (const raw of batch) {
      if (!current()) return;
      if (!isObject(raw)) continue;
      const type = raw['type'];
      if (
        type !== 'hello' &&
        type !== 'session' &&
        type !== 'resync' &&
        type !== 'can_status' &&
        type !== 'can_frames'
      ) {
        continue;
      }
      let message;
      try {
        message = readServerMessage(raw);
      } catch {
        continue;
      }
      if (!message) continue;
      switch (message.type) {
        case 'resync': {
          this.helloReceived = false;
          this.sentPeriodMs = null;
          break;
        }
        case 'hello': {
          const nextRunId = message.session?.id ?? null;
          if (this.onHello(message.instance, nextRunId)) {
            dirty = true;
          }
          if (message.session?.can) {
            this.summary = cloneSummary(message.session.can);
            dirty = true;
          } else if (nextRunId === null && this.summary !== null) {
            this.summary = null;
            dirty = true;
          }
          break;
        }
        case 'session': {
          const nextRunId = message.session.id;
          if (nextRunId !== this.runId) {
            this.resetRunState(nextRunId);
            dirty = true;
          }
          if (message.session.can) {
            this.summary = cloneSummary(message.session.can);
            dirty = true;
          }
          break;
        }
        case 'can_status': {
          if (this.applyCanStatus(message)) dirty = true;
          break;
        }
        case 'can_frames': {
          if (this.applyCanFrames(message)) dirty = true;
          break;
        }
      }
    }
    if (dirty && current()) {
      this.publish();
    }
  }

  private applyCanStatus(message: CanStatusMessage): boolean {
    if (this.runId !== null && message.run_id !== this.runId) return false;
    if (this.runId === null) this.runId = message.run_id;
    this.summary = cloneSummary(message.can);
    return true;
  }

  private applyCanFrames(message: CanFramesMessage): boolean {
    const msgRunId = runIdOf(message.run_id);
    if (msgRunId === null) return false;
    if (this.runId !== null && msgRunId !== this.runId) return false;
    if (this.runId === null) this.runId = msgRunId;

    let changed = false;
    if (message.client_dropped > 0) {
      this.clientDropped += message.client_dropped;
      changed = true;
    }

    const added: CanFrame[] = [];
    for (const tuple of message.frames) {
      const [seq, atMs, netIdx, id, flags, dlc, dataHex] = tuple;
      if (seq <= this.latestSeq) continue;
      this.latestSeq = seq;
      const extended = (flags & 1) !== 0;
      const rtr = (flags & 2) !== 0;
      const fd = (flags & 4) !== 0;
      const finiteAtMs = atMs !== null && Number.isFinite(atMs) ? atMs : null;
      const deltaMs =
        finiteAtMs !== null && this.lastTimedAtMs !== null ? finiteAtMs - this.lastTimedAtMs : null;
      if (finiteAtMs !== null) {
        this.lastTimedAtMs = finiteAtMs;
        if (this.maxAtMs === null || finiteAtMs > this.maxAtMs) {
          this.maxAtMs = finiteAtMs;
        }
      }
      const frame: CanFrame = {
        seq,
        atMs,
        deltaMs,
        network: message.networks[netIdx] ?? '',
        id,
        idHex: formatCanIdHex(id, extended),
        extended,
        rtr,
        fd,
        dlc,
        dataHex,
        dataSpaced: formatCanDataHex(dataHex),
        j1939: extended ? decodeJ1939Id(id) : null,
      };
      this.latestAccumulator.push(frame);
      added.push(frame);
    }

    if (message.frames.length === 0 && !message.has_more && message.latest_seq > this.latestSeq) {
      this.latestSeq = message.latest_seq;
      changed = true;
    }

    if (added.length > 0) {
      const combined = this.frames.length === 0 ? added : this.frames.concat(added);
      if (combined.length > this.maxFrames) {
        const overflow = combined.length - this.maxFrames;
        this.frames = combined.slice(overflow);
        this.clientEvicted += overflow;
      } else {
        this.frames = combined;
      }
      changed = true;
    }

    if (this.summary !== null) {
      const nextSummary = cloneSummary(this.summary);
      nextSummary.networks = [...message.networks];
      nextSummary.latest_seq = Math.max(nextSummary.latest_seq, message.latest_seq);
      nextSummary.total_frames = Math.max(nextSummary.total_frames, nextSummary.latest_seq);
      nextSummary.dropped = {
        ...message.dropped,
        by_network: Object.fromEntries(
          Object.entries(message.dropped.by_network).map(([k, v]) => [k, { ...v }]),
        ),
      };
      this.summary = nextSummary;
      changed = true;
    }

    return changed;
  }

  private resetRunState(nextRunId: string | null): void {
    if (this.runId !== null) {
      this.pendingAfterSeq = undefined;
    }
    this.runId = nextRunId;
    this.summary = null;
    this.frames = [];
    this.latestAccumulator.reset();
    this.maxAtMs = null;
    this.latestSeq = 0;
    this.clientDropped = 0;
    this.clientEvicted = 0;
    this.lastTimedAtMs = null;
  }

  private effectivePeriodMs(): number {
    const lim = this.limits();
    const minMs = lim.ws_period_ms_min ?? DEFAULT_CAN_PERIOD_MIN;
    const defaultMs = lim.ws_period_ms_default ?? CAN_WATCH_PERIOD_MS;
    const maxMs = lim.ws_period_ms_max ?? DEFAULT_CAN_PERIOD_MAX;
    let chosen: number | null = null;
    for (const watcher of this.watchers.values()) {
      const requested =
        watcher.periodMs !== undefined && Number.isFinite(watcher.periodMs)
          ? Math.round(watcher.periodMs)
          : defaultMs;
      const clamped = Math.min(maxMs, Math.max(minMs, requested));
      if (chosen === null || clamped < chosen) {
        chosen = clamped;
      }
    }
    return chosen ?? Math.min(maxMs, Math.max(minMs, defaultMs));
  }

  private sendWatch(afterSeq: number): void {
    const periodMs = this.effectivePeriodMs();
    this.sentPeriodMs = periodMs;
    const message: WatchCanMessage = {
      type: 'watch_can',
      ...(this.runId !== null ? { run_id: this.runId } : {}),
      after_seq: afterSeq,
      period_ms: periodMs,
    };
    this.link.send(message);
  }

  private buildSnapshot(): CanSnapshot {
    return {
      runId: this.runId,
      visibility: deriveVisibility(this.connected, this.runId, this.summary),
      summary: this.summary,
      frames: this.frames,
      latest: this.latestAccumulator.entries(),
      latestOverflow: this.latestAccumulator.overflowCount(),
      maxAtMs: this.maxAtMs,
      clientDropped: this.clientDropped,
      clientEvicted: this.clientEvicted,
      watching: this.watchers.size > 0,
      latestSeq: this.latestSeq,
    };
  }

  private publish(): void {
    this.snapshotValue.set(this.buildSnapshot());
  }
}
