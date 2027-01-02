import { nullableBigIntField } from './protocol/read';
import { ErrorSink, Writable, subscribeReadable } from './values';
import { GAP_PEER_CHANGE, GAP_PEER_DISCONNECTED, HistoryStore } from './variables-history';
import {
  Fields,
  HISTORY_MAX,
  WATCH_PERIODS_MS,
  VariableReading,
  VariableRef,
  VariableValue,
  VariableWatch,
  WatchOptions,
  WatchValues,
  isObject,
  keyOf,
  numberOrNull,
} from './variables-types';

/**
 * Size limit of one watch message (bytes; the server closes the connection on a message over 256 KiB). Above it, ask
 * for "all".
 */
const WATCH_MESSAGE_BYTES = 200 * 1024;
/** Default limit on variables named in one subscription (beyond it, that subscription asks for "all"). */
const WATCH_VARIABLES = 2000;

/** Byte count in UTF-8. */
function utf8Length(textValue: string): number {
  let bytes = 0;
  for (let i = 0; i < textValue.length; i++) {
    const code = textValue.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3; // Each half of a surrogate pair counts as 3 (an overestimate)
  }
  return bytes;
}

function bigIntOrNull(obj: Fields, key: string): bigint | null {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return null;
  try {
    return nullableBigIntField(obj, key, key);
  } catch {
    return null;
  }
}

function uint53OrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

function incrementCount(counts: Map<number, number>, key: number): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function decrementCount(counts: Map<number, number>, key: number): boolean {
  const prev = counts.get(key);
  if (prev === undefined) return false;
  if (prev <= 1) {
    counts.delete(key);
    return true;
  }
  counts.set(key, prev - 1);
  return false;
}

function minKey(counts: Map<number, number>): number | null {
  let min: number | null = null;
  for (const key of counts.keys()) {
    if (min === null || key < min) min = key;
  }
  return min;
}

function maxKey(counts: Map<number, number>): number {
  let max = 0;
  for (const key of counts.keys()) {
    if (key > max) max = key;
  }
  return max;
}

/**
 * Whether `next` is a pure subset of the previously asked keys for the same bucket.
 * Returns false without an active baseline (`asked === null`) or when expanding to `'all'`.
 */
function isPureShrinkKeys(
  asked: ReadonlySet<string> | 'all' | null,
  next: ReadonlySet<string> | 'all',
): boolean {
  if (asked === null || next === 'all') return false;
  if (asked === 'all') return true;
  for (const key of next) {
    if (!asked.has(key)) return false;
  }
  return true;
}

/** The inside of one watch (what the user holds). */
interface Handle {
  /** The variables watched (null: all). */
  keys: Set<string> | null;
  periodMs: number;
  history: number;
  values: Writable<WatchValues>;
}

/** Incremental per-key reference counts for O(1) subscribe, unsubscribe, lookup, and publish. */
interface KeyEntry {
  readonly handles: Set<Handle>;
  /** Ref-count of named handles per discrete period tier (at most WATCH_PERIODS_MS.length entries). */
  readonly periodCounts: Map<number, number>;
  /** Shortest period among named handles watching this key. */
  fastestPeriod: number;
  /** Ref-count of positive history demands among named handles (null when all have history === 0). */
  historyCounts: Map<number, number> | null;
  /** Largest history demand (> 0) among named handles, or 0. */
  maxHistory: number;
}

/** One server subscription (one per interval). */
interface Bucket {
  id: number;
  periodMs: number;
  /** Canonical serialized target variables for this bucket (independent of `id`). null: nothing requested. */
  askedKey: string | null;
  /** Snapshot of the previously asked key set (or `'all'`), or null before first send / after invalidation. */
  askedKeys: ReadonlySet<string> | 'all' | null;
  /**
   * Watch id currently registered on the server over the current live WebSocket connection, or null
   * if nothing has been sent (or it has been unwatched) on this connection. Preserved across
   * same-connection `invalidateAskedBuckets()` / `resyncWatches()` and reset by new-socket `resume()`.
   */
  serverId: number | null;
}

/** Latest paused `values` frame observed for a watch bucket. */
export interface PausedSettlement {
  readonly simMs: number;
  readonly frameGen: number;
  readonly simNs?: bigint | null;
  readonly timeEpoch?: number | null;
}

