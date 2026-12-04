/**
 * Platform-agnostic headless CAN scrollback, sparse-scan continuation, and density-bucket
 * controller (`createCanQueryController`).
 *
 * Zero framework or DOM dependencies: usable from Angular, React, Vue, vanilla JS, or Node via
 * `@vehicle-sil/gui-client`. Coordinates a bounded 4,000-row sliding window over server-backed
 * `GET api/runs/{run_id}/can/{summary,frames,buckets}` endpoints, trimming the far end on paging
 * and supporting cancellable (`AbortController`) continuation when `scan_limited: true`.
 */

import {
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CAN_FLAG_RTR,
  CanFrame,
  MAX_WINDOW_ROWS,
  createLazyCanFrame,
} from './can';
import { CanLatestEntry, buildCanLatestEntry } from './can-latest';
import { HttpError, errorMessage } from './http';
import type {
  CanBucketItem,
  CanBucketsQueryParams,
  CanBucketsResponse,
  CanFilterParams,
  CanFramesQueryParams,
  CanFramesQueryResponse,
  CanLatestApiEntry,
  CanLatestQueryParams,
  CanLatestResponse,
  CanNetworkSummary,
  CanQueryFrameItem,
  CanRequestOptions,
  CanRetention,
  CanRunSummaryResponse,
  CanScanDirection,
} from './protocol';
import { ErrorSink, Writable, rethrowLater } from './values';

/** Default page size requested per server scrollback fetch. */
export const DEFAULT_CAN_QUERY_PAGE_SIZE = 500;
/** Default chunk-scan budget per continuation hop. */
export const DEFAULT_CAN_SCAN_LIMIT_CHUNKS = 64;
/** Default number of density buckets requested for the overview bar. */
export const DEFAULT_CAN_BUCKET_COUNT = 120;
/** Defensive upper bound on continuation hops per scan or bucket load. */
export const DEFAULT_CAN_MAX_SCAN_HOPS = 256;
/** Default maximum number of full server pages scanned per invocation when a client-side `predicate` is active. */
export const DEFAULT_CAN_MAX_PREDICATE_PAGES = 8;

/** Pure client-side frame refinement predicate applied after server-side filtering. */
export type CanFramePredicate = (frame: CanFrame) => boolean;

/** Active display mode of `CanQueryController`. */
export type CanQueryMode = 'live' | 'scrollback';

/** Live progress metadata while a `scan_limited: true` continuation loop is running. */
export interface CanQueryProgress {
  readonly active: boolean;
  readonly direction: CanScanDirection;
  readonly scannedChunks: number;
  readonly skippedChunks: number;
  readonly totalChunksInRange: number;
  readonly cursorSeq: number | null;
}

/** Immutable state snapshot published by `CanQueryController`. */
export interface CanQueryState {
  readonly runId: string | null;
  /** `'live'` when following the live WS tail; `'scrollback'` when displaying server-queried pages. */
  readonly mode: CanQueryMode;
  /** Active server-side filter (empty object when unfiltered). */
  readonly filter: Readonly<CanFilterParams>;
  /** Bounded sliding window of server-queried frames in ascending `seq` order (`<= maxWindowRows`). */
  readonly frames: readonly CanFrame[];
  /** True when older frames before `frames[0].seq` may exist on the server. */
  readonly hasOlder: boolean;
  /** True when newer frames after `frames.at(-1).seq` may exist on the server. */
  readonly hasNewer: boolean;
  /** True while a frame query or continuation scan is in flight. */
  readonly loading: boolean;
  /** Non-null while a multi-hop `scan_limited` scan is advancing across chunks. */
  readonly progress: CanQueryProgress | null;
  /** Latest retention & eviction summary from the server. */
  readonly retention: CanRetention | null;
  /** Per-network retention summaries from `getCanSummary`. */
  readonly networkSummaries: readonly CanNetworkSummary[];
  /** True when the last query targeted frames already evicted from the server ring buffer. */
  readonly requestedEvicted: boolean;
  /** Overview density histogram buckets. */
  readonly buckets: readonly CanBucketItem[];
  /** Time span covered by `buckets` in milliseconds (`null` when no buckets are loaded). */
  readonly bucketsRangeMs: { readonly fromMs: number; readonly toMs: number } | null;
  /** True while density buckets are loading. */
  readonly bucketsLoading: boolean;
  /** True when server reported approximate bucket counts (e.g. chunk-level or partial). */
  readonly bucketsApproximate: boolean;
  /** Per-`(network, extended, id)` latest entries from `GET api/runs/{run_id}/can/latest`. */
  readonly latestEntries: readonly CanLatestEntry[];
  /** Unseen keys skipped on the server beyond its `max_keys` cap for `/can/latest`. */
  readonly latestOverflow: number;
  /** True while `loadLatest()` is in flight. */
  readonly latestLoading: boolean;
  /** True after `loadLatest()` has successfully populated `latestEntries` for the current run. */
  readonly latestLoaded: boolean;
  /** Last non-cancellation error message from `loadLatest()` (`null` when healthy). */
  readonly latestError: string | null;
  /** Last non-cancellation error message (`null` when healthy). */
  readonly error: string | null;
}

/** Minimal REST client interface required by `CanQueryController` (`GuiClient` satisfies this). */
export interface CanQueryClient {
  getCanSummary(runId: string, options?: CanRequestOptions): Promise<CanRunSummaryResponse>;
  queryCanFrames(
    runId: string,
    params?: CanFramesQueryParams,
    options?: CanRequestOptions,
  ): Promise<CanFramesQueryResponse>;
  getCanBuckets(
    runId: string,
    params?: CanBucketsQueryParams,
    options?: CanRequestOptions,
  ): Promise<CanBucketsResponse>;
  getCanLatest?(
    runId: string,
    options?: CanRequestOptions & CanLatestQueryParams,
  ): Promise<CanLatestResponse>;
}

/** Options for `createCanQueryController`. */
export interface CanQueryControllerOptions {
  /** Maximum rows kept in the sliding window (default `MAX_WINDOW_ROWS` = 4,000). */
  maxWindowRows?: number;
  /** Default number of matching frames fetched per scrollback request (default 500). */
  pageSize?: number;
  /** Default chunk-scan budget per continuation hop (default 64). */
  scanLimitChunks?: number;
  /** Default bucket count for `loadBuckets` (default 120). */
  bucketCount?: number;
  /** Defensive maximum continuation hops per scan or bucket load (default 256). */
  maxScanHops?: number;
  /** Default maximum full server pages scanned per invocation with a client-side `predicate` (default 8). */
  maxPredicatePages?: number;
  /** Receives errors thrown by `subscribe()` listeners. */
  onError?: ErrorSink;
}

/** Options for frame paging calls (`queryLatest`, `loadOlder`, `loadNewer`, `jumpToTime`). */
export interface CanQueryFetchOptions {
  pageSize?: number;
  scanLimitChunks?: number;
  /** Optional client-side frame matcher for criteria that cannot be safely narrowed on the server. */
  predicate?: CanFramePredicate;
  /** Maximum full server pages scanned in this invocation while `predicate` is active. */
  maxPredicatePages?: number;
}

