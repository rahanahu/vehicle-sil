import {
  DestroyRef,
  Signal,
  WritableSignal,
  computed,
  effect,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { CanFrame, CanJ1939MessageItem, CanQueryState } from '@vehicle-sil/gui-client';
import { EMPTY, Subject, map, switchMap, takeUntil } from 'rxjs';
import {
  CanSelection,
  CanTraceStreamMode,
  CanViewKind,
  buildFocusKey,
  buildFocusRequestKey,
  replayErrorText,
} from './can-page-helpers';
import { CanPageQuerySyncController } from './can-page-query-sync';
import {
  CanReplayFault,
  CanReplayLoadResult,
  CanReplayLoader,
  CanReplayModel,
  CanReplayRawFetchResult,
  normalizeTimelineApiPath,
  parseCanModeParam,
  parseCanReplayTimeline,
  parseCanViewParam,
  parseFiniteNonNegativeMs,
} from './can-replay';
import { CanTraceMode } from './can-search';
import { CanTraceScrollController } from './can-trace-scroll';

export interface CanPageReplaySyncDeps {
  readonly destroyRef: DestroyRef;
  readonly replayLoader: CanReplayLoader;
  readonly route: ActivatedRoute | null;
  readonly router: Router | null;
  readonly viewKind: WritableSignal<CanViewKind>;
  readonly mode: WritableSignal<CanTraceMode>;
}

export interface CanPageReplaySyncRuntime {
  readonly queryState: Signal<CanQueryState>;
  readonly traceStreamMode: Signal<CanTraceStreamMode>;
  readonly useReconstructedJ1939: Signal<boolean>;
  readonly renderedJ1939Messages: Signal<readonly CanJ1939MessageItem[]>;
  readonly filteredFrames: Signal<readonly CanFrame[]>;
  readonly focusMatch: Signal<{ readonly primaryIndex: number } | null>;
  readonly focusJ1939Match: Signal<{ readonly primaryIndex: number } | null>;
  readonly renderWindow: WritableSignal<number>;
  readonly selection: WritableSignal<CanSelection>;
  readonly querySync: CanPageQuerySyncController;
  readonly traceScroll: CanTraceScrollController;
  readonly selectJ1939Message: (
    msg: CanJ1939MessageItem,
    options?: { fromFocus?: boolean },
  ) => void;
}

/**
 * `CanPage` 局所コントローラ: URL クエリ引数（`?timeline=&at=&view=&mode=`）復元、
 * ローカル `.timeline.json` ファイル選択リプレイ、サーバー `.canlog` リプレイプローブ、
 * および `?at=<ms>` 最寄り行の自動選択・フォーカス調停を担う。
 */
export class CanPageReplaySyncController {
  private readonly cancelUrlLoad$ = new Subject<void>();
  private fileLoadSeq = 0;
  private focusAppliedKey: string | null = null;
  private focusRetiredRequestKey: string | null = null;
  private probingReplayVersion: number | null = null;
  private runtime: CanPageReplaySyncRuntime | null = null;

  /** リプレイのソース種別（null はライブモード）。 */
  readonly replaySourceKind = signal<'url' | 'file' | null>(null);
  readonly isReplay = computed(() => this.replaySourceKind() !== null);
  readonly replayModel = signal<CanReplayModel | null>(null);
  readonly replayLoading = signal(false);
  readonly replayError = signal<string | null>(null);
  readonly replayVersion = signal(0);

  /** サーバー上の `.canlog` 経由でリプレイ中の実行 ID（ローカルファイル／フォールバック時は null）。 */
  readonly serverReplayRunId = signal<string | null>(null);
  readonly isServerReplay = computed(() => this.isReplay() && this.serverReplayRunId() !== null);

  /** リプレイ時のフォーカス仮想時刻（`?at=<ms>`）。 */
  readonly focusAtMs = signal<number | null>(null);
  readonly focusRequestSeq = signal(0);

  /**
   * リプレイ時の現在カーソル仮想時刻（`?at=<ms>`・リプレイ切替・障害/失敗ジャンプで初期化され、
   * 行選択やバケットジャンプで更新、インスペクター閉鎖時は直前位置を保持する）。
   */
  readonly replayCursorAtMs = linkedSignal<
    {
      readonly replayVersion: number;
      readonly focusAtMs: number | null;
      readonly focusRequestSeq: number;
    },
    number | null
  >({
    source: () => ({
      replayVersion: this.replayVersion(),
      focusAtMs: this.focusAtMs(),
      focusRequestSeq: this.focusRequestSeq(),
    }),
    computation: ({ focusAtMs }) => focusAtMs,
  });

  constructor(private readonly deps: CanPageReplaySyncDeps) {}

  attachRuntime(runtime: CanPageReplaySyncRuntime): void {
    this.runtime = runtime;
  }

  /**
   * `CanPage.constructor()` のインジェクションコンテキストから呼び出し、
   * URL クエリ購読と `?at=<ms>` 自動選択 `effect()` を元の順序どおりに登録する。
   */
  registerEffects(): void {
    const rt = this.runtime;
    if (!rt) {
      throw new Error(
        'CanPageReplaySyncController.attachRuntime() must be called before registerEffects()',
      );
    }

    // クエリ引数（?timeline=&at=&view=&mode=）からリプレイ表示・フォーカス・表示モードを復元する
    this.deps.route?.queryParamMap
      .pipe(
        takeUntilDestroyed(this.deps.destroyRef),
        switchMap((params) => {
          const viewParam = parseCanViewParam(params.get('view'));
          if (viewParam) this.deps.viewKind.set(viewParam);
          const modeParam = parseCanModeParam(params.get('mode'));
          if (modeParam) {
            this.deps.mode.set(modeParam);
            this.clearIncompatibleSelectionForMode(modeParam);
          }
          const nextAt = parseFiniteNonNegativeMs(params.get('at'));
          this.focusAtMs.set(nextAt);
          if (nextAt !== null) this.focusRequestSeq.update((v) => v + 1);
          else this.replayCursorAtMs.set(null);

          const rawTimeline = params.get('timeline');
          if (rawTimeline === null) {
            if (this.replaySourceKind() === 'url') {
              this.clearReplayState();
            }
            return EMPTY;
          }

          const normalized = normalizeTimelineApiPath(rawTimeline);
          if (
            normalized !== null &&
            this.replaySourceKind() === 'url' &&
            this.replayModel()?.sourceUrl === normalized &&
            !this.replayLoading() &&
            this.replayError() === null
          ) {
            this.focusAppliedKey = null;
            this.focusRetiredRequestKey = null;
            if (nextAt !== null) rt.traceScroll.requestFocusTimeScroll();
            else rt.traceScroll.clearScrollIntent();
            if (this.isServerReplay()) {
              if (viewParam === 'latest') {
                rt.querySync.ensureServerLatestLoaded({ retryOnError: true });
              }
              if (rt.traceStreamMode() === 'j1939-reconstructed') {
                if (this.deps.viewKind() === 'trace') {
                  const runId = untracked(() => this.serverReplayRunId());
                  if (nextAt !== null) {
                    rt.querySync.jumpJ1939ServerReplayTo(nextAt);
                  } else {
                    rt.querySync.refreshJ1939ServerReplayLatest(runId);
                  }
                }
              } else {
                rt.querySync.syncRawServerReplayOnParamChange(nextAt);
              }
            }
            return EMPTY;
          }

          this.resetQueryForReplayTransition();
          this.replaySourceKind.set('url');
          this.replayModel.set(null);
          this.replayError.set(null);
          this.replayLoading.set(true);
          const version = this.replayVersion() + 1;
          this.replayVersion.set(version);
          this.focusAppliedKey = null;
          this.focusRetiredRequestKey = null;
          if (nextAt !== null) rt.traceScroll.requestFocusTimeScroll();
          else rt.traceScroll.clearScrollIntent();
          return this.deps.replayLoader.fetchRawFromUrl(rawTimeline).pipe(
            takeUntil(this.cancelUrlLoad$),
            map((raw) => ({ raw, version })),
          );
        }),
      )
      .subscribe(({ raw, version }) => {
        this.handleRawUrlReplay(raw, version);
      });

    // リプレイ時に ?at=<ms> が指定されている場合、最寄りフレーム／J1939 メッセージが描画範囲に入るよう拡張し自動選択する
    effect(() => {
      if (!this.isReplay()) return;
      if (rt.traceScroll.hasPendingRawJump()) return;
      const atMs = this.focusAtMs();
      const model = this.replayModel();
      const reqSeq = this.focusRequestSeq();
      if (atMs === null || !model) return;
      const currentMode = this.deps.mode();
      const serverBacked = this.isServerReplay();
      const focusRetired = this.focusRetiredRequestKey === this.buildFocusRequestKey(atMs, reqSeq);
      if (rt.useReconstructedJ1939()) {
        if (rt.queryState().j1939Loading) return;
        const msgs = rt.renderedJ1939Messages();
        const match = rt.focusJ1939Match();
        if (!match) {
          const sel = untracked(() => rt.selection());
          if (sel?.kind === 'trace-frame') {
            rt.selection.set(null);
            rt.querySync.clearJ1939Detail();
            if (!focusRetired) {
              this.focusAppliedKey = null;
            }
          }
          return;
        }
        if (focusRetired) return;
        const key = this.buildFocusKey('j1939', currentMode, atMs, reqSeq);
        if (this.focusAppliedKey !== key) {
          this.focusAppliedKey = key;
          untracked(() => rt.selectJ1939Message(msgs[match.primaryIndex], { fromFocus: true }));
          rt.traceScroll.requestFocusTimeScroll();
        }
        return;
      }
      if (serverBacked && rt.queryState().loading) return;
      const filtered = rt.filteredFrames();
      const match = rt.focusMatch();
      if (!match) {
        if (currentMode === 'j1939') {
          const sel = untracked(() => rt.selection());
          if (sel?.kind === 'trace-frame' && !sel.frame.extended) {
            rt.selection.set(null);
            rt.querySync.clearJ1939Detail();
            if (!focusRetired) {
              this.focusAppliedKey = null;
            }
          }
        }
        return;
      }
      if (focusRetired) return;

      const key = this.buildFocusKey(serverBacked ? 'server' : 'inline', currentMode, atMs, reqSeq);
      if (this.focusAppliedKey !== key) {
        const needed = filtered.length - match.primaryIndex;
        if (untracked(() => rt.renderWindow()) < needed) {
          rt.renderWindow.set(needed);
        }
        this.focusAppliedKey = key;
        rt.querySync.clearJ1939Detail();
        rt.selection.set({ kind: 'trace-frame', frame: filtered[match.primaryIndex] });
        rt.traceScroll.requestFocusTimeScroll();
      }
    });
  }

  async onFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.cancelUrlLoad$.next();
    this.resetQueryForReplayTransition();
    const seq = ++this.fileLoadSeq;
    this.replaySourceKind.set('file');
    this.replayModel.set(null);
    this.replayError.set(null);
    this.replayLoading.set(true);
    this.focusAtMs.set(null);
    this.replayVersion.update((v) => v + 1);
    this.focusAppliedKey = null;
    this.focusRetiredRequestKey = null;
    this.runtime?.traceScroll.clearScrollIntent();

    if (this.deps.route?.snapshot.queryParamMap.has('timeline')) {
      void this.deps.router?.navigate(['/can'], {
        queryParams: { timeline: null, at: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }

    const result = await this.deps.replayLoader.loadFromFile(file);
    if (seq !== this.fileLoadSeq || this.replaySourceKind() !== 'file') return;
    this.applyReplayLoadResult(result, 'file');
  }

  returnToLive(): void {
    this.cancelUrlLoad$.next();
    this.fileLoadSeq += 1;
    this.clearReplayState();
    void this.deps.router?.navigate(['/can'], {
      queryParams: { timeline: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  focusAtFailure(): void {
    const at = this.replayModel()?.failureAtMs ?? null;
    if (at !== null) this.focusReplayAt(at);
  }

  focusAtFault(fault: CanReplayFault): void {
    this.focusReplayAt(fault.effectiveStartMs ?? fault.requestedStartMs);
  }

  openTimelineAt(atMs: number | null): void {
    if (atMs === null || !Number.isFinite(atMs) || atMs < 0) return;
    void this.deps.router?.navigate(['/'], { queryParams: { at: atMs } });
  }

  retireCurrentFocus(): void {
    const focusAt = untracked(() => this.focusAtMs());
    if (focusAt === null) return;
    const reqSeq = untracked(() => this.focusRequestSeq());
    this.focusRetiredRequestKey = this.buildFocusRequestKey(focusAt, reqSeq);
  }

  clearIncompatibleSelectionForMode(nextMode: CanTraceMode): void {
    if (nextMode !== 'j1939') return;
    const rt = this.runtime;
    if (!rt) return;
    const sel = untracked(() => rt.selection());
    if (
      sel !== null &&
      (sel.kind === 'trace-frame' || sel.kind === 'latest-row') &&
      !sel.frame.extended
    ) {
      rt.selection.set(null);
      rt.querySync.clearJ1939Detail();
      const focusAt = untracked(() => this.focusAtMs());
      const reqSeq = untracked(() => this.focusRequestSeq());
      if (
        focusAt !== null &&
        this.focusRetiredRequestKey !== this.buildFocusRequestKey(focusAt, reqSeq)
      ) {
        this.focusAppliedKey = null;
      }
    }
  }

  markCurrentFocusApplied(): void {
    const focusAt = untracked(() => this.focusAtMs());
    if (focusAt === null) return;
    const reqSeq = untracked(() => this.focusRequestSeq());
    const kind = untracked(() => this.isServerReplay()) ? 'server' : 'inline';
    const mode = untracked(() => this.deps.mode());
    this.focusAppliedKey = this.buildFocusKey(kind, mode, focusAt, reqSeq);
  }

  isProbingCurrentReplay(): boolean {
    return (
      this.probingReplayVersion !== null &&
      this.probingReplayVersion === untracked(() => this.replayVersion()) &&
      untracked(() => this.replaySourceKind()) === 'url'
    );
  }

  dispose(): void {
    this.replayVersion.update((v) => v + 1);
    this.fileLoadSeq += 1;
    this.cancelUrlLoad$.complete();
  }

  private focusReplayAt(atMs: number): void {
    if (!Number.isFinite(atMs) || atMs < 0) return;
    const rt = this.runtime;
    this.deps.viewKind.set('trace');
    this.focusAppliedKey = null;
    this.focusRetiredRequestKey = null;
    rt?.traceScroll.requestFocusTimeScroll();
    this.focusAtMs.set(atMs);
    this.focusRequestSeq.update((v) => v + 1);
    if (this.isServerReplay() && rt) {
      if (rt.useReconstructedJ1939()) rt.querySync.jumpJ1939ServerReplayTo(atMs);
      else rt.querySync.jumpServerReplayTo(atMs);
    }
  }

  private buildFocusRequestKey(atMs: number, reqSeq: number): string {
    return buildFocusRequestKey(
      untracked(() => this.replayVersion()),
      atMs,
      reqSeq,
    );
  }

  private buildFocusKey(
    kind: 'j1939' | 'server' | 'inline',
    mode: CanTraceMode,
    atMs: number,
    reqSeq: number,
  ): string {
    return buildFocusKey(
      untracked(() => this.replayVersion()),
      kind,
      mode,
      atMs,
      reqSeq,
    );
  }

  private handleRawUrlReplay(raw: CanReplayRawFetchResult, version: number): void {
    if (this.replayVersion() !== version || this.replaySourceKind() !== 'url') return;
    if (!raw.ok) {
      this.applyReplayLoadResult(raw, 'url');
      return;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(raw.text);
    } catch (err) {
      this.applyReplayLoadResult(
        {
          ok: false,
          code: 'invalid-json',
          detail: err instanceof Error ? err.message : String(err),
        },
        'url',
      );
      return;
    }
    const metaOpts = { label: raw.normalizedUrl, sourceUrl: raw.normalizedUrl };
    const hasCanLogHint =
      typeof doc === 'object' &&
      doc !== null &&
      !Array.isArray(doc) &&
      Object.prototype.hasOwnProperty.call(doc, 'can_log') &&
      typeof (doc as Record<string, unknown>)['can_log'] === 'object' &&
      (doc as Record<string, unknown>)['can_log'] !== null;

    if (hasCanLogHint) {
      const metaResult = parseCanReplayTimeline(doc, { ...metaOpts, skipInlineFrames: true });
      if (!metaResult.ok) {
        this.applyReplayLoadResult(metaResult, 'url');
        return;
      }
      if (metaResult.model.runId !== null && metaResult.model.canLog !== null) {
        this.probeServerReplay(metaResult.model.runId, version, {
          onServerReady: () => this.applyReplayLoadResult(metaResult, 'url'),
          onFallback: () =>
            this.applyReplayLoadResult(parseCanReplayTimeline(doc, metaOpts), 'url'),
        });
        return;
      }
    }

    const parsed = parseCanReplayTimeline(doc, metaOpts);
    this.applyReplayLoadResult(parsed, 'url');
    if (parsed.ok && parsed.model.runId !== null && parsed.model.recordingState === 'recorded') {
      this.probeServerReplay(parsed.model.runId, version);
    }
  }

  private probeServerReplay(
    runId: string,
    version: number,
    callbacks?: { onServerReady: () => void; onFallback: () => void },
  ): void {
    const rt = this.runtime;
    if (!rt) return;
    rt.querySync.clearServerFilterTimer();
    this.probingReplayVersion = version;
    this.serverReplayRunId.set(null);
    void rt.querySync
      .startServerReplaySummaryProbe(runId)
      .then((resp) => {
        if (this.probingReplayVersion === version) {
          this.probingReplayVersion = null;
        }
        if (this.replayVersion() !== version || this.replaySourceKind() !== 'url') {
          return;
        }
        if (
          !resp ||
          resp.format === null ||
          !resp.retention.available ||
          (resp.retention.retained_frames > 0 && resp.retention.chunk_count === 0)
        ) {
          rt.querySync.clearRun();
          callbacks?.onFallback();
          return;
        }
        callbacks?.onServerReady();
        this.serverReplayRunId.set(runId);
        rt.querySync.onServerReplayReady(resp.retention.retained_frames);
      })
      .finally(() => {
        if (this.probingReplayVersion === version) {
          this.probingReplayVersion = null;
        }
      });
  }

  private resetQueryForReplayTransition(): void {
    this.probingReplayVersion = null;
    this.runtime?.querySync.resetQueryTimersAndKeys();
    this.serverReplayRunId.set(null);
    this.runtime?.querySync.clearRun();
  }

  private applyReplayLoadResult(result: CanReplayLoadResult, kind: 'url' | 'file'): void {
    this.replayLoading.set(false);
    if (result.ok) {
      this.replaySourceKind.set(kind);
      this.replayModel.set(result.model);
      this.replayError.set(null);
      return;
    }
    this.replaySourceKind.set(kind);
    this.replayModel.set(null);
    this.replayError.set(replayErrorText(result));
  }

  private clearReplayState(): void {
    this.replayVersion.update((v) => v + 1);
    this.resetQueryForReplayTransition();
    this.replaySourceKind.set(null);
    this.replayModel.set(null);
    this.replayError.set(null);
    this.replayLoading.set(false);
    this.focusAtMs.set(null);
    this.focusAppliedKey = null;
    this.focusRetiredRequestKey = null;
    this.runtime?.traceScroll.clearScrollIntent();
  }
}
