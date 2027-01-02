import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import type { VariableRef } from '@vehicle-sil/gui-client';
import { HISTORY_MAX, type VariableWatch } from '@vehicle-sil/gui-client/low';
import { GUI_CLIENT } from './gui-client';

/** Default history points retained per graph signal (matches `GRAPH_POINTS` in `graph-widget.ts`). */
export const RETAINED_GRAPH_POINTS = 600;

/**
 * Automatic LRU upper bound on simultaneously retained graph signals per Run.
 * Evicts the least-recently-viewed signal when a new signal exceeds the cap.
 */
export const MAX_RETAINED_WAVEFORMS = new InjectionToken<number>('MAX_RETAINED_WAVEFORMS', {
  providedIn: 'root',
  factory: () => 32,
});

interface RetainedEntry {
  readonly ref: VariableRef;
  readonly demands: Map<symbol, number>;
  points: number;
}

interface HistoryBucket {
  readonly keys: ReadonlySet<string>;
  readonly watch: VariableWatch;
}

function refKey(ref: VariableRef): string {
  return `${ref.peer}\u0000${ref.name}`;
}

function normalizePoints(points: number | undefined): number {
  if (typeof points !== 'number' || !Number.isFinite(points)) return RETAINED_GRAPH_POINTS;
  const count = Math.floor(points);
  return count >= 2 ? Math.min(count, HISTORY_MAX) : RETAINED_GRAPH_POINTS;
}

/**
 * Run-scoped automatic LRU waveform history retention for displayed `GraphWidget` signals.
 *
 * Keeps a direct `client.variables.watch(refs, { history })` per point count with zero
 * `values` listeners so `@vehicle-sil/gui-client`'s shared `HistoryStore` and continuity-break
 * tracking (`gapBefore` / `gapKind`) stay active across `/variables` <-> `/` route switches,
 * viewport scroll-out (`setVisible(false)`), search/ECU filtering, and Standard <-> Workbench
 * mode switches without duplicating ring buffers or polling work.
 */
@Injectable({ providedIn: 'root' })
export class WaveformHistoryRetention {
  private readonly client = inject(GUI_CLIENT);
  readonly maxRetained = inject(MAX_RETAINED_WAVEFORMS);

  private entries = new Map<string, RetainedEntry>();
  private readonly retainedKeys = signal<ReadonlySet<string>>(new Set());
  private readonly runIdentity = signal<string | null>(null);
  private readonly runRev = signal(0);
  private buckets = new Map<number, HistoryBucket>();
  private lastRunIdentity: string | null = null;
  private closed = false;

  /** True while the server reports an active or ended Run session (`session !== null`). */
  readonly hasRun = computed(() => this.runIdentity() !== null);
  /** Increments on every Run identity transition so mounted widgets can register for the new Run. */
  readonly runRevision = this.runRev.asReadonly();
  /** Number of graph signals currently retained for the active or ended Run. */
  readonly retainedCount = computed(() => this.retainedKeys().size);

  constructor() {
    const initial = this.currentRunIdentity();
    this.lastRunIdentity = initial;
    this.runIdentity.set(initial);
    const stopSession = this.client.session.session.subscribe(() => this.syncRunIdentity());
    inject(DestroyRef).onDestroy(() => {
      this.closed = true;
      stopSession();
      this.releaseAll();
    });
  }

  /** Reactive check whether `ref` is currently retained across off-screen and route transitions. */
  isRetained(ref: VariableRef): boolean {
    return this.retainedKeys().has(refKey(ref));
  }

  /**
   * Registers or touches `ref` as most-recently-used for the current Run, evicting the oldest
   * entry once `maxRetained` is reached. Raises the retained length when no widget is active.
   */
  retain(ref: VariableRef, points = RETAINED_GRAPH_POINTS): boolean {
    return this.touch(ref, normalizePoints(points), false) !== undefined;
  }