/** Options for `loadBuckets`. */
export interface CanBucketsLoadOptions {
  bucketCount?: number;
  fromNs?: number;
  toNs?: number;
  scanLimitChunks?: number;
}

/** Options for `loadLatest`. */
export interface CanLatestLoadOptions {
  maxKeys?: number;
}

/** Public framework-independent CAN scrollback & query controller interface. */
export interface CanQueryController {
  /** Returns the current immutable query state snapshot. */
  state(): CanQueryState;
  /** Subscribes to state changes (does not fire immediately). Returns an unsubscribe function. */
  subscribe(listener: (state: CanQueryState) => void): () => void;
  /** Switches the active run ID, aborting any in-flight requests and resetting run-scoped state. */
  setRun(runId: string | null): void;
  /** Leaves scrollback mode, aborts any active query, and returns to following the live WS tail. */
  returnToLive(): void;
  /** Cancels the currently active frame query / sparse continuation scan without clearing partial results. */
  cancel(): void;
  /** Aborts all in-flight requests (summary, buckets, and frame queries). */
  dispose(): void;
  /** Fetches `GET api/runs/{run_id}/can/summary` and updates `retention` & `networkSummaries`. */
  refreshSummary(): Promise<CanRunSummaryResponse | null>;
  /** Fetches `GET api/runs/{run_id}/can/latest` and updates `latestEntries`, `latestOverflow`, and `retention`. */
  loadLatest(options?: CanLatestLoadOptions): Promise<CanLatestResponse | null>;
  /** Fetches `GET api/runs/{run_id}/can/buckets` (with cancellable continuation if `!complete`). */
  loadBuckets(
    filter?: CanFilterParams,
    options?: CanBucketsLoadOptions,
  ): Promise<CanBucketsResponse | null>;
  /** Enters scrollback mode and loads the newest matching page (`direction: 'backward'`). */
  queryLatest(filter?: CanFilterParams, options?: CanQueryFetchOptions): Promise<void>;
  /**
   * Loads older frames before the oldest frame in the current window (`direction: 'backward'`),
   * optionally seeding from the live WS window when transitioning out of `'live'` mode.
   * Trims the newest (far) end when exceeding `maxWindowRows`.
   */
  loadOlder(
    seedFrames?: readonly CanFrame[],
    options?: CanQueryFetchOptions & { filter?: CanFilterParams },
  ): Promise<number>;
  /**
   * Loads newer frames after the newest frame in the current window (`direction: 'forward'`).
   * Trims the oldest (far) end when exceeding `maxWindowRows`.
   */
  loadNewer(options?: CanQueryFetchOptions): Promise<number>;
  /**
   * Jumps directly to `targetMs` (e.g. clicking the overview density bar or opening a replay at
   * `?at=<ms>`) by querying forward from `targetMs` (falling back to backward up to `targetMs` if
   * nothing exists at or after `targetMs`).
   *
   * When `options.contextBefore` is a positive number, splits the page budget to also fetch up to
   * `contextBefore` matching frames strictly before the first forward frame so pre-focus context
   * is visible around `targetMs`.
   */
  jumpToTime(
    targetMs: number,
    options?: CanQueryFetchOptions & { filter?: CanFilterParams; contextBefore?: number },
  ): Promise<void>;
}

const EMPTY_FRAMES: readonly CanFrame[] = Object.freeze([]);
const EMPTY_BUCKETS: readonly CanBucketItem[] = Object.freeze([]);
const EMPTY_NETWORKS: readonly CanNetworkSummary[] = Object.freeze([]);
const EMPTY_LATEST_ENTRIES: readonly CanLatestEntry[] = Object.freeze([]);
const EMPTY_FILTER: Readonly<CanFilterParams> = Object.freeze({});

function isAbortError(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 0 && error.statusText === 'aborted';
  }
  return error instanceof Error && error.name === 'AbortError';
}

function cloneFilter(filter?: CanFilterParams): Readonly<CanFilterParams> {
  if (!filter) return EMPTY_FILTER;
  const out: CanFilterParams = {};
  if (filter.networks && filter.networks.length > 0) out.networks = [...filter.networks];
  if (filter.can_ids && filter.can_ids.length > 0) out.can_ids = [...filter.can_ids];
  if (filter.extended !== undefined) out.extended = filter.extended;
  if (filter.rtr !== undefined) out.rtr = filter.rtr;
  if (filter.fd !== undefined) out.fd = filter.fd;
  if (filter.pgns && filter.pgns.length > 0) out.pgns = [...filter.pgns];
  if (filter.sas && filter.sas.length > 0) out.sas = [...filter.sas];
  if (filter.das && filter.das.length > 0) out.das = [...filter.das];
  if (filter.da_kind !== undefined) out.da_kind = filter.da_kind;
  if (filter.from_ns !== undefined) out.from_ns = filter.from_ns;
  if (filter.to_ns !== undefined) out.to_ns = filter.to_ns;
  if (filter.from_ms !== undefined) out.from_ms = filter.from_ms;
  if (filter.to_ms !== undefined) out.to_ms = filter.to_ms;
  return Object.keys(out).length === 0 ? EMPTY_FILTER : Object.freeze(out);
}

function queryItemsToLazyFrames(items: readonly CanQueryFrameItem[]): CanFrame[] {
  if (items.length === 0) return [];
  const networkTable: string[] = [];
  const networkIndex = new Map<string, number>();
  const out = new Array<CanFrame>(items.length);
  let lastTimedAtMs: number | null = null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let netIdx = -1;
    if (item.network) {
      const existing = networkIndex.get(item.network);
      if (existing !== undefined) {
        netIdx = existing;
      } else {
        netIdx = networkTable.length;
        networkTable.push(item.network);
        networkIndex.set(item.network, netIdx);
      }
    }
    const finiteAtMs = item.at_ms !== null && Number.isFinite(item.at_ms) ? item.at_ms : null;
    const deltaMs =
      finiteAtMs !== null && lastTimedAtMs !== null ? finiteAtMs - lastTimedAtMs : null;
    if (finiteAtMs !== null) {
      lastTimedAtMs = finiteAtMs;
    }
    const flags =
      (item.extended ? CAN_FLAG_EXTENDED : 0) |
      (item.rtr ? CAN_FLAG_RTR : 0) |
      (item.fd ? CAN_FLAG_FD : 0);
    out[i] = createLazyCanFrame(
      {
        seq: item.seq,
        atMs: item.at_ms,
        deltaMs,
        netIdx,
        id: item.id,
        flags,
        dlc: item.dlc,
        dataHex: item.data,
      },
      networkTable,
    );
  }
  return out;
}

