/**
 * Live CAN trace client (`client.can` / `front.can`).
 *
 * Opt-in over WebSocket (`watch_can` / `unwatch_can`), maintains a bounded client-side sliding
 * window (`MAX_WINDOW_ROWS = 4_000`) of compact raw frame records with lazy formatting,
 * automatically re-subscribes across reconnects and run switches, and exposes a
 * framework-independent `state()` / `subscribe()` snapshot.
 */

import {
  J1939Decoded,
  decodeJ1939Cached,
  formatCanDataHex,
  formatCanIdHexCached,
} from './can-j1939';
import { CanLatestAccumulator, CanLatestEntry, MAX_CAN_LATEST_KEYS } from './can-latest';
import type { ConnectionState } from './connection';
import {
  CanDropCounts,
  CanFramesMessage,
  CanMonitorMeta,
  CanMonitorState,
  CanMonitorSummary,
  CanNetworkDrops,
  CanServerLimits,
  CanState,
  CanStatusMessage,
  CanSummary,
  WatchCanMessage,
  readServerMessage,
} from './protocol';
import { ErrorSink, Readable, Writable, rethrowLater } from './values';

export type {
  CanDropCounts,
  CanMonitorMeta,
  CanMonitorState,
  CanMonitorSummary,
  CanNetworkDrops,
  CanState,
  CanSummary,
};

/** Default maximum number of CAN frames retained in the client-side sliding window per run. */
export const MAX_WINDOW_ROWS = 4_000;

/**
 * Backward-compatible alias for `MAX_WINDOW_ROWS` (maximum number of CAN frames retained in the
 * client-side sliding window per run).
 */
export const MAX_CLIENT_CAN_FRAMES = MAX_WINDOW_ROWS;

/** Default WebSocket batching period requested by `watch()` when omitted (ms). */
export const CAN_WATCH_PERIOD_MS = 100;

/** Bitmask flag for 29-bit extended CAN frames (`flags & 1`). */
export const CAN_FLAG_EXTENDED = 1;
/** Bitmask flag for remote transmission request frames (`flags & 2`). */
export const CAN_FLAG_RTR = 2;
/** Bitmask flag for CAN FD frames (`flags & 4`). */
export const CAN_FLAG_FD = 4;

const DEFAULT_CAN_PERIOD_MIN = 50;
const DEFAULT_CAN_PERIOD_MAX = 5000;
const RING_CHUNK_MAX = 256;
const EMPTY_FRAMES: readonly CanFrame[] = Object.freeze([]);
const EMPTY_FRAMES_GETTER: () => readonly CanFrame[] = () => EMPTY_FRAMES;

/** Compact raw CAN frame record stored in the sliding window without eager string/J1939 allocation. */
export interface CanRawFrame {
  /** Monotonic 1-based server frame sequence number within the current run. */
  readonly seq: number;
  /** Virtual timestamp in milliseconds, or `null` when the frame has no virtual timestamp. */
  readonly atMs: number | null;
  /**
   * Sequential virtual-time delta in milliseconds (`atMs - prevAtMs`) relative to the previous timed
   * frame received in this client buffer; `null` for the first timed frame (or after `clear()`) and
   * for untimed frames (`atMs === null`).
   */
  readonly deltaMs: number | null;
  /** Index into the run's interned network table. */
  readonly netIdx: number;
  /** Raw CAN arbitration identifier (11-bit standard or 29-bit extended). */
  readonly id: number;
  /** Raw bitmask flags (`1 = extended`, `2 = rtr`, `4 = fd`). */
  readonly flags: number;
  /** CAN / CAN FD 4-bit Data Length Code (`0..15`). */
  readonly dlc: number;
  /** Compact hex payload string as sent on the wire (e.g. `"010203"`). */
  readonly dataHex: string;
}

/** Live or replayed CAN frame held in `CanSnapshot.frames` (computed display fields are lazy). */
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
  /** CAN / CAN FD 4-bit Data Length Code (`0..15`). */
  dlc: number;
  /** Compact hex payload string as sent on the wire (e.g. `"010203"`). */
  dataHex: string;
  /** Uppercase space-separated byte pairs for display (e.g. `"01 02 03"`). */
  dataSpaced: string;
  /** Stateless 29-bit SAE J1939 decode for extended frames; `null` for 11-bit standard frames. */
  j1939: J1939Decoded | null;
}

