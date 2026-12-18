import { Injectable, computed, inject, signal } from '@angular/core';
import { ActionError, type RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import { errorMessage } from '@vehicle-sil/gui-client/low';
import { TimelineDocument, readTimeline } from '@vehicle-sil/gui-client/timeline';
import {
  CanReplayModel,
  extractTimelineRunId,
  normalizeTimelineApiPath,
  parseCanReplayTimeline,
} from '../can/can-replay';
import { GUI_FRONT, readableSignal } from './session/gui-client';

/** Reserved client-local slots for uploaded `.timeline.json` files (never fetched over HTTP). */
export type LocalTimelineSlot = 'local:after' | 'local:before';

/** Normalized white-box source token accepted by `?timeline=` and `?compare=` query parameters. */
export type TimelineSourceToken = LocalTimelineSlot | `api/timeline/${string}`;

/** Maximum number of server-fetched `TimelineDocument` entries held in the bounded LRU cache. */
export const SERVER_TIMELINE_CACHE_LIMIT = 8;

/** Validated local `.timeline.json` entry held in memory for a reserved `local:*` slot. */
export interface LocalTimelineEntry {
  readonly slot: LocalTimelineSlot;
  readonly fileName: string;
  readonly document: TimelineDocument;
  readonly canReplay: CanReplayModel;
}

/** Result of validating and storing a local `.timeline.json` file into a slot. */
export type LoadLocalTimelineResult =
  | { readonly ok: true; readonly entry: LocalTimelineEntry }
  | { readonly ok: false; readonly message: string };

/** Thrown when a `local:*` slot token is requested while empty (e.g. after a hard page reload). */
export class LocalTimelineMissingError extends Error {
  constructor(readonly slot: LocalTimelineSlot) {
    super(`Local timeline slot "${slot}" is empty`);
    this.name = 'LocalTimelineMissingError';
  }
}

/** Thrown when a raw `?timeline=` or `?compare=` value fails strict white-box validation. */
export class InvalidTimelineSourceError extends Error {
  constructor(readonly raw: string) {
    super(`Invalid timeline source token: "${raw}"`);
    this.name = 'InvalidTimelineSourceError';
  }
}

/** Returns true when `value` is one of the two reserved local timeline slot tokens. */
export function isLocalTimelineSlot(value: string | null | undefined): value is LocalTimelineSlot {
  return value === 'local:after' || value === 'local:before';
}

/**
 * Strictly validates a `?timeline=` or `?compare=` query parameter value.
 * Accepts ONLY:
 *   1. `api/timeline/<run_id>` (validated by `normalizeTimelineApiPath`)
 *   2. Reserved local tokens `'local:after'` / `'local:before'`
 * Rejects all external URLs, `//`, traversal paths, arbitrary endpoints, and unknown tokens.
 */
export function normalizeTimelineSourceToken(
  raw: string | null | undefined,
): TimelineSourceToken | null {
  if (typeof raw !== 'string') return null;
  if (isLocalTimelineSlot(raw)) return raw;
  const normalized = normalizeTimelineApiPath(raw);
  return normalized as TimelineSourceToken | null;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the timeline request was aborted', 'unknown'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new ActionError('aborted', 'the timeline request was aborted', 'unknown'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Shared client-side store for 2-run timeline comparison across `/` and `/can`:
 * - Exposes authoritative server-retained timeline summaries (`front.timelines`).
 * - Validates and stores uploaded local `.timeline.json` files under `'local:after'` / `'local:before'`
 *   with `CanReplayModel.sourceUrl` set to the slot token.
 * - Fetches server timelines via `front.timeline({ url })` once and caches validated `TimelineDocument`s
 *   in a bounded 8-entry LRU keyed by `run_id`, avoiding duplicate fetches and surviving `--keep-runs` eviction.
 */
@Injectable({ providedIn: 'root' })
export class TimelineCompareStore {
  private readonly front = inject(GUI_FRONT);

  /** Authoritative list of server-retained timelines (oldest first, matching server retention order). */
  readonly retainedTimelines = readableSignal<readonly RetainedTimelineSummary[]>(
    this.front.timelines,
  );

  private readonly localSlotsState = signal<
    Readonly<Record<LocalTimelineSlot, LocalTimelineEntry | null>>
  >({
    'local:after': null,
    'local:before': null,
  });

  /** Signal map of currently loaded local `.timeline.json` slots. */
  readonly localSlots = this.localSlotsState.asReadonly();
  readonly localAfter = computed(() => this.localSlotsState()['local:after']);
  readonly localBefore = computed(() => this.localSlotsState()['local:before']);

  /** Bounded LRU cache of server-fetched timelines, keyed by `run_id` (most recent at Map tail). */
  private readonly serverCache = new Map<string, TimelineDocument>();
  private readonly inFlight = new Map<string, Promise<TimelineDocument>>();

  /** Returns the loaded local slot entry, or null if empty. */
  getLocal(slot: LocalTimelineSlot): LocalTimelineEntry | null {
    return this.localSlotsState()[slot];
  }

  /** Returns the cached `CanReplayModel` for a local slot, or null if empty. */
  getLocalCanReplay(slot: LocalTimelineSlot): CanReplayModel | null {
    return this.localSlotsState()[slot]?.canReplay ?? null;
  }

  /** Reads a local `File`, validates it with `readTimeline()` and `parseCanReplayTimeline()`, and stores it in `slot`. */
  async loadLocalFile(slot: LocalTimelineSlot, file: File): Promise<LoadLocalTimelineResult> {
    let text: string;
    try {
      text = await file.text();
    } catch (err: unknown) {
      return { ok: false, message: errorMessage(err) };
    }
    return this.setLocalText(slot, text, file.name);
  }

  /** Validates raw JSON text (or parsed object) and stores it under `slot` without modifying the slot on error. */
  setLocalText(
    slot: LocalTimelineSlot,
    input: string | Record<string, unknown>,
    fileName: string,
  ): LoadLocalTimelineResult {
    const read = readTimeline(input, fileName);
    if (read.error !== undefined || !read.timeline) {
      return { ok: false, message: read.error ?? 'Invalid timeline file' };
    }
    const replay = parseCanReplayTimeline(read.timeline, {
      label: fileName,
      sourceUrl: slot,
    });
    if (!replay.ok) {
      return {
        ok: false,
        message: replay.detail ? `${replay.code}: ${replay.detail}` : replay.code,
      };
    }
    const entry: LocalTimelineEntry = {
      slot,
      fileName,
      document: read.timeline,
      canReplay: replay.model,
    };
    this.localSlotsState.update((prev) => ({ ...prev, [slot]: entry }));
    return { ok: true, entry };
  }

  /** Clears one local slot or both local slots when `slot` is omitted. */
  clearLocal(slot?: LocalTimelineSlot): void {
    if (slot) {
      if (this.localSlotsState()[slot] === null) return;
      this.localSlotsState.update((prev) => ({ ...prev, [slot]: null }));
      return;
    }
    const current = this.localSlotsState();
    if (current['local:after'] === null && current['local:before'] === null) return;
    this.localSlotsState.set({ 'local:after': null, 'local:before': null });
  }

  /** Looks up a server timeline in the bounded LRU cache without issuing HTTP traffic (refreshes recency on hit). */
  getCachedServer(tokenOrRunId: string): TimelineDocument | null {
    const runId = extractTimelineRunId(tokenOrRunId) ?? tokenOrRunId;
    const hit = this.serverCache.get(runId);
    if (!hit) return null;
    this.serverCache.delete(runId);
    this.serverCache.set(runId, hit);
    return hit;
  }

  /** Returns a cached `TimelineDocument` synchronously for either a local slot or a cached server run. */
  getDocumentSync(token: TimelineSourceToken | null): TimelineDocument | null {
    if (token === null) return null;
    if (isLocalTimelineSlot(token)) {
      return this.localSlotsState()[token]?.document ?? null;
    }
    return this.getCachedServer(token);
  }

  /** Ordered list of cached server `run_id` keys (oldest first, most-recently-used last). */
  cachedServerRunIds(): readonly string[] {
    return [...this.serverCache.keys()];
  }

  /** Clears the server LRU cache (for tests or explicit reset). */
  clearServerCache(): void {
    this.serverCache.clear();
  }

  /**
   * Resolves a white-box validated `TimelineSourceToken`:
   * - Rejects invalid strings immediately with `InvalidTimelineSourceError` (zero HTTP requests).
   * - Resolves `'local:after'` / `'local:before'` strictly from memory (throws `LocalTimelineMissingError` if empty; zero HTTP requests).
   * - Resolves `api/timeline/<run_id>` from the 8-entry LRU cache or fetches once via `front.timeline({ url })`.
   */
  loadTimeline(rawToken: string, options?: { signal?: AbortSignal }): Promise<TimelineDocument> {
    const token = normalizeTimelineSourceToken(rawToken);
    if (token === null) {
      return Promise.reject(new InvalidTimelineSourceError(rawToken));
    }
    if (isLocalTimelineSlot(token)) {
      const local = this.localSlotsState()[token];
      if (!local) {
        return Promise.reject(new LocalTimelineMissingError(token));
      }
      return Promise.resolve(local.document);
    }
    const runId = extractTimelineRunId(token);
    if (!runId) {
      return Promise.reject(new InvalidTimelineSourceError(rawToken));
    }
    const cached = this.getCachedServer(runId);
    if (cached) {
      return Promise.resolve(cached);
    }
    let pending = this.inFlight.get(runId);
    if (!pending) {
      pending = this.front
        .timeline({ url: token })
        .then((raw) => {
          const read = readTimeline(raw, token);
          if (read.error !== undefined || !read.timeline) {
            throw new Error(read.error ?? `Invalid timeline response from ${token}`);
          }
          this.putServerCache(runId, read.timeline);
          return read.timeline;
        })
        .finally(() => {
          this.inFlight.delete(runId);
        });
      this.inFlight.set(runId, pending);
    }
    return awaitWithAbort(pending, options?.signal);
  }

  private putServerCache(runId: string, doc: TimelineDocument): void {
    this.serverCache.delete(runId);
    this.serverCache.set(runId, doc);
    while (this.serverCache.size > SERVER_TIMELINE_CACHE_LIMIT) {
      const oldest = this.serverCache.keys().next().value;
      if (oldest === undefined) break;
      this.serverCache.delete(oldest);
    }
  }
}