function canLatestApiEntriesToLatestEntries(
  items: readonly CanLatestApiEntry[],
): readonly CanLatestEntry[] {
  if (items.length === 0) return EMPTY_LATEST_ENTRIES;
  const networkTable: string[] = [];
  const networkIndex = new Map<string, number>();
  const out = new Array<CanLatestEntry>(items.length);
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    const item = entry.latest;
    let netIdx = -1;
    if (item.network) {
      const existing = networkIndex.get(item.network);
      if (existing !== undefined) {
        netIdx = existing;
      } else {
        netIdx = networkTable.length;
        networkTable.push(item.network);
        networkIndex.set(item.network, netIdx);
      }
    }
    const flags =
      (item.extended ? CAN_FLAG_EXTENDED : 0) |
      (item.rtr ? CAN_FLAG_RTR : 0) |
      (item.fd ? CAN_FLAG_FD : 0);
    const latestFrame = createLazyCanFrame(
      {
        seq: item.seq,
        atMs: item.at_ms,
        deltaMs: null,
        netIdx,
        id: item.id,
        flags,
        dlc: item.dlc,
        dataHex: item.data,
      },
      networkTable,
    );
    out[i] = buildCanLatestEntry({
      latestFrame,
      prevDataHex: entry.prev_data,
      prevDlc: entry.prev_dlc ?? null,
      count: entry.count,
      lastIntervalMs: entry.last_interval_ms,
      lastAtMs: entry.last_at_ms,
    });
  }
  return out;
}

function mergeFramesAscending(
  older: readonly CanFrame[],
  newer: readonly CanFrame[],
): readonly CanFrame[] {
  if (older.length === 0) return newer;
  if (newer.length === 0) return older;
  const bySeq = new Map<number, CanFrame>();
  for (const frame of older) bySeq.set(frame.seq, frame);
  for (const frame of newer) bySeq.set(frame.seq, frame);
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  // Recompute sequential deltaMs cleanly without touching lazy idHex/dataSpaced/j1939 getters.
  const networkTable: string[] = [];
  const networkIndex = new Map<string, number>();
  let lastTimedAtMs: number | null = null;
  const out = new Array<CanFrame>(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i];
    const finiteAtMs = f.atMs !== null && Number.isFinite(f.atMs) ? f.atMs : null;
    const expectedDelta =
      finiteAtMs !== null && lastTimedAtMs !== null ? finiteAtMs - lastTimedAtMs : null;
    if (finiteAtMs !== null) {
      lastTimedAtMs = finiteAtMs;
    }
    if (f.deltaMs === expectedDelta) {
      out[i] = f;
      continue;
    }
    let netIdx = -1;
    if (f.network) {
      const existing = networkIndex.get(f.network);
      if (existing !== undefined) {
        netIdx = existing;
      } else {
        netIdx = networkTable.length;
        networkTable.push(f.network);
        networkIndex.set(f.network, netIdx);
      }
    }
    const flags =
      (f.extended ? CAN_FLAG_EXTENDED : 0) | (f.rtr ? CAN_FLAG_RTR : 0) | (f.fd ? CAN_FLAG_FD : 0);
    out[i] = createLazyCanFrame(
      {
        seq: f.seq,
        atMs: f.atMs,
        deltaMs: expectedDelta,
        netIdx,
        id: f.id,
        flags,
        dlc: f.dlc,
        dataHex: f.dataHex,
      },
      networkTable,
    );
  }
  return out;
}

function mergeBucketResponses(
  base: CanBucketsResponse,
  next: CanBucketsResponse,
): CanBucketsResponse {
  if (base.buckets.length !== next.buckets.length) return next;
  const merged: CanBucketItem[] = new Array(base.buckets.length);
  for (let i = 0; i < base.buckets.length; i++) {
    const a = base.buckets[i];
    const b = next.buckets[i];
    const count = a.count + b.count;
    const firstSeq =
      a.first_seq > 0 && b.first_seq > 0
        ? Math.min(a.first_seq, b.first_seq)
        : a.first_seq || b.first_seq;
    const lastSeq = Math.max(a.last_seq, b.last_seq);
    merged[i] = {
      from_ns: a.from_ns,
      to_ns: a.to_ns,
      from_ms: a.from_ms,
      to_ms: a.to_ms,
      count,
      first_seq: firstSeq,
      last_seq: lastSeq,
    };
  }
  return {
    ...next,
    from_ns: base.from_ns,
    to_ns: base.to_ns,
    from_ms: base.from_ms,
    to_ms: base.to_ms,
    buckets: merged,
    approximate: base.approximate || next.approximate,
  };
}

function buildJumpForwardFilter(
  activeFilter: Readonly<CanFilterParams>,
  targetMs: number,
): CanFilterParams {
  const next: CanFilterParams = { ...activeFilter, from_ms: targetMs };
  delete next.from_ns;
  if (next.to_ms !== undefined && next.to_ms < targetMs) {
    delete next.to_ms;
  }
  if (next.to_ns !== undefined && next.to_ns < targetMs * 1e6) {
    delete next.to_ns;
  }
  return next;
}

function buildJumpBackwardFilter(
  activeFilter: Readonly<CanFilterParams>,
  targetMs: number,
): CanFilterParams {
  const next: CanFilterParams = { ...activeFilter, to_ms: targetMs };
  delete next.to_ns;
  if (next.from_ms !== undefined && next.from_ms > targetMs) {
    delete next.from_ms;
  }
  if (next.from_ns !== undefined && next.from_ns > targetMs * 1e6) {
    delete next.from_ns;
  }
  return next;
}

function stripTimeBounds(activeFilter: Readonly<CanFilterParams>): CanFilterParams {
  const next: CanFilterParams = { ...activeFilter };
  delete next.from_ns;
  delete next.from_ms;
  delete next.to_ns;
  delete next.to_ms;
  return next;
}

interface ScanAccumulation {
  readonly items: readonly CanQueryFrameItem[];
  readonly lastResponse: CanFramesQueryResponse | null;
  readonly nextCursor: number | null;
  readonly anyRequestedEvicted: boolean;
  readonly cancelled: boolean;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

class CanQueryControllerImpl implements CanQueryController {
  private readonly maxWindowRows: number;
  private readonly defaultPageSize: number;
  private readonly defaultScanLimitChunks: number;
  private readonly defaultBucketCount: number;
  private readonly maxScanHops: number;
  private readonly defaultMaxPredicatePages: number;
  private readonly store: Writable<CanQueryState>;

  private queryGen = 0;
  private queryAbort: AbortController | null = null;
  private activePredicate: CanFramePredicate | undefined = undefined;
  private olderCursorSeq: number | null = null;
  private newerCursorSeq: number | null = null;
  private summaryGen = 0;
  private summaryAbort: AbortController | null = null;
  private bucketsGen = 0;
  private bucketsAbort: AbortController | null = null;
  private latestGen = 0;
  private latestAbort: AbortController | null = null;
  private latestInFlight: Promise<CanLatestResponse | null> | null = null;
  private latestInFlightMaxKeys: number | undefined = undefined;

