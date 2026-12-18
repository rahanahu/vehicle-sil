import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import type { RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import { errorMessage, isRunActive } from '@vehicle-sil/gui-client/low';
import {
  TimelineDiffResult,
  TimelineDocument,
  TimelineDocumentComparison,
  TimelineDocumentFailedCompared,
  TimelineScalarValue,
  TimelineStepCanEvidenceDiff,
  TimelineStepDiff,
  diffTimelines,
  earliestDivergenceMs,
} from '@vehicle-sil/gui-client/timeline';
import { extractTimelineRunId, normalizeTimelineApiPath } from '../can/can-replay';
import { LanguageChoice } from '../core/i18n/language-choice';
import {
  LocalTimelineSlot,
  TimelineCompareStore,
  TimelineSourceToken,
  isLocalTimelineSlot,
  normalizeTimelineSourceToken,
} from '../core/timeline-compare-store';
import { RunSession } from './run-session';
import { timelinePageUrl } from './scenario-panel';

function isFiniteNonNegative(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/** Format a scalar timeline value concisely for diff rows. */
export function formatDiffScalar(value: TimelineScalarValue): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)));
  }
  return String(value);
}

/** Format expected watch comparisons (`op value` / `op variable`). */
export function formatExpectedComparisons(
  comps: readonly TimelineDocumentComparison[] | null | undefined,
): string {
  if (!comps || comps.length === 0) return '';
  return comps
    .map((c) => {
      const rhs = c.variable ? c.variable : formatDiffScalar(c.value);
      const tol = c.tolerance !== null && c.tolerance !== undefined ? ` ± ${c.tolerance}` : '';
      return `${c.op} ${rhs}${tol}`;
    })
    .join(', ');
}

/** Format right-hand compared variables recorded on a failed condition. */
export function formatComparedValues(
  compared: readonly TimelineDocumentFailedCompared[] | null | undefined,
): string {
  if (!compared || compared.length === 0) return '';
  return compared
    .map((item) => {
      const name = item.variable ?? '?';
      const val = formatDiffScalar(item.value);
      const at = isFiniteNonNegative(item.sample_ms) ? ` @ ${item.sample_ms} ms` : '';
      return `${name}=${val}${at}`;
    })
    .join(', ');
}

/** Format PGN/SA/DA or CAN ID summary for a step's `canEvidenceDiff`. */
export function formatCanEvidenceTarget(ce: TimelineStepCanEvidenceDiff): string {
  const parts: string[] = [];
  const net = ce.afterNetwork ?? ce.beforeNetwork;
  if (net) parts.push(net);
  const msg = ce.afterMessage ?? ce.beforeMessage;
  if (msg) parts.push(msg);
  const pgn = ce.afterPgn ?? ce.beforePgn;
  if (pgn !== null) {
    parts.push(`PGN 0x${pgn.toString(16).toUpperCase()}`);
    const sa = ce.afterSa ?? ce.beforeSa;
    const da = ce.afterDa ?? ce.beforeDa;
    if (sa !== null) parts.push(`SA 0x${sa.toString(16).toUpperCase().padStart(2, '0')}`);
    if (da !== null) parts.push(`DA 0x${da.toString(16).toUpperCase().padStart(2, '0')}`);
  } else {
    const id = ce.afterCanId ?? ce.beforeCanId;
    if (id !== null) parts.push(`ID 0x${id.toString(16).toUpperCase()}`);
  }
  return parts.join(' · ');
}

/** Return the earliest finite non-negative timestamp associated with a `canEvidenceDiff`. */
export function canEvidenceJumpMs(ce: TimelineStepCanEvidenceDiff): number | null {
  const pairs: readonly [number | null, number | null][] = [
    [ce.beforeObservableAtMs, ce.afterObservableAtMs],
    [ce.beforeAtMs, ce.afterAtMs],
    [ce.beforeAckAtMs, ce.afterAckAtMs],
    [ce.beforeStartedAtMs, ce.afterStartedAtMs],
  ];
  const changed: number[] = [];
  for (const [b, a] of pairs) {
    if (b !== a) {
      if (isFiniteNonNegative(b)) changed.push(b);
      if (isFiniteNonNegative(a)) changed.push(a);
    }
  }
  if (changed.length > 0) return Math.min(...changed);
  const fallback = [
    ce.afterObservableAtMs,
    ce.beforeObservableAtMs,
    ce.afterAtMs,
    ce.beforeAtMs,
    ce.afterAckAtMs,
    ce.beforeAckAtMs,
    ce.afterStartedAtMs,
    ce.beforeStartedAtMs,
  ].filter(isFiniteNonNegative);
  return fallback.length > 0 ? Math.min(...fallback) : null;
}