export interface WatchLimits {
  watch_period_ms_min?: number;
  watch_period_ms_max?: number;
  watch_variables?: number;
}

export interface WatchRegistryHost {
  send(message: unknown): unknown;
  onError: ErrorSink;
  limits: () => WatchLimits;
  defaultWatchPeriodMs: number;
  clearProblem: () => void;
  onMinPeriodChange?: (minPeriodMs: number | null) => void;
  onSync?: () => void;
  isUnavailable?: (key: string) => boolean;
  isPeerDisconnected?: (key: string) => boolean;
}

/**
 * Aggregates user variable watches into per-period server subscriptions, caches latest readings, tracks
 * reconnect-stale keys, and updates per-variable histories.
 *
 * Maintains incremental per-key reverse indexes and per-tier ref counts so single-key subscribe,
 * unsubscribe, owning-period lookup, `watch_id` gating, `minPeriodMs()`, and `publish(touched)` are
 * all O(1) per key (O(|touched|) per frame).
 */
export class WatchRegistry {
  private readonly handles = new Set<Handle>();
  private readonly allHandles = new Set<Handle>();
  private readonly allPeriodCounts = new Map<number, number>();
  private readonly allHistoryCounts = new Map<number, number>();
  private allHistoryMax = 0;
  /** Ref-count of handles contributing to `minPeriodMs()` (all-watches and non-empty named watches). */
  private readonly nonEmptyPeriodCounts = new Map<number, number>();
  /** Reverse index: variable key -> incremental handle/period/history entry. */
  private readonly keyEntries = new Map<string, KeyEntry>();
  /** Period tier -> set of named keys whose `fastestPeriod === periodMs`. */
  private readonly keysByFastestPeriod = new Map<number, Set<string>>();
  /** Incremental map of named keys with positive history demand, shared with HistoryStore. */
  private readonly namedHistoryDemand = new Map<string, number>();

  private readonly buckets = new Map<number, Bucket>();
  /** O(1) lookup of active server subscriptions (`bucket.askedKey !== null`) by `watch_id`. */
  private readonly activeBucketsById = new Map<number, Bucket>();
  private readonly readings = new Map<string, VariableReading>();
  /** Latest `frameGen` when each variable key appeared in a `values` frame. */
  private readonly readingFrameGens = new Map<string, number>();
  /** Latest paused `values` frame received per server `watch_id`. */
  private readonly pausedByWatchId = new Map<number, PausedSettlement>();
  /** Cached keys kept across a reconnect until a post-reconnect `values` sample arrives. */
  private readonly awaitingRefresh = new Set<string>();
  /** Keys evicted on last close since the previous server subscription sync. */
  private readonly evictedBeforeSync = new Set<string>();
  private readonly histories: HistoryStore;
  private nextId = 1;
  private frameGen = 0;
  private syncQueued = false;
  private unregisteredBuckets = false;

  constructor(private readonly host: WatchRegistryHost) {
    this.histories = new HistoryStore(host.isUnavailable, host.isPeerDisconnected);
  }

  /** Messages sent right after connecting (after authentication): all current subscriptions. */
  resume(): unknown[] {
    this.syncQueued = false;
    this.evictedBeforeSync.clear();
    this.unregisteredBuckets = false;
    this.markAwaitingRefresh();
    this.activeBucketsById.clear();
    const wanted = this.wanted();
    const messages: unknown[] = [];
    for (const [periodMs, keys] of wanted) {
      const bucket = this.bucket(periodMs);
      const { message, variablesKey, askedKeys } = this.watchPayload(
        bucket.id,
        bucket.periodMs,
        keys,
      );
      bucket.askedKey = variablesKey;
      bucket.askedKeys = askedKeys;
      bucket.serverId = bucket.id;
      this.activeBucketsById.set(bucket.id, bucket);
      messages.push(message);
    }
    for (const [periodMs, bucket] of [...this.buckets]) {
      if (!wanted.has(periodMs)) {
        this.buckets.delete(periodMs);
        this.pausedByWatchId.delete(bucket.id);
      }
    }
    this.host.onSync?.();
    return messages;
  }