  constructor(
    private readonly client: CanQueryClient,
    options: CanQueryControllerOptions = {},
  ) {
    this.maxWindowRows =
      options.maxWindowRows !== undefined &&
      Number.isFinite(options.maxWindowRows) &&
      options.maxWindowRows > 0
        ? Math.floor(options.maxWindowRows)
        : MAX_WINDOW_ROWS;
    this.defaultPageSize =
      options.pageSize !== undefined && Number.isFinite(options.pageSize) && options.pageSize > 0
        ? Math.min(2_000, Math.floor(options.pageSize))
        : DEFAULT_CAN_QUERY_PAGE_SIZE;
    this.defaultScanLimitChunks =
      options.scanLimitChunks !== undefined &&
      Number.isFinite(options.scanLimitChunks) &&
      options.scanLimitChunks > 0
        ? Math.min(256, Math.floor(options.scanLimitChunks))
        : DEFAULT_CAN_SCAN_LIMIT_CHUNKS;
    this.defaultBucketCount =
      options.bucketCount !== undefined &&
      Number.isFinite(options.bucketCount) &&
      options.bucketCount > 0
        ? Math.min(500, Math.floor(options.bucketCount))
        : DEFAULT_CAN_BUCKET_COUNT;
    this.maxScanHops =
      options.maxScanHops !== undefined &&
      Number.isFinite(options.maxScanHops) &&
      options.maxScanHops > 0
        ? Math.floor(options.maxScanHops)
        : DEFAULT_CAN_MAX_SCAN_HOPS;
    this.defaultMaxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      DEFAULT_CAN_MAX_PREDICATE_PAGES,
    );
    this.store = new Writable<CanQueryState>(
      this.initialState(null),
      Object.is,
      options.onError ?? rethrowLater,
    );
  }

  state(): CanQueryState {
    return this.store.get();
  }

  subscribe(listener: (state: CanQueryState) => void): () => void {
    return this.store.subscribe(listener);
  }

  setRun(runId: string | null): void {
    const normalized = runId && runId.length > 0 ? runId : null;
    if (normalized === this.store.get().runId) return;
    this.abortAll();
    this.activePredicate = undefined;
    this.olderCursorSeq = null;
    this.newerCursorSeq = null;
    this.store.set(this.initialState(normalized));
  }

  returnToLive(): void {
    this.abortQuery();
    this.activePredicate = undefined;
    this.olderCursorSeq = null;
    this.newerCursorSeq = null;
    const prev = this.store.get();
    if (
      prev.mode === 'live' &&
      prev.frames.length === 0 &&
      !prev.loading &&
      prev.progress === null &&
      !prev.requestedEvicted &&
      prev.error === null
    ) {
      return;
    }
    this.patch({
      mode: 'live',
      filter: EMPTY_FILTER,
      frames: EMPTY_FRAMES,
      hasOlder: false,
      hasNewer: false,
      loading: false,
      progress: null,
      requestedEvicted: false,
      error: null,
    });
  }

  cancel(): void {
    this.abortQuery();
    const prev = this.store.get();
    if (!prev.loading && prev.progress === null) return;
    this.patch({ loading: false, progress: null });
  }

  dispose(): void {
    this.abortAll();
  }

  async refreshSummary(): Promise<CanRunSummaryResponse | null> {
    const runId = this.store.get().runId;
    if (runId === null) return null;
    this.abortSummary();
    const gen = ++this.summaryGen;
    const ac = new AbortController();
    this.summaryAbort = ac;
    try {
      const resp = await this.client.getCanSummary(runId, { signal: ac.signal });
      if (gen !== this.summaryGen || this.store.get().runId !== runId) return null;
      this.patch({
        retention: resp.retention,
        networkSummaries: resp.networks,
      });
      return resp;
    } catch (error) {
      if (isAbortError(error) || gen !== this.summaryGen) return null;
      return null;
    } finally {
      if (this.summaryAbort === ac) this.summaryAbort = null;
    }
  }

  async loadLatest(options: CanLatestLoadOptions = {}): Promise<CanLatestResponse | null> {
    const runId = this.store.get().runId;
    if (runId === null || typeof this.client.getCanLatest !== 'function') return null;
    const maxKeys =
      options.maxKeys !== undefined && Number.isFinite(options.maxKeys) && options.maxKeys >= 1
        ? Math.floor(options.maxKeys)
        : undefined;
    if (this.latestInFlight !== null && this.latestInFlightMaxKeys === maxKeys) {
      return this.latestInFlight;
    }
    this.abortLatest();
    const gen = ++this.latestGen;
    const ac = new AbortController();
    this.latestAbort = ac;
    this.latestInFlightMaxKeys = maxKeys;
    this.patch({ latestLoading: true, latestError: null });
    if (gen !== this.latestGen || this.store.get().runId !== runId) {
      return null;
    }

    let settled = false;
    const promise = (async (): Promise<CanLatestResponse | null> => {
      try {
        if (gen !== this.latestGen || this.store.get().runId !== runId) return null;
        const reqOpts =
          maxKeys !== undefined ? { signal: ac.signal, max_keys: maxKeys } : { signal: ac.signal };
        const resp = await this.client.getCanLatest!(runId, reqOpts);
        if (gen !== this.latestGen || this.store.get().runId !== runId) return null;
        this.patch({
          retention: resp.retention,
          latestEntries: canLatestApiEntriesToLatestEntries(resp.entries),
          latestOverflow: resp.overflow,
          latestLoading: false,
          latestLoaded: true,
          latestError: null,
        });
        return resp;
      } catch (error) {
        if (gen !== this.latestGen || this.store.get().runId !== runId) {
          return null;
        }
        this.patch({
          latestLoading: false,
          latestLoaded: false,
          latestError: errorMessage(error),
        });
        return null;
      } finally {
        settled = true;
        if (this.latestAbort === ac) this.latestAbort = null;
        if (gen === this.latestGen) {
          this.latestInFlight = null;
          this.latestInFlightMaxKeys = undefined;
        }
      }
    })();

    if (!settled && gen === this.latestGen) {
      this.latestInFlight = promise;
    }
    return promise;
  }

