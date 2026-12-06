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
  CanJ1939MessageDetailResponse,
  CanJ1939MessageFilterParams,
  CanJ1939MessageItem,
  CanJ1939MessagesQueryParams,
  CanJ1939MessagesResponse,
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

/** Pure client-side reconstructed J1939 message predicate (e.g. free-text payload search). */
export type CanJ1939MessagePredicate = (message: CanJ1939MessageItem) => boolean;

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
  /** Active server-side J1939 reconstructed message filter. */
  readonly j1939Filter: Readonly<CanJ1939MessageFilterParams>;
  /** Bounded sliding window of reconstructed J1939 messages in strictly ascending `(at_ns, first_seq)` order. */
  readonly j1939Messages: readonly CanJ1939MessageItem[];
  /** True when older reconstructed J1939 messages before the current window may exist on the server. */
  readonly j1939HasOlder: boolean;
  /** True when newer reconstructed J1939 messages after the current window may exist on the server. */
  readonly j1939HasNewer: boolean;
  /** True while a non-silent J1939 message query or continuation scan is in flight. */
  readonly j1939Loading: boolean;
  /** True after at least one J1939 message query succeeded for the current run. */
  readonly j1939Loaded: boolean;
  /** Non-null while a multi-hop `scan_limited` J1939 scan is advancing across chunks. */
  readonly j1939Progress: CanQueryProgress | null;
  /** True when the last J1939 query targeted history already evicted from the server ring buffer. */
  readonly j1939RequestedEvicted: boolean;
  /** Non-J1939 frames (11-bit, RTR, FD, DLC>8) skipped during the last J1939 query. */
  readonly j1939SkippedNonJ1939Frames: number;
  /** True when the backend reported HTTP 400 `unsupported` for J1939 reconstruction (degraded mode). */
  readonly j1939Unsupported: boolean;
  /** Optional machine-readable reason accompanying `j1939Unsupported` (e.g. `'grpc-connecting'`, `'inline-timeline'`). */
  readonly j1939UnsupportedReason: string | null;
  /** Last non-cancellation, non-unsupported error message from J1939 message queries. */
  readonly j1939Error: string | null;
  /** Currently loaded J1939 message detail (constituent raw frames), or `null`. */
  readonly j1939Detail: CanJ1939MessageDetailResponse | null;
  /** Canonical `first_seq` currently requested or displayed in `j1939Detail`. */
  readonly j1939DetailSeq: number | null;
  /** True while `loadJ1939Detail()` is in flight. */
  readonly j1939DetailLoading: boolean;
  /** Last non-cancellation error message from `loadJ1939Detail()`. */
  readonly j1939DetailError: string | null;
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
  queryCanJ1939Messages?(
    runId: string,
    params?: CanJ1939MessagesQueryParams,
    options?: CanRequestOptions,
  ): Promise<CanJ1939MessagesResponse>;
  getCanJ1939MessageDetail?(
    runId: string,
    seq: number,
    options?: CanRequestOptions,
  ): Promise<CanJ1939MessageDetailResponse>;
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

/** Options for reconstructed J1939 message paging calls. */
export interface CanJ1939QueryFetchOptions {
  pageSize?: number;
  scanLimitChunks?: number;
  /** Optional client-side predicate (e.g. reconstructed payload substring search). */
  predicate?: CanJ1939MessagePredicate;
  /** Maximum full server pages scanned in this invocation while `predicate` is active. */
  maxPredicatePages?: number;
  /** When `true`, keep existing `j1939Messages` rendered without flashing `j1939Loading` (for live tail refresh). */
  silent?: boolean;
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
  /**
   * Jumps directly to canonical 1-based `targetSeq` in raw CAN scrollback mode by querying forward
   * from `max(0, targetSeq - 1 - contextBefore)` (falling back to backward up to `targetSeq` if
   * nothing exists at or after the starting cursor). Unlike `jumpToTime`, this always lands on
   * `targetSeq` even when more than `pageSize` frames share the same virtual timestamp.
   */
  jumpToSeq(
    targetSeq: number,
    options?: CanQueryFetchOptions & { filter?: CanFilterParams; contextBefore?: number },
  ): Promise<void>;
  /** Loads the newest page of reconstructed J1939 messages (`direction: 'backward'`). */
  queryJ1939Latest(
    filter?: CanJ1939MessageFilterParams,
    options?: CanJ1939QueryFetchOptions,
  ): Promise<void>;
  /** Loads older reconstructed J1939 messages before the current window using composite `(before_at_ns, before_seq)`. */
  loadJ1939Older(options?: CanJ1939QueryFetchOptions): Promise<number>;
  /** Loads newer reconstructed J1939 messages after the current window using composite `(after_at_ns, after_seq)`. */
  loadJ1939Newer(options?: CanJ1939QueryFetchOptions): Promise<number>;
  /** Jumps reconstructed J1939 trace to `targetMs` (forward from `targetMs` with fallback backward + optional `contextBefore`). */
  jumpJ1939ToTime(
    targetMs: number,
    options?: CanJ1939QueryFetchOptions & {
      filter?: CanJ1939MessageFilterParams;
      contextBefore?: number;
    },
  ): Promise<void>;
  /** Fetches `GET api/runs/{run_id}/can/j1939/messages/{seq}` (cancelling any stale in-flight detail fetch). */
  loadJ1939Detail(
    seq: number,
    options?: { silent?: boolean },
  ): Promise<CanJ1939MessageDetailResponse | null>;
  /** Cancels any in-flight J1939 detail fetch and clears `j1939Detail`. */
  clearJ1939Detail(): void;
  /** Cancels the currently active J1939 message query / sparse continuation scan without clearing partial results. */
  cancelJ1939(): void;
}