/** Returns true if a compact raw CAN frame has the extended (29-bit) flag set. */
export function isCanFrameExtended(frame: Pick<CanRawFrame, 'flags'>): boolean {
  return (frame.flags & CAN_FLAG_EXTENDED) !== 0;
}

/** Returns true if a compact raw CAN frame has the RTR flag set. */
export function isCanFrameRtr(frame: Pick<CanRawFrame, 'flags'>): boolean {
  return (frame.flags & CAN_FLAG_RTR) !== 0;
}

/** Returns true if a compact raw CAN frame has the CAN FD flag set. */
export function isCanFrameFd(frame: Pick<CanRawFrame, 'flags'>): boolean {
  return (frame.flags & CAN_FLAG_FD) !== 0;
}

/** Lazily formats a compact raw CAN frame's identifier using the memoized hex cache. */
export function formatCanRawFrameId(frame: Pick<CanRawFrame, 'id' | 'flags'>): string {
  return formatCanIdHexCached(frame.id, (frame.flags & CAN_FLAG_EXTENDED) !== 0);
}

/** Lazily formats a compact raw CAN frame's hex payload as uppercase space-separated bytes. */
export function formatCanRawFrameData(frame: Pick<CanRawFrame, 'dataHex'>): string {
  return formatCanDataHex(frame.dataHex);
}

/** Lazily decodes a compact raw CAN frame's J1939 fields using the bounded LRU cache (`null` for 11-bit). */
export function decodeCanRawFrameJ1939(
  frame: Pick<CanRawFrame, 'id' | 'flags'>,
): J1939Decoded | null {
  return (frame.flags & CAN_FLAG_EXTENDED) !== 0 ? decodeJ1939Cached(frame.id) : null;
}

/**
 * Compact `CanFrame` view storing only raw wire fields (`seq`, `atMs`, `deltaMs`, `netIdx`, `id`,
 * `flags`, `dlc`, `dataHex`) and computing `idHex`, `dataSpaced`, and `j1939` lazily on access.
 */
class LazyCanFrame implements CanFrame, CanRawFrame {
  constructor(
    readonly seq: number,
    readonly atMs: number | null,
    readonly deltaMs: number | null,
    readonly netIdx: number,
    readonly id: number,
    readonly flags: number,
    readonly dlc: number,
    readonly dataHex: string,
    private readonly networks: readonly string[],
  ) {}

  get network(): string {
    return this.networks[this.netIdx] ?? '';
  }

  get extended(): boolean {
    return (this.flags & CAN_FLAG_EXTENDED) !== 0;
  }

  get rtr(): boolean {
    return (this.flags & CAN_FLAG_RTR) !== 0;
  }

  get fd(): boolean {
    return (this.flags & CAN_FLAG_FD) !== 0;
  }

  get idHex(): string {
    return formatCanIdHexCached(this.id, (this.flags & CAN_FLAG_EXTENDED) !== 0);
  }

  get dataSpaced(): string {
    return formatCanDataHex(this.dataHex);
  }

  get j1939(): J1939Decoded | null {
    return (this.flags & CAN_FLAG_EXTENDED) !== 0 ? decodeJ1939Cached(this.id) : null;
  }
}

/** Wraps a compact raw CAN record + network table as a lazy `CanFrame`. */
export function createLazyCanFrame(raw: CanRawFrame, networks: readonly string[]): CanFrame {
  return new LazyCanFrame(
    raw.seq,
    raw.atMs,
    raw.deltaMs,
    raw.netIdx,
    raw.id,
    raw.flags,
    raw.dlc,
    raw.dataHex,
    networks,
  );
}

/**
 * Append-only chunked sliding window ring buffer.
 *
 * Each chunk is append-only up to `chunkSize` (default 256) and existing elements are never
 * overwritten, so taking a snapshot copies only the tiny chunk-pointer list (~17 elements for
 * 4,000 rows) in O(N / chunkSize) and materializes a flat `readonly CanFrame[]` at most once
 * if and when a consumer reads `snapshot.frames`.
 */