  async loadBuckets(
    filter?: CanFilterParams,
    options: CanBucketsLoadOptions = {},
  ): Promise<CanBucketsResponse | null> {
    const runId = this.store.get().runId;
    if (runId === null) return null;
    this.abortBuckets();
    const gen = ++this.bucketsGen;
    const ac = new AbortController();
    this.bucketsAbort = ac;
    this.patch({ bucketsLoading: true });

    const cleanFilter = cloneFilter(filter);
    const bucketCount = options.bucketCount ?? this.defaultBucketCount;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    let pinnedFromNs = options.fromNs;
    let pinnedToNs = options.toNs;
    let afterSeq: number | undefined;
    let combined: CanBucketsResponse | null = null;
    let hops = 0;

    try {
      while (!ac.signal.aborted && gen === this.bucketsGen && hops < this.maxScanHops) {
        hops += 1;
        const params: CanBucketsQueryParams = {
          ...cleanFilter,
          bucket_count: bucketCount,
          scan_limit_chunks: scanLimitChunks,
          ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
        };
        if (pinnedFromNs !== undefined) {
          delete params.from_ms;
          params.from_ns = pinnedFromNs;
        }
        if (pinnedToNs !== undefined) {
          delete params.to_ms;
          params.to_ns = pinnedToNs;
        }
        const resp = await this.client.getCanBuckets(runId, params, { signal: ac.signal });
        if (gen !== this.bucketsGen || this.store.get().runId !== runId) return null;
        if (combined === null) {
          if (pinnedFromNs === undefined) pinnedFromNs = resp.from_ns;
          if (pinnedToNs === undefined) pinnedToNs = resp.to_ns;
          combined = resp;
        } else {
          combined = mergeBucketResponses(combined, resp);
        }
        this.patch({
          retention: combined.retention,
          buckets: combined.buckets,
          bucketsRangeMs:
            combined.buckets.length > 0 ? { fromMs: combined.from_ms, toMs: combined.to_ms } : null,
          bucketsApproximate: combined.approximate,
        });
        const nextCursor = resp.cursor_seq;
        const monotonic =
          nextCursor !== null &&
          nextCursor >= 1 &&
          (afterSeq === undefined || nextCursor > afterSeq);
        if (resp.complete || !monotonic) {
          break;
        }
        afterSeq = nextCursor;
      }
      if (gen === this.bucketsGen) {
        this.patch({ bucketsLoading: false });
      }
      return combined;
    } catch (error) {
      if (isAbortError(error) || gen !== this.bucketsGen) return null;
      this.patch({ bucketsLoading: false });
      return null;
    } finally {
      if (this.bucketsAbort === ac) this.bucketsAbort = null;
    }
  }

  async queryLatest(filter?: CanFilterParams, options: CanQueryFetchOptions = {}): Promise<void> {
    const runId = this.store.get().runId;
    if (runId === null) return;
    const cleanFilter = cloneFilter(filter);
    const activePredicate = options.predicate;
    this.activePredicate = activePredicate;
    this.olderCursorSeq = null;
    this.newerCursorSeq = null;
    const { gen, ac } = this.startQuery({
      mode: 'scrollback',
      filter: cleanFilter,
      frames: EMPTY_FRAMES,
      hasOlder: false,
      hasNewer: false,
      error: null,
      requestedEvicted: false,
    });
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );

