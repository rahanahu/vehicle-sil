import { Signal, WritableSignal, computed, effect, signal, untracked } from '@angular/core';
import type {
  CanFrame,
  CanJ1939MessageItem,
  CanMonitorMeta,
  CanVisibilityState,
} from '@vehicle-sil/gui-client';
import {
  MAX_WINDOW_ROWS,
  type CanFilterParams,
  type CanFramePredicate,
  type CanJ1939MessageDetailResponse,
  type CanJ1939MessageFilterParams,
  type CanJ1939MessagePredicate,
  type CanQueryController,
  type CanQueryState,
  type CanRunSummaryResponse,
} from '@vehicle-sil/gui-client/can';
import type { VariablesState } from '@vehicle-sil/gui-client/low';
import { CanMonitor } from '../core/session/can-monitor';
import { ServerConnection } from '../core/session/server-connection';
import { SimulationTime } from '../core/session/simulation-time';
import {
  CanQueryTarget,
  CanTraceStreamMode,
  CanViewKind,
  DEFAULT_RENDER_WINDOW,
  LIVE_LATEST_REFRESH_MS,
  LIVE_UPDATE_THROTTLE_MS,
  LiveDisplaySlice,
  RENDER_WINDOW_STEP,
  SERVER_FILTER_DEBOUNCE_MS,
  SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
  formatJ1939QueryKey,
  j1939DetailSyncSig,
  sameQueryTarget,
} from './can-page-helpers';
import { ThrottledRefreshSlot } from './can-page-slots';
import { CanReplayModel, normalizeTimelineApiPath } from './can-replay';
import { CanTraceMode, filterReconstructedJ1939Messages } from './can-search';

export interface CanPageQuerySyncDeps {
  readonly queryController: CanQueryController;
  readonly monitor: CanMonitor;
  readonly server: ServerConnection;
  readonly simTime: SimulationTime;
  readonly variablesState: Signal<VariablesState>;
  readonly viewKind: WritableSignal<CanViewKind>;
  readonly mode: Signal<CanTraceMode>;
  readonly busFilter: Signal<string>;
  readonly dataFilter: Signal<string>;
  readonly renderWindow: WritableSignal<number>;
  readonly isReplay: Signal<boolean>;
  readonly isServerReplay: Signal<boolean>;
  readonly serverReplayRunId: Signal<string | null>;
  readonly replayModel: Signal<CanReplayModel | null>;
  readonly replayLoading: Signal<boolean>;
  readonly replayError: Signal<string | null>;
  readonly focusAtMs: Signal<number | null>;
  readonly replayCursorAtMs: WritableSignal<number | null>;
  readonly externalMonitor: Signal<CanMonitorMeta | null>;
  readonly visibility: Signal<CanVisibilityState>;
  readonly isLiveRunning: Signal<boolean>;
  readonly pausedFollow: Signal<boolean>;
  readonly searchCriteriaKey: Signal<string>;
  readonly serverFilterParams: Signal<CanFilterParams>;
  readonly isFilterUnsatisfiable: Signal<boolean>;
  readonly hasActiveFilters: Signal<boolean>;
  readonly clientFramePredicate: Signal<CanFramePredicate | undefined>;
  readonly j1939FilterParams: Signal<CanJ1939MessageFilterParams>;
  readonly isJ1939FilterUnsatisfiable: Signal<boolean>;
  readonly clientJ1939Predicate: Signal<CanJ1939MessagePredicate | undefined>;
  readonly selectedJ1939Message: Signal<CanJ1939MessageItem | null>;
}

export interface CanPageQuerySyncRuntime {
  readonly filteredFrames: Signal<readonly CanFrame[]>;
  readonly hasPendingRawJump: () => boolean;
  readonly requestFocusTimeScroll: () => void;
  readonly clearScrollIntent: () => void;
  readonly isProbingCurrentReplay: () => boolean;
  readonly isFocusAutoSelected?: () => boolean;
}

/**
 * `CanPage` 局所コントローラ: `@vehicle-sil/gui-client` の `CanQueryController` をラップせず直接駆動し、
 * サーバークエリ・J1939 再構成・最新値/保持統計同期・ライブ 10 Hz スロットルを調停する。
 */
export class CanPageQuerySyncController {
  readonly queryState: WritableSignal<CanQueryState>;
  readonly serverSearchPending = signal(false);
  readonly j1939SearchPending = signal(false);

  /** ライブ追従中の WS バーストを最大 10 Hz に間引いて反映する表示スライス。 */
  readonly throttledLive: WritableSignal<LiveDisplaySlice>;

  private readonly stopQuerySub: () => void;
  private liveThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private serverFilterTimer: ReturnType<typeof setTimeout> | null = null;
  private j1939FilterTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLiveFlushAt = Number.NEGATIVE_INFINITY;
  private lastObservedRunId: string | null;
  private lastObservedPaused: boolean;
  private lastQueryTarget: CanQueryTarget = { kind: 'none' };
  private lastFetchedOverviewKey: string | null = null;
  private liveSummaryInFlight = false;
  private readonly liveSummaryTick = signal(0);
  private readonly liveSummaryRefresh = new ThrottledRefreshSlot(LIVE_LATEST_REFRESH_MS);
  private readonly liveLatestRefresh = new ThrottledRefreshSlot(LIVE_LATEST_REFRESH_MS);
  private lastJ1939QueryKey: string | null = null;
  private lastServerFilterKey = '';
  private lastSearchCriteriaKey = '';
  private lastReconstructedJ1939 = false;
  private lastDeepServerHistory = false;
  private lastJ1939DetailSyncSig: string | null = null;
  private pendingBucketsRefresh = false;
  private pendingLiveSlice: LiveDisplaySlice | null = null;
  private runtime: CanPageQuerySyncRuntime | null = null;

  /** `CanQueryController` が現在束縛すべき対象（ライブ管理実行・サーバーリプレイ・なし）。 */
  readonly queryTarget: Signal<CanQueryTarget>;

  /** 現在の表示が C++ `CanRingLog` または `.canlog` で裏付けられているか（WS `ring_log_backed` または `/can/summary` が正）。 */
  readonly hasServerRingLog: Signal<boolean>;

  /** `CanQueryController`（保持統計・密度バケット・スクロールバック）を画面に反映する対象か。 */
  readonly isQueryBacked: Signal<boolean>;

  /** サーバー履歴（scrollback）を表示中か。 */
  readonly isScrollback: Signal<boolean>;

  /** 再構成 J1939 履歴（scrollback）を表示中か（`CanQueryController.j1939Mode` が正）。 */
  readonly isJ1939Scrollback: Signal<boolean>;

  /** サーバーから取得した最新の保持・押し出しメタデータ（ローカルリプレイ・外部接続時は null）。 */
  readonly serverRetention: Signal<CanQueryState['retention']>;

  /** サーバーリングバッファに残っている最古時刻（ms）。 */
  readonly retentionOldestMs: Signal<number | null>;

  /**
   * Trace ストリームの動作モード（`viewKind` から独立し、`Trace → Latest` 切替で Raw クエリを誤発火させない）。
   */
  readonly traceStreamMode: Signal<CanTraceStreamMode>;

  /**
   * J1939 Trace ビューで C++ バックエンドによる 1 メッセージ = 1 行再構成を使うか。
   * ライブ C++ リングまたはサーバー `.canlog` 裏付けで、バックエンドが未対応を返していないとき true。
   */
  readonly useReconstructedJ1939: Signal<boolean>;

  /**
   * J1939 Trace ビューが縮退モード（単一フレームの 29-bit ID 解釈のみ・TP 再構成なし）で動作している理由。
   */
  readonly j1939DegradedReason: Signal<
    'external-monitor' | 'inline-timeline' | 'unsupported-backend' | null
  >;

  /** 密度バケット用のサーバー条件（再構成 J1939 モードでは TP.CM/TP.DT を落とさないよう元 PGN を渡さない）。 */
  readonly bucketFilterParams: Signal<CanFilterParams>;