class CanFrameRing {
  private chunks: CanFrame[][] = [];
  private headOffset = 0;
  private count = 0;
  private readonly chunkSize: number;

  constructor(private readonly capacity: number) {
    this.chunkSize = Math.min(RING_CHUNK_MAX, Math.max(16, capacity));
  }

  get length(): number {
    return this.count;
  }

  push(frame: CanFrame): number {
    if (this.capacity <= 0) return 1;
    let tail = this.chunks.length > 0 ? this.chunks[this.chunks.length - 1] : undefined;
    if (!tail || tail.length >= this.chunkSize) {
      tail = [frame];
      this.chunks.push(tail);
    } else {
      tail.push(frame);
    }
    this.count += 1;
    if (this.count > this.capacity) {
      this.headOffset += 1;
      this.count -= 1;
      if (this.headOffset >= this.chunks[0].length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return 1;
    }
    return 0;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.count = 0;
  }

  snapshot(): () => readonly CanFrame[] {
    if (this.count === 0) return EMPTY_FRAMES_GETTER;
    let capturedChunks: (readonly CanFrame[])[] | null = this.chunks.slice();
    const headOffset = this.headOffset;
    const total = this.count;
    let materialized: readonly CanFrame[] | null = null;
    return () => {
      if (materialized !== null) return materialized;
      const chunks = capturedChunks!;
      const out = new Array<CanFrame>(total);
      let dst = 0;
      let remaining = total;
      for (let ci = 0; ci < chunks.length && remaining > 0; ci++) {
        const chunk = chunks[ci];
        const start = ci === 0 ? headOffset : 0;
        const take = Math.min(chunk.length - start, remaining);
        for (let i = 0; i < take; i++) {
          out[dst++] = chunk[start + i];
        }
        remaining -= take;
      }
      capturedChunks = null;
      materialized = out;
      return materialized;
    };
  }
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
  /** External standalone CAN monitor metadata when attached to an external SIL Kit registry (`null` for Run sessions). */
  monitor: CanMonitorMeta | null;
  /**
   * True when the server reports that this run is backed by C++ `CanRingLog` / `.canlog`
   * (authoritative from WS `session.can.ring_log_backed` / `can_status`). When `true`,
   * `summary.dropped.buffer` represents bounded WS-tail eviction (`serverTailEvicted`),
   * not lost run history.
   */
  ringLogBacked: boolean;
  /**
   * Frames evicted from the server's bounded WS live-tail ring buffer while `ringLogBacked` is
   * `true` (history remains queryable via `CanRingLog`/`.canlog`). Always `0` when
   * `ringLogBacked` is `false` (where buffer drops are included in `droppedTotal`).
   */
  serverTailEvicted: number;
  /**
   * Effective lost/unrecorded frame count for this client: launcher queue/stream/untimed drops,
   * canonical sequence gaps, and `clientDropped`, plus `summary.dropped.buffer` only when
   * `ringLogBacked` is `false`.
   */
  droppedTotal: number;
  /** Bounded sliding window of received CAN frames (newest last, at most `MAX_WINDOW_ROWS`). */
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

function computeDroppedTotal(
  dropped: CanDropCounts | undefined,
  ringLogBacked: boolean,
  clientDropped: number,
): number {
  if (!dropped) return clientDropped;
  if (ringLogBacked) {
    const nonBufferTotal = Math.max(0, dropped.total - dropped.buffer);
    return (
      Math.max(nonBufferTotal, dropped.queue + dropped.stream) + dropped.untimed + clientDropped
    );
  }
  return (
    Math.max(dropped.total, dropped.queue + dropped.stream + dropped.buffer) +
    dropped.untimed +
    clientDropped
  );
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

function cloneMonitorMeta(meta: CanMonitorMeta): CanMonitorMeta {
  return {
    id: meta.id,
    registry_uri: meta.registry_uri,
    networks: [...meta.networks],
    participant_name: meta.participant_name,
    state: meta.state,
    error: meta.error,
  };
}

/**
 * Internal implementation of `ClientCan`, wired into `SessionFeed` and `Connection` in `client.ts`.
 */
export class CanFeed implements ClientCan {
  private instanceId: string | null = null;
  private runId: string | null = null;
  private summary: CanSummary | null = null;
  private monitor: CanMonitorMeta | null = null;
  private switchedFromMonitor = false;
  private readonly ring: CanFrameRing;
  private ringSnapshot: () => readonly CanFrame[] = EMPTY_FRAMES_GETTER;
  private networkTable: string[] = [];
  private networkIndex = new Map<string, number>();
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
    maxFrames: number = MAX_WINDOW_ROWS,
  ) {
    const capacity =
      Number.isFinite(maxFrames) && maxFrames > 0 ? Math.floor(maxFrames) : MAX_WINDOW_ROWS;
    this.ring = new CanFrameRing(capacity);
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
      this.ring.length === 0 &&
      this.lastTimedAtMs === null &&
      this.clientEvicted === 0 &&
      this.latestAccumulator.entries().length === 0 &&
      this.latestAccumulator.overflowCount() === 0 &&
      this.maxAtMs === null
    ) {
      return;
    }
    this.ring.clear();
    this.ringSnapshot = EMPTY_FRAMES_GETTER;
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
    this.switchedFromMonitor = false;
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
    const serverChanged =
      instance !== null && this.instanceId !== null && this.instanceId !== instance;
    if (instance !== null) this.instanceId = instance;
    if (this.monitor !== null && sessionId === null && !serverChanged) {
      return () => undefined;
    }
    const wasMonitor = this.monitor !== null;
    const changed = serverChanged || (instanceChanged && !wasMonitor) || sessionId !== this.runId;
    if (!changed) return () => undefined;
    this.resetRunState(sessionId);
    if (wasMonitor && sessionId !== null) {
      this.switchedFromMonitor = true;
    }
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
          const helloMonitor = message.can_monitor ?? null;
          if (helloMonitor !== null) {
            this.onHello(message.instance, helloMonitor.id);
            this.monitor = cloneMonitorMeta(helloMonitor);
            this.summary = cloneSummary(helloMonitor.can);
            dirty = true;
          } else {
            const nextRunId = message.session?.id ?? null;
            if (this.onHello(message.instance, nextRunId)) {
              dirty = true;
            }
            if (this.monitor !== null) {
              this.monitor = null;
              dirty = true;
            }
            if (message.session?.can) {
              this.summary = cloneSummary(message.session.can);
              dirty = true;
            } else if (nextRunId === null && this.summary !== null) {
              this.summary = null;
              dirty = true;
            }
          }
          break;
        }
        case 'session': {
          const nextRunId = message.session.id;
          const wasMonitor = this.monitor !== null || this.switchedFromMonitor;
          this.switchedFromMonitor = false;
          if (nextRunId !== this.runId) {
            this.resetRunState(nextRunId);
            if (wasMonitor && this.watchers.size > 0 && this.helloReceived) {
              this.sendWatch(0);
            }
            dirty = true;
          } else if (wasMonitor) {
            this.monitor = null;
            if (this.watchers.size > 0 && this.helloReceived) {
              this.sendWatch(0);
            }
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
    const incomingMonitor = message.monitor ?? null;
    if (incomingMonitor !== null) {
      if (message.run_id !== this.runId) {
        this.resetRunState(message.run_id);
        this.monitor = cloneMonitorMeta(incomingMonitor);
        this.summary = cloneSummary(message.can);
        if (this.watchers.size > 0 && this.helloReceived) {
          this.sendWatch(0);
        }
        return true;
      }
      this.monitor = cloneMonitorMeta(incomingMonitor);
      this.summary = cloneSummary(message.can);
      return true;
    }
    if (this.runId !== null && message.run_id !== this.runId) return false;
    if (this.runId === null) this.runId = message.run_id;
    this.monitor = null;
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

    let addedCount = 0;
    const netIdxMap = this.mapBatchNetworks(message.networks);
    for (const tuple of message.frames) {
      const [seq, atMs, batchNetIdx, id, flags, dlc, dataHex] = tuple;
      if (seq <= this.latestSeq) continue;
      if (this.latestSeq > 0 && seq > this.latestSeq + 1) {
        // Never stitch across a sequence gap with a fabricated deltaMs or retain pre-gap
        // frames that would pin `Load earlier` (`before_seq`) before the missing range.
        if (this.ring.length > 0) {
          this.clientEvicted += this.ring.length;
          this.ring.clear();
        }
        this.lastTimedAtMs = null;
      }
      this.latestSeq = seq;
      const finiteAtMs = atMs !== null && Number.isFinite(atMs) ? atMs : null;
      const deltaMs =
        finiteAtMs !== null && this.lastTimedAtMs !== null ? finiteAtMs - this.lastTimedAtMs : null;
      if (finiteAtMs !== null) {
        this.lastTimedAtMs = finiteAtMs;
        if (this.maxAtMs === null || finiteAtMs > this.maxAtMs) {
          this.maxAtMs = finiteAtMs;
        }
      }
      const internedNetIdx = netIdxMap[batchNetIdx] ?? -1;
      const frame = new LazyCanFrame(
        seq,
        atMs,
        deltaMs,
        internedNetIdx,
        id,
        flags,
        dlc,
        dataHex,
        this.networkTable,
      );
      this.latestAccumulator.push(frame);
      this.clientEvicted += this.ring.push(frame);
      addedCount += 1;
    }

    if (message.frames.length === 0 && !message.has_more && message.latest_seq > this.latestSeq) {
      if (this.latestSeq > 0 && this.ring.length > 0) {
        this.clientEvicted += this.ring.length;
        this.ring.clear();
        this.ringSnapshot = EMPTY_FRAMES_GETTER;
      }
      this.lastTimedAtMs = null;
      this.latestSeq = message.latest_seq;
      changed = true;
    }

    if (addedCount > 0) {
      this.ringSnapshot = this.ring.snapshot();
      changed = true;
    }

    if (this.summary !== null) {
      const nextSummary = cloneSummary(this.summary);
      nextSummary.networks = [...message.networks];
      nextSummary.latest_seq = Math.max(nextSummary.latest_seq, message.latest_seq);
      if (message.kept_frames !== undefined) {
        nextSummary.kept_frames = message.kept_frames;
        nextSummary.total_frames = message.kept_frames + message.dropped.total;
      } else {
        nextSummary.total_frames = Math.max(nextSummary.total_frames, nextSummary.latest_seq);
      }
      if (message.oldest_seq !== undefined) {
        nextSummary.oldest_seq = message.oldest_seq;
      }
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

  private mapBatchNetworks(networks: readonly string[]): number[] {
    const mapped = new Array<number>(networks.length);
    for (let i = 0; i < networks.length; i++) {
      const name = networks[i];
      let idx = this.networkIndex.get(name);
      if (idx === undefined) {
        idx = this.networkTable.length;
        this.networkTable.push(name);
        this.networkIndex.set(name, idx);
      }
      mapped[i] = idx;
    }
    return mapped;
  }

  private resetRunState(nextRunId: string | null): void {
    if (this.runId !== null) {
      this.pendingAfterSeq = undefined;
    }
    this.runId = nextRunId;
    this.summary = null;
    this.monitor = null;
    this.switchedFromMonitor = false;
    this.ring.clear();
    this.ringSnapshot = EMPTY_FRAMES_GETTER;
    this.networkTable = [];
    this.networkIndex = new Map<string, number>();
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
    const getFrames = this.ringSnapshot;
    const ringLogBacked = this.summary?.ring_log_backed === true;
    const serverTailEvicted = ringLogBacked ? (this.summary?.dropped.buffer ?? 0) : 0;
    const droppedTotal = computeDroppedTotal(
      this.summary?.dropped,
      ringLogBacked,
      this.clientDropped,
    );
    return {
      runId: this.runId,
      visibility: deriveVisibility(this.connected, this.runId, this.summary),
      summary: this.summary,
      monitor: this.monitor,
      ringLogBacked,
      serverTailEvicted,
      droppedTotal,
      get frames(): readonly CanFrame[] {
        return getFrames();
      },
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