/** Return the best timestamp to focus for a step diff entry. */
export function stepDiffJumpMs(sd: TimelineStepDiff): number | null {
  const candidates: number[] = [];
  if (isFiniteNonNegative(sd.afterAtMs)) candidates.push(sd.afterAtMs);
  if (isFiniteNonNegative(sd.beforeAtMs)) candidates.push(sd.beforeAtMs);
  for (const cd of sd.conditionDiffs) {
    if (isFiniteNonNegative(cd.afterSampleMs)) candidates.push(cd.afterSampleMs);
    if (isFiniteNonNegative(cd.beforeSampleMs)) candidates.push(cd.beforeSampleMs);
    if (isFiniteNonNegative(cd.afterAvailabilityMs)) candidates.push(cd.afterAvailabilityMs);
    if (isFiniteNonNegative(cd.beforeAvailabilityMs)) candidates.push(cd.beforeAvailabilityMs);
  }
  for (const wd of sd.writeDiffs) {
    if (isFiniteNonNegative(wd.afterAtMs)) candidates.push(wd.afterAtMs);
    if (isFiniteNonNegative(wd.beforeAtMs)) candidates.push(wd.beforeAtMs);
  }
  if (sd.canEvidenceDiff) {
    const ceMs = canEvidenceJumpMs(sd.canEvidenceDiff);
    if (ceMs !== null) candidates.push(ceMs);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

/** Human-readable localized reasons when `diff.identical === false` and `divergenceAt === null`. */
export function nonTimedDiffReasons(diff: TimelineDiffResult): string[] {
  const reasons: string[] = [];
  if (diff.endTimeDiffMs > 0 || diff.beforeRecordedToMs !== diff.afterRecordedToMs) {
    const beforeEnd = diff.beforeRecordedToMs !== null ? `${diff.beforeRecordedToMs}` : '—';
    const afterEnd = diff.afterRecordedToMs !== null ? `${diff.afterRecordedToMs}` : '—';
    reasons.push(
      $localize`共通区間 0–${diff.commonEndMs}:commonEnd: ms は一致・記録終端のみ相違（Before ${beforeEnd}:beforeEnd: ms vs After ${afterEnd}:afterEnd: ms）`,
    );
  }
  if (diff.addedVariables.length > 0 || diff.removedVariables.length > 0) {
    reasons.push(
      $localize`追加・削除された信号のみ相違（+${diff.addedVariables.length}:added: / -${diff.removedVariables.length}:removed:）`,
    );
  }
  if ((diff.availability?.total ?? 0) > 0) {
    reasons.push($localize`I/O 利用状態の履歴が相違（${diff.availability.total}:count: 件）`);
  }
  if (diff.can.requestedEvictedBefore || diff.can.requestedEvictedAfter) {
    reasons.push($localize`CAN リング欠落により完全一致判定不可`);
  }
  if (diff.beforeStatus !== diff.afterStatus) {
    const b = diff.beforeStatus ?? '—';
    const a = diff.afterStatus ?? '—';
    reasons.push($localize`シナリオ結果が相違（${b}:before: → ${a}:after:）`);
  }
  if (reasons.length === 0) {
    reasons.push(
      $localize`共通区間 0–${diff.commonEndMs}:commonEnd: ms 内に時刻付きの乖離はありませんが、メタデータまたは構成に差分があります。`,
    );
  }
  return reasons;
}

/** Banner metadata shown when a live run is active or started externally while comparing pinned runs. */
export interface LiveRunBanner {
  readonly id: string;
  readonly running: boolean;
}

/**
 * Run-page comparison controller (provided alongside `RunSession` on `RunPage`).
 *
 * Owns:
 * - Strict white-box parsing of `?timeline=` and `?compare=` query parameters
 * - Single-fetch document resolution via `TimelineCompareStore` (zero double fetch, zero `GET /local:*`)
 * - Hard-reload (`F5`) degradation when a `local:*` slot is empty
 * - Reactive `diffTimelines()` + `earliestDivergenceMs()` computation
 * - Simultaneous two-sided URL pinning when starting comparison from live view
 * - External/live run banner detection while pinned/compare mode is active
 */
@Injectable()
export class RunTimelineCompare {
  private readonly store = inject(TimelineCompareStore);
  private readonly run = inject(RunSession);
  private readonly language = inject(LanguageChoice);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly router = inject(Router, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  private readonly rawTimeline = signal<string | null>(
    this.route?.snapshot.queryParamMap.get('timeline') ?? null,
  );
  private readonly rawCompare = signal<string | null>(
    this.route?.snapshot.queryParamMap.get('compare') ?? null,
  );

  /** Authoritative list of server-retained timelines. */
  readonly retainedTimelines = this.store.retainedTimelines;
  readonly localAfterName = computed(() => this.store.localAfter()?.fileName ?? null);
  readonly localBeforeName = computed(() => this.store.localBefore()?.fileName ?? null);

  private readonly parsedAfterToken = computed<TimelineSourceToken | null>(() =>
    normalizeTimelineSourceToken(this.rawTimeline()),
  );
  private readonly parsedBeforeToken = computed<TimelineSourceToken | null>(() =>
    normalizeTimelineSourceToken(this.rawCompare()),
  );

  /** Effective primary (After) source token. Promotes `?compare=` alone if `?timeline=` is absent. */
  readonly afterToken = computed<TimelineSourceToken | null>(
    () => this.parsedAfterToken() ?? this.parsedBeforeToken(),
  );
  /** Effective baseline (Before) source token, or null in single-pinned mode. */
  readonly beforeToken = computed<TimelineSourceToken | null>(() =>
    this.parsedAfterToken() !== null ? this.parsedBeforeToken() : null,
  );

  /** True when the URL has at least one valid `?timeline=` or `?compare=` source token. */
  readonly pinnedOrCompareActive = computed(
    () => this.parsedAfterToken() !== null || this.parsedBeforeToken() !== null,
  );

  /** Normalized server path `api/timeline/<id>` for After, or null when local/absent. */
  readonly afterServerUrl = computed<string | null>(() =>
    normalizeTimelineApiPath(this.afterToken()),
  );
  /** Normalized server path `api/timeline/<id>` for Before, or null when local/absent. */
  readonly beforeServerUrl = computed<string | null>(() =>
    normalizeTimelineApiPath(this.beforeToken()),
  );

  private readonly afterDocState = signal<TimelineDocument | null>(null);
  private readonly afterLoadingState = signal(false);
  private readonly afterErrorState = signal<string | null>(null);

  private readonly beforeDocState = signal<TimelineDocument | null>(null);
  private readonly beforeLoadingState = signal(false);
  private readonly beforeErrorState = signal<string | null>(null);

  private readonly reloadNoticeState = signal<string | null>(null);
  private readonly localFileErrorState = signal<string | null>(null);

  readonly afterDoc = this.afterDocState.asReadonly();
  readonly afterLoading = this.afterLoadingState.asReadonly();
  readonly afterError = this.afterErrorState.asReadonly();

  readonly beforeDoc = this.beforeDocState.asReadonly();
  readonly beforeLoading = this.beforeLoadingState.asReadonly();
  readonly beforeError = this.beforeErrorState.asReadonly();

  readonly reloadNotice = this.reloadNoticeState.asReadonly();
  readonly localFileError = this.localFileErrorState.asReadonly();

  readonly afterLabel = computed(() =>
    this.formatSlotLabel(this.afterToken(), this.afterDocState(), this.retainedTimelines()),
  );
  readonly beforeLabel = computed(() =>
    this.formatSlotLabel(this.beforeToken(), this.beforeDocState(), this.retainedTimelines()),
  );

  /** Standalone `/timeline/` URL for opening in a new tab (server paths only; appends `&compare=` when comparing server runs). */
  readonly standaloneTimelineHref = computed<string | null>(() => {
    const afterUrl = this.afterServerUrl();
    if (!afterUrl) return null;
    return timelinePageUrl(afterUrl, this.language.current, null, this.beforeServerUrl());
  });

  /** Structured diff result when both Before and After documents are loaded in memory. */
  readonly diff = computed<TimelineDiffResult | null>(() => {
    const after = this.afterDocState();
    const before = this.beforeDocState();
    if (!after || !before) return null;
    return diffTimelines(before, after);
  });

  /** Earliest timestamped divergence in virtual ms across all diff categories, or null. */
  readonly divergenceAt = computed<number | null>(() => {
    const d = this.diff();
    return d ? earliestDivergenceMs(d) : null;
  });

  private readonly externalSessionWhilePinned = signal<string | null>(null);
  private selfRunClearInFlight = 0;

  /** Non-null when a live run is active or completed externally while viewing a pinned/compare timeline. */
  readonly liveRunBanner = computed<LiveRunBanner | null>(() => {
    if (!this.pinnedOrCompareActive()) return null;
    const session = this.run.session();
    if (!session) return null;
    if (isRunActive(session)) {
      return { id: session.id, running: true };
    }
    const extId = this.externalSessionWhilePinned();
    if (extId !== null && extId === session.id) {
      return { id: session.id, running: false };
    }
    return null;
  });

  constructor() {
    this.route?.queryParamMap?.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.rawTimeline.set(params.get('timeline'));
      this.rawCompare.set(params.get('compare'));
    });

    // Track external session transitions while pinned/compare mode is active.
    let wasPinned = false;
    let lastKnownSessionId: string | null = null;
    effect(() => {
      const pinned = this.pinnedOrCompareActive();
      const sessionId = this.run.session()?.id ?? null;
      untracked(() => {
        if (!pinned) {
          wasPinned = false;
          this.externalSessionWhilePinned.set(null);
          lastKnownSessionId = sessionId;
          return;
        }
        if (!wasPinned) {
          wasPinned = true;
          lastKnownSessionId = sessionId;
          return;
        }
        if (sessionId !== null && sessionId !== lastKnownSessionId) {
          lastKnownSessionId = sessionId;
          this.externalSessionWhilePinned.set(sessionId);
        }
      });
    });

    // Hard-reload degradation for empty `local:*` slots (zero HTTP fetches).
    let lastDegradedKey: string | null = null;
    effect(() => {
      const after = this.parsedAfterToken();
      const before = this.parsedBeforeToken();
      const slots = this.store.localSlots();
      if (this.selfRunClearInFlight > 0) {
        lastDegradedKey = null;
        return;
      }
      const afterMissing = after !== null && isLocalTimelineSlot(after) && slots[after] === null;
      const beforeMissing =
        before !== null && isLocalTimelineSlot(before) && slots[before] === null;
      if (!afterMissing && !beforeMissing) {
        lastDegradedKey = null;
        return;
      }
      const key = `${after ?? ''}|${before ?? ''}|${afterMissing}|${beforeMissing}`;
      if (key === lastDegradedKey) return;
      lastDegradedKey = key;
      untracked(() => {
        const survivingAfter = afterMissing ? null : after;
        const survivingBefore = beforeMissing ? null : before;
        this.reloadNoticeState.set(
          $localize`ローカルのタイムラインファイルは再読み込み後に保持されないため、比較するファイルをもう一度選択してください。`,
        );
        if (survivingAfter !== null) {
          void this.navigateQuery({ timeline: survivingAfter, compare: null }, true);
        } else if (survivingBefore !== null) {
          void this.navigateQuery({ timeline: survivingBefore, compare: null }, true);
        } else {
          void this.navigateQuery({ timeline: null, compare: null, at: null }, true);
        }
      });
    });

    // Single-fetch document loader for After slot.
    effect((onCleanup) => {
      const token = this.afterToken();
      const slots = this.store.localSlots();
      this.bindSlotLoader(
        token,
        slots,
        this.afterDocState,
        this.afterLoadingState,
        this.afterErrorState,
        onCleanup,
      );
    });

    // Single-fetch document loader for Before slot.
    effect((onCleanup) => {
      const token = this.beforeToken();
      const slots = this.store.localSlots();
      this.bindSlotLoader(
        token,
        slots,
        this.beforeDocState,
        this.beforeLoadingState,
        this.beforeErrorState,
        onCleanup,
      );
    });
  }

  /**
   * Starts comparison from live view by pinning BOTH `?timeline=<current_after>` and `?compare=<before>`
   * in a single URL navigation so background runs or `front.sweep()` cannot silently shift the target.
   */
  startCompareWithServer(currentAfterUrl: string, beforeUrl: string): void {
    const after = normalizeTimelineSourceToken(currentAfterUrl);
    const before = normalizeTimelineSourceToken(beforeUrl);
    if (!after || !before) return;
    this.localFileErrorState.set(null);
    this.reloadNoticeState.set(null);
    void this.navigateQuery({ timeline: after, compare: before }, false);
  }

  /** Starts comparison from live view using a local `.timeline.json` file as the Before baseline. */
  async startCompareWithLocalFile(currentAfterUrl: string, file: File): Promise<boolean> {
    const after = normalizeTimelineSourceToken(currentAfterUrl);
    if (!after) return false;
    const slot: LocalTimelineSlot = after === 'local:before' ? 'local:after' : 'local:before';
    const result = await this.store.loadLocalFile(slot, file);
    if (!result.ok) {
      this.localFileErrorState.set(result.message);
      return false;
    }
    this.localFileErrorState.set(null);
    this.reloadNoticeState.set(null);
    void this.navigateQuery({ timeline: after, compare: slot }, false);
    return true;
  }

  /** Changes the After (target) source to a server-retained timeline or local slot. */
  selectAfter(rawToken: string): void {
    const token = normalizeTimelineSourceToken(rawToken);
    if (!token) return;
    if (isLocalTimelineSlot(token) && this.store.getLocal(token) === null) return;
    this.localFileErrorState.set(null);
    this.reloadNoticeState.set(null);
    void this.navigateQuery({ timeline: token, compare: this.beforeToken() }, false);
  }

  /** Changes the Before (baseline) source to a server-retained timeline, local slot, or clears it (`null`). */
  selectBefore(rawToken: string | null): void {
    this.localFileErrorState.set(null);
    this.reloadNoticeState.set(null);
    if (rawToken === null || rawToken === '') {
      void this.navigateQuery({ timeline: this.afterToken(), compare: null }, false);
      return;
    }
    const token = normalizeTimelineSourceToken(rawToken);
    if (!token) return;
    if (isLocalTimelineSlot(token) && this.store.getLocal(token) === null) return;
    void this.navigateQuery({ timeline: this.afterToken(), compare: token }, false);
  }

  /**
   * Uploads a local `.timeline.json` file directly into the After or Before comparison slot.
   * Picks the local slot not currently occupied by the opposite side so uploading after `swapSides()`
   * never overwrites the opposite side's file or collapses into a self-comparison.
   */
  async selectLocalFile(role: 'after' | 'before', file: File): Promise<boolean> {
    const peerToken = role === 'after' ? this.beforeToken() : this.afterToken();
    const preferred: LocalTimelineSlot = role === 'after' ? 'local:after' : 'local:before';
    const slot: LocalTimelineSlot =
      peerToken === preferred
        ? preferred === 'local:after'
          ? 'local:before'
          : 'local:after'
        : preferred;
    const result = await this.store.loadLocalFile(slot, file);
    if (!result.ok) {
      this.localFileErrorState.set(result.message);
      return false;
    }
    this.localFileErrorState.set(null);
    this.reloadNoticeState.set(null);
    if (role === 'after') {
      void this.navigateQuery({ timeline: slot, compare: this.beforeToken() }, false);
    } else {
      const currentAfter =
        this.afterToken() ?? normalizeTimelineSourceToken(this.run.session()?.timelineUrl ?? null);
      if (currentAfter !== null) {
        void this.navigateQuery({ timeline: currentAfter, compare: slot }, false);
      } else {
        void this.navigateQuery({ timeline: slot, compare: null }, false);
      }
    }
    return true;
  }

  /** Swaps Before ⇄ After in URL query parameters (works for both server and local slots). */
  swapSides(): void {
    const after = this.afterToken();
    const before = this.beforeToken();
    if (!after || !before) return;
    void this.navigateQuery({ timeline: before, compare: after }, false);
  }

  /** Exits pinned/compare mode and returns to the live Run view. */
  returnToLive(): void {
    this.reloadNoticeState.set(null);
    this.localFileErrorState.set(null);
    this.externalSessionWhilePinned.set(null);
    void this.navigateQuery({ timeline: null, compare: null, at: null }, false);
  }

  /**
   * Called strictly when this tab's own `front.run.start(...)` resolves normally (`selfRunStartedSeq`).
   * Clears uploaded local slots and strips `?timeline`, `?compare`, `?at` without triggering
   * hard-reload degradation against the outgoing URL query parameters.
   */
  clearForSelfRunStart(): void {
    const params = this.route?.snapshot.queryParamMap;
    const hasCompareParams =
      this.pinnedOrCompareActive() ||
      Boolean(params?.has('timeline')) ||
      Boolean(params?.has('compare'));
    const hasAt = Boolean(params?.has('at'));

    this.selfRunClearInFlight++;
    this.rawTimeline.set(null);
    this.rawCompare.set(null);
    this.store.clearLocal();
    this.reloadNoticeState.set(null);
    this.localFileErrorState.set(null);
    this.externalSessionWhilePinned.set(null);

    const finish = () => {
      this.selfRunClearInFlight = Math.max(0, this.selfRunClearInFlight - 1);
    };
    if (hasCompareParams) {
      void this.navigateQuery({ timeline: null, compare: null, at: null }, true).finally(finish);
    } else if (hasAt) {
      void this.navigateQuery({ at: null }, true).finally(finish);
    } else {
      finish();
    }
  }

  dismissReloadNotice(): void {
    this.reloadNoticeState.set(null);
  }

  dismissLocalFileError(): void {
    this.localFileErrorState.set(null);
  }

  private bindSlotLoader(
    token: TimelineSourceToken | null,
    slots: ReturnType<TimelineCompareStore['localSlots']>,
    docSignal: ReturnType<typeof signal<TimelineDocument | null>>,
    loadingSignal: ReturnType<typeof signal<boolean>>,
    errorSignal: ReturnType<typeof signal<string | null>>,
    onCleanup: (fn: () => void) => void,
  ): void {
    if (token === null) {
      untracked(() => {
        docSignal.set(null);
        loadingSignal.set(false);
        errorSignal.set(null);
      });
      return;
    }
    if (isLocalTimelineSlot(token)) {
      const entry = slots[token];
      untracked(() => {
        docSignal.set(entry?.document ?? null);
        loadingSignal.set(false);
        errorSignal.set(null);
      });
      return;
    }
    const cached = this.store.getCachedServer(token);
    if (cached) {
      untracked(() => {
        docSignal.set(cached);
        loadingSignal.set(false);
        errorSignal.set(null);
      });
      return;
    }
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    untracked(() => {
      docSignal.set(null);
      loadingSignal.set(true);
      errorSignal.set(null);
    });
    void this.store.loadTimeline(token, { signal: controller.signal }).then(
      (doc) => {
        if (controller.signal.aborted) return;
        docSignal.set(doc);
        loadingSignal.set(false);
        errorSignal.set(null);
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        docSignal.set(null);
        loadingSignal.set(false);
        errorSignal.set(errorMessage(err));
      },
    );
  }

  private formatSlotLabel(
    token: TimelineSourceToken | null,
    doc: TimelineDocument | null,
    retained: readonly RetainedTimelineSummary[],
  ): string {
    if (token === null) return '';
    if (isLocalTimelineSlot(token)) {
      return this.store.getLocal(token)?.fileName ?? token;
    }
    const match = retained.find((item) => item.timeline_url === token);
    if (match) {
      const name = match.scenario_name ?? match.scenario ?? match.file;
      return `${name} (#${match.run_id})`;
    }
    const runId = extractTimelineRunId(token);
    const docName = doc?.scenario?.name ?? doc?.scenario?.file ?? doc?.file ?? null;
    if (docName && runId) return `${docName} (#${runId})`;
    return runId ? `#${runId}` : token;
  }

  private navigateQuery(
    queryParams: Record<string, string | number | null>,
    replaceUrl: boolean,
  ): Promise<boolean> {
    if (!this.router) return Promise.resolve(false);
    return this.router.navigate([], {
      relativeTo: this.route ?? undefined,
      queryParams,
      queryParamsHandling: 'merge',
      replaceUrl,
    });
  }
}