  /** 再構成済み J1939 メッセージ一覧（デバウンス中も現在の UI フィルターに不一致な旧行を残さない）。 */
  readonly renderedJ1939Messages: Signal<readonly CanJ1939MessageItem[]>;

  /** サーバー側のフレーム／J1939 メッセージ検索が実行中またはデバウンス待機中か。 */
  readonly isTraceQueryLoading: Signal<boolean>;

  /** サーバー側にまだ走査していない範囲が残っているか（残っている間は「該当なし」と断定しない）。 */
  readonly hasUnscannedTraceRange: Signal<boolean>;

  /** 現在の Trace 進捗状態（再構成 J1939 モードでは j1939Progress を参照）。 */
  readonly activeScanProgress: Signal<CanQueryState['progress'] | null>;

  /** 要求範囲が押し出し済みか（再構成 J1939 モードも含む）。 */
  readonly activeRequestedEvicted: Signal<boolean>;

  /** 再構成 J1939 モードでの取得エラー。 */
  readonly j1939Error: Signal<string | null>;

  /** Raw CAN サーバークエリでの取得エラー。 */
  readonly rawQueryError: Signal<string | null>;

  /** サーバー側に現在の表示ウィンドウより古いフレーム／J1939 メッセージが存在し得るか。 */
  readonly hasServerOlder: Signal<boolean>;

  /** サーバー履歴表示中に新しい側のページがさらに残っているか。 */
  readonly hasServerNewer: Signal<boolean>;

  /** クライアント 4,000 件ウィンドウを超える履歴がサーバーに存在し、フィルター時にサーバー検索すべきか。 */
  readonly hasDeepServerHistory: Signal<boolean>;

  /** 選択中 J1939 メッセージの現在詳細レスポンス（seq が一致するときのみ有効）。 */
  readonly selectedJ1939Detail: Signal<CanJ1939MessageDetailResponse | null>;
  readonly selectedJ1939DetailLoading: Signal<boolean>;
  readonly selectedJ1939DetailError: Signal<string | null>;

  /** 現在の再構成一覧内に存在する選択中 J1939 メッセージ（ライブ更新で即座に最新化される）。 */
  private readonly selectedJ1939ListMessage: Signal<CanJ1939MessageItem | null>;

  /** 選択中 J1939 メッセージの最新メタデータ（ライブ一覧の最新値 → 詳細レスポンス → 選択時スナップショット）。 */
  readonly activeJ1939Message: Signal<CanJ1939MessageItem | null>;

  constructor(private readonly deps: CanPageQuerySyncDeps) {
    this.queryState = signal<CanQueryState>(this.deps.queryController.state());
    this.stopQuerySub = this.deps.queryController.subscribe((next) => this.queryState.set(next));
    this.lastObservedRunId = this.deps.monitor.runId();
    this.lastObservedPaused = this.deps.monitor.pausedFollow();
    this.throttledLive = signal<LiveDisplaySlice>({
      runId: this.deps.monitor.runId(),
      frames: this.deps.monitor.displayFrames(),
      latest: this.deps.monitor.displayLatest(),
      maxAtMs: this.deps.monitor.displayMaxAtMs(),
    });

    this.queryTarget = computed<CanQueryTarget>(
      () => {
        if (this.deps.isReplay()) {
          const replayRunId = this.deps.serverReplayRunId();
          return replayRunId !== null
            ? { kind: 'server-replay', runId: replayRunId }
            : { kind: 'none' };
        }
        if (this.deps.externalMonitor() !== null) {
          return { kind: 'none' };
        }
        const runId = this.deps.monitor.runId();
        const vis = this.deps.visibility();
        if (!runId || (vis !== 'recording' && vis !== 'ended')) {
          return { kind: 'none' };
        }
        return { kind: 'live', runId };
      },
      { equal: sameQueryTarget },
    );

    this.hasServerRingLog = computed(() => {
      const target = this.queryTarget();
      if (target.kind === 'server-replay') {
        return true;
      }
      if (target.kind === 'none') {
        return (
          !this.deps.isReplay() &&
          this.deps.externalMonitor() === null &&
          this.deps.monitor.snapshot().ringLogBacked
        );
      }
      if (this.deps.monitor.snapshot().ringLogBacked) {
        return true;
      }
      const qs = this.queryState();
      return (
        qs.runId === target.runId && qs.summaryFormat !== null && qs.retention?.available === true
      );
    });

    this.isQueryBacked = computed(
      () =>
        this.deps.isServerReplay() ||
        (!this.deps.isReplay() && this.deps.externalMonitor() === null),
    );

    this.isScrollback = computed(
      () =>
        !this.deps.isReplay() &&
        this.deps.externalMonitor() === null &&
        this.queryState().mode === 'scrollback',
    );

    this.isJ1939Scrollback = computed(
      () =>
        !this.deps.isReplay() &&
        this.deps.externalMonitor() === null &&
        this.queryState().j1939Mode === 'scrollback',
    );

    this.serverRetention = computed(() =>
      this.isQueryBacked() ? this.queryState().retention : null,
    );

    this.retentionOldestMs = computed<number | null>(() => {
      const r = this.serverRetention();
      if (!r) return null;
      if (r.oldest_ms !== null && Number.isFinite(r.oldest_ms)) return r.oldest_ms;
      if (r.oldest_at_ns !== null) {
        return typeof r.oldest_at_ns === 'bigint'
          ? Number(r.oldest_at_ns) / 1e6
          : Number.isFinite(r.oldest_at_ns)
            ? r.oldest_at_ns / 1e6
            : null;
      }
      return null;
    });

    this.traceStreamMode = computed<CanTraceStreamMode>(() => {
      if (this.deps.mode() !== 'j1939') return 'raw';
      return this.hasServerRingLog() && !this.queryState().j1939Unsupported
        ? 'j1939-reconstructed'
        : 'j1939-degraded';
    });

    this.useReconstructedJ1939 = computed(
      () => this.deps.viewKind() === 'trace' && this.traceStreamMode() === 'j1939-reconstructed',
    );

    this.j1939DegradedReason = computed<
      'external-monitor' | 'inline-timeline' | 'unsupported-backend' | null
    >(() => {
      if (this.deps.viewKind() !== 'trace' || this.deps.mode() !== 'j1939') return null;
      if (this.deps.externalMonitor() !== null) return 'external-monitor';
      if (this.deps.isReplay()) {
        if (this.deps.isServerReplay()) {
          if (!this.queryState().j1939Unsupported) return null;
          return this.queryState().j1939UnsupportedReason === 'inline-timeline'
            ? 'inline-timeline'
            : 'unsupported-backend';
        }
        return this.deps.replayModel() !== null &&
          !this.deps.replayError() &&
          !this.deps.replayLoading()
          ? 'inline-timeline'
          : null;
      }
      if (this.hasServerRingLog()) {
        if (!this.queryState().j1939Unsupported) return null;
        return this.queryState().j1939UnsupportedReason === 'inline-timeline'
          ? 'inline-timeline'
          : 'unsupported-backend';
      }
      const vis = this.deps.visibility();
      if (vis === 'recording' || vis === 'ended') {
        return 'unsupported-backend';
      }
      return null;
    });

    this.bucketFilterParams = computed<CanFilterParams>(() => {
      if (this.traceStreamMode() === 'j1939-reconstructed') {
        const out: CanFilterParams = { extended: true };
        if (this.deps.busFilter()) out.networks = [this.deps.busFilter()];
        return out;
      }
      return this.deps.serverFilterParams();
    });

    this.renderedJ1939Messages = computed<readonly CanJ1939MessageItem[]>(() => {
      if (!this.useReconstructedJ1939() || this.deps.isJ1939FilterUnsatisfiable()) return [];
      return filterReconstructedJ1939Messages(
        this.queryState().j1939Messages,
        this.deps.j1939FilterParams(),
        this.deps.clientJ1939Predicate(),
      );
    });

    this.isTraceQueryLoading = computed(() => {
      if (this.useReconstructedJ1939()) {
        const qs = this.queryState();
        return qs.j1939Loading || this.j1939SearchPending();
      }
      return this.isQueryBacked() && (this.queryState().loading || this.serverSearchPending());
    });

    this.hasServerOlder = computed(() => {
      if (this.useReconstructedJ1939()) {
        return !this.deps.isJ1939FilterUnsatisfiable() && this.queryState().j1939HasOlder;
      }
      if (this.deps.isFilterUnsatisfiable()) return false;
      if (this.deps.isServerReplay()) return this.queryState().hasOlder;
      if (this.deps.isReplay() || this.deps.externalMonitor() !== null) return false;
      const runId = this.deps.monitor.runId();
      const v = this.deps.visibility();
      if (!runId || (v !== 'recording' && v !== 'ended')) return false;
      const qs = this.queryState();
      if (qs.mode === 'scrollback') return qs.hasOlder;
      const liveFrames = this.throttledLive().frames;
      const oldestAvailable = Math.max(1, qs.retention?.oldest_seq ?? 1);
      if (liveFrames.length > 0 && liveFrames[0].seq > oldestAvailable) return true;
      if (this.deps.monitor.snapshot().clientEvicted > 0) return true;
      if (this.hasServerRingLog() && this.deps.monitor.snapshot().serverTailEvicted > 0) {
        return true;
      }
      return (qs.retention?.retained_frames ?? 0) > liveFrames.length;
    });

    this.hasServerNewer = computed(() => {
      if (this.useReconstructedJ1939()) {
        return !this.deps.isJ1939FilterUnsatisfiable() && this.queryState().j1939HasNewer;
      }
      return (
        !this.deps.isFilterUnsatisfiable() &&
        (this.isScrollback() || this.deps.isServerReplay()) &&
        this.queryState().hasNewer
      );
    });

    this.hasUnscannedTraceRange = computed(() => {
      if (this.useReconstructedJ1939()) {
        return (
          !this.deps.isJ1939FilterUnsatisfiable() &&
          (this.hasServerOlder() || this.hasServerNewer())
        );
      }
      return (
        this.isQueryBacked() &&
        !this.deps.isFilterUnsatisfiable() &&
        (this.hasServerOlder() || this.hasServerNewer())
      );
    });

    this.activeScanProgress = computed(() => {
      if (!this.isQueryBacked()) return null;
      return this.useReconstructedJ1939()
        ? this.queryState().j1939Progress
        : this.queryState().progress;
    });

    this.activeRequestedEvicted = computed(
      () =>
        this.isQueryBacked() &&
        (this.useReconstructedJ1939()
          ? this.queryState().j1939RequestedEvicted
          : this.queryState().requestedEvicted),
    );

    this.j1939Error = computed<string | null>(() =>
      this.useReconstructedJ1939() ? this.queryState().j1939Error : null,
    );

    this.rawQueryError = computed<string | null>(() =>
      !this.useReconstructedJ1939() && this.isQueryBacked() ? this.queryState().error : null,
    );

    this.hasDeepServerHistory = computed(() => {
      if (this.deps.isServerReplay()) return true;
      if (this.deps.isReplay() || this.deps.externalMonitor() !== null) return false;
      const runId = this.deps.monitor.runId();
      const v = this.deps.visibility();
      if (!runId || (v !== 'recording' && v !== 'ended')) return false;
      if (this.isScrollback()) return true;
      if (this.deps.monitor.snapshot().clientEvicted > 0) return true;
      if (this.hasServerRingLog() && this.deps.monitor.snapshot().serverTailEvicted > 0) {
        return true;
      }
      const retention = this.serverRetention();
      return retention !== null && retention.retained_frames > this.throttledLive().frames.length;
    });

    this.selectedJ1939Detail = computed(() => {
      const msg = this.deps.selectedJ1939Message();
      const qs = this.queryState();
      if (!msg || qs.j1939DetailSeq !== msg.seq) return null;
      return qs.j1939Detail;
    });

    this.selectedJ1939DetailLoading = computed(() => {
      const msg = this.deps.selectedJ1939Message();
      const qs = this.queryState();
      return msg !== null && qs.j1939DetailSeq === msg.seq && qs.j1939DetailLoading;
    });

    this.selectedJ1939DetailError = computed(() => {
      const msg = this.deps.selectedJ1939Message();
      const qs = this.queryState();
      return msg !== null && qs.j1939DetailSeq === msg.seq ? qs.j1939DetailError : null;
    });

    this.selectedJ1939ListMessage = computed<CanJ1939MessageItem | null>(() => {
      const sel = this.deps.selectedJ1939Message();
      if (!sel) return null;
      return this.queryState().j1939Messages.find((m) => m.seq === sel.seq) ?? null;
    });

    this.activeJ1939Message = computed<CanJ1939MessageItem | null>(() => {
      const msg = this.deps.selectedJ1939Message();
      if (!msg) return null;
      return this.selectedJ1939ListMessage() ?? this.selectedJ1939Detail()?.message ?? msg;
    });
  }

