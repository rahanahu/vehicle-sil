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
  settledPoints: number;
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

function maxDemand(demands: ReadonlyMap<symbol, number>, floor = 0): number {
  let max = floor;
  for (const count of demands.values()) {
    if (count > max) max = count;
  }
  return max;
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
  private readonly pendingShrink = new Set<string>();
  private reconcileScheduled = false;
  private generation = 0;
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
      if (this.entries.get(key) !== entry || !entry.demands.delete(demand)) return;
      this.pendingShrink.add(key);
      this.scheduleReconcile();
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
      if (active) {
        const target = maxDemand(existing.demands, requested);
        if (target > existing.points) {
          this.updatePoints(existing, target);
          existing.settledPoints = target;
          this.pendingShrink.delete(key);
        } else if (target === existing.points) {
          existing.settledPoints = target;
          this.pendingShrink.delete(key);
        } else {
          this.pendingShrink.add(key);
          this.scheduleReconcile();
        }
      } else if (existing.demands.size === 0) {
        const target = Math.max(existing.settledPoints, requested);
        if (target > existing.points) {
          this.updatePoints(existing, target);
          existing.settledPoints = target;
          this.pendingShrink.delete(key);
        } else if (target === existing.points) {
          existing.settledPoints = target;
          this.pendingShrink.delete(key);
        } else {
          existing.settledPoints = target;
          this.pendingShrink.add(key);
          this.scheduleReconcile();
        }
      }
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }
    const next = new Map(this.entries);
    const evicted: string[] = [];
    while (next.size >= this.maxRetained) {
      const oldestKey = next.keys().next().value;
      if (oldestKey === undefined) break;
      next.delete(oldestKey);
      evicted.push(oldestKey);
    }
    const entry: RetainedEntry = {
      ref: { peer: ref.peer, name: ref.name },
      points: requested,
      settledPoints: requested,
      demands: new Map<symbol, number>(),
    };
    next.set(key, entry);
    this.commitWatches(next);
    for (const evictedKey of evicted) this.pendingShrink.delete(evictedKey);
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

  private scheduleReconcile(): void {
    if (this.reconcileScheduled || this.closed) return;
    this.reconcileScheduled = true;
    const generation = this.generation;
    queueMicrotask(() => this.reconcilePending(generation));
  }

  private reconcilePending(generation: number): void {
    if (this.closed || generation !== this.generation) return;
    this.reconcileScheduled = false;
    const keys = [...this.pendingShrink];
    this.pendingShrink.clear();
    const updates = new Map<RetainedEntry, number>();
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      const target = entry.demands.size > 0 ? maxDemand(entry.demands) : entry.settledPoints;
      entry.settledPoints = target;
      if (target !== entry.points) updates.set(entry, target);
    }
    if (updates.size === 0) return;
    try {
      this.commitWatches(this.entries, updates);
      for (const [entry, points] of updates) entry.points = points;
    } catch {
      // Atomic rollback in commitWatches preserved the previous watch buckets;
      // entry.settledPoints records the true target so the next transition reconciles it.
    }
  }

  private updatePoints(entry: RetainedEntry, points: number): void {
    if (points === entry.points) return;
    this.commitWatches(this.entries, new Map([[entry, points]]));
    entry.points = points;
  }

  private commitWatches(
    entries: ReadonlyMap<string, RetainedEntry>,
    updated?: ReadonlyMap<RetainedEntry, number>,
  ): void {
    const groups = new Map<number, Set<string>>();
    for (const [key, entry] of entries) {
      const points = updated?.get(entry) ?? entry.points;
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
    this.generation += 1;
    this.pendingShrink.clear();
    this.reconcileScheduled = false;
    this.entries.clear();
    if (this.retainedKeys().size > 0) this.retainedKeys.set(new Set());
    for (const { watch } of this.buckets.values()) watch.close();
    this.buckets.clear();
  }
}