const EMPTY_FRAMES: readonly CanFrame[] = Object.freeze([]);
const EMPTY_NETWORK_NAMES: readonly string[] = Object.freeze([]);
const EMPTY_BUCKETS: readonly CanBucketItem[] = Object.freeze([]);
const EMPTY_NETWORKS: readonly CanNetworkSummary[] = Object.freeze([]);
const EMPTY_LATEST_ENTRIES: readonly CanLatestEntry[] = Object.freeze([]);
const EMPTY_FILTER: Readonly<CanFilterParams> = Object.freeze({});
const EMPTY_J1939_MESSAGES: readonly CanJ1939MessageItem[] = Object.freeze([]);
const EMPTY_J1939_FILTER: Readonly<CanJ1939MessageFilterParams> = Object.freeze({});

interface J1939Cursor {
  readonly atNs: number;
  readonly seq: number;
}

function j1939KeyLess(aAtNs: number, aSeq: number, bAtNs: number, bSeq: number): boolean {
  return aAtNs < bAtNs || (aAtNs === bAtNs && aSeq < bSeq);
}

function unsupportedReasonOf(error: unknown): string | null {
  if (
    !(error instanceof HttpError) ||
    error.status !== 400 ||
    error.problem?.code !== 'unsupported'
  ) {
    return null;
  }
  return error.problem.reason ?? 'unsupported-backend';
}

function isTransientJ1939Unavailable(error: unknown): boolean {
  return (
    error instanceof HttpError && error.status === 503 && error.problem?.code === 'unavailable'
  );
}

function cloneJ1939Filter(
  filter?: CanJ1939MessageFilterParams,
): Readonly<CanJ1939MessageFilterParams> {
  if (!filter) return EMPTY_J1939_FILTER;
  const out: CanJ1939MessageFilterParams = {};
  if (filter.networks && filter.networks.length > 0) out.networks = [...filter.networks];
  if (filter.pgns && filter.pgns.length > 0) out.pgns = [...filter.pgns];
  if (filter.pgn_prefix !== undefined && filter.pgn_prefix.trim().length > 0) {
    out.pgn_prefix = filter.pgn_prefix.trim();
  }
  if (filter.sas && filter.sas.length > 0) out.sas = [...filter.sas];
  if (filter.das && filter.das.length > 0) out.das = [...filter.das];
  if (filter.da_kind !== undefined) out.da_kind = filter.da_kind;
  if (filter.transports && filter.transports.length > 0) out.transports = [...filter.transports];
  if (filter.statuses && filter.statuses.length > 0) out.statuses = [...filter.statuses];
  if (filter.from_ns !== undefined) out.from_ns = filter.from_ns;
  if (filter.to_ns !== undefined) out.to_ns = filter.to_ns;
  if (filter.from_ms !== undefined) out.from_ms = filter.from_ms;
  if (filter.to_ms !== undefined) out.to_ms = filter.to_ms;
  return Object.keys(out).length === 0 ? EMPTY_J1939_FILTER : Object.freeze(out);
}

function mergeJ1939MessagesAscending(
  older: readonly CanJ1939MessageItem[],
  newer: readonly CanJ1939MessageItem[],
): readonly CanJ1939MessageItem[] {
  if (older.length === 0) return newer;
  if (newer.length === 0) return older;
  const bySeq = new Map<number, CanJ1939MessageItem>();
  for (const msg of older) bySeq.set(msg.seq, msg);
  for (const msg of newer) bySeq.set(msg.seq, msg);
  return [...bySeq.values()].sort((a, b) => a.at_ns - b.at_ns || a.seq - b.seq);
}

function buildJ1939JumpForwardFilter(
  activeFilter: Readonly<CanJ1939MessageFilterParams>,
  targetMs: number,
): CanJ1939MessageFilterParams {
  const next: CanJ1939MessageFilterParams = { ...activeFilter, from_ms: targetMs };
  delete next.from_ns;
  if (next.to_ms !== undefined && next.to_ms < targetMs) delete next.to_ms;
  if (next.to_ns !== undefined && next.to_ns < targetMs * 1e6) delete next.to_ns;
  return next;
}

function buildJ1939JumpBackwardFilter(
  activeFilter: Readonly<CanJ1939MessageFilterParams>,
  targetMs: number,
): CanJ1939MessageFilterParams {
  const next: CanJ1939MessageFilterParams = { ...activeFilter, to_ms: targetMs };
  delete next.to_ns;
  if (next.from_ms !== undefined && next.from_ms > targetMs) delete next.from_ms;
  if (next.from_ns !== undefined && next.from_ns > targetMs * 1e6) delete next.from_ns;
  return next;
}

function stripJ1939TimeBounds(
  activeFilter: Readonly<CanJ1939MessageFilterParams>,
): CanJ1939MessageFilterParams {
  const next: CanJ1939MessageFilterParams = { ...activeFilter };
  delete next.from_ns;
  delete next.from_ms;
  delete next.to_ns;
  delete next.to_ms;
  return next;
}

interface J1939ScanAccumulation {
  readonly items: readonly CanJ1939MessageItem[];
  readonly lastResponse: CanJ1939MessagesResponse | null;
  readonly nextCursor: J1939Cursor | null;
  readonly anyRequestedEvicted: boolean;
  readonly skippedNonJ1939: number;
  readonly cancelled: boolean;
}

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

function packCanFrameFlags(item: {
  readonly extended: boolean;
  readonly rtr: boolean;
  readonly fd: boolean;
}): number {
  return (
    (item.extended ? CAN_FLAG_EXTENDED : 0) |
    (item.rtr ? CAN_FLAG_RTR : 0) |
    (item.fd ? CAN_FLAG_FD : 0)
  );
}

function internNetwork(network: string, table: string[], index: Map<string, number>): number {
  if (!network) return -1;
  const existing = index.get(network);
  if (existing !== undefined) return existing;
  const netIdx = table.length;
  table.push(network);
  index.set(network, netIdx);
  return netIdx;
}

/**
 * Converts a REST `CanQueryFrameItem` into a lazy, bit-packed `CanFrame`.
 *
 * Callers converting a batch may supply a shared `networkTable` + `netIdx` and precomputed
 * `deltaMs` via `options` to avoid allocating a single-element network array per frame.
 */
