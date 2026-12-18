/**
 * Revision-fenced, bounded LRU cache unifying REST inline row summaries (`?decode=summary`) and
 * WebSocket live-tail batch decodes (`POST api/can-codecs/decode-batch`) behind one lookup key.
 */

import type { CanFrame } from './can';
import { CAN_FLAG_EXTENDED, CAN_FLAG_FD, CAN_FLAG_RTR } from './can';
import { tryGetLowClient } from './front-low';
import type { Front } from './front-types';
import type {
  CanCodecDecodeBatchRequest,
  CanCodecDecodeBatchResponse,
  CanCodecDecodeRequest,
  CanCodecsListResponse,
  CanFramesQueryResponse,
  CanJ1939MessageItem,
  CanJ1939MessageStatus,
  CanLatestResponse,
  CanRequestOptions,
  CanRowDecodeSummary,
} from './protocol';
import { ErrorSink, Writable, rethrowLater } from './values';

/** Default bounded LRU capacity for cached row decode summaries. */
export const DEFAULT_DECODE_CACHE_MAX_ENTRIES = 8_192;

/** Maximum items sent in one `POST api/can-codecs/decode-batch` request (server cap is 2,000). */
export const MAX_DECODE_BATCH_ITEMS = 500;

export interface CanRowDecodeBatchClient {
  decodeCanBatch(
    request: CanCodecDecodeBatchRequest,
    options?: CanRequestOptions,
  ): Promise<CanCodecDecodeBatchResponse>;
}

export interface CanRowDecodeCacheSink {
  ingestFramesResponse(resp: CanFramesQueryResponse): void;
  ingestLatestResponse(resp: CanLatestResponse): void;
  ingestJ1939Response(resp: CanJ1939MessagesResponseLike): void;
}

export interface CanJ1939MessagesResponseLike {
  readonly codec_revision?: number;
  readonly items: readonly CanJ1939MessageItem[];
}

export type CanFrameKeyInput = Pick<
  CanFrame,
  'network' | 'id' | 'extended' | 'rtr' | 'fd' | 'dataHex'
>;

export type CanDecodeBatchCandidate =
  | {
      readonly kind: 'raw';
      readonly frame: CanFrameKeyInput;
    }
  | {
      readonly kind: 'j1939';
      readonly message: Pick<
        CanJ1939MessageItem,
        'network' | 'pgn' | 'sa' | 'da' | 'status' | 'data'
      >;
    };

export interface CanRowDecodeCacheSnapshot {
  /** Highest authoritative `codec_revision` observed from server responses (monotonically non-decreasing). */
  readonly revision: number;
  /** Bumped whenever the cache map resets (revision advance or clear) or receives new decoded entries. */
  readonly version: number;
  /** Current number of entries in the LRU cache (including `null` negative caches for unmatched rows). */
  readonly size: number;
  /** Registered bus names learned from `syncCodecs()`, or `null` when unknown yet. */
  readonly activeNetworks: ReadonlySet<string> | null;
}

function normalizeUpperCompactHex(dataHex: string): string {
  if (!dataHex) return '';
  let clean = dataHex;
  for (let i = 0; i < dataHex.length; i++) {
    if (dataHex.charCodeAt(i) <= 32) {
      clean = dataHex.replace(/\s+/g, '');
      break;
    }
  }
  return clean.length === 0 ? '' : clean.toUpperCase();
}

/**
 * Collision-free NUL-delimited cache key for a Raw CAN frame row.
 * Uses length-prefixed `network` + NUL separators across unsigned `id`, wire `flags` (`EXT | RTR | FD`),
 * and normalized uppercase hex payload so arbitrary bus names cannot collide.
 */
export function rawCanRowDecodeKey(
  network: string,
  id: number,
  flags: number,
  dataHex: string,
): string {
  const ext = flags & CAN_FLAG_EXTENDED ? 1 : 0;
  const rtr = flags & CAN_FLAG_RTR ? 1 : 0;
  const fd = flags & CAN_FLAG_FD ? 1 : 0;
  return `r:${network.length}:${network}\0${id >>> 0}\0${ext}\0${rtr}\0${fd}\0${normalizeUpperCompactHex(dataHex)}`;
}