  /** Registers a visible widget's demand, keeping the last length when the last widget leaves. */
  registerDemand(ref: VariableRef, points = RETAINED_GRAPH_POINTS): (() => void) | undefined {
    const requested = normalizePoints(points);
    const entry = this.touch(ref, requested, true);
    if (entry === undefined) return undefined;

    const key = refKey(ref);
    const demand = Symbol();
    entry.demands.set(demand, requested);
    return () => {
      if (this.entries.get(key) !== entry || !entry.demands.has(demand)) return;
      if (requested === entry.points && entry.demands.size > 1) {
        let remaining = 0;
        for (const [other, count] of entry.demands) {
          if (other !== demand) remaining = Math.max(remaining, count);
        }
        this.updatePoints(entry, remaining);
      }
      entry.demands.delete(demand);
    };
  }

  /** Releases all retained signals and closes their background watches immediately. */
  clearAll(): void {
    if (this.closed) return;
    this.syncRunIdentity();
    this.releaseAll();
  }

  private touch(ref: VariableRef, requested: number, active: boolean): RetainedEntry | undefined {
    if (this.closed || this.maxRetained <= 0) return undefined;
    this.syncRunIdentity();
    if (this.lastRunIdentity === null) return undefined;
    const key = refKey(ref);
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      const hasActive = existing.demands.size > 0;
      if (active || !hasActive) {
        this.updatePoints(
          existing,
          active && !hasActive ? requested : Math.max(existing.points, requested),
        );
      }
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }
    const next = new Map(this.entries);
    while (next.size >= this.maxRetained) {
      const oldestKey = next.keys().next().value;
      if (oldestKey === undefined) break;
      next.delete(oldestKey);
    }
    const entry = {
      ref: { peer: ref.peer, name: ref.name },
      points: requested,
      demands: new Map<symbol, number>(),
    };
    next.set(key, entry);
    this.commitWatches(next);
    this.entries = next;
    this.retainedKeys.set(new Set(next.keys()));
    return entry;
  }

  private currentRunIdentity(): string | null {
    const session = this.client.session.session.get();
    if (session === null) return null;
    const target = this.client.session.currentTarget();
    const switchSeq = this.client.session.runSwitchSeq();
    return target
      ? `${target.instance}\u0000${target.run_id}\u0000${switchSeq}`
      : `\u0000${session.id}\u0000${switchSeq}`;
  }

  private syncRunIdentity(): void {
    const next = this.currentRunIdentity();
    if (next === this.lastRunIdentity) return;
    this.lastRunIdentity = next;
    this.runIdentity.set(next);
    this.releaseAll();
    this.runRev.update((n) => n + 1);
  }

  private updatePoints(entry: RetainedEntry, points: number): void {
    if (points === entry.points) return;
    this.commitWatches(this.entries, { entry, points });
    entry.points = points;
  }

  private commitWatches(
    entries: ReadonlyMap<string, RetainedEntry>,
    updated?: { entry: RetainedEntry; points: number },
  ): void {
    const groups = new Map<number, Set<string>>();
    for (const [key, entry] of entries) {
      const points = entry === updated?.entry ? updated.points : entry.points;
      let keys = groups.get(points);
      if (!keys) {
        keys = new Set();
        groups.set(points, keys);
      }
      keys.add(key);
    }

    const previous = this.buckets;
    const next = new Map<number, HistoryBucket>();
    try {
      // Keep history and continuity markers alive while all changed buckets are opened.
      for (const [points, keys] of groups) {
        const bucket = previous.get(points);
        if (
          bucket &&
          bucket.keys.size === keys.size &&
          [...keys].every((key) => bucket.keys.has(key))
        ) {
          next.set(points, bucket);
        } else {
          const refs = Array.from(keys, (key) => entries.get(key)!.ref);
          next.set(points, { keys, watch: this.client.variables.watch(refs, { history: points }) });
        }
      }
    } catch (error) {
      for (const [points, bucket] of next) {
        if (previous.get(points) !== bucket) bucket.watch.close();
      }
      throw error;
    }

    this.buckets = next;
    for (const [points, bucket] of previous) {
      if (next.get(points) !== bucket) bucket.watch.close();
    }
  }

  private releaseAll(): void {
    this.entries.clear();
    if (this.retainedKeys().size > 0) this.retainedKeys.set(new Set());
    for (const { watch } of this.buckets.values()) watch.close();
    this.buckets.clear();
  }
}