export function queryItemToCanFrame(
  item: CanQueryFrameItem,
  options?: {
    readonly deltaMs?: number | null;
    readonly networkTable?: readonly string[];
    readonly netIdx?: number;
  },
): CanFrame {
  let networkTable: readonly string[];
  let netIdx: number;
  if (options?.networkTable !== undefined && options.netIdx !== undefined) {
    networkTable = options.networkTable;
    netIdx = options.netIdx;
  } else if (item.network) {
    networkTable = [item.network];
    netIdx = 0;
  } else {
    networkTable = EMPTY_NETWORK_NAMES;
    netIdx = -1;
  }
  return createLazyCanFrame(
    {
      seq: item.seq,
      atMs: item.at_ms,
      deltaMs: options?.deltaMs ?? null,
      netIdx,
      id: item.id,
      flags: packCanFrameFlags(item),
      dlc: item.dlc,
      dataHex: item.data,
    },
    networkTable,
  );
}

function queryItemsToLazyFrames(items: readonly CanQueryFrameItem[]): CanFrame[] {
  if (items.length === 0) return [];
  const networkTable: string[] = [];
  const networkIndex = new Map<string, number>();
  const out = new Array<CanFrame>(items.length);
  let lastTimedAtMs: number | null = null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const netIdx = internNetwork(item.network, networkTable, networkIndex);
    const finiteAtMs = item.at_ms !== null && Number.isFinite(item.at_ms) ? item.at_ms : null;
    const deltaMs =
      finiteAtMs !== null && lastTimedAtMs !== null ? finiteAtMs - lastTimedAtMs : null;
    if (finiteAtMs !== null) {
      lastTimedAtMs = finiteAtMs;
    }
    out[i] = queryItemToCanFrame(item, { deltaMs, networkTable, netIdx });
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
    const netIdx = internNetwork(item.network, networkTable, networkIndex);
    const latestFrame = queryItemToCanFrame(item, { deltaMs: null, networkTable, netIdx });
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
    const netIdx = internNetwork(f.network, networkTable, networkIndex);
    out[i] = createLazyCanFrame(
      {
        seq: f.seq,
        atMs: f.atMs,
        deltaMs: expectedDelta,
        netIdx,
        id: f.id,
        flags: packCanFrameFlags(f),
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
  private j1939Gen = 0;
  private j1939Abort: AbortController | null = null;
  private j1939ActivePredicate: CanJ1939MessagePredicate | undefined = undefined;
  private j1939OlderCursor: J1939Cursor | null = null;
  private j1939NewerCursor: J1939Cursor | null = null;
  private j1939DetailGen = 0;
  private j1939DetailAbort: AbortController | null = null;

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
    this.j1939ActivePredicate = undefined;
    this.j1939OlderCursor = null;
    this.j1939NewerCursor = null;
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

  cancelJ1939(): void {
    this.abortJ1939();
    const prev = this.store.get();
    if (!prev.j1939Loading && prev.j1939Progress === null) return;
    this.patch({ j1939Loading: false, j1939Progress: null });
  }

  clearJ1939Detail(): void {
    this.abortJ1939Detail();
    const prev = this.store.get();
    if (
      prev.j1939Detail === null &&
      prev.j1939DetailSeq === null &&
      !prev.j1939DetailLoading &&
      prev.j1939DetailError === null
    ) {
      return;
    }
    this.patch({
      j1939Detail: null,
      j1939DetailSeq: null,
      j1939DetailLoading: false,
      j1939DetailError: null,
    });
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

  async jumpToSeq(
    targetSeq: number,
    options: CanQueryFetchOptions & { filter?: CanFilterParams; contextBefore?: number } = {},
  ): Promise<void> {
    const prev = this.store.get();
    const runId = prev.runId;
    if (runId === null || !Number.isFinite(targetSeq) || targetSeq < 1) return;
    const cleanTargetSeq = Math.floor(targetSeq);
    const activeFilter = options.filter !== undefined ? cloneFilter(options.filter) : prev.filter;
    const activePredicate = 'predicate' in options ? options.predicate : this.activePredicate;
    this.activePredicate = activePredicate;
    this.olderCursorSeq = null;
    this.newerCursorSeq = null;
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
      options.contextBefore !== undefined && Number.isFinite(options.contextBefore)
        ? Math.floor(options.contextBefore)
        : 0;
    const beforeBudget =
      rawContextBefore > 0
        ? Math.min(rawContextBefore, Math.max(0, pageSize - 1), Math.max(0, this.maxWindowRows - 1))
        : 0;
    const afterSeq = Math.max(0, cleanTargetSeq - 1 - beforeBudget);

    try {
      const forwardScan = await this.runScanLoop(runId, gen, ac.signal, {
        filter: activeFilter,
        predicate: activePredicate,
        direction: 'forward',
        afterSeq: afterSeq > 0 ? afterSeq : undefined,
        pageSize,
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

      if (forwardScan.items.length === 0 && !forwardScan.cancelled && afterSeq > 0) {
        const backwardScan = await this.runScanLoop(runId, gen, ac.signal, {
          filter: activeFilter,
          predicate: activePredicate,
          direction: 'backward',
          beforeSeq: cleanTargetSeq + 1,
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
      const trimmed = forwardFrames.length > this.maxWindowRows;
      const frames = this.trimOldest(forwardFrames);
      const oldestAvailable =
        forwardRetention && forwardRetention.oldest_seq > 0 ? forwardRetention.oldest_seq : 1;
      const oldestLoaded = frames.length > 0 ? frames[0].seq : 0;
      const hasOlder = oldestLoaded > oldestAvailable;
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

  // --- Reconstructed J1939 1-message=1-row Queries ---------------------------------------------

  async queryJ1939Latest(
    filter?: CanJ1939MessageFilterParams,
    options: CanJ1939QueryFetchOptions = {},
  ): Promise<void> {
    const runId = this.store.get().runId;
    if (runId === null || typeof this.client.queryCanJ1939Messages !== 'function') return;
    const cleanFilter = cloneJ1939Filter(filter);
    const activePredicate = options.predicate;
    const silent = options.silent === true && this.store.get().j1939Loaded;
    this.j1939ActivePredicate = activePredicate;
    this.j1939OlderCursor = null;
    this.j1939NewerCursor = null;
    const { gen, ac } = this.startJ1939Query(
      silent
        ? {
            j1939Filter: cleanFilter,
          }
        : {
            j1939Filter: cleanFilter,
            j1939Messages: EMPTY_J1939_MESSAGES,
            j1939HasOlder: false,
            j1939HasNewer: false,
            j1939RequestedEvicted: false,
            j1939Unsupported: false,
            j1939UnsupportedReason: null,
            j1939Error: null,
          },
      silent,
    );
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );

    try {
      const scan = await this.runJ1939ScanLoop(runId, gen, ac.signal, {
        filter: cleanFilter,
        predicate: activePredicate,
        direction: 'backward',
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent,
        onHop: silent
          ? undefined
          : (partial) => {
              const partialMsgs = this.keepLastJ1939Window(partial.items);
              this.j1939OlderCursor = partial.nextCursor;
              return {
                j1939Messages: partialMsgs,
                j1939HasOlder: partial.nextCursor !== null,
                j1939HasNewer: false,
              };
            },
      });
      if (gen !== this.j1939Gen || this.store.get().runId !== runId) return;
      const trimmed = scan.items.length > this.maxWindowRows;
      const messages = this.keepLastJ1939Window(scan.items);
      const last = scan.lastResponse;
      const retention = last ? last.retention : this.store.get().retention;
      const nextOlderCursor: J1939Cursor | null = trimmed
        ? { atNs: messages[0].at_ns, seq: messages[0].seq }
        : (scan.nextCursor ??
          (messages.length > 0 ? { atNs: messages[0].at_ns, seq: messages[0].seq } : null));
      const hasOlder =
        trimmed ||
        Boolean(
          last &&
          (last.has_more || (last.scan_limited && last.cursor_seq !== null)) &&
          nextOlderCursor !== null,
        );
      this.j1939OlderCursor = hasOlder ? nextOlderCursor : null;
      this.j1939NewerCursor = null;
      this.patch({
        j1939Messages: messages,
        j1939HasOlder: hasOlder,
        j1939HasNewer: false,
        j1939Loading: false,
        j1939Loaded: true,
        j1939Progress: null,
        retention,
        j1939RequestedEvicted: scan.anyRequestedEvicted,
        j1939SkippedNonJ1939Frames: scan.skippedNonJ1939,
        j1939Unsupported: false,
        j1939UnsupportedReason: null,
        j1939Error: null,
      });
    } catch (error) {
      this.handleJ1939Error(gen, error, silent);
    } finally {
      if (this.j1939Abort === ac) this.j1939Abort = null;
    }
  }

  async loadJ1939Older(options: CanJ1939QueryFetchOptions = {}): Promise<number> {
    const prev = this.store.get();
    const runId = prev.runId;
    if (runId === null || typeof this.client.queryCanJ1939Messages !== 'function') return 0;

    const baseMessages = prev.j1939Messages;
    const activeFilter = prev.j1939Filter;
    const activePredicate = 'predicate' in options ? options.predicate : this.j1939ActivePredicate;
    this.j1939ActivePredicate = activePredicate;
    const beforeCursor =
      this.j1939OlderCursor ??
      (baseMessages.length > 0 ? { atNs: baseMessages[0].at_ns, seq: baseMessages[0].seq } : null);

    const { gen, ac } = this.startJ1939Query({ j1939Error: null }, false);
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );

    const mergeOlder = (items: readonly CanJ1939MessageItem[]) => {
      const merged = mergeJ1939MessagesAscending(items, baseMessages);
      let trimmedNewer = false;
      let nextMessages = merged;
      if (merged.length > this.maxWindowRows) {
        nextMessages = merged.slice(0, this.maxWindowRows);
        trimmedNewer = true;
      }
      return { nextMessages, trimmedNewer };
    };

    try {
      const scan = await this.runJ1939ScanLoop(runId, gen, ac.signal, {
        filter: activeFilter,
        predicate: activePredicate,
        direction: 'backward',
        beforeCursor: beforeCursor ?? undefined,
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent: false,
        onHop: (partial) => {
          const { nextMessages, trimmedNewer } = mergeOlder(partial.items);
          this.j1939OlderCursor = partial.nextCursor;
          if (trimmedNewer && nextMessages.length > 0) {
            const lastItem = nextMessages[nextMessages.length - 1];
            this.j1939NewerCursor = { atNs: lastItem.at_ns, seq: lastItem.seq };
          }
          return {
            j1939Messages: nextMessages,
            j1939HasOlder: partial.nextCursor !== null,
            j1939HasNewer: prev.j1939HasNewer || trimmedNewer,
          };
        },
      });
      if (gen !== this.j1939Gen || this.store.get().runId !== runId) return 0;

      const { nextMessages, trimmedNewer } = mergeOlder(scan.items);
      const last = scan.lastResponse;
      const retention = last ? last.retention : this.store.get().retention;
      const nextOlderCursor =
        scan.nextCursor ??
        (nextMessages.length > 0
          ? { atNs: nextMessages[0].at_ns, seq: nextMessages[0].seq }
          : null);
      const hasOlder = Boolean(
        last &&
        (last.has_more || (last.scan_limited && last.cursor_seq !== null)) &&
        nextOlderCursor !== null,
      );
      this.j1939OlderCursor = hasOlder ? nextOlderCursor : null;
      if (trimmedNewer && nextMessages.length > 0) {
        const lastItem = nextMessages[nextMessages.length - 1];
        this.j1939NewerCursor = { atNs: lastItem.at_ns, seq: lastItem.seq };
      }
      this.patch({
        j1939Messages: nextMessages,
        j1939HasOlder: hasOlder,
        j1939HasNewer: prev.j1939HasNewer || trimmedNewer,
        j1939Loading: false,
        j1939Loaded: true,
        j1939Progress: null,
        retention,
        j1939RequestedEvicted: prev.j1939RequestedEvicted || scan.anyRequestedEvicted,
        j1939SkippedNonJ1939Frames: prev.j1939SkippedNonJ1939Frames + scan.skippedNonJ1939,
        j1939Error: null,
      });
      return scan.items.length;
    } catch (error) {
      this.handleJ1939Error(gen, error);
      return 0;
    } finally {
      if (this.j1939Abort === ac) this.j1939Abort = null;
    }
  }

  async loadJ1939Newer(options: CanJ1939QueryFetchOptions = {}): Promise<number> {
    const prev = this.store.get();
    const runId = prev.runId;
    if (runId === null || typeof this.client.queryCanJ1939Messages !== 'function') return 0;
    const baseMessages = prev.j1939Messages;
    const activePredicate = 'predicate' in options ? options.predicate : this.j1939ActivePredicate;
    this.j1939ActivePredicate = activePredicate;
    const afterCursor =
      this.j1939NewerCursor ??
      (baseMessages.length > 0
        ? {
            atNs: baseMessages[baseMessages.length - 1].at_ns,
            seq: baseMessages[baseMessages.length - 1].seq,
          }
        : null);

    const { gen, ac } = this.startJ1939Query({ j1939Error: null }, false);
    const pageSize = options.pageSize ?? this.defaultPageSize;
    const scanLimitChunks = options.scanLimitChunks ?? this.defaultScanLimitChunks;
    const maxPredicatePages = normalizePositiveInt(
      options.maxPredicatePages,
      this.defaultMaxPredicatePages,
    );

    const mergeNewer = (items: readonly CanJ1939MessageItem[]) => {
      const merged = mergeJ1939MessagesAscending(baseMessages, items);
      let trimmedOlder = false;
      let nextMessages = merged;
      if (merged.length > this.maxWindowRows) {
        nextMessages = merged.slice(merged.length - this.maxWindowRows);
        trimmedOlder = true;
      }
      return { nextMessages, trimmedOlder };
    };

    try {
      const scan = await this.runJ1939ScanLoop(runId, gen, ac.signal, {
        filter: prev.j1939Filter,
        predicate: activePredicate,
        direction: 'forward',
        afterCursor: afterCursor ?? undefined,
        pageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent: false,
        onHop: (partial) => {
          const { nextMessages, trimmedOlder } = mergeNewer(partial.items);
          this.j1939NewerCursor = partial.nextCursor;
          if (trimmedOlder && nextMessages.length > 0) {
            this.j1939OlderCursor = { atNs: nextMessages[0].at_ns, seq: nextMessages[0].seq };
          }
          return {
            j1939Messages: nextMessages,
            j1939HasOlder: prev.j1939HasOlder || trimmedOlder,
            j1939HasNewer: partial.nextCursor !== null,
          };
        },
      });
      if (gen !== this.j1939Gen || this.store.get().runId !== runId) return 0;

      const { nextMessages, trimmedOlder } = mergeNewer(scan.items);
      const last = scan.lastResponse;
      const nextNewerCursor =
        scan.nextCursor ??
        (nextMessages.length > 0
          ? {
              atNs: nextMessages[nextMessages.length - 1].at_ns,
              seq: nextMessages[nextMessages.length - 1].seq,
            }
          : null);
      const hasNewer = Boolean(
        last &&
        (last.has_more || (last.scan_limited && last.cursor_seq !== null)) &&
        nextNewerCursor !== null,
      );
      if (trimmedOlder && nextMessages.length > 0) {
        this.j1939OlderCursor = { atNs: nextMessages[0].at_ns, seq: nextMessages[0].seq };
      }
      this.j1939NewerCursor = hasNewer ? nextNewerCursor : null;
      this.patch({
        j1939Messages: nextMessages,
        j1939HasOlder: prev.j1939HasOlder || trimmedOlder,
        j1939HasNewer: hasNewer,
        j1939Loading: false,
        j1939Loaded: true,
        j1939Progress: null,
        retention: last ? last.retention : prev.retention,
        j1939RequestedEvicted: prev.j1939RequestedEvicted || scan.anyRequestedEvicted,
        j1939SkippedNonJ1939Frames: prev.j1939SkippedNonJ1939Frames + scan.skippedNonJ1939,
        j1939Error: null,
      });
      return scan.items.length;
    } catch (error) {
      this.handleJ1939Error(gen, error);
      return 0;
    } finally {
      if (this.j1939Abort === ac) this.j1939Abort = null;
    }
  }

  async jumpJ1939ToTime(
    targetMs: number,
    options: CanJ1939QueryFetchOptions & {
      filter?: CanJ1939MessageFilterParams;
      contextBefore?: number;
    } = {},
  ): Promise<void> {
    const runId = this.store.get().runId;
    if (
      runId === null ||
      !Number.isFinite(targetMs) ||
      typeof this.client.queryCanJ1939Messages !== 'function'
    ) {
      return;
    }
    const activeFilter =
      options.filter !== undefined
        ? cloneJ1939Filter(options.filter)
        : this.store.get().j1939Filter;
    const activePredicate =
      'predicate' in options
        ? options.predicate
        : options.filter !== undefined
          ? undefined
          : this.j1939ActivePredicate;
    this.j1939ActivePredicate = activePredicate;
    this.j1939OlderCursor = null;
    this.j1939NewerCursor = null;
    const cleanTargetMs = Math.max(0, targetMs);
    const { gen, ac } = this.startJ1939Query(
      {
        j1939Filter: activeFilter,
        j1939Messages: EMPTY_J1939_MESSAGES,
        j1939HasOlder: false,
        j1939HasNewer: false,
        j1939RequestedEvicted: false,
        j1939Unsupported: false,
        j1939UnsupportedReason: null,
        j1939Error: null,
      },
      false,
    );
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
      const forwardFilter = buildJ1939JumpForwardFilter(activeFilter, cleanTargetMs);
      const forwardScan = await this.runJ1939ScanLoop(runId, gen, ac.signal, {
        filter: forwardFilter,
        predicate: activePredicate,
        direction: 'forward',
        pageSize: forwardPageSize,
        scanLimitChunks,
        maxPredicatePages,
        silent: false,
        onHop: (partial) => {
          this.j1939NewerCursor = partial.nextCursor;
          return {
            j1939Messages: this.keepFirstJ1939Window(partial.items),
            j1939HasNewer: partial.nextCursor !== null,
          };
        },
      });
      if (gen !== this.j1939Gen || this.store.get().runId !== runId) return;

      const forwardLast = forwardScan.lastResponse;
      const forwardHasNewer = Boolean(
        forwardLast &&
        (forwardLast.has_more || (forwardLast.scan_limited && forwardLast.cursor_seq !== null)) &&
        (forwardScan.nextCursor !== null || forwardScan.items.length > 0),
      );

      if (forwardScan.items.length === 0 && !forwardScan.cancelled) {
        const backwardFilter = buildJ1939JumpBackwardFilter(activeFilter, cleanTargetMs);
        const backwardScan = await this.runJ1939ScanLoop(runId, gen, ac.signal, {
          filter: backwardFilter,
          predicate: activePredicate,
          direction: 'backward',
          pageSize,
          scanLimitChunks,
          maxPredicatePages,
          silent: false,
          onHop: (partial) => {
            this.j1939OlderCursor = partial.nextCursor;
            return {
              j1939Messages: this.keepLastJ1939Window(partial.items),
              j1939HasOlder: partial.nextCursor !== null,
            };
          },
        });
        if (gen !== this.j1939Gen || this.store.get().runId !== runId) return;

        const trimmed = backwardScan.items.length > this.maxWindowRows;
        const messages = this.keepLastJ1939Window(backwardScan.items);
        const last = backwardScan.lastResponse;
        const retention = last ? last.retention : this.store.get().retention;
        const nextOlderCursor = trimmed
          ? { atNs: messages[0].at_ns, seq: messages[0].seq }
          : (backwardScan.nextCursor ??
            (messages.length > 0 ? { atNs: messages[0].at_ns, seq: messages[0].seq } : null));
        const hasOlder =
          trimmed ||
          Boolean(
            last &&
            (last.has_more || (last.scan_limited && last.cursor_seq !== null)) &&
            nextOlderCursor !== null,
          );
        const lastItem = messages.length > 0 ? messages[messages.length - 1] : null;
        const hasNewer = forwardHasNewer;
        this.j1939OlderCursor = hasOlder ? nextOlderCursor : null;
        this.j1939NewerCursor = hasNewer
          ? (forwardScan.nextCursor ??
            (lastItem ? { atNs: lastItem.at_ns, seq: lastItem.seq } : null))
          : null;
        this.patch({
          j1939Messages: messages,
          j1939HasOlder: hasOlder,
          j1939HasNewer: hasNewer,
          j1939Loading: false,
          j1939Loaded: true,
          j1939Progress: null,
          retention,
          j1939RequestedEvicted:
            forwardScan.anyRequestedEvicted || backwardScan.anyRequestedEvicted,
          j1939SkippedNonJ1939Frames: forwardScan.skippedNonJ1939 + backwardScan.skippedNonJ1939,
          j1939Error: null,
        });
        return;
      }

      const forwardMessages = forwardScan.items;
      const forwardRetention = forwardLast ? forwardLast.retention : this.store.get().retention;
      const firstForward = forwardMessages.length > 0 ? forwardMessages[0] : null;

      if (beforeBudget > 0 && !forwardScan.cancelled && firstForward !== null) {
        const beforeFilter = stripJ1939TimeBounds(activeFilter);
        const beforeScan = await this.runJ1939ScanLoop(runId, gen, ac.signal, {
          filter: beforeFilter,
          predicate: activePredicate,
          direction: 'backward',
          beforeCursor: { atNs: firstForward.at_ns, seq: firstForward.seq },
          pageSize: beforeBudget,
          scanLimitChunks,
          maxPredicatePages,
          silent: false,
          onHop: (partial) => {
            this.j1939OlderCursor = partial.nextCursor;
            if (partial.items.length === 0) return undefined;
            const boundedBefore =
              partial.items.length > beforeBudget
                ? partial.items.slice(partial.items.length - beforeBudget)
                : partial.items;
            const mergedPartial = mergeJ1939MessagesAscending(boundedBefore, forwardMessages);
            const trimmedPartial = mergedPartial.length > this.maxWindowRows;
            return {
              j1939Messages: this.keepFirstJ1939Window(mergedPartial),
              j1939HasOlder: true,
              j1939HasNewer: trimmedPartial || forwardHasNewer,
            };
          },
        });
        if (gen !== this.j1939Gen || this.store.get().runId !== runId) return;

        const trimmedOlder = beforeScan.items.length > beforeBudget;
        const boundedBefore = trimmedOlder
          ? beforeScan.items.slice(beforeScan.items.length - beforeBudget)
          : beforeScan.items;
        const merged = mergeJ1939MessagesAscending(boundedBefore, forwardMessages);
        const trimmedNewer = merged.length > this.maxWindowRows;
        const messages = this.keepFirstJ1939Window(merged);
        const beforeLast = beforeScan.lastResponse;
        const retention = beforeLast ? beforeLast.retention : forwardRetention;
        const nextOlderCursor = trimmedOlder
          ? { atNs: messages[0].at_ns, seq: messages[0].seq }
          : (beforeScan.nextCursor ??
            (messages.length > 0 ? { atNs: messages[0].at_ns, seq: messages[0].seq } : null));
        const hasOlder =
          trimmedOlder ||
          (Boolean(
            beforeLast &&
            (beforeLast.has_more || (beforeLast.scan_limited && beforeLast.cursor_seq !== null)),
          ) &&
            nextOlderCursor !== null);
        const hasNewer = trimmedNewer || forwardHasNewer;
        const lastItem = messages.length > 0 ? messages[messages.length - 1] : null;
        this.j1939OlderCursor = hasOlder ? nextOlderCursor : null;
        this.j1939NewerCursor = hasNewer
          ? trimmedNewer && lastItem
            ? { atNs: lastItem.at_ns, seq: lastItem.seq }
            : (forwardScan.nextCursor ??
              (lastItem ? { atNs: lastItem.at_ns, seq: lastItem.seq } : null))
          : null;
        this.patch({
          j1939Messages: messages,
          j1939HasOlder: hasOlder,
          j1939HasNewer: hasNewer,
          j1939Loading: false,
          j1939Loaded: true,
          j1939Progress: null,
          retention,
          j1939RequestedEvicted: forwardScan.anyRequestedEvicted || beforeScan.anyRequestedEvicted,
          j1939SkippedNonJ1939Frames: forwardScan.skippedNonJ1939 + beforeScan.skippedNonJ1939,
          j1939Error: null,
        });
        return;
      }

      const trimmed = forwardMessages.length > this.maxWindowRows;
      const messages = this.keepFirstJ1939Window(forwardMessages);
      const oldestMsg = messages.length > 0 ? messages[0] : null;
      const oldestAvailableSeq =
        forwardRetention && forwardRetention.oldest_seq > 0 ? forwardRetention.oldest_seq : 1;
      const oldestAvailableAtNs =
        forwardRetention && forwardRetention.oldest_at_ns !== null
          ? forwardRetention.oldest_at_ns
          : null;
      const hasOlder =
        oldestMsg !== null &&
        (oldestMsg.first_seq > oldestAvailableSeq ||
          (oldestAvailableAtNs !== null && oldestMsg.at_ns > oldestAvailableAtNs));
      const hasNewer = trimmed || forwardHasNewer;
      const lastItem = messages.length > 0 ? messages[messages.length - 1] : null;
      this.j1939OlderCursor =
        hasOlder && oldestMsg ? { atNs: oldestMsg.at_ns, seq: oldestMsg.seq } : null;
      this.j1939NewerCursor = hasNewer
        ? trimmed && lastItem
          ? { atNs: lastItem.at_ns, seq: lastItem.seq }
          : (forwardScan.nextCursor ??
            (lastItem ? { atNs: lastItem.at_ns, seq: lastItem.seq } : null))
        : null;

      this.patch({
        j1939Messages: messages,
        j1939HasOlder: hasOlder,
        j1939HasNewer: hasNewer,
        j1939Loading: false,
        j1939Loaded: true,
        j1939Progress: null,
        retention: forwardRetention,
        j1939RequestedEvicted: forwardScan.anyRequestedEvicted,
        j1939SkippedNonJ1939Frames: forwardScan.skippedNonJ1939,
        j1939Error: null,
      });
    } catch (error) {
      this.handleJ1939Error(gen, error);
    } finally {
      if (this.j1939Abort === ac) this.j1939Abort = null;
    }
  }

  async loadJ1939Detail(
    seq: number,
    options: { silent?: boolean } = {},
  ): Promise<CanJ1939MessageDetailResponse | null> {
    const prev = this.store.get();
    const runId = prev.runId;
    if (
      runId === null ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      typeof this.client.getCanJ1939MessageDetail !== 'function'
    ) {
      return null;
    }
    this.abortJ1939Detail();
    const gen = ++this.j1939DetailGen;
    const ac = new AbortController();
    this.j1939DetailAbort = ac;
    const silent = options.silent === true && prev.j1939DetailSeq === seq;
    if (!silent) {
      this.patch({
        j1939Detail: null,
        j1939DetailSeq: seq,
        j1939DetailLoading: true,
        j1939DetailError: null,
      });
    }
    try {
      const resp = await this.client.getCanJ1939MessageDetail(runId, seq, { signal: ac.signal });
      if (gen !== this.j1939DetailGen || this.store.get().runId !== runId) return null;
      this.patch({
        retention: resp.retention,
        j1939Detail: resp,
        j1939DetailSeq: seq,
        j1939DetailLoading: false,
        j1939DetailError: null,
      });
      return resp;
    } catch (error) {
      if (gen !== this.j1939DetailGen || isAbortError(error)) {
        if (gen === this.j1939DetailGen && !silent) {
          this.patch({ j1939DetailLoading: false });
        }
        return null;
      }
      if (!silent) {
        this.patch({
          j1939DetailLoading: false,
          j1939DetailError: errorMessage(error),
        });
      }
      return null;
    } finally {
      if (this.j1939DetailAbort === ac) this.j1939DetailAbort = null;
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

  private async runJ1939ScanLoop(
    runId: string,
    gen: number,
    signal: AbortSignal,
    spec: {
      filter: CanJ1939MessageFilterParams;
      predicate?: CanJ1939MessagePredicate;
      direction: CanScanDirection;
      afterCursor?: J1939Cursor;
      beforeCursor?: J1939Cursor;
      pageSize: number;
      scanLimitChunks: number;
      maxPredicatePages: number;
      silent: boolean;
      onHop?: (partial: J1939ScanAccumulation) => Partial<CanQueryState> | void;
    },
  ): Promise<J1939ScanAccumulation> {
    const collected: CanJ1939MessageItem[] = [];
    let afterCursor = spec.afterCursor;
    let beforeCursor = spec.beforeCursor;
    let lastResponse: CanJ1939MessagesResponse | null = null;
    let nextCursor: J1939Cursor | null = null;
    let anyRequestedEvicted = false;
    let skippedNonJ1939 = 0;
    let scannedChunks = 0;
    let skippedChunks = 0;
    let totalChunksInRange = 0;
    let hops = 0;
    let predicatePages = 0;

    while (!signal.aborted && gen === this.j1939Gen && hops < this.maxScanHops) {
      hops += 1;
      const remaining =
        spec.predicate !== undefined
          ? spec.pageSize
          : Math.max(1, spec.pageSize - collected.length);
      const params: CanJ1939MessagesQueryParams = {
        ...spec.filter,
        direction: spec.direction,
        limit: remaining,
        scan_limit_chunks: spec.scanLimitChunks,
        ...(afterCursor !== undefined
          ? { after_at_ns: afterCursor.atNs, after_seq: afterCursor.seq }
          : {}),
        ...(beforeCursor !== undefined
          ? { before_at_ns: beforeCursor.atNs, before_seq: beforeCursor.seq }
          : {}),
      };

      const resp = await this.client.queryCanJ1939Messages!(runId, params, { signal });
      if (gen !== this.j1939Gen || signal.aborted) {
        return {
          items: collected,
          lastResponse,
          nextCursor,
          anyRequestedEvicted,
          skippedNonJ1939,
          cancelled: true,
        };
      }

      lastResponse = resp;
      if (resp.requested_evicted) anyRequestedEvicted = true;
      skippedNonJ1939 += resp.skipped_non_j1939_frames;
      scannedChunks += resp.scanned_chunks;
      skippedChunks += resp.skipped_chunks;
      if (totalChunksInRange === 0) {
        totalChunksInRange = resp.total_chunks_in_range;
      } else {
        totalChunksInRange = Math.max(totalChunksInRange, scannedChunks + skippedChunks);
      }

      if (resp.items.length > 0) {
        const accepted =
          spec.predicate !== undefined ? resp.items.filter(spec.predicate) : resp.items;
        if (accepted.length > 0) {
          if (spec.direction === 'backward') {
            collected.unshift(...accepted);
          } else {
            collected.push(...accepted);
          }
        }
      }

      if (!resp.scan_limited) {
        predicatePages += 1;
      }

      let rawCursor: J1939Cursor | null = null;
      if (resp.cursor_at_ns !== null && resp.cursor_seq !== null) {
        rawCursor = { atNs: resp.cursor_at_ns, seq: resp.cursor_seq };
      } else if (resp.items.length > 0) {
        const edge =
          spec.direction === 'backward' ? resp.items[0] : resp.items[resp.items.length - 1];
        rawCursor = { atNs: edge.at_ns, seq: edge.seq };
      }

      const hasMoreAfterHop = resp.has_more || (resp.scan_limited && resp.cursor_seq !== null);
      nextCursor = hasMoreAfterHop && rawCursor !== null && rawCursor.seq >= 1 ? rawCursor : null;

      const cursorAdvances =
        nextCursor !== null &&
        (spec.direction === 'backward'
          ? beforeCursor === undefined ||
            j1939KeyLess(nextCursor.atNs, nextCursor.seq, beforeCursor.atNs, beforeCursor.seq)
          : afterCursor === undefined ||
            j1939KeyLess(afterCursor.atNs, afterCursor.seq, nextCursor.atNs, nextCursor.seq));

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
        beforeCursor = nextCursor!;
      } else {
        afterCursor = nextCursor!;
      }

      const partialUpdate = spec.onHop?.({
        items: collected,
        lastResponse,
        nextCursor,
        anyRequestedEvicted,
        skippedNonJ1939,
        cancelled: false,
      });

      if (!spec.silent) {
        this.patch({
          ...(partialUpdate ?? {}),
          retention: resp.retention,
          j1939RequestedEvicted: this.store.get().j1939RequestedEvicted || anyRequestedEvicted,
          j1939Progress: {
            active: true,
            direction: spec.direction,
            scannedChunks,
            skippedChunks,
            totalChunksInRange,
            cursorSeq: nextCursor?.seq ?? null,
          },
        });
      }
    }

    return {
      items: collected,
      lastResponse,
      nextCursor,
      anyRequestedEvicted,
      skippedNonJ1939,
      cancelled: signal.aborted,
    };
  }

  private startJ1939Query(
    partial: Partial<CanQueryState>,
    silent: boolean,
  ): { gen: number; ac: AbortController } {
    this.abortJ1939();
    const gen = ++this.j1939Gen;
    const ac = new AbortController();
    this.j1939Abort = ac;
    this.patch({
      ...partial,
      ...(silent ? {} : { j1939Loading: true, j1939Progress: null }),
    });
    return { gen, ac };
  }

  private handleJ1939Error(gen: number, error: unknown, silent = false): void {
    if (gen !== this.j1939Gen) return;
    if (isAbortError(error)) {
      this.patch({ j1939Loading: false, j1939Progress: null });
      return;
    }
    const unsupReason = unsupportedReasonOf(error);
    if (unsupReason !== null) {
      this.patch({
        j1939Loading: false,
        j1939Progress: null,
        j1939Unsupported: true,
        j1939UnsupportedReason: unsupReason,
        j1939Error: null,
      });
      return;
    }
    if (silent && isTransientJ1939Unavailable(error)) {
      this.patch({ j1939Loading: false, j1939Progress: null });
      return;
    }
    this.patch({
      j1939Loading: false,
      j1939Progress: null,
      j1939Error: errorMessage(error),
    });
  }

  private keepFirstJ1939Window(
    messages: readonly CanJ1939MessageItem[],
  ): readonly CanJ1939MessageItem[] {
    if (messages.length <= this.maxWindowRows) return messages;
    return messages.slice(0, this.maxWindowRows);
  }

  private keepLastJ1939Window(
    messages: readonly CanJ1939MessageItem[],
  ): readonly CanJ1939MessageItem[] {
    if (messages.length <= this.maxWindowRows) return messages;
    return messages.slice(messages.length - this.maxWindowRows);
  }

  private abortJ1939(): void {
    this.j1939Gen += 1;
    if (this.j1939Abort) {
      this.j1939Abort.abort();
      this.j1939Abort = null;
    }
  }

  private abortJ1939Detail(): void {
    this.j1939DetailGen += 1;
    if (this.j1939DetailAbort) {
      this.j1939DetailAbort.abort();
      this.j1939DetailAbort = null;
    }
  }

  private abortAll(): void {
    this.abortQuery();
    this.abortSummary();
    this.abortBuckets();
    this.abortLatest();
    this.abortJ1939();
    this.abortJ1939Detail();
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
      j1939Filter: EMPTY_J1939_FILTER,
      j1939Messages: EMPTY_J1939_MESSAGES,
      j1939HasOlder: false,
      j1939HasNewer: false,
      j1939Loading: false,
      j1939Loaded: false,
      j1939Progress: null,
      j1939RequestedEvicted: false,
      j1939SkippedNonJ1939Frames: 0,
      j1939Unsupported: false,
      j1939UnsupportedReason: null,
      j1939Error: null,
      j1939Detail: null,
      j1939DetailSeq: null,
      j1939DetailLoading: false,
      j1939DetailError: null,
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
