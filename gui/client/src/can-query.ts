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
  CanSnapshot,
  MAX_WINDOW_ROWS,
  createLazyCanFrame,
} from './can';
import {
  CanConcurrencyGate,
  createCanConcurrencyGate,
  isCanSupersededAbort,
} from './can-concurrency';
import type { CanRowDecodeCacheSink } from './can-decode-cache';
import { CanLatestEntry, buildCanLatestEntry } from './can-latest';
import {
  QueryStreamAdapter,
  QueryStreamEngine,
  QueryStreamLimits,
  RequestSlot,
  computeBeforeBudget,
  keepLastWindow,
  normalizePositiveInt,
} from './can-query-engine';
import { tryGetLowClient } from './front-low';
import { ActionError, type Front } from './front-types';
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
import { ErrorSink, Readable, Writable, rethrowLater } from './values';

/** Default cooldown between silent live J1939 tail refreshes when `liveFeed` is attached (ms). */
export const DEFAULT_J1939_LIVE_REFRESH_MS = 150;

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
  /** Latest CAN log format version from `getCanSummary` (non-null when backed by a `.canlog`). */
  readonly summaryFormat: number | null;
  /** Latest retention & eviction summary from the server. */
  readonly retention: CanRetention | null;
  /** Monotonic effective total CAN frames observed for the active run across retention & `liveFeed`. */
  readonly effectiveTotalFrames: number;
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
  /** `'live'` when showing the newest J1939 page (`queryJ1939Latest`); `'scrollback'` when paging older/newer or jumping to a time. */
  readonly j1939Mode: CanQueryMode;
  /** Bounded sliding window of reconstructed J1939 messages in strictly ascending `(at_ns, first_seq)` order. */
  readonly j1939Messages: readonly CanJ1939MessageItem[];
  /** True when older reconstructed J1939 messages before the current window may exist on the server. */
  readonly j1939HasOlder: boolean;
  /** True when newer reconstructed J1939 messages after the current window may exist on the server. */
  readonly j1939HasNewer: boolean;
  /** True while a non-silent J1939 message query or continuation scan is in flight. */
  readonly j1939Loading: boolean;
  /** True while a `queryJ1939Latest()` request (including `silent: true` live refreshes) is in flight. */
  readonly j1939Refreshing: boolean;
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

/** Live J1939 tail auto-refresh policy configured via `CanQueryController.setJ1939LiveFollow()`. */
export interface CanJ1939LiveFollowConfig {
  /** Whether silent live J1939 auto-refresh is enabled right now (e.g. live trace J1939 view & unpaused). */
  readonly enabled: boolean;
  /** True once the run timeline URL is ready (flushes live J1939 refresh immediately without cooldown). */
  readonly timelineReady?: boolean;
  /** Active server-side J1939 filter used for silent refreshes. */
  readonly filter?: CanJ1939MessageFilterParams;
  /** Optional client-side predicate used for silent refreshes. */
  readonly predicate?: CanJ1939MessagePredicate;
  /** Caller key distinguishing query filter/search combinations so filter changes trigger a fresh cycle. */
  readonly queryKey?: string;
}

/** Live CAN feed source accepted by `createCanQueryController` (`ClientCan` / `front.can` or any `Readable<CanSnapshot>`). */
export type CanLiveFeedSource =
  | Readable<CanSnapshot>
  | {
      state(): CanSnapshot;
      subscribe(listener: (snapshot: CanSnapshot) => void): () => void;
    };

function readLiveFeedSnapshot(feed: CanLiveFeedSource | null): CanSnapshot | undefined {
  if (!feed) return undefined;
  return 'state' in feed ? feed.state() : feed.get();
}

/** Options for `createCanQueryController`. */
export interface CanQueryControllerOptions {
  /** Optional live CAN WS stream (`client.can` / `front.can` or `Readable<CanSnapshot>`) used for `effectiveTotalFrames` & live J1939 tail refresh. */
  liveFeed?: CanLiveFeedSource;
  /** Optional revision-fenced row decode summary cache updated directly from REST `?decode=summary` responses. */
  decodeCache?: CanRowDecodeCacheSink;
  /** Optional shared per-client CAN REST concurrency gate (defaults to max 2 concurrent queries). */
  canGate?: CanConcurrencyGate;
  /** Throttle interval for silent live J1939 tail refreshes (default `150` ms). */
  j1939LiveRefreshMs?: number;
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
  fromNs?: bigint | number;
  toNs?: bigint | number;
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
  /**
   * Fetches `GET api/runs/{run_id}/can/summary` and updates `retention` & `networkSummaries`
   * (leaving `retention` untouched on an initial live 0-frame summary so live frame counters are not shadowed).
   */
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
  /** Returns monotonic effective total frames for the active run, optionally floored by `runTotalFrames`. */
  effectiveTotalFrames(runTotalFrames?: number | null): number;
  /** Configures automatic silent live J1939 tail refreshes driven by `options.liveFeed`. */
  setJ1939LiveFollow(config: CanJ1939LiveFollowConfig | null): void;
  /** Enables/disables `?decode=summary` on REST `/can/{frames,latest,j1939/messages}` requests. */
  setInlineDecode(enabled: boolean): void;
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
  readonly atNs: bigint;
  readonly seq: number;
}