/**
 * Collision-free NUL-delimited cache key for a reconstructed J1939 message row.
 * Uses length-prefixed `network` + NUL separators across `pgn` (or `'none'`), `sa`, `da` (or `'none'`),
 * `status`, and normalized uppercase hex payload.
 */
export function j1939RowDecodeKey(
  network: string,
  hasPgn: boolean,
  pgn: number | null,
  sa: number,
  da: number | null,
  status: CanJ1939MessageStatus,
  dataHex: string,
): string {
  const pgnPart = hasPgn && pgn !== null ? String(pgn) : 'none';
  const daPart = da !== null ? String(da) : 'none';
  return `j:${network.length}:${network}\0${pgnPart}\0${sa}\0${daPart}\0${status}\0${normalizeUpperCompactHex(dataHex)}`;
}

/** Builds the canonical cache key for a `CanFrame`. */
export function canFrameRowDecodeKey(frame: CanFrameKeyInput): string {
  const flags =
    (frame.extended ? CAN_FLAG_EXTENDED : 0) |
    (frame.rtr ? CAN_FLAG_RTR : 0) |
    (frame.fd ? CAN_FLAG_FD : 0);
  return rawCanRowDecodeKey(frame.network, frame.id, flags, frame.dataHex);
}

/** Builds the canonical cache key for a `CanJ1939MessageItem`. */
export function j1939ItemRowDecodeKey(
  item: Pick<CanJ1939MessageItem, 'network' | 'pgn' | 'sa' | 'da' | 'status' | 'data'>,
): string {
  return j1939RowDecodeKey(
    item.network,
    item.pgn !== null,
    item.pgn,
    item.sa,
    item.da,
    item.status,
    item.data,
  );
}

function keyNetwork(key: string): string | null {
  const colon = key.indexOf(':', 2);
  if (colon < 3) return null;
  const len = Number(key.slice(2, colon));
  if (!Number.isInteger(len) || len < 0) return null;
  return key.slice(colon + 1, colon + 1 + len);
}

function candidateKey(candidate: CanDecodeBatchCandidate): string {
  if (candidate.kind === 'raw') {
    return canFrameRowDecodeKey(candidate.frame);
  }
  return j1939ItemRowDecodeKey(candidate.message);
}

function candidateNetwork(candidate: CanDecodeBatchCandidate): string {
  return candidate.kind === 'raw' ? candidate.frame.network : candidate.message.network;
}

function candidateToWireRequest(candidate: CanDecodeBatchCandidate): CanCodecDecodeRequest {
  if (candidate.kind === 'raw') {
    const f = candidate.frame;
    return {
      kind: 'raw',
      network: f.network,
      can_id: f.id,
      extended: f.extended,
      rtr: f.rtr,
      data: normalizeUpperCompactHex(f.dataHex),
    };
  }
  const m = candidate.message;
  return {
    kind: 'j1939',
    network: m.network,
    pgn: m.pgn,
    sa: m.sa,
    da: m.da,
    status: m.status,
    data: normalizeUpperCompactHex(m.data),
  };
}

