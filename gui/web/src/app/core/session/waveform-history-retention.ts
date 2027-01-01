import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import type { VariableRef } from '@vehicle-sil/gui-client';
import type { VariableWatch } from '@vehicle-sil/gui-client/low';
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
  readonly points: number;
}

function refKey(ref: VariableRef): string {
  return `${ref.peer}\u0000${ref.name}`;
}

function normalizePoints(points: number | undefined): number {
  if (typeof points !== 'number' || !Number.isFinite(points)) return RETAINED_GRAPH_POINTS;
  const count = Math.floor(points);
  return count >= 2 ? count : RETAINED_GRAPH_POINTS;
}

/**
 * Run-scoped automatic LRU waveform history retention for displayed `GraphWidget` signals.
 *
 * Keeps a single direct `client.variables.watch(refs, { history })` subscription with zero
 * `values` listeners so `@vehicle-sil/gui-client`'s shared `HistoryStore` and continuity-break
 * tracking (`gapBefore` / `gapKind`) stay active across `/variables` <-> `/` route switches,
 * viewport scroll-out (`setVisible(false)`), search/ECU filtering, and Standard <-> Workbench
 * mode switches without duplicating ring buffers or polling work.
 */
@Injectable({ providedIn: 'root' })
export class WaveformHistoryRetention {
  private readonly client = inject(GUI_CLIENT);
  readonly maxRetained = inject(MAX_RETAINED_WAVEFORMS);

  private readonly entries = new Map<string, RetainedEntry>();
  private readonly retainedKeys = signal<ReadonlySet<string>>(new Set());
  private readonly runIdentity = signal<string | null>(null);
  private readonly runRev = signal(0);
  private watch: VariableWatch | null = null;
  private watchPoints = 0;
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
      this.entries.clear();
      this.retainedKeys.set(new Set());
      this.closeWatch();
    });
  }

  /** Reactive check whether `ref` is currently retained across off-screen and route transitions. */
  isRetained(ref: VariableRef): boolean {
    return this.retainedKeys().has(refKey(ref));
  }

  /**
   * Registers or touches `ref` as most-recently-used for the current Run, evicting the oldest
   * entry once `maxRetained` is reached. Preserves the largest requested `points` per signal.
   */
  retain(ref: VariableRef, points = RETAINED_GRAPH_POINTS): boolean {
    if (this.closed || this.maxRetained <= 0) return false;
    this.syncRunIdentity();
    if (this.lastRunIdentity === null) return false;
    const key = refKey(ref);
    const requested = normalizePoints(points);
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      const nextPoints = Math.max(existing.points, requested);
      this.entries.delete(key);
      this.entries.set(key, { ref: existing.ref, points: nextPoints });
      if (nextPoints > this.watchPoints) {
        this.commitWatch();
      }
      return true;
    }
    while (this.entries.size >= this.maxRetained) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, { ref: { peer: ref.peer, name: ref.name }, points: requested });
    this.commitState();
    return true;
  }

  /** Releases all retained signals and closes the background retention watch immediately. */
  clearAll(): void {
    if (this.closed) return;
    this.syncRunIdentity();
    if (this.entries.size === 0 && this.watch === null) return;
    this.entries.clear();
    this.commitState();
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
    this.entries.clear();
    if (this.retainedKeys().size > 0) this.retainedKeys.set(new Set());
    this.closeWatch();
    this.runRev.update((n) => n + 1);
  }

  private commitState(): void {
    this.retainedKeys.set(new Set(this.entries.keys()));
    this.commitWatch();
  }

  private commitWatch(): void {
    const prev = this.watch;
    if (this.entries.size === 0) {
      this.watch = null;
      this.watchPoints = 0;
      prev?.close();
      return;
    }
    const refs: VariableRef[] = [];
    let maxPoints = 0;
    for (const entry of this.entries.values()) {
      refs.push(entry.ref);
      if (entry.points > maxPoints) maxPoints = entry.points;
    }
    // Create the replacement watch before closing the previous one so shared HistoryStore
    // buffers and continuity-break markers remain intact for every retained signal.
    this.watch = this.client.variables.watch(refs, { history: maxPoints });
    this.watchPoints = maxPoints;
    prev?.close();
  }

  private closeWatch(): void {
    const prev = this.watch;
    this.watch = null;
    this.watchPoints = 0;
    prev?.close();
  }
}