  /**
   * Invalidates server-side bucket registration state (e.g. across a same-connection `hello(null)`)
   * while preserving all handle subscription demands so the next session re-registers each period
   * bucket once without being skipped by a stale `askedKey`.
   */
  invalidateAskedBuckets(): void {
    this.pausedByWatchId.clear();
    this.activeBucketsById.clear();
    for (const bucket of this.buckets.values()) {
      bucket.askedKey = null;
      bucket.askedKeys = null;
    }
    this.unregisteredBuckets = this.buckets.size > 0 || this.handles.size > 0;
  }

  /** Re-registers any unasked period buckets once (e.g. when a session starts after `hello(null)`). */
  ensureRegistered(): void {
    if (!this.unregisteredBuckets) return;
    this.unregisteredBuckets = false;
    this.syncQueued = false;
    this.sync();
  }

  markAwaitingRefresh(): void {
    this.pausedByWatchId.clear();
    for (const key of this.readings.keys()) this.awaitingRefresh.add(key);
    this.histories.markResyncPending();
  }

  clearAwaitingRefresh(): void {
    this.awaitingRefresh.clear();
    this.histories.clearResyncPending();
  }

  markPeerDisconnected(peer: string): void {
    this.histories.markPeerBreak(peer, GAP_PEER_DISCONNECTED);
  }

  setAvailability(key: string, available: boolean): void {
    this.histories.setAvailability(key, available);
  }

  clearReadingsAndHistories(): void {
    this.readings.clear();
    this.readingFrameGens.clear();
    this.pausedByWatchId.clear();
    this.awaitingRefresh.clear();
    this.histories.clear();
  }

  /**
   * Invalidates cached readings and frame provenance for one peer (e.g. after a same-name restart
   * introduces a new launch `incarnation`) while preserving other peers and histories.
   */
  clearPeerReadings(peer: string, touched: Set<string>, keepConnectionId?: number): boolean {
    const prefix = `${peer}\u0000`;
    const keep =
      typeof keepConnectionId === 'number' && keepConnectionId > 0 ? keepConnectionId : 0;
    let changed = false;
    for (const key of [...this.readings.keys()]) {
      if (
        key.startsWith(prefix) &&
        !(keep > 0 && this.readings.get(key)?.sampleConnection === keep)
      ) {
        this.readings.delete(key);
        touched.add(key);
        changed = true;
      }
    }
    for (const key of [...this.readingFrameGens.keys()]) {
      if (
        key.startsWith(prefix) &&
        !(keep > 0 && this.readings.get(key)?.sampleConnection === keep)
      ) {
        this.readingFrameGens.delete(key);
        touched.add(key);
        changed = true;
      }
    }
    for (const key of [...this.awaitingRefresh]) {
      if (
        key.startsWith(prefix) &&
        !(keep > 0 && this.readings.get(key)?.sampleConnection === keep)
      ) {
        this.awaitingRefresh.delete(key);
        touched.add(key);
        changed = true;
      }
    }
    this.histories.markPeerBreak(peer, GAP_PEER_CHANGE, keepConnectionId);
    return changed;
  }

  deferClearHandleValues(): () => void {
    const notifyWatches = [...this.handles].map((handle) => handle.values.setDeferred({}));
    return () => {
      for (const notify of notifyWatches) notify();
    };
  }

  isStale(ref: VariableRef): boolean {
    return this.awaitingRefresh.has(keyOf(ref.peer, ref.name));
  }

  currentFrameGen(): number {
    return this.frameGen;
  }

  readingFrameGen(ref: VariableRef): number | null {
    return this.readingFrameGens.get(keyOf(ref.peer, ref.name)) ?? null;
  }

  pausedSettlementFor(ref: VariableRef): PausedSettlement | null {
    if (this.syncQueued) return null;
    const periodMs = this.owningPeriodFor(keyOf(ref.peer, ref.name));
    if (periodMs === null) return null;
    const bucket = this.buckets.get(periodMs);
    if (!bucket || bucket.askedKey === null) return null;
    return this.pausedByWatchId.get(bucket.id) ?? null;
  }

  /** O(1) check whether `watchId` belongs to a currently active server subscription bucket. */
  hasActiveBucketId(watchId: number): boolean {
    return this.activeBucketsById.has(watchId);
  }