export interface CanRowDecodeCache extends CanRowDecodeCacheSink {
  state(): CanRowDecodeCacheSnapshot;
  subscribe(listener: (snapshot: CanRowDecodeCacheSnapshot) => void): () => void;
  /** Reads a cached summary (`CanRowDecodeSummary`, `null` for confirmed unmatched, or `undefined` on miss). */
  get(key: string): CanRowDecodeSummary | null | undefined;
  /** Convenience lookup for a Raw `CanFrame`. */
  getFrame(frame: CanFrameKeyInput): CanRowDecodeSummary | null | undefined;
  /** Convenience lookup for a `CanJ1939MessageItem`. */
  getJ1939Message(
    item: Pick<CanJ1939MessageItem, 'network' | 'pgn' | 'sa' | 'da' | 'status' | 'data'>,
  ): CanRowDecodeSummary | null | undefined;
  /** Returns true when codecs are known to exist on `network` (or when `activeNetworks` is not yet known and `revision > 0`). */
  shouldDecodeNetwork(network: string): boolean;
  /** Applies an authoritative codec list snapshot (`GET api/can-codecs`), ignoring older `codec_revision`. */
  syncCodecs(list: Pick<CanCodecsListResponse, 'codec_revision' | 'available' | 'items'>): void;
  /**
   * Advances the monotonic revision fence.
   * Returns `false` if `rev < state().revision` (stale response that must be discarded).
   */
  observeRevision(rev: number): boolean;
  /** Fetches summaries via `decode-batch` only for uncached misses on active networks. */
  ensureBatch(
    candidates: readonly CanDecodeBatchCandidate[],
    client: CanRowDecodeBatchClient | Front,
    options?: { readonly maxSignals?: number },
  ): Promise<void>;
  /** Clears cached entries, aborts pending batch requests, and advances the clear generation epoch. */
  clear(): void;
  /** Clears entries and permanently aborts pending batch requests. */
  dispose(): void;
}