function j1939KeyLess(aAtNs: bigint, aSeq: number, bAtNs: bigint, bSeq: number): boolean {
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

function isAbortError(error: unknown): boolean {
  if (isCanSupersededAbort(error)) return true;
  if (error instanceof HttpError) {
    return error.status === 0 && error.statusText === 'aborted';
  }
  return error instanceof Error && error.name === 'AbortError';
}

function isEmptyLiveStartupRetention(r: CanRetention): boolean {
  return (
    r.available &&
    r.recording &&
    !r.closed &&
    r.total_frames === 0 &&
    r.retained_frames === 0 &&
    r.dropped_frames === 0 &&
    r.untimed_dropped === 0 &&
    r.latest_seq === 0
  );
}

function resolveRetention(
  prev: CanRetention | null,
  next: CanRetention | null,
): CanRetention | null {
  if (next === null || isEmptyLiveStartupRetention(next)) return prev;
  if (prev === null) return next;
  if (
    (prev.closed && !next.closed) ||
    (!prev.recording && next.recording) ||
    next.latest_seq < prev.latest_seq ||
    next.total_frames < prev.total_frames
  ) {
    return prev;
  }
  return next;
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

function cloneFilter(filter?: CanFilterParams): Readonly<CanFilterParams> {
  if (!filter) return EMPTY_FILTER;
  const out: CanFilterParams = {};
  if (filter.networks && filter.networks.length > 0) out.networks = [...filter.networks];
  if (filter.can_ids && filter.can_ids.length > 0) out.can_ids = [...filter.can_ids];
  if (filter.can_id_prefix !== undefined && filter.can_id_prefix.trim().length > 0) {
    out.can_id_prefix = filter.can_id_prefix.trim();
  }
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

function mergeJ1939MessagesAscending(
  older: readonly CanJ1939MessageItem[],
  newer: readonly CanJ1939MessageItem[],
): readonly CanJ1939MessageItem[] {
  if (older.length === 0) return newer;
  if (newer.length === 0) return older;
  const bySeq = new Map<number, CanJ1939MessageItem>();
  for (const msg of older) bySeq.set(msg.seq, msg);
  for (const msg of newer) bySeq.set(msg.seq, msg);
  return [...bySeq.values()].sort((a, b) =>
    a.at_ns < b.at_ns ? -1 : a.at_ns > b.at_ns ? 1 : a.seq - b.seq,
  );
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

class CanQueryControllerImpl implements CanQueryController {
  private readonly limits: QueryStreamLimits;
  private readonly defaultBucketCount: number;
  private readonly store: Writable<CanQueryState>;

  private readonly rawEngine: QueryStreamEngine<
    CanFilterParams,
    CanQueryFrameItem,
    CanFrame,
    number,
    CanFramesQueryResponse,
    CanQueryState
  >;
  private readonly j1939Engine: QueryStreamEngine<
    CanJ1939MessageFilterParams,
    CanJ1939MessageItem,
    CanJ1939MessageItem,
    J1939Cursor,
    CanJ1939MessagesResponse,
    CanQueryState
  >;

  private readonly summarySlot = new RequestSlot();
  private readonly bucketsSlot = new RequestSlot();
  private readonly latestSlot = new RequestSlot();
  private latestInFlight: Promise<CanLatestResponse | null> | null = null;
  private latestInFlightMaxKeys: number | undefined = undefined;
  private latestInFlightInlineDecode = false;
  private readonly j1939DetailSlot = new RequestSlot();

  private readonly liveFeed: CanLiveFeedSource | null;
  private readonly decodeCache: CanRowDecodeCacheSink | null;
  private readonly canGate: CanConcurrencyGate;
  private inlineDecodeEnabled = false;
  private unsubscribeLiveFeed: (() => void) | null = null;
  private maxObservedTotalFrames = 0;
  private readonly j1939LiveRefreshMs: number;
  private j1939LiveFollow: CanJ1939LiveFollowConfig | null = null;
  private j1939LiveTimer: ReturnType<typeof setTimeout> | null = null;
  private j1939LiveLastFlushAt = Number.NEGATIVE_INFINITY;
  private j1939LiveLastKey: string | null = null;
  private j1939LiveLastAttemptKey: string | null = null;
  private j1939ManualInFlightSnap: {
    readonly runId: string | null;
    readonly vis: string;
    readonly total: number;
    readonly timelineReady: boolean;
    aligned: boolean;
  } | null = null;
  private evaluatingLiveRefresh = false;

  constructor(
    private readonly client: CanQueryClient,
    options: CanQueryControllerOptions = {},
  ) {
    this.liveFeed = options.liveFeed ?? null;
    this.decodeCache = options.decodeCache ?? null;
    this.canGate = options.canGate ?? createCanConcurrencyGate();
    this.j1939LiveRefreshMs = normalizePositiveInt(
      options.j1939LiveRefreshMs,
      DEFAULT_J1939_LIVE_REFRESH_MS,
    );
    this.limits = {
      maxWindowRows:
        options.maxWindowRows !== undefined &&
        Number.isFinite(options.maxWindowRows) &&
        options.maxWindowRows > 0
          ? Math.floor(options.maxWindowRows)
          : MAX_WINDOW_ROWS,
      defaultPageSize:
        options.pageSize !== undefined && Number.isFinite(options.pageSize) && options.pageSize > 0
          ? Math.min(2_000, Math.floor(options.pageSize))
          : DEFAULT_CAN_QUERY_PAGE_SIZE,
      defaultScanLimitChunks:
        options.scanLimitChunks !== undefined &&
        Number.isFinite(options.scanLimitChunks) &&
        options.scanLimitChunks > 0
          ? Math.min(256, Math.floor(options.scanLimitChunks))
          : DEFAULT_CAN_SCAN_LIMIT_CHUNKS,
      maxScanHops:
        options.maxScanHops !== undefined &&
        Number.isFinite(options.maxScanHops) &&
        options.maxScanHops > 0
          ? Math.floor(options.maxScanHops)
          : DEFAULT_CAN_MAX_SCAN_HOPS,
      defaultMaxPredicatePages: normalizePositiveInt(
        options.maxPredicatePages,
        DEFAULT_CAN_MAX_PREDICATE_PAGES,
      ),
    };
    this.defaultBucketCount =
      options.bucketCount !== undefined &&
      Number.isFinite(options.bucketCount) &&
      options.bucketCount > 0
        ? Math.min(500, Math.floor(options.bucketCount))
        : DEFAULT_CAN_BUCKET_COUNT;
    this.store = new Writable<CanQueryState>(
      this.initialState(null),
      Object.is,
      options.onError ?? rethrowLater,
    );
    const stateAccess = {
      get: () => this.store.get(),
      patch: (update: Partial<CanQueryState>) => this.patch(update),
    };
    this.rawEngine = new QueryStreamEngine(this.limits, stateAccess, this.createRawAdapter());
    this.j1939Engine = new QueryStreamEngine(this.limits, stateAccess, this.createJ1939Adapter());
    if (this.liveFeed) {
      this.unsubscribeLiveFeed = this.liveFeed.subscribe(() => this.handleLiveFeedUpdate());
    }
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
    this.resetJ1939LiveTracking();
    this.maxObservedTotalFrames = 0;
    this.rawEngine.resetCursors();
    this.j1939Engine.resetCursors();
    this.store.set(this.initialState(normalized));
  }

  returnToLive(): void {
    this.rawEngine.abort();
    this.rawEngine.resetCursors();
    this.j1939Engine.abort();
    const prev = this.store.get();
    if (
      prev.mode === 'live' &&
      prev.frames.length === 0 &&
      !prev.loading &&
      prev.progress === null &&
      !prev.requestedEvicted &&
      prev.error === null &&
      prev.j1939Mode === 'live' &&
      !prev.j1939Loading &&
      !prev.j1939Refreshing &&
      prev.j1939Progress === null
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
      j1939Mode: 'live',
      j1939Loading: false,
      j1939Refreshing: false,
      j1939Progress: null,
    });
  }

  cancel(): void {
    this.rawEngine.cancel();
  }

  cancelJ1939(): void {
    this.clearJ1939LiveTimer();
    this.j1939Engine.cancel();
  }

  effectiveTotalFrames(runTotalFrames?: number | null): number {
    const state = this.store.get();
    const extra =
      state.runId !== null &&
      runTotalFrames !== undefined &&
      runTotalFrames !== null &&
      Number.isFinite(runTotalFrames) &&
      runTotalFrames > 0
        ? Math.floor(runTotalFrames)
        : 0;
    return Math.max(state.effectiveTotalFrames, extra);
  }

  setJ1939LiveFollow(config: CanJ1939LiveFollowConfig | null): void {
    this.j1939LiveFollow = config;
    if (!config || !config.enabled) {
      this.clearJ1939LiveTimer();
      return;
    }
    const state = this.store.get();
    const snap = this.j1939ManualInFlightSnap;
    if (state.j1939Loading && snap !== null && snap.runId === state.runId) {
      if (!snap.aligned && snap.total > 0 && state.runId !== null) {
        const tlTag = snap.timelineReady ? 'tl' : 'no-tl';
        const qKey = config.queryKey ?? '';
        const alignedKey = `${state.runId}:${snap.vis}:${tlTag}:${snap.total}:${qKey}`;
        this.j1939LiveLastFlushAt = Date.now();
        this.j1939LiveLastKey = alignedKey;
        this.j1939LiveLastAttemptKey = alignedKey;
        snap.aligned = true;
      }
      return;
    }
    this.evaluateJ1939LiveRefresh();
  }

  setInlineDecode(enabled: boolean): void {
    this.inlineDecodeEnabled = enabled;
  }

  clearJ1939Detail(): void {
    this.j1939DetailSlot.abort();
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
    this.unsubscribeLiveFeed?.();
    this.unsubscribeLiveFeed = null;
    this.j1939LiveFollow = null;
    this.resetJ1939LiveTracking();
    this.abortAll();
  }

  async refreshSummary(): Promise<CanRunSummaryResponse | null> {
    const runId = this.store.get().runId;
    if (runId === null) return null;
    const { gen, ac } = this.summarySlot.start();
    try {
      const resp = await this.canGate.run(
        (signal) => this.client.getCanSummary(runId, { signal }),
        ac.signal,
      );
      if (!this.summarySlot.isCurrent(gen) || this.store.get().runId !== runId) return null;
      this.patch({
        summaryFormat: resp.format,
        retention: resolveRetention(this.store.get().retention, resp.retention),
        networkSummaries: resp.networks,
      });
      return resp;
    } catch (error) {
      if (isAbortError(error) || !this.summarySlot.isCurrent(gen)) return null;
      return null;
    } finally {
      this.summarySlot.clear(ac);
    }
  }

  async loadLatest(options: CanLatestLoadOptions = {}): Promise<CanLatestResponse | null> {
    const runId = this.store.get().runId;
    if (runId === null || typeof this.client.getCanLatest !== 'function') return null;
    const maxKeys =
      options.maxKeys !== undefined && Number.isFinite(options.maxKeys) && options.maxKeys >= 1
        ? Math.floor(options.maxKeys)
        : undefined;
    const wantDecode = this.inlineDecodeEnabled;
    if (
      this.latestInFlight !== null &&
      this.latestInFlightMaxKeys === maxKeys &&
      this.latestInFlightInlineDecode === wantDecode
    ) {
      return this.latestInFlight;
    }
    this.abortLatest();
    const { gen, ac } = this.latestSlot.start();
    this.latestInFlightMaxKeys = maxKeys;
    this.latestInFlightInlineDecode = wantDecode;
    this.patch({ latestLoading: true, latestError: null });
    if (!this.latestSlot.isCurrent(gen) || this.store.get().runId !== runId) {
      return null;
    }

    let settled = false;
    const promise = (async (): Promise<CanLatestResponse | null> => {
      try {
        if (!this.latestSlot.isCurrent(gen) || this.store.get().runId !== runId) return null;
        const reqOpts = {
          ...(maxKeys !== undefined ? { max_keys: maxKeys } : {}),
          ...(wantDecode ? { decode: 'summary' as const } : {}),
        };
        const resp = await this.canGate.run(
          (signal) => this.client.getCanLatest!(runId, { ...reqOpts, signal }),
          ac.signal,
        );
        if (!this.latestSlot.isCurrent(gen) || this.store.get().runId !== runId) return null;
        this.decodeCache?.ingestLatestResponse(resp);
        this.patch({
          retention: resolveRetention(this.store.get().retention, resp.retention),
          latestEntries: canLatestApiEntriesToLatestEntries(resp.entries),
          latestOverflow: resp.overflow,
          latestLoading: false,
          latestLoaded: true,
          latestError: null,
        });
        return resp;
      } catch (error) {
        if (!this.latestSlot.isCurrent(gen) || this.store.get().runId !== runId) {
          return null;
        }
        if (isCanSupersededAbort(error) || ac.signal.aborted) {
          this.patch({ latestLoading: false });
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
        this.latestSlot.clear(ac);
        if (this.latestSlot.isCurrent(gen)) {
          this.latestInFlight = null;
          this.latestInFlightMaxKeys = undefined;
          this.latestInFlightInlineDecode = false;
        }
      }
    })();

    if (!settled && this.latestSlot.isCurrent(gen)) {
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
    const { gen, ac } = this.bucketsSlot.start();
    this.patch({ bucketsLoading: true });

    const cleanFilter = cloneFilter(filter);
    const bucketCount = options.bucketCount ?? this.defaultBucketCount;
    const scanLimitChunks = options.scanLimitChunks ?? this.limits.defaultScanLimitChunks;
    let pinnedFromNs: bigint | number | undefined = options.fromNs;
    let pinnedToNs: bigint | number | undefined = options.toNs;
    let afterSeq: number | undefined;
    let combined: CanBucketsResponse | null = null;
    let hops = 0;

    try {
      while (
        !ac.signal.aborted &&
        this.bucketsSlot.isCurrent(gen) &&
        hops < this.limits.maxScanHops
      ) {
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
        const resp = await this.canGate.run(
          (signal) => this.client.getCanBuckets(runId, params, { signal }),
          ac.signal,
        );
        if (!this.bucketsSlot.isCurrent(gen) || this.store.get().runId !== runId) return null;
        if (combined === null) {
          if (pinnedFromNs === undefined) pinnedFromNs = resp.from_ns;
          if (pinnedToNs === undefined) pinnedToNs = resp.to_ns;
          combined = resp;
        } else {
          combined = mergeBucketResponses(combined, resp);
        }
        this.patch({
          retention: resolveRetention(this.store.get().retention, combined.retention),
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
      if (this.bucketsSlot.isCurrent(gen)) {
        this.patch({ bucketsLoading: false });
      }
      return combined;
    } catch (error) {
      if (isAbortError(error) || !this.bucketsSlot.isCurrent(gen)) {
        if (this.bucketsSlot.isCurrent(gen)) {
          this.patch({ bucketsLoading: false });
        }
        return null;
      }
      this.patch({ bucketsLoading: false });
      return null;
    } finally {
      this.bucketsSlot.clear(ac);
    }
  }

  // --- Raw CAN Frame Scrollback Queries --------------------------------------------------------

  queryLatest(filter?: CanFilterParams, options: CanQueryFetchOptions = {}): Promise<void> {
    return this.rawEngine.queryLatest(filter, options);
  }

  async loadOlder(
    seedFrames?: readonly CanFrame[],
    options: CanQueryFetchOptions & { filter?: CanFilterParams } = {},
  ): Promise<number> {
    const prev = this.store.get();
    if (prev.runId === null) return 0;

    let baseFrames = prev.frames;
    let activeFilter = prev.filter;
    let activePredicate = this.rawEngine.getActivePredicate();
    let oldestSeq: number | undefined;
    if (prev.mode === 'live') {
      baseFrames =
        seedFrames && seedFrames.length > 0
          ? keepLastWindow(seedFrames, this.limits.maxWindowRows)
          : EMPTY_FRAMES;
      activeFilter = options.filter !== undefined ? cloneFilter(options.filter) : EMPTY_FILTER;
      activePredicate = options.predicate;
      oldestSeq = baseFrames.length > 0 ? baseFrames[0].seq : undefined;
      this.rawEngine.setNewerCursor(null);
    } else {
      if ('predicate' in options) {
        activePredicate = options.predicate;
      }
      oldestSeq =
        this.rawEngine.getOlderCursor() ?? (baseFrames.length > 0 ? baseFrames[0].seq : undefined);
    }
    if (oldestSeq !== undefined && oldestSeq <= 1) {
      this.rawEngine.setOlderCursor(null);
      if (prev.mode === 'scrollback' && prev.hasOlder) {
        this.patch({ hasOlder: false });
      }
      return 0;
    }

    return this.rawEngine.loadOlder({
      prev,
      baseItems: baseFrames,
      activeFilter,
      activePredicate,
      beforeCursor: oldestSeq,
      options,
    });
  }

  loadNewer(options: CanQueryFetchOptions = {}): Promise<number> {
    return this.rawEngine.loadNewer(options, 0);
  }

  jumpToTime(
    targetMs: number,
    options: CanQueryFetchOptions & { filter?: CanFilterParams; contextBefore?: number } = {},
  ): Promise<void> {
    return this.rawEngine.jumpToTime(targetMs, options);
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
    const activePredicate =
      'predicate' in options ? options.predicate : this.rawEngine.getActivePredicate();
    const pageSize = options.pageSize ?? this.limits.defaultPageSize;
    const beforeBudget = computeBeforeBudget(
      options.contextBefore,
      pageSize,
      this.limits.maxWindowRows,
    );
    const afterSeq = Math.max(0, cleanTargetSeq - 1 - beforeBudget);

    await this.rawEngine.executeJump({
      runId,
      prevState: prev,
      activeFilter,
      activePredicate,
      forwardFilter: activeFilter,
      forwardAfterCursor: afterSeq > 0 ? afterSeq : undefined,
      forwardPageSize: pageSize,
      allowBackwardFallback: afterSeq > 0,
      backwardFilter: activeFilter,
      backwardBeforeCursor: cleanTargetSeq + 1,
      backwardPageSize: pageSize,
      contextBeforeBudget: 0,
      scanLimitChunks: options.scanLimitChunks ?? this.limits.defaultScanLimitChunks,
      maxPredicatePages: normalizePositiveInt(
        options.maxPredicatePages,
        this.limits.defaultMaxPredicatePages,
      ),
    });
  }

  // --- Reconstructed J1939 1-message=1-row Queries ---------------------------------------------

  queryJ1939Latest(
    filter?: CanJ1939MessageFilterParams,
    options: CanJ1939QueryFetchOptions = {},
  ): Promise<void> {
    let ownedSnap: typeof this.j1939ManualInFlightSnap = null;
    if (!options.silent) {
      this.clearJ1939LiveTimer();
      const startState = this.store.get();
      const liveSnap = readLiveFeedSnapshot(this.liveFeed);
      const vis =
        liveSnap && liveSnap.runId === startState.runId ? liveSnap.visibility : 'unattached';
      const key = this.buildJ1939LiveKey(startState);
      ownedSnap = {
        runId: startState.runId,
        vis,
        total: startState.effectiveTotalFrames,
        timelineReady: Boolean(this.j1939LiveFollow?.timelineReady),
        aligned: key !== null,
      };
      this.j1939ManualInFlightSnap = ownedSnap;
      if (key !== null) {
        this.markJ1939LiveExecuted(key);
      }
    }
    return this.j1939Engine.queryLatest(filter, options).finally(() => {
      if (!options.silent && ownedSnap !== null && this.j1939ManualInFlightSnap === ownedSnap) {
        this.j1939ManualInFlightSnap = null;
      }
    });
  }

  loadJ1939Older(options: CanJ1939QueryFetchOptions = {}): Promise<number> {
    const prev = this.store.get();
    const baseMessages = prev.j1939Messages;
    const activePredicate =
      'predicate' in options ? options.predicate : this.j1939Engine.getActivePredicate();
    const beforeCursor =
      this.j1939Engine.getOlderCursor() ??
      (baseMessages.length > 0
        ? { atNs: baseMessages[0].at_ns, seq: baseMessages[0].seq }
        : undefined);
    return this.j1939Engine.loadOlder({
      prev,
      baseItems: baseMessages,
      activeFilter: prev.j1939Filter,
      activePredicate,
      beforeCursor,
      options,
    });
  }

  loadJ1939Newer(options: CanJ1939QueryFetchOptions = {}): Promise<number> {
    return this.j1939Engine.loadNewer(options);
  }

  jumpJ1939ToTime(
    targetMs: number,
    options: CanJ1939QueryFetchOptions & {
      filter?: CanJ1939MessageFilterParams;
      contextBefore?: number;
    } = {},
  ): Promise<void> {
    this.clearJ1939LiveTimer();
    return this.j1939Engine.jumpToTime(targetMs, options);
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
    const { gen, ac } = this.j1939DetailSlot.start();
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
      const resp = await this.canGate.run(
        (signal) => this.client.getCanJ1939MessageDetail!(runId, seq, { signal }),
        ac.signal,
      );
      if (!this.j1939DetailSlot.isCurrent(gen) || this.store.get().runId !== runId) return null;
      this.patch({
        retention: resolveRetention(this.store.get().retention, resp.retention),
        j1939Detail: resp,
        j1939DetailSeq: seq,
        j1939DetailLoading: false,
        j1939DetailError: null,
      });
      return resp;
    } catch (error) {
      if (!this.j1939DetailSlot.isCurrent(gen) || isAbortError(error)) {
        if (this.j1939DetailSlot.isCurrent(gen) && !silent) {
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
      this.j1939DetailSlot.clear(ac);
    }
  }

  // --- Stream Adapters & Lifecycle Helpers -----------------------------------------------------

  private createRawAdapter(): QueryStreamAdapter<
    CanFilterParams,
    CanQueryFrameItem,
    CanFrame,
    number,
    CanFramesQueryResponse,
    CanQueryState
  > {
    const responseHasMore = (resp: CanFramesQueryResponse | null): boolean =>
      Boolean(resp && (resp.has_more || (resp.scan_limited && resp.cursor_seq !== 0)));

    return {
      isSupported: () => true,
      readView: (s) => ({
        filter: s.filter,
        items: s.frames,
        hasOlder: s.hasOlder,
        hasNewer: s.hasNewer,
        requestedEvicted: s.requestedEvicted,
        active: s.loading || s.progress !== null,
        loaded: false,
      }),
      cloneFilter,
      materialize: queryItemsToLazyFrames,
      filterRawItems: (rawItems, predicate) => {
        const lazyFrames = queryItemsToLazyFrames(rawItems);
        const filtered: CanQueryFrameItem[] = [];
        for (let i = 0; i < rawItems.length; i++) {
          if (predicate(lazyFrames[i])) filtered.push(rawItems[i]);
        }
        return filtered;
      },
      mergeAscending: mergeFramesAscending,
      boundBeforeItems: (rawItems, beforeBudget) => {
        const lazy = queryItemsToLazyFrames(rawItems);
        if (lazy.length <= beforeBudget) {
          return { items: lazy, trimmedOlder: false };
        }
        const sorted = [...lazy].sort((a, b) => a.seq - b.seq);
        return {
          items: sorted.slice(sorted.length - beforeBudget),
          trimmedOlder: true,
        };
      },
      cursorOfItem: (frame) => frame.seq,
      cursorLess: (a, b) => a < b,
      cursorSeqOf: (cursor) => cursor,
      extractNextCursor: (resp, direction) => {
        const rawCursor =
          resp.cursor_seq !== null
            ? resp.cursor_seq
            : resp.items.length > 0
              ? direction === 'backward'
                ? resp.items[0].seq
                : resp.items[resp.items.length - 1].seq
              : null;
        return responseHasMore(resp) && rawCursor !== null && rawCursor >= 1 ? rawCursor : null;
      },
      responseHasMore,
      fetchPage: async (runId, req, signal) => {
        const params: CanFramesQueryParams = {
          ...req.filter,
          direction: req.direction,
          limit: req.limit,
          scan_limit_chunks: req.scanLimitChunks,
          ...(req.afterCursor !== undefined ? { after_seq: req.afterCursor } : {}),
          ...(req.beforeCursor !== undefined ? { before_seq: req.beforeCursor } : {}),
          ...(this.inlineDecodeEnabled ? { decode: 'summary' as const } : {}),
        };
        const resp = await this.canGate.run(
          (s) => this.client.queryCanFrames(runId, params, { signal: s }),
          signal,
        );
        this.decodeCache?.ingestFramesResponse(resp);
        return resp;
      },
      hasOlderAfterBackward: (last, nextOlderCursor, retention, contextBeforeMode) => {
        if (!responseHasMore(last) || nextOlderCursor === null) return false;
        if (contextBeforeMode) {
          const oldestAvailable = retention && retention.oldest_seq > 0 ? retention.oldest_seq : 1;
          return nextOlderCursor > oldestAvailable;
        }
        return (
          retention === null || retention.oldest_seq === 0 || nextOlderCursor > retention.oldest_seq
        );
      },
      hasOlderBeforeForwardStart: (firstItem, retention) => {
        if (firstItem === null) return false;
        const oldestAvailable = retention && retention.oldest_seq > 0 ? retention.oldest_seq : 1;
        return firstItem.seq > oldestAvailable;
      },
      shouldFetchContextBefore: (firstForward, retention) => {
        const oldestAvailable = retention && retention.oldest_seq > 0 ? retention.oldest_seq : 1;
        return firstForward.seq > oldestAvailable;
      },
      resolveBackwardFallbackNewer: (
        forwardHasNewer,
        forwardNextCursor,
        windowItems,
        retention,
      ) => {
        const newestLoaded = windowItems.length > 0 ? windowItems[windowItems.length - 1].seq : 0;
        const latestAvailable = retention?.latest_seq ?? 0;
        const hasNewer = forwardHasNewer || (newestLoaded > 0 && newestLoaded < latestAvailable);
        const newerCursor = hasNewer
          ? forwardHasNewer && forwardNextCursor !== null
            ? forwardNextCursor
            : newestLoaded > 0
              ? newestLoaded
              : null
          : null;
        return { hasNewer, newerCursor };
      },
      makeStartPatch: (kind, filter, _silent, baseItems) => {
        if (kind === 'older') {
          return {
            mode: 'scrollback',
            filter,
            frames: baseItems ?? EMPTY_FRAMES,
            error: null,
            loading: true,
            progress: null,
          };
        }
        if (kind === 'newer') {
          return { mode: 'scrollback', error: null, loading: true, progress: null };
        }
        return {
          mode: 'scrollback',
          filter,
          frames: EMPTY_FRAMES,
          hasOlder: false,
          hasNewer: false,
          error: null,
          requestedEvicted: false,
          loading: true,
          progress: null,
        };
      },
      makeHopPatch: (update, retention, requestedEvicted, progress) => ({
        ...(update?.items !== undefined ? { frames: update.items } : {}),
        ...(update?.hasOlder !== undefined ? { hasOlder: update.hasOlder } : {}),
        ...(update?.hasNewer !== undefined ? { hasNewer: update.hasNewer } : {}),
        retention: resolveRetention(this.store.get().retention, retention),
        requestedEvicted,
        progress,
      }),
      makeFinalPatch: ({ items, hasOlder, hasNewer, retention, requestedEvicted }) => ({
        frames: items,
        hasOlder,
        hasNewer,
        loading: false,
        progress: null,
        retention: resolveRetention(this.store.get().retention, retention),
        requestedEvicted,
        error: null,
      }),
      makeCancelPatch: () => ({ loading: false, progress: null }),
      makeErrorPatch: (error) =>
        isAbortError(error)
          ? { loading: false, progress: null }
          : { loading: false, progress: null, error: errorMessage(error) },
    };
  }

  private createJ1939Adapter(): QueryStreamAdapter<
    CanJ1939MessageFilterParams,
    CanJ1939MessageItem,
    CanJ1939MessageItem,
    J1939Cursor,
    CanJ1939MessagesResponse,
    CanQueryState
  > {
    const responseHasMore = (resp: CanJ1939MessagesResponse | null): boolean =>
      Boolean(resp && (resp.has_more || (resp.scan_limited && resp.cursor_seq !== null)));

    return {
      isSupported: () => typeof this.client.queryCanJ1939Messages === 'function',
      readView: (s) => ({
        filter: s.j1939Filter,
        items: s.j1939Messages,
        hasOlder: s.j1939HasOlder,
        hasNewer: s.j1939HasNewer,
        requestedEvicted: s.j1939RequestedEvicted,
        active: s.j1939Loading || s.j1939Refreshing || s.j1939Progress !== null,
        loaded: s.j1939Loaded,
      }),
      cloneFilter: cloneJ1939Filter,
      materialize: (rawItems) => rawItems,
      filterRawItems: (rawItems, predicate) => rawItems.filter(predicate),
      mergeAscending: mergeJ1939MessagesAscending,
      boundBeforeItems: (rawItems, beforeBudget) =>
        rawItems.length <= beforeBudget
          ? { items: rawItems, trimmedOlder: false }
          : { items: rawItems.slice(rawItems.length - beforeBudget), trimmedOlder: true },
      cursorOfItem: (msg) => ({ atNs: msg.at_ns, seq: msg.seq }),
      cursorLess: (a, b) => j1939KeyLess(a.atNs, a.seq, b.atNs, b.seq),
      cursorSeqOf: (cursor) => cursor?.seq ?? null,
      extractNextCursor: (resp, direction) => {
        let rawCursor: J1939Cursor | null = null;
        if (resp.cursor_at_ns !== null && resp.cursor_seq !== null) {
          rawCursor = { atNs: resp.cursor_at_ns, seq: resp.cursor_seq };
        } else if (resp.items.length > 0) {
          const edge = direction === 'backward' ? resp.items[0] : resp.items[resp.items.length - 1];
          rawCursor = { atNs: edge.at_ns, seq: edge.seq };
        }
        return responseHasMore(resp) && rawCursor !== null && rawCursor.seq >= 1 ? rawCursor : null;
      },
      responseHasMore,
      fetchPage: async (runId, req, signal) => {
        const params: CanJ1939MessagesQueryParams = {
          ...req.filter,
          direction: req.direction,
          limit: req.limit,
          scan_limit_chunks: req.scanLimitChunks,
          ...(req.afterCursor !== undefined
            ? { after_at_ns: req.afterCursor.atNs, after_seq: req.afterCursor.seq }
            : {}),
          ...(req.beforeCursor !== undefined
            ? { before_at_ns: req.beforeCursor.atNs, before_seq: req.beforeCursor.seq }
            : {}),
          ...(this.inlineDecodeEnabled ? { decode: 'summary' as const } : {}),
        };
        const resp = await this.canGate.run(
          (s) => this.client.queryCanJ1939Messages!(runId, params, { signal: s }),
          signal,
        );
        this.decodeCache?.ingestJ1939Response(resp);
        return resp;
      },
      skippedFramesOf: (resp) => resp.skipped_non_j1939_frames,
      hasOlderAfterBackward: (last, nextOlderCursor) =>
        responseHasMore(last) && nextOlderCursor !== null,
      hasOlderBeforeForwardStart: (firstItem, retention) => {
        if (firstItem === null) return false;
        const oldestAvailableSeq = retention && retention.oldest_seq > 0 ? retention.oldest_seq : 1;
        const oldestAvailableAtNs =
          retention && retention.oldest_at_ns !== null ? retention.oldest_at_ns : null;
        return (
          firstItem.first_seq > oldestAvailableSeq ||
          (oldestAvailableAtNs !== null && firstItem.at_ns > oldestAvailableAtNs)
        );
      },
      shouldFetchContextBefore: () => true,
      resolveBackwardFallbackNewer: (forwardHasNewer, forwardNextCursor, windowItems) => {
        const lastItem = windowItems.length > 0 ? windowItems[windowItems.length - 1] : null;
        const hasNewer = forwardHasNewer;
        const newerCursor = hasNewer
          ? (forwardNextCursor ??
            (lastItem !== null ? { atNs: lastItem.at_ns, seq: lastItem.seq } : null))
          : null;
        return { hasNewer, newerCursor };
      },
      makeStartPatch: (kind, filter, silent) => {
        if (kind === 'older' || kind === 'newer') {
          return {
            j1939Mode: 'scrollback',
            j1939Error: null,
            j1939Loading: true,
            j1939Refreshing: false,
            j1939Progress: null,
          };
        }
        const nextMode: CanQueryMode = kind === 'jump' ? 'scrollback' : 'live';
        if (silent) {
          return {
            j1939Mode: nextMode,
            j1939Filter: filter,
            j1939Refreshing: true,
          };
        }
        return {
          j1939Mode: nextMode,
          j1939Filter: filter,
          j1939Messages: EMPTY_J1939_MESSAGES,
          j1939HasOlder: false,
          j1939HasNewer: false,
          j1939RequestedEvicted: false,
          j1939Unsupported: false,
          j1939UnsupportedReason: null,
          j1939Error: null,
          j1939Loading: true,
          j1939Refreshing: kind === 'latest',
          j1939Progress: null,
        };
      },
      makeHopPatch: (update, retention, requestedEvicted, progress) => ({
        ...(update?.items !== undefined ? { j1939Messages: update.items } : {}),
        ...(update?.hasOlder !== undefined ? { j1939HasOlder: update.hasOlder } : {}),
        ...(update?.hasNewer !== undefined ? { j1939HasNewer: update.hasNewer } : {}),
        retention: resolveRetention(this.store.get().retention, retention),
        j1939RequestedEvicted: requestedEvicted,
        j1939Progress: progress,
      }),
      makeFinalPatch: ({
        kind,
        items,
        hasOlder,
        hasNewer,
        retention,
        requestedEvicted,
        skippedFrames,
        prevState,
      }) => ({
        j1939Messages: items,
        j1939HasOlder: hasOlder,
        j1939HasNewer: hasNewer,
        j1939Loading: false,
        j1939Refreshing: false,
        j1939Loaded: true,
        j1939Progress: null,
        retention: resolveRetention(this.store.get().retention, retention),
        j1939RequestedEvicted: requestedEvicted,
        j1939SkippedNonJ1939Frames:
          kind === 'older' || kind === 'newer'
            ? prevState.j1939SkippedNonJ1939Frames + skippedFrames
            : skippedFrames,
        ...(kind === 'latest' ? { j1939Unsupported: false, j1939UnsupportedReason: null } : {}),
        j1939Error: null,
      }),
      makeCancelPatch: () => ({
        j1939Loading: false,
        j1939Refreshing: false,
        j1939Progress: null,
      }),
      makeErrorPatch: (error, silent) => {
        if (isAbortError(error)) {
          return { j1939Loading: false, j1939Refreshing: false, j1939Progress: null };
        }
        const unsupReason = unsupportedReasonOf(error);
        if (unsupReason !== null) {
          return {
            j1939Loading: false,
            j1939Refreshing: false,
            j1939Progress: null,
            j1939Unsupported: true,
            j1939UnsupportedReason: unsupReason,
            j1939Error: null,
          };
        }
        if (silent && isTransientJ1939Unavailable(error)) {
          return { j1939Loading: false, j1939Refreshing: false, j1939Progress: null };
        }
        return {
          j1939Loading: false,
          j1939Refreshing: false,
          j1939Progress: null,
          j1939Error: errorMessage(error),
        };
      },
    };
  }

  private abortLatest(): void {
    this.latestSlot.abort();
    this.latestInFlight = null;
    this.latestInFlightMaxKeys = undefined;
    this.latestInFlightInlineDecode = false;
  }

  private abortAll(): void {
    this.rawEngine.abort();
    this.summarySlot.abort();
    this.bucketsSlot.abort();
    this.abortLatest();
    this.j1939Engine.abort();
    this.j1939DetailSlot.abort();
    this.canGate.abortAll();
  }

  private computeEffectiveTotalFrames(
    runId: string | null,
    retention: CanRetention | null,
  ): number {
    if (runId === null) {
      this.maxObservedTotalFrames = 0;
      return 0;
    }
    const retTotal = retention?.total_frames ?? 0;
    const liveSnap = readLiveFeedSnapshot(this.liveFeed);
    let eagerFramesLen = 0;
    if (liveSnap && liveSnap.runId === runId) {
      const desc = Object.getOwnPropertyDescriptor(liveSnap, 'frames');
      if (desc && 'value' in desc && Array.isArray(desc.value)) {
        eagerFramesLen = desc.value.length;
      }
    }
    const liveTotal =
      liveSnap && liveSnap.runId === runId
        ? Math.max(liveSnap.summary?.total_frames ?? 0, eagerFramesLen, liveSnap.latestSeq ?? 0)
        : 0;
    const next = Math.max(this.maxObservedTotalFrames, retTotal, liveTotal);
    this.maxObservedTotalFrames = next;
    return next;
  }

  private handleLiveFeedUpdate(): void {
    const prev = this.store.get();
    if (prev.runId === null) return;
    const nextEffective = this.computeEffectiveTotalFrames(prev.runId, prev.retention);
    if (nextEffective !== prev.effectiveTotalFrames) {
      this.patch({ effectiveTotalFrames: nextEffective });
      return;
    }
    this.evaluateJ1939LiveRefresh();
  }

  private clearJ1939LiveTimer(): void {
    if (this.j1939LiveTimer !== null) {
      clearTimeout(this.j1939LiveTimer);
      this.j1939LiveTimer = null;
    }
  }

  private resetJ1939LiveTracking(): void {
    this.clearJ1939LiveTimer();
    this.j1939LiveLastFlushAt = Number.NEGATIVE_INFINITY;
    this.j1939LiveLastKey = null;
    this.j1939LiveLastAttemptKey = null;
    this.j1939ManualInFlightSnap = null;
  }

  private markJ1939LiveExecuted(key: string): void {
    this.clearJ1939LiveTimer();
    this.j1939LiveLastFlushAt = Date.now();
    this.j1939LiveLastKey = key;
    this.j1939LiveLastAttemptKey = key;
  }

  private buildJ1939LiveKey(state: CanQueryState, totalOverride?: number): string | null {
    const cfg = this.j1939LiveFollow;
    if (!cfg || !cfg.enabled || state.runId === null) return null;
    const total = totalOverride ?? state.effectiveTotalFrames;
    if (total <= 0) return null;
    const liveSnap = readLiveFeedSnapshot(this.liveFeed);
    const vis = liveSnap && liveSnap.runId === state.runId ? liveSnap.visibility : 'unattached';
    const tlTag = cfg.timelineReady ? 'tl' : 'no-tl';
    const qKey = cfg.queryKey ?? '';
    return `${state.runId}:${vis}:${tlTag}:${total}:${qKey}`;
  }

  private evaluateJ1939LiveRefresh(): void {
    if (this.evaluatingLiveRefresh) return;
    this.evaluatingLiveRefresh = true;
    try {
      const cfg = this.j1939LiveFollow;
      const state = this.store.get();
      if (!cfg || !cfg.enabled || state.runId === null || state.j1939Mode !== 'live') {
        this.clearJ1939LiveTimer();
        return;
      }
      if (!state.j1939Loaded || state.j1939Loading || state.j1939Refreshing) {
        return;
      }
      const targetKey = this.buildJ1939LiveKey(state);
      if (targetKey === null || targetKey === this.j1939LiveLastKey) {
        return;
      }
      if (state.j1939Error !== null && targetKey === this.j1939LiveLastAttemptKey) {
        return;
      }

      const runRefresh = (key: string) => {
        const curCfg = this.j1939LiveFollow;
        if (!curCfg || !curCfg.enabled) return;
        this.markJ1939LiveExecuted(key);
        void this.queryJ1939Latest(curCfg.filter, { predicate: curCfg.predicate, silent: true });
      };

      const liveSnap = readLiveFeedSnapshot(this.liveFeed);
      const vis = liveSnap && liveSnap.runId === state.runId ? liveSnap.visibility : 'unattached';
      const immediate = vis === 'ended' || Boolean(cfg.timelineReady);
      if (immediate) {
        this.clearJ1939LiveTimer();
        runRefresh(targetKey);
        return;
      }
      const elapsed = Date.now() - this.j1939LiveLastFlushAt;
      if (elapsed >= this.j1939LiveRefreshMs) {
        this.clearJ1939LiveTimer();
        runRefresh(targetKey);
        return;
      }
      if (this.j1939LiveTimer === null) {
        const delay = Math.max(1, this.j1939LiveRefreshMs - elapsed);
        this.j1939LiveTimer = setTimeout(() => {
          this.j1939LiveTimer = null;
          const curState = this.store.get();
          const curCfg = this.j1939LiveFollow;
          if (
            !curCfg ||
            !curCfg.enabled ||
            curState.runId === null ||
            curState.j1939Mode !== 'live' ||
            curState.j1939Loading ||
            curState.j1939Refreshing
          ) {
            return;
          }
          const curKey = this.buildJ1939LiveKey(curState);
          if (curKey === null || curKey === this.j1939LiveLastKey) return;
          if (curState.j1939Error !== null && curKey === this.j1939LiveLastAttemptKey) return;
          runRefresh(curKey);
        }, delay);
      }
    } finally {
      this.evaluatingLiveRefresh = false;
    }
  }

  private patch(update: Partial<CanQueryState>): void {
    const prev = this.store.get();
    const nextRetention = 'retention' in update ? (update.retention ?? null) : prev.retention;
    const effectiveTotalFrames = this.computeEffectiveTotalFrames(prev.runId, nextRetention);
    this.store.set({ ...prev, ...update, effectiveTotalFrames });
    this.evaluateJ1939LiveRefresh();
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
      summaryFormat: null,
      retention: null,
      effectiveTotalFrames: this.computeEffectiveTotalFrames(runId, null),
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
      j1939Mode: 'live',
      j1939Messages: EMPTY_J1939_MESSAGES,
      j1939HasOlder: false,
      j1939HasNewer: false,
      j1939Loading: false,
      j1939Refreshing: false,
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
  clientOrFront: CanQueryClient | Front,
  options?: CanQueryControllerOptions,
): CanQueryController {
  if (typeof clientOrFront !== 'object' || clientOrFront === null) {
    throw new ActionError(
      'invalid-argument',
      'createCanQueryController requires a Front or CanQueryClient instance',
      'refused',
    );
  }
  const low = tryGetLowClient(clientOrFront);
  const client: CanQueryClient = low ?? (clientOrFront as CanQueryClient);
  if (
    typeof client.getCanSummary !== 'function' ||
    typeof client.queryCanFrames !== 'function' ||
    typeof client.getCanBuckets !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'createCanQueryController requires a Front or CanQueryClient instance',
      'refused',
    );
  }
  const resolvedOptions: CanQueryControllerOptions | undefined =
    low && options?.liveFeed === undefined
      ? { ...(options ?? {}), liveFeed: (clientOrFront as Front).can }
      : options;
  return new CanQueryControllerImpl(client, resolvedOptions);
}