  private isKeyWatched(key: string): boolean {
    return this.allHandles.size > 0 || this.keyEntries.has(key);
  }

  takeValues(message: Fields, touched: Set<string>, onSimMs: (simMs: number) => void): boolean {
    // Gate on active watch_id FIRST before mutating clock, frameGen, readings, histories, or paused state.
    const watchId = numberOrNull(message['watch_id']);
    if (watchId === null || !this.activeBucketsById.has(watchId)) return false;
    const peers = message['peers'];
    if (!isObject(peers)) return false;
    const gen = ++this.frameGen;
    const simMs = numberOrNull(message['sim_ms']);
    if (simMs !== null) onSimMs(simMs);
    const simNs = bigIntOrNull(message, 'sim_ns');
    const timeEpoch = uint53OrNull(message['time_epoch']);
    const paused = message['paused'] === true;
    const holding: boolean | null =
      typeof message['holding'] === 'boolean' ? message['holding'] : null;
    const isHoldingFrame = holding === true;
    const hasExplicitNullSimNs = Object.hasOwn(message, 'sim_ns') && simNs === null;
    if (paused && !isHoldingFrame && simMs !== null && !hasExplicitNullSimNs) {
      this.pausedByWatchId.set(watchId, { simMs, frameGen: gen, simNs, timeEpoch });
    } else {
      this.pausedByWatchId.delete(watchId);
    }
    for (const [peer, entry] of Object.entries(peers)) {
      if (!isObject(entry) || !isObject(entry['values'])) continue;
      const rawConn = numberOrNull(entry['sample_connection_id']);
      const sampleConnection =
        rawConn !== null && Number.isSafeInteger(rawConn) && rawConn >= 0 ? rawConn : null;
      const sampleMs = numberOrNull(entry['sample_ms']) ?? 0;
      const sampleNs = bigIntOrNull(entry, 'sample_ns');
      const rawSampleSeq = bigIntOrNull(entry, 'sample_seq');
      const sampleSeq = rawSampleSeq !== null && rawSampleSeq >= 1n ? rawSampleSeq : null;
      for (const [name, raw] of Object.entries(entry['values'])) {
        const value: VariableValue =
          typeof raw === 'boolean' || (typeof raw === 'number' && Number.isFinite(raw))
            ? raw
            : null;
        const key = keyOf(peer, name);
        // Do not keep variables nobody watches (values arriving right after a stop, extras of an "all" subscription)
        if (!this.isKeyWatched(key)) continue;
        const seen = this.readings.get(key)?.sampleConnection;
        if (
          typeof seen === 'number' &&
          seen > 0 &&
          (sampleConnection === null || sampleConnection <= 0 || sampleConnection < seen)
        ) {
          continue;
        }
        if (!isHoldingFrame) this.readingFrameGens.set(key, gen);
        const refreshed = this.awaitingRefresh.delete(key);
        const before = this.readings.get(key);
        if (
          before !== undefined &&
          (before.sampleConnection ?? null) === sampleConnection &&
          before.sampleMs === sampleMs &&
          before.simMs === simMs &&
          before.paused === paused &&
          (before.simNs ?? null) === simNs &&
          (before.timeEpoch ?? null) === timeEpoch &&
          (before.holding ?? null) === holding &&
          (before.sampleNs ?? null) === sampleNs &&
          (before.sampleSeq ?? null) === sampleSeq &&
          Object.is(before.value, value)
        ) {
          const historyChanged = this.histories.record(key, sampleMs, value, sampleConnection);
          if (refreshed) {
            this.histories.acknowledgeResync(key, sampleMs);
          }
          if (refreshed || historyChanged) touched.add(key);
          continue;
        }
        this.readings.set(key, {
          value,
          sampleMs,
          simMs,
          paused,
          simNs,
          timeEpoch,
          holding,
          sampleNs,
          sampleSeq,
          ...(sampleConnection !== null ? { sampleConnection } : {}),
        });
        touched.add(key);
        this.histories.record(key, sampleMs, value, sampleConnection);
      }
    }
    return true;
  }