class CanRowDecodeCacheImpl implements CanRowDecodeCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CanRowDecodeSummary | null>();
  private readonly store: Writable<CanRowDecodeCacheSnapshot>;
  private knownRevision = 0;
  private clearEpoch = 0;
  private version = 0;
  private activeNetworks: ReadonlySet<string> | null = null;
  private inFlightRevision = -1;
  private inFlightKeys = new Set<string>();
  private activeControllers = new Set<AbortController>();
  private disposed = false;

  constructor(options: { readonly maxEntries?: number; readonly onError?: ErrorSink } = {}) {
    this.maxEntries =
      options.maxEntries !== undefined &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : DEFAULT_DECODE_CACHE_MAX_ENTRIES;
    this.store = new Writable<CanRowDecodeCacheSnapshot>(
      { revision: 0, version: 0, size: 0, activeNetworks: null },
      Object.is,
      options.onError ?? rethrowLater,
    );
  }

  state(): CanRowDecodeCacheSnapshot {
    return this.store.get();
  }

  subscribe(listener: (snapshot: CanRowDecodeCacheSnapshot) => void): () => void {
    return this.store.subscribe(listener);
  }

  get(key: string): CanRowDecodeSummary | null | undefined {
    if (!this.entries.has(key)) return undefined;
    const val = this.entries.get(key)!;
    // Promote to MRU.
    this.entries.delete(key);
    this.entries.set(key, val);
    return val;
  }

  getFrame(frame: CanFrameKeyInput): CanRowDecodeSummary | null | undefined {
    return this.get(canFrameRowDecodeKey(frame));
  }

  getJ1939Message(
    item: Pick<CanJ1939MessageItem, 'network' | 'pgn' | 'sa' | 'da' | 'status' | 'data'>,
  ): CanRowDecodeSummary | null | undefined {
    return this.get(j1939ItemRowDecodeKey(item));
  }

  shouldDecodeNetwork(network: string): boolean {
    if (this.activeNetworks !== null) {
      return this.activeNetworks.has(network);
    }
    return this.knownRevision > 0;
  }

  observeRevision(rev: number): boolean {
    if (this.disposed) return false;
    if (rev < this.knownRevision) {
      return false;
    }
    if (rev > this.knownRevision) {
      this.resetForRevision(rev, this.activeNetworks);
    }
    return true;
  }

  syncCodecs(list: Pick<CanCodecsListResponse, 'codec_revision' | 'available' | 'items'>): void {
    if (this.disposed) return;
    const rev = list.codec_revision ?? this.knownRevision;
    if (rev < this.knownRevision) {
      return;
    }
    const nextNets = new Set<string>();
    if (list.available) {
      for (const item of list.items) {
        nextNets.add(item.network);
      }
    }
    if (rev > this.knownRevision) {
      this.resetForRevision(rev, nextNets);
      return;
    }
    const prevNets = this.activeNetworks;
    let changed = prevNets === null || prevNets.size !== nextNets.size;
    if (!changed && prevNets !== null) {
      for (const net of nextNets) {
        if (!prevNets.has(net)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.activeNetworks = nextNets;
      if (nextNets.size === 0) {
        this.clearEpoch += 1;
        this.abortInFlight();
        this.inFlightKeys.clear();
        if (this.entries.size > 0) {
          this.entries.clear();
        }
      } else {
        for (const k of [...this.entries.keys()]) {
          const net = keyNetwork(k);
          if (net !== null && !nextNets.has(net)) {
            this.entries.delete(k);
          }
        }
        for (const k of [...this.inFlightKeys]) {
          const net = keyNetwork(k);
          if (net !== null && !nextNets.has(net)) {
            this.inFlightKeys.delete(k);
          }
        }
      }
      this.version += 1;
      this.publish();
    }
  }

  ingestFramesResponse(resp: CanFramesQueryResponse): void {
    if (this.disposed || resp.codec_revision === undefined) return;
    if (!this.observeRevision(resp.codec_revision)) return;
    let touched = false;
    for (const item of resp.items) {
      if (item.decode === undefined) continue;
      const flags =
        (item.extended ? CAN_FLAG_EXTENDED : 0) |
        (item.rtr ? CAN_FLAG_RTR : 0) |
        (item.fd ? CAN_FLAG_FD : 0);
      const key = rawCanRowDecodeKey(item.network, item.id, flags, item.data);
      this.setLru(key, item.decode);
      touched = true;
    }
    if (touched) {
      this.version += 1;
      this.publish();
    }
  }

  ingestLatestResponse(resp: CanLatestResponse): void {
    if (this.disposed || resp.codec_revision === undefined) return;
    if (!this.observeRevision(resp.codec_revision)) return;
    let touched = false;
    for (const entry of resp.entries) {
      const item = entry.latest;
      if (item.decode === undefined) continue;
      const flags =
        (item.extended ? CAN_FLAG_EXTENDED : 0) |
        (item.rtr ? CAN_FLAG_RTR : 0) |
        (item.fd ? CAN_FLAG_FD : 0);
      const key = rawCanRowDecodeKey(item.network, item.id, flags, item.data);
      this.setLru(key, item.decode);
      touched = true;
    }
    if (touched) {
      this.version += 1;
      this.publish();
    }
  }

  ingestJ1939Response(resp: CanJ1939MessagesResponseLike): void {
    if (this.disposed || resp.codec_revision === undefined) return;
    if (!this.observeRevision(resp.codec_revision)) return;
    let touched = false;
    for (const item of resp.items) {
      if (item.decode === undefined) continue;
      const key = j1939ItemRowDecodeKey(item);
      this.setLru(key, item.decode);
      touched = true;
    }
    if (touched) {
      this.version += 1;
      this.publish();
    }
  }

  async ensureBatch(
    candidates: readonly CanDecodeBatchCandidate[],
    clientOrFront: CanRowDecodeBatchClient | Front,
    options: { readonly maxSignals?: number } = {},
  ): Promise<void> {
    const client: CanRowDecodeBatchClient =
      tryGetLowClient(clientOrFront) ?? (clientOrFront as CanRowDecodeBatchClient);
    if (this.disposed || candidates.length === 0) return;

    const misses: { key: string; network: string; wire: CanCodecDecodeRequest }[] = [];
    const batchSeen = new Set<string>();
    for (const c of candidates) {
      const net = candidateNetwork(c);
      if (!this.shouldDecodeNetwork(net)) continue;
      const key = candidateKey(c);
      if (batchSeen.has(key) || this.entries.has(key) || this.inFlightKeys.has(key)) continue;
      batchSeen.add(key);
      misses.push({ key, network: net, wire: candidateToWireRequest(c) });
    }
    if (misses.length === 0) return;

    const callEpoch = this.clearEpoch;
    for (let offset = 0; offset < misses.length; offset += MAX_DECODE_BATCH_ITEMS) {
      if (this.disposed || this.clearEpoch !== callEpoch) return;
      const rawSlice = misses.slice(offset, offset + MAX_DECODE_BATCH_ITEMS);
      const sliceRev = this.knownRevision;
      if (this.inFlightRevision !== sliceRev) {
        this.inFlightRevision = sliceRev;
        this.inFlightKeys.clear();
      }
      const activeSlice: { key: string; network: string; wire: CanCodecDecodeRequest }[] = [];
      for (const m of rawSlice) {
        if (!this.shouldDecodeNetwork(m.network)) continue;
        if (this.entries.has(m.key) || this.inFlightKeys.has(m.key)) continue;
        this.inFlightKeys.add(m.key);
        activeSlice.push(m);
      }
      if (activeSlice.length === 0) continue;

      const ac = new AbortController();
      this.activeControllers.add(ac);
      try {
        const resp = await client.decodeCanBatch(
          {
            items: activeSlice.map((m) => m.wire),
            ...(options.maxSignals !== undefined ? { max_signals: options.maxSignals } : {}),
          },
          { signal: ac.signal },
        );
        if (this.disposed || ac.signal.aborted || this.clearEpoch !== callEpoch) return;
        if (!this.observeRevision(resp.codec_revision)) {
          // Stale revision: discard cleanly without poisoning newer entries.
          return;
        }
        if (this.clearEpoch !== callEpoch) return;
        const limit = Math.min(activeSlice.length, resp.items.length);
        let touched = false;
        for (let i = 0; i < limit; i++) {
          if (!this.shouldDecodeNetwork(activeSlice[i].network)) continue;
          this.setLru(activeSlice[i].key, resp.items[i] ?? null);
          touched = true;
        }
        if (touched) {
          this.version += 1;
          this.publish();
        }
      } catch {
        if (this.disposed || ac.signal.aborted || this.clearEpoch !== callEpoch) return;
        // Non-fatal: transient batch errors leave rows rendering fallback `—`
      } finally {
        this.activeControllers.delete(ac);
        if (this.inFlightRevision === sliceRev && this.clearEpoch === callEpoch) {
          for (const m of activeSlice) {
            this.inFlightKeys.delete(m.key);
          }
        }
      }
    }
  }

  clear(): void {
    if (this.disposed) return;
    this.clearEpoch += 1;
    this.abortInFlight();
    this.inFlightKeys.clear();
    this.entries.clear();
    this.version += 1;
    this.publish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearEpoch += 1;
    this.abortInFlight();
    this.inFlightKeys.clear();
    this.entries.clear();
  }

  private abortInFlight(): void {
    for (const ac of this.activeControllers) {
      ac.abort();
    }
    this.activeControllers.clear();
  }

  private resetForRevision(rev: number, nets: ReadonlySet<string> | null): void {
    // Only abort active requests when all codecs are removed; sibling requests targeting
    // newer revisions must survive and older responses are filtered by observeRevision().
    if (nets !== null && nets.size === 0) {
      this.clearEpoch += 1;
      this.abortInFlight();
    }
    this.knownRevision = rev;
    this.entries.clear();
    this.inFlightRevision = rev;
    this.inFlightKeys.clear();
    this.activeNetworks = nets;
    this.version += 1;
    this.publish();
  }

  private setLru(key: string, value: CanRowDecodeSummary | null): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, value);
  }

  private publish(): void {
    this.store.set({
      revision: this.knownRevision,
      version: this.version,
      size: this.entries.size,
      activeNetworks: this.activeNetworks,
    });
  }
}

/** Creates a revision-fenced, bounded LRU cache unifying REST inline decodes and WS live-tail decodes. */
export function createCanRowDecodeCache(options?: {
  readonly maxEntries?: number;
  readonly onError?: ErrorSink;
}): CanRowDecodeCache {
  return new CanRowDecodeCacheImpl(options);
}