  attachRuntime(runtime: CanPageQuerySyncRuntime): void {
    this.runtime = runtime;
  }

  /**
   * `CanPage.constructor()` のインジェクションコンテキストから呼び出し、
   * サーバークエリ・J1939 再構成・10 Hz スロットル・最新値/保持統計同期の 10 個の `effect()` を
   * 元の登録順序どおりに開始する。
   */
  registerEffects(): void {
    // 単一 `queryTarget` 投影に基づいて `CanQueryController` 束縛・タイマークリア・ライブ概要同期を一元化する
    effect(() => {
      const target = this.queryTarget();
      const targetChanged = !sameQueryTarget(this.lastQueryTarget, target);
      this.lastQueryTarget = target;

      if (target.kind === 'none') {
        if (targetChanged && !(this.runtime?.isProbingCurrentReplay() ?? false)) {
          this.resetQueryTimersAndKeys();
          this.deps.queryController.setRun(null);
        }
        return;
      }

      if (target.kind === 'server-replay') {
        // probeServerReplay が先に setRun(runId) → refreshSummary() → 初期クエリを発行済みのため、
        // 同一 runId の再束縛・重複 /can/summary 発行を避ける。
        if (this.deps.queryController.state().runId !== target.runId) {
          this.resetQueryTimersAndKeys();
          this.deps.queryController.setRun(target.runId);
        }
        return;
      }

      const runChanged = this.deps.queryController.state().runId !== target.runId;
      if (targetChanged || runChanged) {
        this.resetQueryTimersAndKeys();
      }
      this.deps.queryController.setRun(target.runId);

      const vis = this.deps.visibility();
      const tlReady =
        normalizeTimelineApiPath(this.deps.server.session()?.timelineUrl ?? null) ===
        `api/timeline/${target.runId}`
          ? 'tl'
          : 'no-tl';
      const overviewKey = `${target.runId}:${vis}:${tlReady}`;
      if (overviewKey !== this.lastFetchedOverviewKey) {
        this.lastFetchedOverviewKey = overviewKey;
        const filter = untracked(() => this.bucketFilterParams());
        const initialTotal = untracked(() =>
          Math.max(
            this.deps.monitor.summary()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          ),
        );
        const summaryPromise = this.triggerLiveSummaryRefresh(
          initialTotal > 0 ? `${target.runId}:${vis}:${initialTotal}` : null,
        );
        const curQs = untracked(() => this.deps.queryController.state());
        if (curQs.loading || curQs.j1939Loading || curQs.j1939Refreshing) {
          // Avoid kicking an active trace query out of the 2-slot CAN gate.
          void summaryPromise.finally(() => {
            if (
              this.lastQueryTarget.kind === 'live' &&
              this.lastQueryTarget.runId === target.runId
            ) {
              void this.deps.queryController.loadBuckets(
                untracked(() => this.bucketFilterParams()),
              );
            }
          });
        } else {
          void this.deps.queryController.loadBuckets(filter);
        }
      }
    });

    // クライアント保持上限を超える長期記録（およびサーバーリプレイ）でフィルターが変わったらサーバー側クエリと密度バーを更新する
    effect(() => {
      this.queryTarget();
      const deep = this.hasDeepServerHistory();
      const queryBacked = this.isQueryBacked();
      const isTraceView = this.deps.viewKind() === 'trace';
      const reconstructedJ1939 = this.traceStreamMode() === 'j1939-reconstructed';
      const bucketFilter = this.bucketFilterParams();
      const searchKey = this.deps.searchCriteriaKey();
      const activeFilters = this.deps.hasActiveFilters();
      const unsatisfiable = this.deps.isFilterUnsatisfiable();
      const filterKey = JSON.stringify(bucketFilter);
      const isServerRep = this.deps.isServerReplay();
      if (!deep) {
        const filterChanged = filterKey !== this.lastServerFilterKey;
        const shouldRefresh = this.pendingBucketsRefresh || filterChanged;
        this.lastServerFilterKey = filterKey;
        this.lastSearchCriteriaKey = searchKey;
        this.lastReconstructedJ1939 = reconstructedJ1939;
        this.lastDeepServerHistory = false;
        this.clearServerFilterTimer();
        if (
          queryBacked &&
          shouldRefresh &&
          untracked(() => this.deps.queryController.state().runId !== null)
        ) {
          this.pendingBucketsRefresh = true;
          if (!unsatisfiable) {
            this.serverFilterTimer = setTimeout(() => {
              this.serverFilterTimer = null;
              this.pendingBucketsRefresh = false;
              void this.deps.queryController.loadBuckets(this.bucketFilterParams());
            }, SERVER_FILTER_DEBOUNCE_MS);
          }
        }
        return;
      }
      if (!isTraceView && !isServerRep) {
        // ライブ Latest タブ表示中は `!deep -> deep` 遷移やフィルター編集で追従停止・裏の `/can/frames` 発火をしない。
        // 密度バーのみ必要時に更新し、非スクロールバック時は `lastDeepServerHistory` を false に保って Trace 復帰時に検索を発行する。
        const filterChanged = filterKey !== this.lastServerFilterKey;
        const shouldRefresh = this.pendingBucketsRefresh || filterChanged;
        this.lastServerFilterKey = filterKey;
        if (!untracked(() => this.isScrollback())) {
          this.lastSearchCriteriaKey = searchKey;
          this.lastDeepServerHistory = false;
        }
        this.lastReconstructedJ1939 = reconstructedJ1939;
        this.clearServerFilterTimer();
        if (
          queryBacked &&
          shouldRefresh &&
          untracked(() => this.deps.queryController.state().runId !== null)
        ) {
          this.pendingBucketsRefresh = true;
          if (!unsatisfiable) {
            this.serverFilterTimer = setTimeout(() => {
              this.serverFilterTimer = null;
              this.pendingBucketsRefresh = false;
              void this.deps.queryController.loadBuckets(this.bucketFilterParams());
            }, SERVER_FILTER_DEBOUNCE_MS);
          }
        }
        return;
      }
      const enteredDeep =
        !this.lastDeepServerHistory && !isServerRep && !untracked(() => this.isScrollback());
      this.lastDeepServerHistory = true;
      const exitedReconstructedJ1939 = this.lastReconstructedJ1939 && !reconstructedJ1939;
      if (
        !enteredDeep &&
        searchKey === this.lastSearchCriteriaKey &&
        filterKey === this.lastServerFilterKey &&
        reconstructedJ1939 === this.lastReconstructedJ1939
      ) {
        return;
      }
      const serverFilterChanged = filterKey !== this.lastServerFilterKey;
      this.lastServerFilterKey = filterKey;
      this.lastSearchCriteriaKey = searchKey;
      this.lastReconstructedJ1939 = reconstructedJ1939;
      if (serverFilterChanged) {
        this.pendingBucketsRefresh = true;
      }
      if (reconstructedJ1939) {
        // 再構成 J1939 モードのトレース照会は専用 effect が `/can/j1939/messages` を駆動する
        const refreshBuckets = this.pendingBucketsRefresh;
        this.clearServerFilterTimer();
        if (refreshBuckets) {
          void this.deps.queryController.loadBuckets(bucketFilter);
        }
        return;
      }
      if (!activeFilters && !untracked(() => this.isScrollback()) && !isServerRep) {
        // ライブ末尾復帰後にフィルターを解除した場合も、密度バーを無フィルターへ戻す
        const refreshBuckets = this.pendingBucketsRefresh;
        this.clearServerFilterTimer();
        if (refreshBuckets) {
          void this.deps.queryController.loadBuckets(bucketFilter);
        }
        return;
      }

      // 条件変更直後に古い検索リクエストを即座にキャンセルし、遅延応答で新しい状態を上書きしない
      const refreshBuckets = this.pendingBucketsRefresh;
      this.clearServerFilterTimer();
      this.deps.queryController.cancel();
      if (unsatisfiable) {
        // 不正入力中に無フィルターの /can/buckets を送らない（有効条件に戻ったときに再取得できるよう保持）
        this.pendingBucketsRefresh = refreshBuckets;
        return;
      }
      this.pendingBucketsRefresh = refreshBuckets;
      const runRawFetch = () => {
        const shouldRefreshBuckets = this.pendingBucketsRefresh;
        this.serverFilterTimer = null;
        this.pendingBucketsRefresh = false;
        this.serverSearchPending.set(false);
        if (this.deps.isLiveRunning() && !this.deps.pausedFollow()) {
          this.deps.monitor.pauseFollow(
            this.deps.externalMonitor() !== null ? null : this.deps.simTime.simMs(),
          );
        }
        this.deps.renderWindow.set(MAX_WINDOW_ROWS);
        const currentFilter = this.deps.serverFilterParams();
        const currentPredicate = this.deps.clientFramePredicate();
        const replayAtMs =
          this.deps.isServerReplay() && !(this.runtime?.hasPendingRawJump() ?? false)
            ? this.deps.focusAtMs()
            : null;
        if (replayAtMs !== null) {
          this.runtime?.requestFocusTimeScroll();
          void this.deps.queryController.jumpToTime(replayAtMs, {
            filter: currentFilter,
            predicate: currentPredicate,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
          if (!exitedReconstructedJ1939) {
            this.runtime?.clearScrollIntent();
          }
          void this.deps.queryController.queryLatest(currentFilter, {
            predicate: currentPredicate,
          });
        }
        if (shouldRefreshBuckets) {
          void this.deps.queryController.loadBuckets(this.bucketFilterParams());
        }
      };
      if (exitedReconstructedJ1939) {
        untracked(runRawFetch);
        return;
      }
      this.serverSearchPending.set(true);
      this.serverFilterTimer = setTimeout(runRawFetch, SERVER_FILTER_DEBOUNCE_MS);
    });

    // 再構成 J1939 トレース: 初回表示・実行切替・フィルター変更時に `/can/j1939/messages` を照会する
    effect(() => {
      const target = this.queryTarget();
      if (
        this.deps.viewKind() !== 'trace' ||
        this.deps.mode() !== 'j1939' ||
        !this.hasServerRingLog() ||
        target.kind === 'none'
      ) {
        this.clearJ1939FilterTimer();
        this.lastJ1939QueryKey = null;
        return;
      }
      const runId = target.runId;
      const vis = this.deps.visibility();
      // ライブ接続直後の grpc-connecting や、実行終了で .canlog が登録されたタイミング（timelineUrl 付与）では自動再試行する
      const varsState = this.deps.variablesState().status;
      const timelineReady =
        target.kind === 'live' &&
        this.deps.server.session()?.timelineUrl !== null &&
        this.deps.server.session()?.timelineUrl !== undefined;
      const qs = this.queryState();
      if (qs.j1939Unsupported) {
        const reason = qs.j1939UnsupportedReason;
        const transientRetry =
          (reason === 'grpc-connecting' &&
            (varsState === 'ready' ||
              vis === 'ended' ||
              timelineReady ||
              target.kind === 'server-replay')) ||
          (reason !== 'no-can-log' &&
            reason !== 'inline-timeline' &&
            target.kind === 'live' &&
            (vis === 'ended' || timelineReady));
        if (!transientRetry) {
          this.clearJ1939FilterTimer();
          return;
        }
      }
      const totalFrames =
        target.kind === 'server-replay'
          ? (this.serverRetention()?.retained_frames ?? 0)
          : this.queryState().effectiveTotalFrames;
      if (totalFrames <= 0) {
        return;
      }
      const params = this.deps.j1939FilterParams();
      const unsatisfiable = this.deps.isJ1939FilterUnsatisfiable();
      const dataQuery = this.deps.dataFilter().trim();
      const retryStage = qs.j1939Unsupported
        ? `retry:${varsState}:${vis}:${timelineReady ? 'tl' : 'no-tl'}`
        : !qs.j1939Loaded && qs.j1939Error !== null && (vis === 'ended' || timelineReady)
          ? `err-retry:${vis}:${timelineReady ? 'tl' : 'no-tl'}`
          : 'ok';
      const queryKey = formatJ1939QueryKey(runId, params, dataQuery, unsatisfiable, retryStage);
      if (queryKey === this.lastJ1939QueryKey) return;
      const wasSameRun =
        this.lastJ1939QueryKey !== null &&
        this.lastJ1939QueryKey.startsWith(`[${JSON.stringify(runId)},`);
      this.lastJ1939QueryKey = queryKey;
      this.clearJ1939FilterTimer();
      this.deps.queryController.cancelJ1939();
      if (unsatisfiable) {
        this.deps.queryController.setJ1939LiveFollow(null);
        return;
      }

      const executeQuery = () => {
        const curParams = untracked(() => this.deps.j1939FilterParams());
        const curPred = untracked(() => this.deps.clientJ1939Predicate());
        const atMs = untracked(() =>
          target.kind === 'server-replay' ? this.deps.focusAtMs() : null,
        );
        if (atMs !== null) {
          this.runtime?.requestFocusTimeScroll();
          void this.deps.queryController.jumpJ1939ToTime(atMs, {
            filter: curParams,
            predicate: curPred,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
          this.runtime?.clearScrollIntent();
          void this.deps.queryController.queryJ1939Latest(curParams, { predicate: curPred });
        }
        this.deps.queryController.setJ1939LiveFollow(
          target.kind === 'live'
            ? {
                enabled: untracked(
                  () =>
                    this.useReconstructedJ1939() &&
                    !this.deps.pausedFollow() &&
                    !this.isJ1939Scrollback(),
                ),
                timelineReady: untracked(() => Boolean(this.deps.server.session()?.timelineUrl)),
                filter: curParams,
                predicate: curPred,
                queryKey,
              }
            : null,
        );
      };

      if (!wasSameRun || retryStage !== 'ok') {
        untracked(executeQuery);
        return;
      }
      this.j1939SearchPending.set(true);
      this.j1939FilterTimer = setTimeout(() => {
        this.j1939FilterTimer = null;
        this.j1939SearchPending.set(false);
        executeQuery();
      }, SERVER_FILTER_DEBOUNCE_MS);
    });

    // 再構成 J1939 トレースの自動更新ポリシーを @vehicle-sil/gui-client の CanQueryController へ同期する
    effect(() => {
      const target = this.queryTarget();
      if (target.kind !== 'live') {
        this.deps.queryController.setJ1939LiveFollow(null);
        return;
      }
      const enabled =
        this.useReconstructedJ1939() &&
        !this.deps.isJ1939FilterUnsatisfiable() &&
        !this.j1939SearchPending() &&
        !this.deps.pausedFollow() &&
        !this.isJ1939Scrollback();
      const timelineReady = Boolean(this.deps.server.session()?.timelineUrl);
      const filter = this.deps.j1939FilterParams();
      const predicate = this.deps.clientJ1939Predicate();
      const queryKey = this.lastJ1939QueryKey ?? '';
      untracked(() => {
        this.deps.queryController.setJ1939LiveFollow({
          enabled,
          timelineReady,
          filter,
          predicate,
          queryKey,
        });
      });
    });

    // 再構成 J1939 インスペクター: 開いている行（例: in_progress → complete）がライブ更新されたら構成フレームも無点滅再取得する
    effect(() => {
      const sel = this.deps.selectedJ1939Message();
      if (!sel || !this.useReconstructedJ1939()) {
        this.lastJ1939DetailSyncSig = null;
        return;
      }
      const latest = this.selectedJ1939ListMessage();
      if (!latest) return;
      const sig = j1939DetailSyncSig(latest);
      if (this.lastJ1939DetailSyncSig === null) {
        this.lastJ1939DetailSyncSig = sig;
        return;
      }
      if (sig === this.lastJ1939DetailSyncSig) return;
      this.lastJ1939DetailSyncSig = sig;
      if (this.deps.isReplay() && !(this.runtime?.isFocusAutoSelected?.() ?? false)) {
        this.deps.replayCursorAtMs.set(Number.isFinite(latest.at_ms) ? latest.at_ms : null);
      }
      untracked(() => {
        void this.deps.queryController.loadJ1939Detail(latest.seq, { silent: true });
      });
    });

    // ライブ追従中の WS バーストを最大 10 Hz（100 ms 間隔）に集約する。
    // 一時停止・再開・クリア・実行切替・終了は即時反映し操作の応答性を損なわない。
    effect(() => {
      const runId = this.deps.monitor.runId();
      const frames = this.deps.monitor.displayFrames();
      const latest = this.deps.monitor.displayLatest();
      const maxAtMs = this.deps.monitor.displayMaxAtMs();
      const paused = this.deps.monitor.pausedFollow();
      const running = this.deps.isLiveRunning();
      const next: LiveDisplaySlice = { runId, frames, latest, maxAtMs };

      const runSwitched = runId !== this.lastObservedRunId;
      const pauseToggled = paused !== this.lastObservedPaused;
      const cleared = frames.length === 0 && latest.length === 0;
      this.lastObservedRunId = runId;
      this.lastObservedPaused = paused;

      if (!running || paused || runSwitched || pauseToggled || cleared) {
        this.clearLiveThrottleTimer();
        this.pendingLiveSlice = null;
        this.lastLiveFlushAt =
          running && !paused && frames.length > 0 ? Date.now() : Number.NEGATIVE_INFINITY;
        untracked(() => this.throttledLive.set(next));
        return;
      }

      const now = Date.now();
      const elapsed = now - this.lastLiveFlushAt;
      if (elapsed >= LIVE_UPDATE_THROTTLE_MS) {
        this.clearLiveThrottleTimer();
        this.pendingLiveSlice = null;
        this.lastLiveFlushAt = now;
        untracked(() => this.throttledLive.set(next));
        return;
      }

      this.pendingLiveSlice = next;
      if (this.liveThrottleTimer === null) {
        const delay = Math.max(1, LIVE_UPDATE_THROTTLE_MS - elapsed);
        this.liveThrottleTimer = setTimeout(() => {
          this.liveThrottleTimer = null;
          const pending = this.pendingLiveSlice;
          this.pendingLiveSlice = null;
          this.lastLiveFlushAt = Date.now();
          if (pending !== null) {
            this.throttledLive.set(pending);
          }
        }, delay);
      }
    });

    // 実行停止・終了後は追従一時停止状態を解除し、「継続中」バナーを残さない
    effect(() => {
      if (!this.deps.isLiveRunning() && untracked(() => this.deps.monitor.pausedFollow())) {
        untracked(() => this.deps.monitor.resumeFollow());
      }
    });

    // サーバーリプレイで ID 別最新値ビューが開かれたときだけ `/can/latest` を遅延取得する（初回 Trace 読み込みの競合を避ける）
    effect(() => {
      if (!this.deps.isServerReplay() || this.deps.viewKind() !== 'latest') return;
      if ((this.serverRetention()?.retained_frames ?? 0) <= 0) return;
      const qs = this.queryState();
      if (qs.latestLoaded || qs.latestLoading || qs.latestError !== null) return;
      untracked(() => {
        void this.deps.queryController.loadLatest();
      });
    });

    // ライブまたは終了済みの C++ リング裏付け実行で Trace ビュー表示中も保持・押し出し統計（`serverRetention`）を追従更新する
    effect(() => {
      this.liveSummaryTick();
      const target = this.queryTarget();
      if (target.kind !== 'live' || !this.hasServerRingLog() || this.deps.viewKind() !== 'trace') {
        this.liveSummaryRefresh.clearTimer();
        if (target.kind !== 'live') {
          this.liveSummaryRefresh.reset();
        }
        return;
      }
      const vis = this.deps.visibility();
      const liveTotal = Math.max(
        this.deps.monitor.summary()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      const retention = this.serverRetention();
      if (liveTotal <= 0 || (retention !== null && retention.total_frames >= liveTotal)) {
        this.liveSummaryRefresh.clearTimer();
        return;
      }
      const targetKey = `${target.runId}:${vis}:${liveTotal}`;
      if (targetKey === this.liveSummaryRefresh.lastKey || this.liveSummaryInFlight) {
        return;
      }
      this.liveSummaryRefresh.schedule(
        retention === null || vis === 'ended',
        () => untracked(() => this.triggerLiveSummaryRefresh(targetKey)),
        () => {
          const curTarget = this.queryTarget();
          if (
            curTarget.kind !== 'live' ||
            !this.hasServerRingLog() ||
            this.deps.viewKind() !== 'trace'
          ) {
            return;
          }
          const curVis = this.deps.visibility();
          const curTotal = Math.max(
            this.deps.monitor.summary()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          const curRetention = this.serverRetention();
          if (curTotal <= 0 || (curRetention !== null && curRetention.total_frames >= curTotal)) {
            return;
          }
          const curKey = `${curTarget.runId}:${curVis}:${curTotal}`;
          if (curKey === this.liveSummaryRefresh.lastKey || this.liveSummaryInFlight) return;
          this.triggerLiveSummaryRefresh(curKey);
        },
      );
    });

    // ライブまたは終了済みの C++ リング裏付け実行で ID 別最新値ビューが開かれている間、権威ある `/can/latest` を同期する
    effect(() => {
      const target = this.queryTarget();
      if (target.kind !== 'live' || !this.hasServerRingLog() || this.deps.viewKind() !== 'latest') {
        this.liveLatestRefresh.clearTimer();
        if (target.kind !== 'live') {
          this.liveLatestRefresh.reset();
        }
        return;
      }
      const vis = this.deps.visibility();
      const totalFrames = this.queryState().effectiveTotalFrames;
      if (totalFrames <= 0) {
        this.liveLatestRefresh.clearTimer();
        return;
      }
      const qs = this.queryState();
      if (this.deps.pausedFollow() && qs.latestLoaded) {
        this.liveLatestRefresh.clearTimer();
        return;
      }
      const targetKey = `${target.runId}:${vis}:${totalFrames}`;
      if (qs.latestLoaded && targetKey === this.liveLatestRefresh.lastKey) {
        return;
      }
      if (qs.latestLoading) {
        return;
      }
      if (qs.latestError !== null && targetKey === this.liveLatestRefresh.lastAttemptKey) {
        return;
      }
      this.liveLatestRefresh.schedule(
        !qs.latestLoaded || vis === 'ended',
        () => {
          this.liveLatestRefresh.markExecuted(targetKey);
          untracked(() => {
            void this.deps.queryController.loadLatest();
          });
        },
        () => {
          const curTarget = this.queryTarget();
          if (
            curTarget.kind !== 'live' ||
            !this.hasServerRingLog() ||
            this.deps.viewKind() !== 'latest' ||
            (this.deps.pausedFollow() && this.queryState().latestLoaded)
          ) {
            return;
          }
          const curVis = this.deps.visibility();
          const curTotal = this.queryState().effectiveTotalFrames;
          if (curTotal <= 0) return;
          const curKey = `${curTarget.runId}:${curVis}:${curTotal}`;
          if (this.queryState().latestLoaded && curKey === this.liveLatestRefresh.lastKey) return;
          this.liveLatestRefresh.markExecuted(curKey);
          void this.deps.queryController.loadLatest();
        },
      );
    });
  }

  resumeFollow(): void {
    this.runtime?.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.deps.queryController.returnToLive();
    this.deps.renderWindow.set(DEFAULT_RENDER_WINDOW);
    this.deps.monitor.resumeFollow();
    if (this.useReconstructedJ1939() && !this.deps.isJ1939FilterUnsatisfiable()) {
      void this.deps.queryController.queryJ1939Latest(this.deps.j1939FilterParams(), {
        predicate: this.deps.clientJ1939Predicate(),
        silent: true,
      });
    }
  }

  returnToLiveTail(): void {
    this.runtime?.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.deps.queryController.returnToLive();
    this.deps.renderWindow.set(DEFAULT_RENDER_WINDOW);
    if (this.deps.monitor.pausedFollow()) {
      this.deps.monitor.resumeFollow();
    }
    if (this.useReconstructedJ1939() && !this.deps.isJ1939FilterUnsatisfiable()) {
      void this.deps.queryController.queryJ1939Latest(this.deps.j1939FilterParams(), {
        predicate: this.deps.clientJ1939Predicate(),
        silent: true,
      });
    }
  }

  clearBuffer(): void {
    this.runtime?.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.deps.queryController.returnToLive();
    this.deps.renderWindow.set(DEFAULT_RENDER_WINDOW);
    this.deps.monitor.clear();
  }

  loadEarlier(hiddenEarlierCount: number): void {
    if (this.useReconstructedJ1939()) {
      if (this.deps.isJ1939FilterUnsatisfiable() || this.queryState().j1939Loading) return;
      this.clearJ1939FilterTimer();
      if (this.deps.isLiveRunning() && !this.deps.pausedFollow()) {
        this.deps.monitor.pauseFollow(this.deps.simTime.simMs());
      }
      if (this.hasServerOlder()) {
        void this.deps.queryController.loadJ1939Older();
      }
      return;
    }
    if (hiddenEarlierCount > 0) {
      this.deps.renderWindow.update((n) => n + RENDER_WINDOW_STEP);
      return;
    }
    if (this.hasServerOlder() && !this.queryState().loading) {
      this.triggerServerLoadOlder();
    }
  }

  loadNewer(): void {
    if (this.useReconstructedJ1939()) {
      this.clearJ1939FilterTimer();
      if (this.deps.isJ1939FilterUnsatisfiable() || this.queryState().j1939Loading) return;
      if (this.hasServerNewer()) {
        void this.deps.queryController.loadJ1939Newer();
      }
      return;
    }
    const wasPending = this.serverSearchPending();
    const shouldRefreshBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    if (this.deps.isFilterUnsatisfiable()) return;
    if (wasPending && (this.isScrollback() || this.deps.isServerReplay())) {
      const filter = this.deps.serverFilterParams();
      const predicate = this.deps.clientFramePredicate();
      this.deps.renderWindow.set(MAX_WINDOW_ROWS);
      void this.deps.queryController.queryLatest(filter, { predicate });
      if (shouldRefreshBuckets) {
        void this.deps.queryController.loadBuckets(this.bucketFilterParams());
      }
      return;
    }
    if (this.hasServerNewer() && !this.queryState().loading) {
      void this.deps.queryController.loadNewer();
    }
  }

  jumpToBucketMs(targetMs: number): void {
    if (!this.isQueryBacked()) return;
    this.runtime?.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    if (this.deps.isLiveRunning() && !this.deps.pausedFollow()) {
      this.deps.monitor.pauseFollow(this.deps.simTime.simMs());
    }
    if (this.deps.isServerReplay()) {
      this.deps.replayCursorAtMs.set(targetMs);
    }
    this.deps.viewKind.set('trace');
    if (this.useReconstructedJ1939()) {
      if (this.deps.isJ1939FilterUnsatisfiable()) return;
      const target = untracked(() => this.queryTarget());
      void this.deps.queryController.jumpJ1939ToTime(targetMs, {
        filter: this.deps.j1939FilterParams(),
        predicate: this.deps.clientJ1939Predicate(),
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
      if (target.kind !== 'none') {
        this.syncLastJ1939QueryKey(target.runId);
      }
      return;
    }
    this.deps.renderWindow.set(MAX_WINDOW_ROWS);
    if (this.deps.isFilterUnsatisfiable()) return;
    void this.deps.queryController.jumpToTime(targetMs, {
      filter: this.deps.serverFilterParams(),
      predicate: this.deps.clientFramePredicate(),
    });
  }

  cancelScan(): void {
    this.deps.queryController.cancel();
    this.deps.queryController.cancelJ1939();
  }

  retryRawQuery(): void {
    if (
      this.useReconstructedJ1939() ||
      !this.isQueryBacked() ||
      this.deps.isFilterUnsatisfiable()
    ) {
      return;
    }
    this.clearServerFilterTimer();
    const filter = this.deps.serverFilterParams();
    const predicate = this.deps.clientFramePredicate();
    const atMs = this.deps.isServerReplay() ? this.deps.focusAtMs() : null;
    if (atMs !== null) {
      this.runtime?.requestFocusTimeScroll();
      void this.deps.queryController.jumpToTime(atMs, {
        filter,
        predicate,
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
    } else {
      void this.deps.queryController.queryLatest(filter, { predicate });
    }
  }

  retryJ1939(): void {
    if (!this.useReconstructedJ1939() || this.deps.isJ1939FilterUnsatisfiable()) return;
    this.clearJ1939FilterTimer();
    const atMs = this.deps.isServerReplay() ? this.deps.focusAtMs() : null;
    if (atMs !== null) {
      this.runtime?.requestFocusTimeScroll();
      void this.deps.queryController.jumpJ1939ToTime(atMs, {
        filter: this.deps.j1939FilterParams(),
        predicate: this.deps.clientJ1939Predicate(),
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
    } else {
      void this.deps.queryController.queryJ1939Latest(this.deps.j1939FilterParams(), {
        predicate: this.deps.clientJ1939Predicate(),
      });
    }
  }

  triggerServerLoadOlder(): void {
    const wasPending = this.serverSearchPending();
    const shouldRefreshBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    if (this.deps.isLiveRunning() && !this.deps.pausedFollow()) {
      this.deps.monitor.pauseFollow(this.deps.simTime.simMs());
    }
    this.deps.renderWindow.set(MAX_WINDOW_ROWS);
    if (this.deps.isFilterUnsatisfiable()) return;
    const filter = this.deps.serverFilterParams();
    const predicate = this.deps.clientFramePredicate();
    if (this.isScrollback() || this.deps.isServerReplay()) {
      if (wasPending) {
        void this.deps.queryController.queryLatest(filter, { predicate });
        if (shouldRefreshBuckets) {
          void this.deps.queryController.loadBuckets(filter);
        }
        return;
      }
      void this.deps.queryController.loadOlder();
      return;
    }
    const filteredLive = this.runtime?.filteredFrames() ?? [];
    if ((Object.keys(filter).length > 0 || predicate !== undefined) && filteredLive.length === 0) {
      void this.deps.queryController.queryLatest(filter, { predicate });
      return;
    }
    void this.deps.queryController.loadOlder(filteredLive, { filter, predicate });
  }

  ensureServerLatestLoaded(options: { retryOnError?: boolean } = {}): void {
    if (!this.hasServerRingLog()) return;
    if (this.deps.isServerReplay()) {
      if ((this.serverRetention()?.retained_frames ?? 0) <= 0) return;
    } else {
      if (this.queryState().effectiveTotalFrames <= 0) return;
    }
    const qs = this.queryState();
    if (qs.latestLoaded || qs.latestLoading) return;
    if (qs.latestError !== null && !options.retryOnError) return;
    if (!this.deps.isReplay()) {
      const runId = this.deps.monitor.runId();
      const vis = this.deps.visibility();
      if (runId) {
        this.liveLatestRefresh.markExecuted(`${runId}:${vis}:${qs.effectiveTotalFrames}`);
      }
    }
    void this.deps.queryController.loadLatest();
  }

  jumpServerReplayTo(atMs: number): void {
    this.clearServerFilterTimer();
    this.deps.renderWindow.set(MAX_WINDOW_ROWS);
    if (this.deps.isFilterUnsatisfiable()) return;
    void this.deps.queryController.jumpToTime(atMs, {
      filter: this.deps.serverFilterParams(),
      predicate: this.deps.clientFramePredicate(),
      contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
    });
  }

  jumpJ1939ServerReplayTo(atMs: number): void {
    this.clearJ1939FilterTimer();
    const runId = untracked(() => this.deps.serverReplayRunId());
    if (this.deps.isJ1939FilterUnsatisfiable()) {
      this.deps.queryController.cancelJ1939();
      if (runId !== null && untracked(() => this.deps.viewKind() === 'trace')) {
        this.syncLastJ1939QueryKey(runId);
      }
      return;
    }
    void this.deps.queryController.jumpJ1939ToTime(atMs, {
      filter: this.deps.j1939FilterParams(),
      predicate: this.deps.clientJ1939Predicate(),
      contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
    });
    if (runId !== null && untracked(() => this.deps.viewKind() === 'trace')) {
      this.syncLastJ1939QueryKey(runId);
    }
  }

  /**
   * Raw インスペクターから再構成済み J1939 タブへ切り替える際、サーバーリプレイ・ライブ／終了済みリングの
   * いずれでも対象フレームの仮想時刻へ直接ジャンプし、後続の J1939 自動照会による末尾上書きを防ぐ。
   */
  jumpJ1939ForSwitch(atMs: number): boolean {
    if (!Number.isFinite(atMs) || atMs < 0) return false;
    if (!this.useReconstructedJ1939() || this.deps.isJ1939FilterUnsatisfiable()) {
      return false;
    }
    const target = untracked(() => this.queryTarget());
    if (target.kind === 'none') return false;
    this.clearJ1939FilterTimer();
    if (this.deps.isLiveRunning() && !this.deps.pausedFollow()) {
      this.deps.monitor.pauseFollow(
        this.deps.externalMonitor() !== null ? null : this.deps.simTime.simMs(),
      );
    }
    if (this.deps.queryController.state().runId !== target.runId) {
      this.deps.queryController.setRun(target.runId);
    }
    const params = untracked(() => this.deps.j1939FilterParams());
    const predicate = untracked(() => this.deps.clientJ1939Predicate());
    void this.deps.queryController.jumpJ1939ToTime(atMs, {
      filter: params,
      predicate,
      contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
    });
    if (!this.deps.queryController.state().j1939Loading) {
      return false;
    }
    this.syncLastJ1939QueryKey(target.runId);
    if (target.kind === 'live') {
      this.deps.queryController.setJ1939LiveFollow({
        enabled: false,
        timelineReady: untracked(() => Boolean(this.deps.server.session()?.timelineUrl)),
        filter: params,
        predicate,
        queryKey: this.lastJ1939QueryKey ?? '',
      });
    } else {
      this.deps.queryController.setJ1939LiveFollow(null);
    }
    return true;
  }

  refreshJ1939ServerReplayLatest(runId: string | null): void {
    this.clearJ1939FilterTimer();
    if (this.deps.isJ1939FilterUnsatisfiable()) {
      this.deps.queryController.cancelJ1939();
    } else {
      void this.deps.queryController.queryJ1939Latest(this.deps.j1939FilterParams(), {
        predicate: this.deps.clientJ1939Predicate(),
      });
    }
    if (runId !== null) {
      this.syncLastJ1939QueryKey(runId);
    }
  }

  syncRawServerReplayOnParamChange(nextAt: number | null): void {
    const prevFilterKey = this.lastServerFilterKey;
    const hadPendingBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    const nextBucketFilter = untracked(() => this.bucketFilterParams());
    const nextFilterKey = JSON.stringify(nextBucketFilter);
    const bucketsDirty = nextFilterKey !== prevFilterKey || hadPendingBuckets;
    this.lastServerFilterKey = nextFilterKey;
    this.lastSearchCriteriaKey = untracked(() => this.deps.searchCriteriaKey());
    this.lastReconstructedJ1939 = false;
    this.lastDeepServerHistory = true;
    if (this.deps.isFilterUnsatisfiable()) {
      this.deps.queryController.cancel();
      this.pendingBucketsRefresh = bucketsDirty;
    } else {
      if (nextAt !== null) {
        this.jumpServerReplayTo(nextAt);
      } else {
        this.deps.renderWindow.set(MAX_WINDOW_ROWS);
        void this.deps.queryController.queryLatest(this.deps.serverFilterParams(), {
          predicate: this.deps.clientFramePredicate(),
        });
      }
      if (bucketsDirty) {
        void this.deps.queryController.loadBuckets(nextBucketFilter);
      }
    }
  }

  startServerReplaySummaryProbe(runId: string): Promise<CanRunSummaryResponse | null> {
    this.deps.queryController.setRun(null);
    this.deps.queryController.setRun(runId);
    return this.deps.queryController.refreshSummary();
  }

  clearRun(): void {
    this.deps.queryController.setRun(null);
  }

  onServerReplayReady(retainedFrames: number): void {
    const bucketFilter = untracked(() => this.bucketFilterParams());
    const filter = untracked(() => this.deps.serverFilterParams());
    const predicate = untracked(() => this.deps.clientFramePredicate());
    const unsatisfiable = untracked(() => this.deps.isFilterUnsatisfiable());
    this.lastServerFilterKey = JSON.stringify(bucketFilter);
    this.lastSearchCriteriaKey = untracked(() => this.deps.searchCriteriaKey());
    this.lastReconstructedJ1939 = untracked(() => this.traceStreamMode() === 'j1939-reconstructed');
    this.lastDeepServerHistory = true;
    if (retainedFrames > 0) {
      this.deps.renderWindow.set(MAX_WINDOW_ROWS);
      void this.deps.queryController.loadBuckets(bucketFilter);
      if (untracked(() => this.deps.viewKind()) === 'latest') {
        const latestPromise = this.deps.queryController.loadLatest();
        if (untracked(() => this.traceStreamMode() === 'j1939-reconstructed')) {
          return;
        }
        if (unsatisfiable) return;
        const runId = this.deps.queryController.state().runId;
        // Stay within MAX_CONCURRENT_CAN_QUERIES = 2: preload trace after `latest` settles.
        void latestPromise.finally(() => {
          if (this.deps.queryController.state().runId !== runId) return;
          if (untracked(() => this.traceStreamMode() === 'j1939-reconstructed')) return;
          if (untracked(() => this.deps.isFilterUnsatisfiable())) return;
          const atMs = untracked(() => this.deps.focusAtMs());
          if (atMs !== null) {
            this.runtime?.requestFocusTimeScroll();
            void this.deps.queryController.jumpToTime(atMs, {
              filter,
              predicate,
              contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
            });
          } else {
            void this.deps.queryController.queryLatest(filter, { predicate });
          }
        });
        return;
      }
      if (untracked(() => this.traceStreamMode() === 'j1939-reconstructed')) {
        // 専用 J1939 effect が serverReplayRunId 更新を受けて `/can/j1939/messages` を自動取得する
        return;
      }
      if (unsatisfiable) return;
      const atMs = untracked(() => this.deps.focusAtMs());
      if (atMs !== null) {
        this.runtime?.requestFocusTimeScroll();
        void this.deps.queryController.jumpToTime(atMs, {
          filter,
          predicate,
          contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
        });
      } else {
        void this.deps.queryController.queryLatest(filter, { predicate });
      }
    }
  }

  recordSelectedJ1939Detail(msg: CanJ1939MessageItem): void {
    this.lastJ1939DetailSyncSig = j1939DetailSyncSig(msg);
  }

  loadJ1939Detail(seq: number): void {
    void this.deps.queryController.loadJ1939Detail(seq);
  }

  clearJ1939Detail(): void {
    this.deps.queryController.clearJ1939Detail();
  }

  /**
   * J1939→Raw 構成フレームジャンプのフィルター・バケット同期を前後 2 段階で調停する。
   * フィルタークリア前に呼び、クリア後に返却関数 `commitBuckets` を呼ぶ。
   */
  beginRawConstituentJump(): () => void {
    const prevFilterKey = this.lastServerFilterKey;
    const hadPendingBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    return () => {
      const nextBucketFilter = untracked(() => this.bucketFilterParams());
      const nextFilterKey = JSON.stringify(nextBucketFilter);
      this.lastSearchCriteriaKey = untracked(() => this.deps.searchCriteriaKey());
      this.lastServerFilterKey = nextFilterKey;
      this.lastReconstructedJ1939 = false;
      if (
        (nextFilterKey !== prevFilterKey || hadPendingBuckets) &&
        untracked(() => this.isQueryBacked() && this.deps.queryController.state().runId !== null)
      ) {
        void this.deps.queryController.loadBuckets(nextBucketFilter);
      }
    };
  }

  resetJ1939DetailSyncAndClear(): void {
    this.lastJ1939DetailSyncSig = null;
    this.deps.queryController.clearJ1939Detail();
  }

  jumpToRawSeq(seq: number): void {
    this.deps.renderWindow.set(MAX_WINDOW_ROWS);
    void this.deps.queryController.jumpToSeq(seq, {
      filter: {},
      contextBefore: 25,
    });
  }

  clearServerFilterTimer(): void {
    if (this.serverFilterTimer !== null) {
      clearTimeout(this.serverFilterTimer);
      this.serverFilterTimer = null;
    }
    this.pendingBucketsRefresh = false;
    if (untracked(() => this.serverSearchPending())) {
      this.serverSearchPending.set(false);
    }
  }

  resetQueryTimersAndKeys(): void {
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.liveSummaryRefresh.reset();
    this.liveLatestRefresh.reset();
    this.lastFetchedOverviewKey = null;
    this.liveSummaryInFlight = false;
    this.lastJ1939QueryKey = null;
    this.lastServerFilterKey = JSON.stringify(untracked(() => this.bucketFilterParams()));
    this.lastSearchCriteriaKey = untracked(() => this.deps.searchCriteriaKey());
    this.lastReconstructedJ1939 = untracked(() => this.traceStreamMode() === 'j1939-reconstructed');
    this.lastDeepServerHistory = false;
    this.runtime?.clearScrollIntent();
  }

  stopSubscription(): void {
    this.stopQuerySub();
  }

  dispose(): void {
    this.clearLiveThrottleTimer();
    this.pendingLiveSlice = null;
    this.liveSummaryRefresh.clearTimer();
    this.liveLatestRefresh.clearTimer();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
  }

  private clearLiveThrottleTimer(): void {
    if (this.liveThrottleTimer !== null) {
      clearTimeout(this.liveThrottleTimer);
      this.liveThrottleTimer = null;
    }
  }

  private clearJ1939FilterTimer(): void {
    if (this.j1939FilterTimer !== null) {
      clearTimeout(this.j1939FilterTimer);
      this.j1939FilterTimer = null;
    }
    if (untracked(() => this.j1939SearchPending())) {
      this.j1939SearchPending.set(false);
    }
  }

  private triggerLiveSummaryRefresh(key: string | null): Promise<unknown> {
    this.liveSummaryRefresh.markExecuted(key);
    this.liveSummaryInFlight = true;
    return this.deps.queryController.refreshSummary().finally(() => {
      this.liveSummaryInFlight = false;
      this.liveSummaryTick.update((n) => n + 1);
    });
  }

  private syncLastJ1939QueryKey(runId: string): void {
    this.lastJ1939QueryKey = formatJ1939QueryKey(
      runId,
      untracked(() => this.deps.j1939FilterParams()),
      untracked(() => this.deps.dataFilter().trim()),
      untracked(() => this.deps.isJ1939FilterUnsatisfiable()),
      'ok',
    );
  }
}