  /** Rebuilds values of the watches that observe the changed variables (all watches if touched is null). */
  publish(touched: Set<string> | null, current: () => boolean = () => true): void {
    if (touched === null) {
      for (const handle of [...this.handles]) {
        if (!current()) return;
        if (!this.handles.has(handle)) continue;
        handle.values.set(this.valuesOf(handle));
      }
      return;
    }
    if (touched.size === 0) return;
    const affected = new Set<Handle>(this.allHandles);
    for (const key of touched) {
      const entry = this.keyEntries.get(key);
      if (!entry) continue;
      for (const handle of entry.handles) affected.add(handle);
    }
    for (const handle of affected) {
      if (!current()) return;
      if (!this.handles.has(handle)) continue;
      handle.values.set(this.valuesOf(handle));
    }
  }

  /** O(1): scans at most WATCH_PERIODS_MS.length active period tiers. */
  minPeriodMs(): number | null {
    return minKey(this.nonEmptyPeriodCounts);
  }

  watch(variables: readonly VariableRef[] | 'all', options: WatchOptions = {}): VariableWatch {
    const history = options.history ?? 0;
    const handle: Handle = {
      keys: variables === 'all' ? null : new Set(variables.map((v) => keyOf(v.peer, v.name))),
      periodMs: this.period(options.periodMs ?? this.host.defaultWatchPeriodMs),
      // A non-number or a negative value means 0 (keep none)
      history: Number.isFinite(history)
        ? Math.max(0, Math.min(Math.floor(history), HISTORY_MAX))
        : 0,
      values: new Writable<WatchValues>({}, Object.is, this.host.onError),
    };
    // Register handle completely BEFORE setting initial values or notifying host callbacks.
    this.handles.add(handle);
    this.registerHandle(handle);
    handle.values.set(this.valuesOf(handle));
    this.queueSync();
    this.host.onMinPeriodChange?.(this.minPeriodMs());
    let open = true;
    const mine = (ref: VariableRef) => {
      const key = keyOf(ref.peer, ref.name);
      return open && (handle.keys === null || handle.keys.has(key)) ? key : null;
    };
    return {
      values: {
        get: () => handle.values.get(),
        subscribe: (listener, subOptions) =>
          subscribeReadable(
            {
              get: () => handle.values.get(),
              subscribeRaw: (fn) =>
                handle.values.subscribe((value) => {
                  if (!open) return;
                  fn(value);
                }),
            },
            listener,
            subOptions,
          ),
      },
      value: (ref) => {
        const key = mine(ref);
        return key === null ? undefined : this.readings.get(key);
      },
      history: (ref) => {
        const key = mine(ref);
        return key === null ? [] : this.histories.last(key, handle.history);
      },
      close: () => {
        if (!open) return;
        open = false;
        this.handles.delete(handle);
        this.unregisterHandle(handle);
        this.queueSync();
        this.host.onMinPeriodChange?.(this.minPeriodMs());
      },
    };
  }

  resyncWatches(): void {
    this.syncQueued = false;
    this.unregisteredBuckets = false;
    this.pausedByWatchId.clear();
    this.activeBucketsById.clear();
    const wanted = this.wanted();
    for (const [periodMs, bucket] of [...this.buckets]) {
      if (!wanted.has(periodMs)) {
        this.buckets.delete(periodMs);
        if (bucket.serverId !== null) {
          const oldId = bucket.serverId;
          bucket.serverId = null;
          this.host.send({ type: 'unwatch', id: oldId });
        }
      } else {
        bucket.askedKey = null;
        bucket.askedKeys = null;
      }
    }
    this.sync();
  }

  private addKeyToPeriodSet(periodMs: number, key: string): void {
    let set = this.keysByFastestPeriod.get(periodMs);
    if (!set) {
      set = new Set<string>();
      this.keysByFastestPeriod.set(periodMs, set);
    }
    set.add(key);
  }

