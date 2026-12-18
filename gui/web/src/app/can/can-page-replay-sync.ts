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
import type { CanFrame, CanJ1939MessageItem } from '@vehicle-sil/gui-client';
import type { CanQueryState } from '@vehicle-sil/gui-client/can';
import { EMPTY, Subject, map, switchMap, takeUntil } from 'rxjs';
import {
  TimelineCompareStore,
  TimelineSourceToken,
  isLocalTimelineSlot,
  normalizeTimelineSourceToken,
} from '../core/timeline-compare-store';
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
  CanCompareRole,
  CanReplayFault,
  CanReplayLoadResult,
  CanReplayLoader,
  CanReplayModel,
  CanReplayRawFetchResult,
  extractTimelineRunId,
  normalizeTimelineApiPath,
  parseCanCompareRole,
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
  readonly compareStore: TimelineCompareStore;
  readonly sessionTimelineUrl: Signal<string | null>;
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
  private focusAutoSelected = false;
  private probingReplayVersion: number | null = null;
  private runtime: CanPageReplaySyncRuntime | null = null;

  /** リプレイのソース種別（null はライブモード）。 */
  readonly replaySourceKind = signal<'url' | 'file' | null>(null);
  readonly isReplay = computed(() => this.replaySourceKind() !== null);
  readonly replayModel = signal<CanReplayModel | null>(null);
  readonly replayLoading = signal(false);
  readonly replayError = signal<string | null>(null);
  readonly replayVersion = signal(0);

  /** URL クエリから厳格検証された現在リプレイ対象・比較相手・ロール。 */
  readonly activeTimelineToken = signal<TimelineSourceToken | null>(null);
  readonly comparePeerToken = signal<TimelineSourceToken | null>(null);
  readonly compareRole = signal<CanCompareRole | null>(null);
  readonly isCompareReplay = computed(
    () => this.activeTimelineToken() !== null && this.comparePeerToken() !== null,
  );
  readonly activeCompareRole = computed<CanCompareRole>(() => this.compareRole() ?? 'after');
  readonly compareAfterToken = computed<TimelineSourceToken | null>(() => {
    if (!this.isCompareReplay()) return null;
    return this.activeCompareRole() === 'before'
      ? this.comparePeerToken()
      : this.activeTimelineToken();
  });
  readonly compareBeforeToken = computed<TimelineSourceToken | null>(() => {
    if (!this.isCompareReplay()) return null;
    return this.activeCompareRole() === 'before'
      ? this.activeTimelineToken()
      : this.comparePeerToken();
  });
  readonly compareAfterLabel = computed(() => this.formatSlotLabel(this.compareAfterToken()));
  readonly compareBeforeLabel = computed(() => this.formatSlotLabel(this.compareBeforeToken()));
  readonly compareReloadNotice = signal<string | null>(null);
  readonly canReturnToTimeline = computed(() => {
    const token = this.activeTimelineToken();
    if (token === null) return false;
    if (isLocalTimelineSlot(token)) {
      return this.deps.compareStore.getLocal(token) !== null;
    }
    return true;
  });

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

    // クエリ引数（?timeline=&compare=&compareRole=&at=&view=&mode=）からリプレイ表示・比較・フォーカス・表示モードを復元する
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
          const prevAt = untracked(() => this.focusAtMs());
          const nextAt = parseFiniteNonNegativeMs(params.get('at'));
          this.focusAtMs.set(nextAt);
          if (nextAt !== null) this.focusRequestSeq.update((v) => v + 1);
          else this.replayCursorAtMs.set(null);

          const rawTimeline = params.get('timeline');
          if (rawTimeline === null) {
            this.activeTimelineToken.set(null);
            this.comparePeerToken.set(null);
            this.compareRole.set(null);
            if (this.replaySourceKind() === 'url') {
              this.clearReplayState();
            }
            return EMPTY;
          }

          let activeToken = normalizeTimelineSourceToken(rawTimeline);
          if (activeToken === null) {
            this.activeTimelineToken.set(null);
            this.comparePeerToken.set(null);
            this.compareRole.set(null);
            this.resetQueryForReplayTransition();
            this.replaySourceKind.set('url');
            this.replayModel.set(null);
            this.replayLoading.set(false);
            this.replayError.set(
              replayErrorText({ ok: false, code: 'invalid-url', detail: rawTimeline }),
            );
            this.replayVersion.update((v) => v + 1);
            this.focusAppliedKey = null;
            this.focusRetiredRequestKey = null;
            rt.traceScroll.clearScrollIntent();
            return EMPTY;
          }

          let peerToken = normalizeTimelineSourceToken(params.get('compare'));
          const activeLocalMissing =
            isLocalTimelineSlot(activeToken) &&
            this.deps.compareStore.getLocalCanReplay(activeToken) === null;
          const peerLocalMissing =
            peerToken !== null &&
            isLocalTimelineSlot(peerToken) &&
            this.deps.compareStore.getLocalCanReplay(peerToken) === null;

          if (activeLocalMissing) {
            this.compareReloadNotice.set(
              $localize`:@@canCompareLocalReloadNotice:ローカルのタイムラインファイルは再読み込み後に保持されないため、実行画面から比較するファイルをもう一度選択してください。`,
            );
            if (peerToken !== null && !peerLocalMissing) {
              activeToken = peerToken;
              peerToken = null;
              void this.deps.router?.navigate(['/can'], {
                queryParams: { timeline: activeToken, compare: null, compareRole: null },
                queryParamsHandling: 'merge',
                replaceUrl: true,
              });
            } else {
              this.clearReplayState();
              void this.deps.router?.navigate(['/can'], {
                queryParams: { timeline: null, compare: null, compareRole: null, at: null },
                queryParamsHandling: 'merge',
                replaceUrl: true,
              });
              return EMPTY;
            }
          } else if (peerLocalMissing) {
            this.compareReloadNotice.set(
              $localize`:@@canCompareLocalReloadNotice:ローカルのタイムラインファイルは再読み込み後に保持されないため、実行画面から比較するファイルをもう一度選択してください。`,
            );
            peerToken = null;
            void this.deps.router?.navigate(['/can'], {
              queryParams: { compare: null, compareRole: null },
              queryParamsHandling: 'merge',
              replaceUrl: true,
            });
          }

          const parsedRole = parseCanCompareRole(params.get('compareRole'));
          this.activeTimelineToken.set(activeToken);
          this.comparePeerToken.set(peerToken);
          this.compareRole.set(peerToken !== null ? (parsedRole ?? 'after') : null);

          if (isLocalTimelineSlot(activeToken)) {
            const localModel = this.deps.compareStore.getLocalCanReplay(activeToken);
            if (!localModel) {
              this.clearReplayState();
              return EMPTY;
            }
            if (
              this.replaySourceKind() === 'url' &&
              this.replayModel() === localModel &&
              !this.replayLoading() &&
              this.replayError() === null
            ) {
              this.focusAppliedKey = null;
              this.focusRetiredRequestKey = null;
              if (this.focusAutoSelected || nextAt !== prevAt) {
                rt.selection.set(null);
                rt.querySync.clearJ1939Detail();
              }
              this.focusAutoSelected = false;
              if (nextAt !== null) rt.traceScroll.requestFocusTimeScroll();
              else rt.traceScroll.clearScrollIntent();
              return EMPTY;
            }
            this.resetQueryForReplayTransition();
            this.replaySourceKind.set('url');
            this.replayLoading.set(false);
            this.replayError.set(null);
            this.replayModel.set(localModel);
            this.replayVersion.update((v) => v + 1);
            this.focusAppliedKey = null;
            this.focusRetiredRequestKey = null;
            if (nextAt !== null) rt.traceScroll.requestFocusTimeScroll();
            else rt.traceScroll.clearScrollIntent();
            return EMPTY;
          }

          const normalized = activeToken;
          if (
            this.replaySourceKind() === 'url' &&
            this.replayModel()?.sourceUrl === normalized &&
            !this.replayLoading() &&
            this.replayError() === null
          ) {
            this.focusAppliedKey = null;
            this.focusRetiredRequestKey = null;
            if (this.focusAutoSelected || nextAt !== prevAt) {
              rt.selection.set(null);
              rt.querySync.clearJ1939Detail();
            }
            this.focusAutoSelected = false;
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
          return this.deps.replayLoader.fetchRawFromUrl(normalized).pipe(
            takeUntil(this.cancelUrlLoad$),
            map((raw) => ({ raw, version, token: normalized })),
          );
        }),
      )
      .subscribe(({ raw, version, token }) => {
        this.handleRawUrlReplay(raw, version, token);
      });

    // リプレイ時に ?at=<ms> が指定されている場合、Trace ビューでのみ最寄りフレーム／J1939 メッセージが描画範囲に入るよう拡張し自動選択する
    effect(() => {
      if (!this.isReplay()) return;
      if (this.deps.viewKind() !== 'trace') return;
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
          if (sel?.kind === 'trace-frame' || (this.focusAutoSelected && sel !== null)) {
            this.focusAutoSelected = false;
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
          this.focusAutoSelected = true;
          untracked(() => rt.selectJ1939Message(msgs[match.primaryIndex], { fromFocus: true }));
          rt.traceScroll.requestFocusTimeScroll();
        }
        return;
      }
      if (serverBacked && rt.queryState().loading) return;
      const filtered = rt.filteredFrames();
      const match = rt.focusMatch();
      if (!match) {
        const sel = untracked(() => rt.selection());
        if (
          (this.focusAutoSelected && sel !== null) ||
          (currentMode === 'j1939' && sel?.kind === 'trace-frame' && !sel.frame.extended)
        ) {
          this.focusAutoSelected = false;
          rt.selection.set(null);
          rt.querySync.clearJ1939Detail();
          if (!focusRetired) {
            this.focusAppliedKey = null;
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
        this.focusAutoSelected = true;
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
    this.activeTimelineToken.set(null);
    this.comparePeerToken.set(null);
    this.compareRole.set(null);
    this.compareReloadNotice.set(null);
    const seq = ++this.fileLoadSeq;
    this.replaySourceKind.set('file');
    this.replayModel.set(null);
    this.replayError.set(null);
    this.replayLoading.set(true);
    this.focusAtMs.set(null);
    this.replayVersion.update((v) => v + 1);
    this.focusAppliedKey = null;
    this.focusRetiredRequestKey = null;
    this.focusAutoSelected = false;
    this.runtime?.traceScroll.clearScrollIntent();

    const qpm = this.deps.route?.snapshot.queryParamMap;
    if (
      qpm?.has('timeline') ||
      qpm?.has('compare') ||
      qpm?.has('compareRole') ||
      qpm?.has('at') ||
      qpm?.has('mode') ||
      qpm?.has('view')
    ) {
      void this.deps.router?.navigate(['/can'], {
        queryParams: {
          timeline: null,
          compare: null,
          compareRole: null,
          at: null,
          mode: null,
          view: null,
        },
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
    this.compareReloadNotice.set(null);
    this.clearReplayState();
    void this.deps.router?.navigate(['/can'], {
      queryParams: {
        timeline: null,
        compare: null,
        compareRole: null,
        at: null,
        mode: null,
        view: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  dismissReloadNotice(): void {
    this.compareReloadNotice.set(null);
  }

  /**
   * Before ⇄ After 切替やリプレイバーからの `/` 復帰で引き継ぐ仮想時刻（ms）を算出する。
   * - `Latest` ビューでは、Run 終端時刻や近傍フレームへのドリフトを避けるため `focusAtMs() ?? replayCursorAtMs()` を優先する。
   * - `Trace` ビューで `?at=` 自動選択のまま未操作のときは `focusAtMs()` を優先し、比較切替のたびに時刻がドリフトするのを防ぐ。
   * - 利用者が手動で別の行を選択したときは `selectedAt` を引き継ぐ。
   */
  computeCarryAtMs(): number | null {
    const view = untracked(() => this.deps.viewKind());
    const sel = this.runtime ? untracked(() => this.runtime!.selection()) : null;
    let rawAt: number | null;
    if (view === 'latest') {
      rawAt = untracked(() => this.focusAtMs()) ?? untracked(() => this.replayCursorAtMs());
    } else {
      const selectedAt =
        sel === null ? null : sel.kind === 'j1939-message' ? sel.message.at_ms : sel.frame.atMs;
      rawAt = this.focusAutoSelected
        ? (untracked(() => this.focusAtMs()) ??
          selectedAt ??
          untracked(() => this.replayCursorAtMs()))
        : (selectedAt ??
          untracked(() => this.replayCursorAtMs()) ??
          untracked(() => this.focusAtMs()));
    }
    return rawAt !== null && Number.isFinite(rawAt) && rawAt >= 0 ? rawAt : null;
  }

  /**
   * 比較リプレイで Before ⇄ After を切り替える。
   * 現在の `mode`・`view` を明示付与し、フィルタ・Codec キャッシュと引き継ぎ時刻を保持する。
   */
  switchCompareSide(targetRole?: CanCompareRole): void {
    const active = untracked(() => this.activeTimelineToken());
    const peer = untracked(() => this.comparePeerToken());
    if (!active || !peer) return;
    const currentRole: CanCompareRole = untracked(() => this.compareRole()) ?? 'after';
    if (targetRole !== undefined && targetRole === currentRole) return;
    const flipped: CanCompareRole = currentRole === 'after' ? 'before' : 'after';
    const carryAt = this.computeCarryAtMs();
    this.compareReloadNotice.set(null);
    const queryParams: Record<string, string | number> = {
      timeline: peer,
      compare: active,
      compareRole: flipped,
      mode: untracked(() => this.deps.mode()),
      view: untracked(() => this.deps.viewKind()),
    };
    if (carryAt !== null) {
      queryParams['at'] = carryAt;
    }
    void this.deps.router?.navigate(['/can'], { queryParams });
  }

  focusAtFailure(): void {
    const at = this.replayModel()?.failureAtMs ?? null;
    if (at !== null) this.focusReplayAt(at);
  }

  focusAtFault(fault: CanReplayFault): void {
    this.focusReplayAt(fault.effectiveStartMs ?? fault.requestedStartMs);
  }

  /**
   * リプレイバーおよびインスペクターから SPA 内の `/`（タイムライン比較またはピン留め／ライブ）へ戻る。
   * `atMs === null` でも動作し、`compareRole` に応じて After（主）× Before（基準）を反転させずに復元する。
   */
  returnToTimeline(atMs: number | null): void {
    const validAt = atMs !== null && Number.isFinite(atMs) && atMs >= 0 ? atMs : null;
    const active = untracked(() => this.activeTimelineToken());
    const peer = untracked(() => this.comparePeerToken());
    if (active !== null && peer !== null) {
      const role: CanCompareRole = untracked(() => this.compareRole()) ?? 'after';
      const afterParam = role === 'before' ? peer : active;
      const beforeParam = role === 'before' ? active : peer;
      const queryParams: Record<string, string | number> = {
        timeline: afterParam,
        compare: beforeParam,
      };
      if (validAt !== null) queryParams['at'] = validAt;
      void this.deps.router?.navigate(['/'], { queryParams });
      return;
    }
    if (active !== null) {
      const sessionUrl = normalizeTimelineApiPath(untracked(() => this.deps.sessionTimelineUrl()));
      if (sessionUrl !== null && active === sessionUrl) {
        const queryParams: Record<string, number> = {};
        if (validAt !== null) queryParams['at'] = validAt;
        void this.deps.router?.navigate(['/'], { queryParams });
        return;
      }
      const queryParams: Record<string, string | number> = { timeline: active };
      if (validAt !== null) queryParams['at'] = validAt;
      void this.deps.router?.navigate(['/'], { queryParams });
      return;
    }
    if (validAt === null) return;
    void this.deps.router?.navigate(['/'], { queryParams: { at: validAt } });
  }

  openTimelineAt(atMs: number | null): void {
    if (atMs === null || !Number.isFinite(atMs) || atMs < 0) return;
    this.returnToTimeline(atMs);
  }

  isFocusAutoSelected(): boolean {
    return this.focusAutoSelected;
  }

  retireCurrentFocus(): void {
    this.focusAutoSelected = false;
    const focusAt = untracked(() => this.focusAtMs());
    if (focusAt === null) return;
    const reqSeq = untracked(() => this.focusRequestSeq());
    this.focusRetiredRequestKey = this.buildFocusRequestKey(focusAt, reqSeq);
  }

  focusAtTime(atMs: number): void {
    this.focusReplayAt(atMs);
  }

  clearIncompatibleSelectionForMode(nextMode: CanTraceMode): void {
    const rt = this.runtime;
    if (!rt) return;
    const sel = untracked(() => rt.selection());
    if (sel === null) return;
    const incompatible =
      nextMode === 'j1939'
        ? (sel.kind === 'trace-frame' && (rt.useReconstructedJ1939() || !sel.frame.extended)) ||
          (sel.kind === 'latest-row' && (rt.useReconstructedJ1939() || !sel.frame.extended))
        : sel.kind === 'j1939-message';
    if (!incompatible) return;
    this.focusAutoSelected = false;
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
    this.focusAutoSelected = false;
    rt?.selection.set(null);
    rt?.querySync.clearJ1939Detail();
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

  private handleRawUrlReplay(
    raw: CanReplayRawFetchResult,
    version: number,
    token: TimelineSourceToken,
  ): void {
    if (this.replayVersion() !== version || this.replaySourceKind() !== 'url') return;
    if (!raw.ok) {
      if (raw.code === 'http-error' && raw.status === 404) {
        const cachedDoc = this.deps.compareStore.getCachedServer(token);
        if (cachedDoc !== null) {
          this.applyReplayLoadResult(
            parseCanReplayTimeline(cachedDoc, { label: token, sourceUrl: token }),
            'url',
          );
          return;
        }
      }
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
    this.focusAutoSelected = false;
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
    this.activeTimelineToken.set(null);
    this.comparePeerToken.set(null);
    this.compareRole.set(null);
    this.replaySourceKind.set(null);
    this.replayModel.set(null);
    this.replayError.set(null);
    this.replayLoading.set(false);
    this.focusAtMs.set(null);
    this.focusAppliedKey = null;
    this.focusRetiredRequestKey = null;
    this.focusAutoSelected = false;
    this.runtime?.traceScroll.clearScrollIntent();
  }

  private formatSlotLabel(token: TimelineSourceToken | null): string {
    if (token === null) return '';
    if (isLocalTimelineSlot(token)) {
      const local = this.deps.compareStore.getLocal(token);
      if (local) return local.fileName;
      if (token === this.activeTimelineToken()) {
        return this.replayModel()?.title ?? token;
      }
      return token;
    }
    const retained = this.deps.compareStore.retainedTimelines();
    const match = retained.find((item) => item.timeline_url === token);
    if (match) {
      const name = match.scenario_name ?? match.scenario ?? match.file;
      return `${name} (#${match.run_id})`;
    }
    const runId = extractTimelineRunId(token);
    if (token === this.activeTimelineToken()) {
      const title = this.replayModel()?.title;
      if (title) {
        return runId && !title.includes(runId) ? `${title} (#${runId})` : title;
      }
    }
    const cachedDoc = this.deps.compareStore.getCachedServer(token);
    const docName = cachedDoc?.scenario?.name ?? cachedDoc?.scenario?.file ?? cachedDoc?.file;
    if (docName && runId) return `${docName} (#${runId})`;
    return runId ? `#${runId}` : token;
  }
}