    try {
      const scan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: cleanFilter,
        predicate: activePredicate,
        direction: 'backward',
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        onHop: (partial) => {
          const partialFrames = this.trimNewest(queryItemsToLazyFrames(partial.items));
          this.olderCursorSeq = partial.nextCursor;
          return {
            frames: partialFrames,
            hasOlder: partial.nextCursor !== null,
            hasNewer: false,
          };
        },
      });
      if (gen !== this.queryGen || this.store.get().runId !== runId) return;
      const rawFrames = queryItemsToLazyFrames(scan.items);
      const trimmed = rawFrames.length > this.maxWindowRows;
      const frames = this.trimNewest(rawFrames);
      const last = scan.lastResponse;
      const retention = last ? last.retention : this.store.get().retention;
      const nextOlderCursor = trimmed
        ? frames[0].seq
        : (scan.nextCursor ?? (frames.length > 0 ? frames[0].seq : null));
      const hasOlder =
        trimmed ||
        Boolean(
          last &&
          (last.has_more || (last.scan_limited && last.cursor_seq !== 0)) &&
          nextOlderCursor !== null &&
          (retention === null ||
            retention.oldest_seq === 0 ||
            nextOlderCursor > retention.oldest_seq),
        );
      this.olderCursorSeq = hasOlder ? nextOlderCursor : null;
      this.newerCursorSeq = null;
      this.patch({
        frames,
        hasOlder,
        hasNewer: false,
        loading: false,
        progress: null,
        retention,
        requestedEvicted: scan.anyRequestedEvicted,
        error: null,
      });
    } catch (error) {
      this.handleQueryError(gen, error);
    } finally {
      if (this.queryAbort === ac) this.queryAbort = null;
    }
  }

  async loadOlder(
    seedFrames?: readonly CanFrame[],
    options: CanQueryFetchOptions & { filter?: CanFilterParams } = {},
  ): Promise<number> {
    const prev = this.store.get();
    const runId = prev.runId;
    if (runId === null) return 0;

    let baseFrames = prev.frames;
    let activeFilter = prev.filter;
    let activePredicate = this.activePredicate;
    let oldestSeq: number | undefined;
    if (prev.mode === 'live') {
      baseFrames = seedFrames && seedFrames.length > 0 ? this.trimNewest(seedFrames) : EMPTY_FRAMES;
      activeFilter = options.filter !== undefined ? cloneFilter(options.filter) : EMPTY_FILTER;
      activePredicate = options.predicate;
      oldestSeq = baseFrames.length > 0 ? baseFrames[0].seq : undefined;
      this.newerCursorSeq = null;
    } else {
      if ('predicate' in options) {
        activePredicate = options.predicate;
      }
      oldestSeq = this.olderCursorSeq ?? (baseFrames.length > 0 ? baseFrames[0].seq : undefined);
    }
    if (oldestSeq !== undefined && oldestSeq <= 1) {
      this.olderCursorSeq = null;
      if (prev.mode === 'scrollback' && prev.hasOlder) {
        this.patch({ hasOlder: false });
      }
      return 0;
    }

    this.activePredicate = activePredicate;
    const { gen, ac } = this.startQuery({
      mode: 'scrollback',
      filter: activeFilter,
      frames: baseFrames,
      error: null,
    });
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );

    const mergeOlder = (items: readonly CanQueryFrameItem[]) => {
      const fetched = queryItemsToLazyFrames(items);
      const merged = mergeFramesAscending(fetched, baseFrames);
      let trimmedNewer = false;
      let nextFrames = merged;
      if (merged.length > this.maxWindowRows) {
        nextFrames = merged.slice(0, this.maxWindowRows);
        trimmedNewer = true;
      }
      return { fetched, nextFrames, trimmedNewer };
    };

    try {
      const scan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: activeFilter,
        predicate: activePredicate,
        direction: 'backward',
        beforeSeq: oldestSeq,
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        onHop: (partial) => {
          const { nextFrames, trimmedNewer } = mergeOlder(partial.items);
          this.olderCursorSeq = partial.nextCursor;
          if (trimmedNewer && nextFrames.length > 0) {
            this.newerCursorSeq = nextFrames[nextFrames.length - 1].seq;
          }
          return {
            frames: nextFrames,
            hasOlder: partial.nextCursor !== null,
            hasNewer: prev.hasNewer || trimmedNewer,
          };
        },
      });
      if (gen !== this.queryGen || this.store.get().runId !== runId) return 0;

      const { fetched, nextFrames, trimmedNewer } = mergeOlder(scan.items);
      const last = scan.lastResponse;
      const retention = last ? last.retention : this.store.get().retention;
      const nextOlderCursor = scan.nextCursor ?? (nextFrames.length > 0 ? nextFrames[0].seq : null);
      const hasOlder = Boolean(
        last &&
        (last.has_more || (last.scan_limited && last.cursor_seq !== 0)) &&
        nextOlderCursor !== null &&
        (retention === null ||
          retention.oldest_seq === 0 ||
          nextOlderCursor > retention.oldest_seq),
      );
      this.olderCursorSeq = hasOlder ? nextOlderCursor : null;
      if (trimmedNewer && nextFrames.length > 0) {
        this.newerCursorSeq = nextFrames[nextFrames.length - 1].seq;
      }
      this.patch({
        frames: nextFrames,
        hasOlder,
        hasNewer: prev.hasNewer || trimmedNewer,
        loading: false,
        progress: null,
        retention,
        requestedEvicted: prev.requestedEvicted || scan.anyRequestedEvicted,
        error: null,
      });
      return fetched.length;
    } catch (error) {
      this.handleQueryError(gen, error);
      return 0;
    } finally {
      if (this.queryAbort === ac) this.queryAbort = null;
    }
  }

  async loadNewer(options: CanQueryFetchOptions = {}): Promise<number> {
    const prev = this.store.get();
    const runId = prev.runId;
    if (runId === null) return 0;
    const baseFrames = prev.frames;
    const activePredicate = 'predicate' in options ? options.predicate : this.activePredicate;
    this.activePredicate = activePredicate;
    const newestSeq =
      this.newerCursorSeq ?? (baseFrames.length > 0 ? baseFrames[baseFrames.length - 1].seq : 0);

    const { gen, ac } = this.startQuery({
      mode: 'scrollback',
      error: null,
    });
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );

    const mergeNewer = (items: readonly CanQueryFrameItem[]) => {
      const fetched = queryItemsToLazyFrames(items);
      const merged = mergeFramesAscending(baseFrames, fetched);
      let trimmedOlder = false;
      let nextFrames = merged;
      if (merged.length > this.maxWindowRows) {
        nextFrames = merged.slice(merged.length - this.maxWindowRows);
        trimmedOlder = true;
      }
      return { fetched, nextFrames, trimmedOlder };
    };

    try {
      const scan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: prev.filter,
        predicate: activePredicate,
        direction: 'forward',
        afterSeq: newestSeq,
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        onHop: (partial) => {
          const { nextFrames, trimmedOlder } = mergeNewer(partial.items);
          this.newerCursorSeq = partial.nextCursor;
          if (trimmedOlder && nextFrames.length > 0) {
            this.olderCursorSeq = nextFrames[0].seq;
          }
          return {
            frames: nextFrames,
            hasOlder: prev.hasOlder || trimmedOlder,
            hasNewer: partial.nextCursor !== null,
          };
        },
      });
      if (gen !== this.queryGen || this.store.get().runId !== runId) return 0;

      const { fetched, nextFrames, trimmedOlder } = mergeNewer(scan.items);
      const last = scan.lastResponse;
      const nextNewerCursor =
        scan.nextCursor ?? (nextFrames.length > 0 ? nextFrames[nextFrames.length - 1].seq : null);
      const hasNewer = Boolean(
        last &&
        (last.has_more || (last.scan_limited && last.cursor_seq !== 0)) &&
        nextNewerCursor !== null,
      );
      if (trimmedOlder && nextFrames.length > 0) {
        this.olderCursorSeq = nextFrames[0].seq;
      }
      this.newerCursorSeq = hasNewer ? nextNewerCursor : null;
      this.patch({
        frames: nextFrames,
        hasOlder: prev.hasOlder || trimmedOlder,
        hasNewer,
        loading: false,
        progress: null,
        retention: last ? last.retention : prev.retention,
        requestedEvicted: prev.requestedEvicted || scan.anyRequestedEvicted,
        error: null,
      });
      return fetched.length;
    } catch (error) {
      this.handleQueryError(gen, error);
      return 0;
    } finally {
      if (this.queryAbort === ac) this.queryAbort = null;
    }
  }

  async jumpToTime(
    targetMs: number,
    options: CanQueryFetchOptions & { filter?: CanFilterParams; contextBefore?: number } = {},
  ): Promise<void> {
    const runId = this.store.get().runId;
    if (runId === null || !Number.isFinite(targetMs)) return;
    const activeFilter =
      options.filter !== undefined ? cloneFilter(options.filter) : this.store.get().filter;
    const activePredicate =
      'predicate' in options
        ? options.predicate
        : options.filter !== undefined
          ? undefined
          : this.activePredicate;
    this.activePredicate = activePredicate;
    this.olderCursorSeq = null;
    this.newerCursorSeq = null;
    const cleanTargetMs = Math.max(0, targetMs);
    const { gen, ac } = this.startQuery({
      mode: 'scrollback',
      filter: activeFilter,
      frames: EMPTY_FRAMES,
      hasOlder: false,
      hasNewer: false,
      error: null,
      requestedEvicted: false,
    });
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );
    const rawContextBefore =
      options.contextBefore !== undefined &&
      Number.isFinite(options.contextBefore) &&
      options.contextBefore > 0
        ? Math.floor(options.contextBefore)
        : 0;
    const beforeBudget =
      rawContextBefore > 0
        ? Math.min(rawContextBefore, Math.max(0, pageSize - 1), Math.max(0, this.maxWindowRows - 1))
        : 0;
    const forwardPageSize = beforeBudget > 0 ? Math.max(1, pageSize - beforeBudget) : pageSize;

    try {
      const forwardFilter = buildJumpForwardFilter(activeFilter, cleanTargetMs);
      const forwardScan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: forwardFilter,
        predicate: activePredicate,
        direction: 'forward',
        pageSize: forwardPageSize,
        scanLimitChunks,
        maxPredicatePages,
        onHop: (partial) => {
          this.newerCursorSeq = partial.nextCursor;
          return {
            frames: this.trimOldest(queryItemsToLazyFrames(partial.items)),
            hasNewer: partial.nextCursor !== null,
          };
        },
      });
      if (gen !== this.queryGen || this.store.get().runId !== runId) return;

      const forwardLast = forwardScan.lastResponse;
      const forwardHasNewer = Boolean(
        forwardLast &&
        (forwardLast.has_more || (forwardLast.scan_limited && forwardLast.cursor_seq !== 0)) &&
        (forwardScan.nextCursor !== null || forwardScan.items.length > 0),
      );

      if (forwardScan.items.length === 0 && !forwardScan.cancelled) {
        const backwardFilter = buildJumpBackwardFilter(activeFilter, cleanTargetMs);
        const backwardScan = await this.runScanLoop(runId, gen, ac.signal, {
          filter: backwardFilter,
          predicate: activePredicate,
          direction: 'backward',
          pageSize,
          scanLimitChunks,
          maxPredicatePages,
          onHop: (partial) => {
            this.olderCursorSeq = partial.nextCursor;
            return {
              frames: this.trimNewest(queryItemsToLazyFrames(partial.items)),
              hasOlder: partial.nextCursor !== null,
            };
          },
        });
        if (gen !== this.queryGen || this.store.get().runId !== runId) return;

        const rawFrames = queryItemsToLazyFrames(backwardScan.items);
        const trimmed = rawFrames.length > this.maxWindowRows;
        const frames = this.trimNewest(rawFrames);
        const last = backwardScan.lastResponse;
        const retention = last ? last.retention : this.store.get().retention;
        const newestLoaded = frames.length > 0 ? frames[frames.length - 1].seq : 0;
        const latestAvailable = retention?.latest_seq ?? 0;
        const nextOlderCursor = trimmed
          ? frames[0].seq
          : (backwardScan.nextCursor ?? (frames.length > 0 ? frames[0].seq : null));
        const hasOlder =
          trimmed ||
          Boolean(
            last &&
            (last.has_more || (last.scan_limited && last.cursor_seq !== 0)) &&
            nextOlderCursor !== null &&
            (retention === null ||
              retention.oldest_seq === 0 ||
              nextOlderCursor > retention.oldest_seq),
          );
        const hasNewer = forwardHasNewer || (newestLoaded > 0 && newestLoaded < latestAvailable);
        this.olderCursorSeq = hasOlder ? nextOlderCursor : null;
        this.newerCursorSeq = hasNewer
          ? forwardHasNewer && forwardScan.nextCursor !== null
            ? forwardScan.nextCursor
            : newestLoaded > 0
              ? newestLoaded
              : null
          : null;

        this.patch({
          frames,
          hasOlder,
          hasNewer,
          loading: false,
          progress: null,
          retention,
          requestedEvicted: forwardScan.anyRequestedEvicted || backwardScan.anyRequestedEvicted,
          error: null,
        });
        return;
      }

      const forwardFrames = queryItemsToLazyFrames(forwardScan.items);
      const forwardRetention = forwardLast ? forwardLast.retention : this.store.get().retention;
      const firstForwardSeq = forwardFrames.length > 0 ? forwardFrames[0].seq : 0;
      const oldestAvailableBefore =
        forwardRetention && forwardRetention.oldest_seq > 0 ? forwardRetention.oldest_seq : 1;

      if (
        beforeBudget > 0 &&
        !forwardScan.cancelled &&
        forwardFrames.length > 0 &&
        firstForwardSeq > oldestAvailableBefore
      ) {
        const beforeFilter = stripTimeBounds(activeFilter);
        const boundBeforeFrames = (items: readonly CanQueryFrameItem[]) => {
          const lazy = queryItemsToLazyFrames(items);
          if (lazy.length <= beforeBudget) {
            return { frames: lazy, trimmedOlder: false };
          }
          const sorted = [...lazy].sort((a, b) => a.seq - b.seq);
          return {
            frames: sorted.slice(sorted.length - beforeBudget),
            trimmedOlder: true,
          };
        };

        const beforeScan = await this.runScanLoop(runId, gen, ac.signal, {
          filter: beforeFilter,
          predicate: activePredicate,
          direction: 'backward',
          beforeSeq: firstForwardSeq,
          pageSize: beforeBudget,
          scanLimitChunks,
          maxPredicatePages,
          onHop: (partial) => {
            this.olderCursorSeq = partial.nextCursor;
            if (partial.items.length === 0) return undefined;
            const { frames: boundedBefore } = boundBeforeFrames(partial.items);
            const mergedPartial = mergeFramesAscending(boundedBefore, forwardFrames);
            const trimmedPartial = mergedPartial.length > this.maxWindowRows;
            return {
              frames: this.trimOldest(mergedPartial),
              hasOlder: true,
              hasNewer: trimmedPartial || forwardHasNewer,
            };
          },
        });
        if (gen !== this.queryGen || this.store.get().runId !== runId) return;

        const { frames: boundedBefore, trimmedOlder } = boundBeforeFrames(beforeScan.items);
        const merged = mergeFramesAscending(boundedBefore, forwardFrames);
        const trimmedNewer = merged.length > this.maxWindowRows;
        const frames = this.trimOldest(merged);
        const beforeLast = beforeScan.lastResponse;
        const retention = beforeLast ? beforeLast.retention : forwardRetention;
        const oldestAvailable = retention && retention.oldest_seq > 0 ? retention.oldest_seq : 1;
        const nextOlderCursor = trimmedOlder
          ? frames[0].seq
          : (beforeScan.nextCursor ?? (frames.length > 0 ? frames[0].seq : null));
        const hasOlder =
          trimmedOlder ||
          (Boolean(
            beforeLast &&
            (beforeLast.has_more || (beforeLast.scan_limited && beforeLast.cursor_seq !== 0)),
          ) &&
            nextOlderCursor !== null &&
            nextOlderCursor > oldestAvailable);
        const hasNewer = trimmedNewer || forwardHasNewer;
        this.olderCursorSeq = hasOlder ? nextOlderCursor : null;
        this.newerCursorSeq = hasNewer
          ? trimmedNewer
            ? frames[frames.length - 1].seq
            : (forwardScan.nextCursor ?? (frames.length > 0 ? frames[frames.length - 1].seq : null))
          : null;

        this.patch({
          frames,
          hasOlder,
          hasNewer,
          loading: false,
          progress: null,
          retention,
          requestedEvicted: forwardScan.anyRequestedEvicted || beforeScan.anyRequestedEvicted,
          error: null,
        });
        return;
      }

      const trimmed = forwardFrames.length > this.maxWindowRows;
      const frames = this.trimOldest(forwardFrames);
      const oldestLoaded = frames.length > 0 ? frames[0].seq : 0;
      const hasOlder = oldestLoaded > oldestAvailableBefore;
      const hasNewer = trimmed || forwardHasNewer;
      this.olderCursorSeq = hasOlder ? oldestLoaded : null;
      this.newerCursorSeq = hasNewer
        ? trimmed
          ? frames[frames.length - 1].seq
          : (forwardScan.nextCursor ?? (frames.length > 0 ? frames[frames.length - 1].seq : null))
        : null;

      this.patch({
        frames,
        hasOlder,
        hasNewer,
        loading: false,
        progress: null,
        retention: forwardRetention,
        requestedEvicted: forwardScan.anyRequestedEvicted,
        error: null,
      });
    } catch (error) {
      this.handleQueryError(gen, error);
    } finally {
      if (this.queryAbort === ac) this.queryAbort = null;
    }
  }

  // --- Internal Scan Loop & State Helpers ------------------------------------------------------

  private async runScanLoop(
    runId: string,
    gen: number,
    signal: AbortSignal,
    spec: {
      filter: CanFilterParams;
      predicate?: CanFramePredicate;
      direction: CanScanDirection;
      afterSeq?: number;
      beforeSeq?: number;
      pageSize: number;
      scanLimitChunks: number;
      maxPredicatePages: number;
      onHop?: (partial: ScanAccumulation) => Partial<CanQueryState> | void;
    },
  ): Promise<ScanAccumulation> {
    const collected: CanQueryFrameItem[] = [];
    let afterSeq = spec.afterSeq;
    let beforeSeq = spec.beforeSeq;
    let lastResponse: CanFramesQueryResponse | null = null;
    let nextCursor: number | null = null;
    let anyRequestedEvicted = false;
    let scannedChunks = 0;
    let skippedChunks = 0;
    let totalChunksInRange = 0;
    let hops = 0;
    let predicatePages = 0;

    while (!signal.aborted && gen === this.queryGen && hops < this.maxScanHops) {
      hops += 1;
      const remaining =
        spec.predicate !== undefined
          ? spec.pageSize
          : Math.max(1, spec.pageSize - collected.length);
      const params: CanFramesQueryParams = {
        ...spec.filter,
        direction: spec.direction,
        limit: remaining,
        scan_limit_chunks: spec.scanLimitChunks,
        ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
        ...(beforeSeq !== undefined ? { before_seq: beforeSeq } : {}),
      };

      const resp = await this.client.queryCanFrames(runId, params, { signal });
      if (gen !== this.queryGen || signal.aborted) {
        return { items: collected, lastResponse, nextCursor, anyRequestedEvicted, cancelled: true };
      }

      lastResponse = resp;
      if (resp.requested_evicted) anyRequestedEvicted = true;
      scannedChunks += resp.scanned_chunks;
      skippedChunks += resp.skipped_chunks;
      if (totalChunksInRange === 0) {
        totalChunksInRange = resp.total_chunks_in_range;
      } else {
        totalChunksInRange = Math.max(totalChunksInRange, scannedChunks + skippedChunks);
      }

      if (resp.items.length > 0) {
        let accepted: readonly CanQueryFrameItem[] = resp.items;
        if (spec.predicate !== undefined) {
          const lazyFrames = queryItemsToLazyFrames(resp.items);
          const filtered: CanQueryFrameItem[] = [];
          for (let i = 0; i < resp.items.length; i++) {
            if (spec.predicate(lazyFrames[i])) {
              filtered.push(resp.items[i]);
            }
          }
          accepted = filtered;
        }
        if (accepted.length > 0) {
          if (spec.direction === 'backward') {
            // Each backward hop returns older items (already ascending); prepend before newer hops.
            collected.unshift(...accepted);
          } else {
            collected.push(...accepted);
          }
        }
      }

      if (!resp.scan_limited) {
        predicatePages += 1;
      }

      const rawCursor =
        resp.cursor_seq !== null
          ? resp.cursor_seq
          : resp.items.length > 0
            ? spec.direction === 'backward'
              ? resp.items[0].seq
              : resp.items[resp.items.length - 1].seq
            : null;
      const hasMoreAfterHop = resp.has_more || (resp.scan_limited && resp.cursor_seq !== 0);
      nextCursor = hasMoreAfterHop && rawCursor !== null && rawCursor >= 1 ? rawCursor : null;

      const cursorAdvances =
        spec.direction === 'backward'
          ? nextCursor !== null && (beforeSeq === undefined || nextCursor < beforeSeq)
          : nextCursor !== null && (afterSeq === undefined || nextCursor > afterSeq);

      const shouldContinue =
        (resp.scan_limited || (spec.predicate !== undefined && resp.has_more)) &&
        cursorAdvances &&
        collected.length < spec.pageSize &&
        hops < this.maxScanHops &&
        (spec.predicate === undefined ||
          resp.scan_limited ||
          predicatePages < spec.maxPredicatePages);

      if (!shouldContinue) {
        break;
      }

      if (spec.direction === 'backward') {
        beforeSeq = nextCursor!;
      } else {
        afterSeq = nextCursor!;
      }

      const partialUpdate = spec.onHop?.({
        items: collected,
        lastResponse,
        nextCursor,
        anyRequestedEvicted,
        cancelled: false,
      });

      this.patch({
        ...(partialUpdate ?? {}),
        retention: resp.retention,
        requestedEvicted: this.store.get().requestedEvicted || anyRequestedEvicted,
        progress: {
          active: true,
          direction: spec.direction,
          scannedChunks,
          skippedChunks,
          totalChunksInRange,
          cursorSeq: nextCursor,
        },
      });
    }

    return {
      items: collected,
      lastResponse,
      nextCursor,
      anyRequestedEvicted,
      cancelled: signal.aborted,
    };
  }

  private startQuery(partial: Partial<CanQueryState>): { gen: number; ac: AbortController } {
    this.abortQuery();
    const gen = ++this.queryGen;
    const ac = new AbortController();
    this.queryAbort = ac;
    this.patch({
      ...partial,
      loading: true,
      progress: null,
    });
    return { gen, ac };
  }

  private handleQueryError(gen: number, error: unknown): void {
    if (gen !== this.queryGen) return;
    if (isAbortError(error)) {
      this.patch({ loading: false, progress: null });
      return;
    }
    this.patch({
      loading: false,
      progress: null,
      error: errorMessage(error),
    });
  }

  private trimOldest(frames: readonly CanFrame[]): readonly CanFrame[] {
    if (frames.length <= this.maxWindowRows) return frames;
    return frames.slice(0, this.maxWindowRows);
  }

  private trimNewest(frames: readonly CanFrame[]): readonly CanFrame[] {
    if (frames.length <= this.maxWindowRows) return frames;
    return frames.slice(frames.length - this.maxWindowRows);
  }

  private abortQuery(): void {
    this.queryGen += 1;
    if (this.queryAbort) {
      this.queryAbort.abort();
      this.queryAbort = null;
    }
  }

  private abortSummary(): void {
    this.summaryGen += 1;
    if (this.summaryAbort) {
      this.summaryAbort.abort();
      this.summaryAbort = null;
    }
  }

  private abortBuckets(): void {
    this.bucketsGen += 1;
    if (this.bucketsAbort) {
      this.bucketsAbort.abort();
      this.bucketsAbort = null;
    }
  }

  private abortLatest(): void {
    this.latestGen += 1;
    this.latestInFlight = null;
    this.latestInFlightMaxKeys = undefined;
    if (this.latestAbort) {
      this.latestAbort.abort();
      this.latestAbort = null;
    }
  }

  private abortAll(): void {
    this.abortQuery();
    this.abortSummary();
    this.abortBuckets();
    this.abortLatest();
  }

  private patch(update: Partial<CanQueryState>): void {
    this.store.set({ ...this.store.get(), ...update });
  }

  private initialState(runId: string | null): CanQueryState {
    return {
      runId,
      mode: 'live',
      filter: EMPTY_FILTER,
      frames: EMPTY_FRAMES,
      hasOlder: false,
      hasNewer: false,
      loading: false,
      progress: null,
      retention: null,
      networkSummaries: EMPTY_NETWORKS,
      requestedEvicted: false,
      buckets: EMPTY_BUCKETS,
      bucketsRangeMs: null,
      bucketsLoading: false,
      bucketsApproximate: false,
      latestEntries: EMPTY_LATEST_ENTRIES,
      latestOverflow: 0,
      latestLoading: false,
      latestLoaded: false,
      latestError: null,
      error: null,
    };
  }
}

/**
 * Creates a platform-agnostic headless CAN scrollback & query controller backed by `client`.
 */
export function createCanQueryController(
  client: CanQueryClient,
  options?: CanQueryControllerOptions,
): CanQueryController {
  return new CanQueryControllerImpl(client, options);
}