  private removeKeyFromPeriodSet(periodMs: number, key: string): void {
    const set = this.keysByFastestPeriod.get(periodMs);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) this.keysByFastestPeriod.delete(periodMs);
  }

  /** Incrementally registers a handle in O(|handle.keys|) (O(1) for single-key or 'all' watches). */
  private registerHandle(handle: Handle): void {
    const p = handle.periodMs;
    if (handle.keys === null) {
      this.allHandles.add(handle);
      incrementCount(this.allPeriodCounts, p);
      incrementCount(this.nonEmptyPeriodCounts, p);
      if (handle.history > 0) {
        incrementCount(this.allHistoryCounts, handle.history);
        if (handle.history > this.allHistoryMax) {
          this.allHistoryMax = handle.history;
          this.histories.syncDemands(this.allHistoryMax, this.namedHistoryDemand);
        }
      }
      return;
    }
    if (handle.keys.size === 0) return;
    incrementCount(this.nonEmptyPeriodCounts, p);
    let historyChanged = false;
    for (const key of handle.keys) {
      let entry = this.keyEntries.get(key);
      if (!entry) {
        entry = {
          handles: new Set([handle]),
          periodCounts: new Map([[p, 1]]),
          fastestPeriod: p,
          historyCounts: null,
          maxHistory: 0,
        };
        this.keyEntries.set(key, entry);
        this.addKeyToPeriodSet(p, key);
      } else {
        entry.handles.add(handle);
        incrementCount(entry.periodCounts, p);
        if (p < entry.fastestPeriod) {
          this.removeKeyFromPeriodSet(entry.fastestPeriod, key);
          this.addKeyToPeriodSet(p, key);
          entry.fastestPeriod = p;
        }
      }
      if (handle.history > 0) {
        entry.historyCounts ??= new Map<number, number>();
        incrementCount(entry.historyCounts, handle.history);
        if (handle.history > entry.maxHistory) {
          entry.maxHistory = handle.history;
          this.namedHistoryDemand.set(key, entry.maxHistory);
          historyChanged = true;
        }
      }
    }
    if (historyChanged) {
      this.histories.syncDemands(this.allHistoryMax, this.namedHistoryDemand);
    }
  }

  private dropUnwatchedReading(key: string): void {
    if (this.readings.delete(key)) this.evictedBeforeSync.add(key);
    this.readingFrameGens.delete(key);
    this.awaitingRefresh.delete(key);
  }

  /** Incrementally unregisters a handle in O(|handle.keys|) and drops unwatched keys immediately. */
  private unregisterHandle(handle: Handle): void {
    const p = handle.periodMs;
    if (handle.keys === null) {
      this.allHandles.delete(handle);
      decrementCount(this.allPeriodCounts, p);
      decrementCount(this.nonEmptyPeriodCounts, p);
      let historyChanged = false;
      if (handle.history > 0) {
        if (decrementCount(this.allHistoryCounts, handle.history)) {
          const nextMax = maxKey(this.allHistoryCounts);
          if (nextMax !== this.allHistoryMax) {
            this.allHistoryMax = nextMax;
            historyChanged = true;
          }
        }
      }
      if (historyChanged) {
        this.histories.syncDemands(this.allHistoryMax, this.namedHistoryDemand);
      }
      if (this.allHandles.size === 0) {
        for (const key of [...this.readings.keys()]) {
          if (!this.keyEntries.has(key)) this.dropUnwatchedReading(key);
        }
      }
      return;
    }
    if (handle.keys.size === 0) return;
    decrementCount(this.nonEmptyPeriodCounts, p);
    let historyChanged = false;
    const hasAll = this.allHandles.size > 0;
    for (const key of handle.keys) {
      const entry = this.keyEntries.get(key);
      if (!entry) continue;
      entry.handles.delete(handle);
      if (entry.handles.size === 0) {
        this.removeKeyFromPeriodSet(entry.fastestPeriod, key);
        this.keyEntries.delete(key);
        if (entry.maxHistory > 0) {
          this.namedHistoryDemand.delete(key);
          historyChanged = true;
        }
        if (!hasAll) this.dropUnwatchedReading(key);
        continue;
      }
      if (decrementCount(entry.periodCounts, p) && p === entry.fastestPeriod) {
        const nextFastest = minKey(entry.periodCounts)!;
        this.removeKeyFromPeriodSet(p, key);
        this.addKeyToPeriodSet(nextFastest, key);
        entry.fastestPeriod = nextFastest;
      }
      if (handle.history > 0 && entry.historyCounts) {
        if (decrementCount(entry.historyCounts, handle.history)) {
          const nextMax = maxKey(entry.historyCounts);
          if (nextMax !== entry.maxHistory) {
            entry.maxHistory = nextMax;
            if (nextMax === 0) {
              entry.historyCounts = null;
              this.namedHistoryDemand.delete(key);
            } else {
              this.namedHistoryDemand.set(key, nextMax);
            }
            historyChanged = true;
          }
        }
      }
    }
    if (historyChanged) {
      this.histories.syncDemands(this.allHistoryMax, this.namedHistoryDemand);
    }
  }

  private valuesOf(handle: Handle): WatchValues {
    const out: Record<string, Record<string, VariableReading>> = {};
    const add = (key: string, reading: VariableReading) => {
      const cut = key.indexOf('\u0000');
      (out[key.slice(0, cut)] ??= {})[key.slice(cut + 1)] = reading;
    };
    if (handle.keys === null) {
      for (const [key, reading] of this.readings) add(key, reading);
    } else {
      for (const key of handle.keys) {
        const reading = this.readings.get(key);
        if (reading) add(key, reading);
      }
    }
    return out;
  }

  /**
   * Turns a requested interval into the longest of WATCH_PERIODS_MS that is not longer, kept within the server's range
   * (lower and upper limit).
   */
  private period(wanted: number): number {
    const limits = this.host.limits();
    const min = limits.watch_period_ms_min ?? WATCH_PERIODS_MS[0];
    const max = limits.watch_period_ms_max ?? WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1] ?? min;
    let chosen: number = WATCH_PERIODS_MS[0];
    for (const period of WATCH_PERIODS_MS) if (period <= wanted) chosen = period;
    return Math.min(Math.max(chosen, min), Math.max(max, min));
  }

  /** O(1): returns the period bucket that owns `key` under the same rules as `wanted()`, or null if unwatched. */
  private owningPeriodFor(key: string): number | null {
    const allPeriod = minKey(this.allPeriodCounts);
    const keyPeriod = this.keyEntries.get(key)?.fastestPeriod ?? null;
    if (allPeriod !== null && (keyPeriod === null || allPeriod <= keyPeriod)) {
      return allPeriod;
    }
    return keyPeriod;
  }

  /**
   * O(1) over period tiers: per interval, the variables to request (null only when a true `'all'`
   * handle owns that period). A variable goes to the shortest interval among the watches that observe it.
   */
  private wanted(): Map<number, ReadonlySet<string> | null> {
    const allPeriod = minKey(this.allPeriodCounts);
    const out = new Map<number, ReadonlySet<string> | null>();
    if (allPeriod !== null) out.set(allPeriod, null);
    for (const [periodMs, keys] of this.keysByFastestPeriod) {
      if (keys.size === 0) continue;
      // If an "all" subscription has the same or a shorter interval, the values arrive there
      if (allPeriod !== null && allPeriod <= periodMs) continue;
      out.set(periodMs, keys);
    }
    return out;
  }

  private bucket(periodMs: number): Bucket {
    let bucket = this.buckets.get(periodMs);
    if (!bucket) {
      bucket = { id: this.nextId++, periodMs, askedKey: null, askedKeys: null, serverId: null };
      this.buckets.set(periodMs, bucket);
    }
    return bucket;
  }

  private watchPayload(
    id: number,
    periodMs: number,
    wanted: ReadonlySet<string> | null,
  ): {
    message: {
      type: 'watch';
      id: number;
      variables: 'all' | { peer: string; name: string }[];
      period_ms: number;
    };
    variablesKey: string;
    askedKeys: ReadonlySet<string> | 'all';
  } {
    const make = (variables: 'all' | { peer: string; name: string }[]) => ({
      type: 'watch' as const,
      id,
      variables,
      period_ms: periodMs,
    });
    if (wanted === null) return { message: make('all'), variablesKey: '"all"', askedKeys: 'all' };
    const limit = this.host.limits().watch_variables ?? WATCH_VARIABLES;
    if (wanted.size > limit) {
      // Beyond the number that can be named, ask for "all" on the wire while keeping the actual
      // watched keys in `askedKeys` (unwatched keys in received frames are discarded by takeValues).
      return { message: make('all'), variablesKey: '"all"', askedKeys: new Set(wanted) };
    }
    const list = [...wanted].sort().map((key) => {
      const cut = key.indexOf('\u0000');
      return { peer: key.slice(0, cut), name: key.slice(cut + 1) };
    });
    const named = make(list);
    if (utf8Length(JSON.stringify(named)) > WATCH_MESSAGE_BYTES) {
      return { message: make('all'), variablesKey: '"all"', askedKeys: new Set(wanted) };
    }
    return { message: named, variablesKey: JSON.stringify(list), askedKeys: new Set(wanted) };
  }

  /** After watches were added or removed, brings the server subscriptions in line, once for all changes. */
  private queueSync(): void {
    if (this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      if (!this.syncQueued) return;
      this.syncQueued = false;
      this.sync();
    });
  }

  private sync(): void {
    const wanted = this.wanted();
    // A view can close and reopen the same keys before this microtask. Even with an
    // unchanged payload, a paused server needs a new watch to refill evicted readings.
    const renew = new Set<number>();
    for (const key of this.evictedBeforeSync) {
      const period = this.owningPeriodFor(key);
      if (period !== null) renew.add(period);
    }
    this.evictedBeforeSync.clear();
    for (const [periodMs, bucket] of [...this.buckets]) {
      if (wanted.has(periodMs)) continue;
      this.buckets.delete(periodMs);
      this.activeBucketsById.delete(bucket.id);
      this.pausedByWatchId.delete(bucket.id);
      if (bucket.serverId !== null) {
        const oldId = bucket.serverId;
        bucket.serverId = null;
        this.activeBucketsById.delete(oldId);
        this.pausedByWatchId.delete(oldId);
        this.host.send({ type: 'unwatch', id: oldId });
      }
    }
    let anyUnsent = false;
    // Register newly created period buckets before updating existing buckets (preserves deterministic
    // bucket id allocation when a key moves from an existing bucket to a newly added shorter tier).
    const orderedWanted = [...wanted.entries()].sort(([pA], [pB]) => {
      const aExisting = this.buckets.get(pA)?.serverId != null ? 1 : 0;
      const bExisting = this.buckets.get(pB)?.serverId != null ? 1 : 0;
      return aExisting - bExisting;
    });
    for (const [periodMs, keys] of orderedWanted) {
      const bucket = this.bucket(periodMs);
      const { message, variablesKey, askedKeys } = this.watchPayload(
        bucket.id,
        bucket.periodMs,
        keys,
      );
      const isPureShrink = !renew.has(periodMs) && isPureShrinkKeys(bucket.askedKeys, askedKeys);
      const isSameAll = bucket.askedKeys === 'all' && askedKeys === 'all';
      if (variablesKey === bucket.askedKey && !renew.has(periodMs) && (isPureShrink || isSameAll)) {
        bucket.askedKeys = askedKeys;
        continue;
      }
      if (bucket.serverId !== null && !isPureShrink) {
        // Rotate bucket id so in-flight `values` frames from the previous server watch cannot
        // falsely satisfy paused settlement for newly added variables or pollute a reopened handle.
        const oldId = bucket.serverId;
        this.activeBucketsById.delete(oldId);
        this.pausedByWatchId.delete(oldId);
        this.activeBucketsById.delete(bucket.id);
        this.pausedByWatchId.delete(bucket.id);
        this.host.send({ type: 'unwatch', id: oldId });
        bucket.serverId = null;
        bucket.id = this.nextId++;
        bucket.askedKey = null;
        bucket.askedKeys = null;
        message.id = bucket.id;
      }
      this.host.clearProblem(); // Requested again: the earlier refusal no longer applies
      const sent = this.host.send(message);
      if (sent !== false) {
        bucket.askedKey = variablesKey;
        bucket.askedKeys = askedKeys;
        bucket.serverId = bucket.id;
        this.activeBucketsById.set(bucket.id, bucket);
      } else {
        this.activeBucketsById.delete(bucket.id);
        this.pausedByWatchId.delete(bucket.id);
        bucket.askedKey = null;
        bucket.askedKeys = null;
        anyUnsent = true;
      }
    }
    this.unregisteredBuckets = anyUnsent;
    this.host.onSync?.();
  }
}
