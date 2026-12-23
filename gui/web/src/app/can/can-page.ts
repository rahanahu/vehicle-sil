import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type {
  CanFrame,
  CanJ1939MessageItem,
  CanLatestEntry,
  CanVisibilityState,
} from '@vehicle-sil/gui-client';
import {
  createCanQueryController,
  decodeCanBatch,
  isCanLatestStale,
  queryItemToCanFrame,
  type CanCodecRegisterRequest,
  type CanCodecUnregisterRequest,
  type CanExportCreateRequest,
  type CanFilterParams,
  type CanFramePredicate,
  type CanJ1939ConstituentFrame,
  type CanJ1939MessageFilterParams,
  type CanJ1939MessagePredicate,
} from '@vehicle-sil/gui-client/can';
import { isRunActive } from '@vehicle-sil/gui-client/low';
import { AuthToken } from '../core/auth/auth-token';
import { LanguageChoice } from '../core/i18n/language-choice';
import { CanMonitor } from '../core/session/can-monitor';
import { GUI_CLIENT, GUI_FRONT, readableSignal } from '../core/session/gui-client';
import { ServerConnection } from '../core/session/server-connection';
import { SimulationTime } from '../core/session/simulation-time';
import {
  TimelineCompareStore,
  isLocalTimelineSlot,
  normalizeTimelineSourceToken,
} from '../core/timeline-compare-store';
import { CanCodecPanel } from './can-codec-panel';
import { CanCompareBar } from './can-compare-bar';
import { CanDecodeCell } from './can-decode-cell';
import { CanDensityBar } from './can-density-bar';
import { CanExportPanel } from './can-export-panel';
import { CanExternalPanel } from './can-external-panel';
import { CanFaultBanner } from './can-fault-banner';
import { CanFilterBar } from './can-filter-bar';
import {
  CAN_TRACE_ROW_PX,
  formatAsciiPreview,
  formatCanDestText,
  formatDeltaMs,
  formatIntervalMs,
  formatJ1939DataPreview,
  formatJ1939DestText,
  formatJ1939FullDataSpaced,
  formatJ1939LengthText,
  formatTimeMs,
  j1939StatusLabel,
  j1939StatusSeverity,
  j1939TransportLabel,
  splitSpacedBytes,
} from './can-format';
import { CanInspector, SelectedLatestMeta } from './can-inspector';
import { CanLatestRow, CanLatestStatus, CanLatestTable } from './can-latest-table';
import { CanPageCodecExportController } from './can-page-codec-export';
import {
  CanSelection,
  CanTraceStreamMode,
  CanViewKind,
  DEFAULT_RENDER_WINDOW,
  DropBreakdownItem,
  LIVE_UPDATE_THROTTLE_MS,
  LatestScopeKind,
  RENDER_WINDOW_STEP,
  computeExternalMonitorVisibilityLabel,
  computeLiveDropBreakdown,
  computeLiveVisibilityLabel,
  computeReplayDropBreakdown,
  computeReplayVisibilityLabel,
  computeServerReplayDropBreakdown,
} from './can-page-helpers';
import { CanPageQuerySyncController } from './can-page-query-sync';
import { CanPageReplaySyncController } from './can-page-replay-sync';
import {
  CanCompareRole,
  CanReplayFault,
  CanReplayLoader,
  FOCUS_NEAREST_MAX_DISTANCE_MS,
  activeFaultsAt,
  buildStandaloneTimelineUrl,
  findNearestFrameMatch,
  hasTapAsymmetryFault,
  normalizeTimelineApiPath,
} from './can-replay';
import { CanRowDecodeController } from './can-row-decode';
import {
  CanFormatFilter,
  CanJ1939QueryPlan,
  CanJ1939SwitchPreference,
  CanSearchCriteria,
  CanServerQueryPlan,
  CanTraceMode,
  J1939DestFilterMode,
  buildCanFrameMatcher,
  buildCanJ1939QueryPlan,
  buildCanServerQueryPlan,
  buildSearchCriteriaKey,
  findJ1939MessageIndexForSwitch,
  findNearestJ1939MessageMatch,
  hasActiveCanFilters,
  matchesJ1939MessageDataOrText,
  matchesJ1939Pgn,
  matchesRawCanId,
  resolveJ1939MessageForSwitch,
} from './can-search';
import { CanTraceScrollController } from './can-trace-scroll';

export type {
  CanFormatFilter,
  CanJ1939QueryPlan,
  CanLatestRow,
  CanLatestStatus,
  CanSearchCriteria,
  CanSelection,
  CanServerQueryPlan,
  CanTraceMode,
  CanTraceStreamMode,
  CanViewKind,
  DropBreakdownItem,
  J1939DestFilterMode,
  SelectedLatestMeta,
};
export {
  CAN_TRACE_ROW_PX,
  DEFAULT_RENDER_WINDOW,
  LIVE_UPDATE_THROTTLE_MS,
  RENDER_WINDOW_STEP,
  buildCanJ1939QueryPlan,
  buildCanServerQueryPlan,
  formatAsciiPreview,
  formatDeltaMs,
  formatIntervalMs,
  formatTimeMs,
  matchesJ1939MessageDataOrText,
  matchesJ1939Pgn,
  matchesRawCanId,
};

/**
 * ライブ CAN トレースおよびポストラン・リプレイ画面（`/can`）。
 *
 * - ライブ表示では `CanMonitor.watch()` で `watch_can` を購読し、画面を離れると `unwatch_can` を送る。
 * - `?timeline=api/timeline/<id>` またはローカル `.timeline.json` でポストラン CAN リプレイを開き、
 *   仮想時刻フォーカス（`?at=<ms>`）と Timeline 画面との双方向ジャンプを提供する。
 * - 時系列 Trace と ID 別最新値（固定行・変化バイト強調・停滞検知）、Raw CAN と明示的な J1939 モードを切り替えられる。
 * - 未接続・記録オフ・待機中・未記録・0 件記録・欠落・エラーを、それぞれ別の状態として明示する。
 */
@Component({
  selector: 'app-can-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CanCodecPanel,
    CanCompareBar,
    CanDecodeCell,
    CanDensityBar,
    CanExportPanel,
    CanExternalPanel,
    CanFaultBanner,
    CanFilterBar,
    CanInspector,
    CanLatestTable,
    MatButtonModule,
    MatCardModule,
    RouterLink,
    ScrollingModule,
  ],
  templateUrl: './can-page.html',
  styleUrl: './can-page.css',
})
export class CanPage {
  protected readonly auth = inject(AuthToken);
  protected readonly monitor = inject(CanMonitor);
  protected readonly server = inject(ServerConnection);
  protected readonly simTime = inject(SimulationTime);
  private readonly front = inject(GUI_FRONT);
  private readonly guiClient = inject(GUI_CLIENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly language = inject(LanguageChoice);
  private readonly replayLoader = inject(CanReplayLoader);
  private readonly compareStore = inject(TimelineCompareStore);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly router = inject(Router, { optional: true });
  private readonly variablesState = readableSignal(this.guiClient.variables.state);
  private readonly sessionTimelineUrl = computed<string | null>(
    () => this.server.session()?.timelineUrl ?? null,
  );

  protected readonly rowDecode = new CanRowDecodeController({
    decodeCanBatch: (request, options) => decodeCanBatch(this.front, request, options),
  });
  protected readonly latestDecodeLookup = (frame: CanFrame) =>
    this.rowDecode.summaryForFrame(frame, this.mode());
  private readonly queryController = createCanQueryController(this.front, {
    decodeCache: this.rowDecode.cache,
  });

  private readonly traceViewport = viewChild<CdkVirtualScrollViewport>('traceViewport');
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');

  protected readonly traceRowPx = CAN_TRACE_ROW_PX;
  protected readonly traceMinBufferPx = CAN_TRACE_ROW_PX * 5;
  protected readonly traceMaxBufferPx = CAN_TRACE_ROW_PX * 10;
  protected readonly trackFrameBySeq = (_index: number, frame: CanFrame) => frame.seq;
  protected readonly trackJ1939MessageBySeq = (_index: number, msg: CanJ1939MessageItem) => msg.seq;

  /** 表示ビュー: 時系列 Trace（既定）または ID 別最新値。 */
  protected readonly viewKind = signal<CanViewKind>('trace');

  /** 表示モード: Raw CAN（既定）または J1939。 */
  protected readonly mode = signal<CanTraceMode>('raw');

  /** 共通フィルター。 */
  protected readonly busFilter = signal('');
  protected readonly dataFilter = signal('');

  /** Raw CAN モードのフィルター。 */
  protected readonly formatFilter = signal<CanFormatFilter>('all');
  protected readonly canIdFilter = signal('');

  /** J1939 モードのフィルター。 */
  protected readonly j1939SrcFilter = signal('');
  protected readonly j1939DestMode = signal<J1939DestFilterMode>('all');
  protected readonly j1939DestAddr = signal('');
  protected readonly j1939PgnFilter = signal('');

  /** 外部 SIL Kit レジストリ接続パネルの開閉状態。 */
  protected readonly externalPanelOpen = signal(false);

  protected readonly snapshot = this.monitor.snapshot;
  protected readonly summary = this.monitor.summary;
  protected readonly externalMonitor = this.monitor.monitor;
  protected readonly visibility = this.monitor.visibility;
  protected readonly newWhilePaused = this.monitor.newWhilePaused;

  /** 現在の UI 検索条件のスナップショット。 */
  private readonly searchCriteria = computed<CanSearchCriteria>(() => ({
    mode: this.mode(),
    bus: this.busFilter(),
    format: this.formatFilter(),
    canId: this.canIdFilter(),
    j1939Src: this.j1939SrcFilter(),
    j1939DestMode: this.j1939DestMode(),
    j1939DestAddr: this.j1939DestAddr(),
    j1939Pgn: this.j1939PgnFilter(),
    data: this.dataFilter(),
  }));

  /** 検索条件の変更を検知するための正規化キー（クライアント限定フィルターの変更も含む）。 */
  private readonly searchCriteriaKey = computed(() =>
    buildSearchCriteriaKey(this.searchCriteria()),
  );

  /** いずれかのフィルターが入力・選択されているか。 */
  protected readonly hasActiveFilters = computed(() => hasActiveCanFilters(this.searchCriteria()));

  /** 現在のモードとフィルター条件に一致するかを判定する共通関数。 */
  private readonly frameMatcher = computed<CanFramePredicate>(() =>
    buildCanFrameMatcher(this.searchCriteria()),
  );

  /** 現在の UI フィルターから導出するサーバー REST クエリ計画（非排他条件のみ抽出）。 */
  private readonly serverQueryPlan = computed<CanServerQueryPlan>(() =>
    buildCanServerQueryPlan(this.searchCriteria()),
  );

  /** 現在の UI フィルターからサーバー REST クエリへ安全に渡せる非排他フィルター条件。 */
  protected readonly serverFilterParams = computed<CanFilterParams>(
    () => this.serverQueryPlan().params,
  );

  /** サーバー条件に加えてクライアント側 `predicate` による絞り込み・ページ継続走査が必要か。 */
  protected readonly hasClientOnlyFilter = computed(
    () => this.serverQueryPlan().hasClientOnlyFilter,
  );

  /** 構文不正や範囲外の完全一致などにより、どのフレームにも一致し得ない検索条件か。 */
  protected readonly isFilterUnsatisfiable = computed(() => this.serverQueryPlan().unsatisfiable);

  /** `CanQueryController` へ渡すクライアント側絞り込み述語（サーバー完全一致で完結する場合は undefined）。 */
  private readonly clientFramePredicate = computed<CanFramePredicate | undefined>(() =>
    this.hasClientOnlyFilter() ? this.frameMatcher() : undefined,
  );

  /** 再構成済み J1939 トレース用 REST クエリ計画。 */
  private readonly j1939QueryPlan = computed<CanJ1939QueryPlan>(() =>
    buildCanJ1939QueryPlan(this.searchCriteria()),
  );

  /** 再構成済み J1939 トレースのサーバー絞り込み条件。 */
  protected readonly j1939FilterParams = computed<CanJ1939MessageFilterParams>(
    () => this.j1939QueryPlan().params,
  );

  /** 再構成済み J1939 トレースの入力条件が不成立か。 */
  protected readonly isJ1939FilterUnsatisfiable = computed(
    () => this.j1939QueryPlan().unsatisfiable,
  );

  /** 再構成済み J1939 トレースのクライアント側フリーテキスト述語。 */
  private readonly clientJ1939Predicate = computed<CanJ1939MessagePredicate | undefined>(() => {
    const query = this.dataFilter().trim();
    if (!query || this.isJ1939FilterUnsatisfiable()) return undefined;
    return (msg) => matchesJ1939MessageDataOrText(msg, query);
  });

  /** J1939 モードで TP.CM / TP.DT を保護するため引き継がないフィルターが有効か。 */
  protected readonly hasActiveJ1939Filters = computed(
    () =>
      this.j1939PgnFilter().trim().length > 0 ||
      this.j1939SrcFilter().trim().length > 0 ||
      this.j1939DestMode() !== 'all' ||
      this.dataFilter().trim().length > 0,
  );

  /** Raw CAN モードでエクスポートに引き継がないフィルターが有効か。 */
  protected readonly hasActiveRawNonBusFilters = computed(
    () =>
      this.formatFilter() !== 'all' ||
      this.canIdFilter().trim().length > 0 ||
      this.dataFilter().trim().length > 0,
  );

  // --- 局所コントローラ 1: リプレイ状態・URL 復元・比較切替・フォーカス調停 ---
  private readonly replaySync = new CanPageReplaySyncController({
    destroyRef: this.destroyRef,
    replayLoader: this.replayLoader,
    compareStore: this.compareStore,
    sessionTimelineUrl: this.sessionTimelineUrl,
    route: this.route,
    router: this.router,
    viewKind: this.viewKind,
    mode: this.mode,
  });

  protected readonly replaySourceKind = this.replaySync.replaySourceKind;
  protected readonly isReplay = this.replaySync.isReplay;
  protected readonly replayModel = this.replaySync.replayModel;
  protected readonly replayLoading = this.replaySync.replayLoading;
  protected readonly replayError = this.replaySync.replayError;
  protected readonly isServerReplay = this.replaySync.isServerReplay;
  protected readonly focusAtMs = this.replaySync.focusAtMs;
  protected readonly replayCursorAtMs = this.replaySync.replayCursorAtMs;
  protected readonly isCompareReplay = this.replaySync.isCompareReplay;
  protected readonly activeCompareRole = this.replaySync.activeCompareRole;
  protected readonly comparePeerToken = this.replaySync.comparePeerToken;
  protected readonly compareAfterLabel = this.replaySync.compareAfterLabel;
  protected readonly compareBeforeLabel = this.replaySync.compareBeforeLabel;
  protected readonly compareReloadNotice = this.replaySync.compareReloadNotice;
  protected readonly canReturnToTimeline = this.replaySync.canReturnToTimeline;

  /** ライブ実行またはリプレイ切替を識別するキー。 */
  private readonly activeSourceKey = computed(() =>
    this.isReplay()
      ? `replay:${this.replaySync.replayVersion()}`
      : `live:${this.monitor.runId() ?? ''}`,
  );

  /** DOM に描画する最新フレーム件数の上限（実行やリプレイが変わったら既定値に戻す）。 */
  protected readonly renderWindow = linkedSignal<string, number>({
    source: this.activeSourceKey,
    computation: () => DEFAULT_RENDER_WINDOW,
  });

  /**
   * 選択中の行スナップショット（単一の判別共用体 SSOT）。
   * リングバッファから古いフレームが押し出されてもインスペクターの表示は消えず、
   * 実行やリプレイが切り替わったときだけ解除する。
   */
  protected readonly selection = linkedSignal<string, CanSelection>({
    source: this.activeSourceKey,
    computation: () => null,
  });

  /**
   * Raw CAN インスペクターの「J1939 タブへ切替」で開始した再構成 J1939 ジャンプの保留ターゲット。
   * サーバーリプレイ・ライブ／終了済みリング双方で非同期クエリ完了後に同一バス・同一フレームの
   * J1939 メッセージへ自動選択・スクロールする。実行やリプレイが切り替わると自動リセットする。
   */
  private readonly pendingJ1939Switch = linkedSignal<
    string,
    {
      readonly frame: CanFrame;
      readonly atMs: number;
      readonly preference: CanJ1939SwitchPreference;
    } | null
  >({
    source: this.activeSourceKey,
    computation: () => null,
  });

  /** 並行 TP 等で複数候補が重なった際の構成フレーム詳細照合の世代管理・中断制御。 */
  private j1939SwitchResolveGen = 0;
  private j1939SwitchResolveAbort: AbortController | null = null;

  /** 選択中の Raw / 最新値フレームの射影（`CanInspector`・表の選択表示用）。 */
  protected readonly selectedFrame = computed<CanFrame | null>(() => {
    const sel = this.selection();
    if (sel === null) return null;
    return sel.kind === 'trace-frame' || sel.kind === 'latest-row' ? sel.frame : null;
  });

  /** ID 別最新値ビューから選択したときの付随メタデータの射影。 */
  protected readonly selectedLatestMeta = computed<SelectedLatestMeta | null>(() => {
    const sel = this.selection();
    return sel?.kind === 'latest-row' ? sel.meta : null;
  });

  /** 再構成済み J1939 トレースで選択中のメッセージの射影。 */
  protected readonly selectedJ1939Message = computed<CanJ1939MessageItem | null>(() => {
    const sel = this.selection();
    return sel?.kind === 'j1939-message' ? sel.message : null;
  });

  /** ライブ実行または外部 CAN モニターが進行中であるか（停止済み・終了後は追従一時停止を発火させない）。 */
  protected readonly isLiveRunning = computed(() => {
    if (this.isReplay()) return false;
    const ext = this.externalMonitor();
    if (ext !== null) {
      return ext.state === 'connecting' || ext.state === 'recording';
    }
    return (
      isRunActive(this.server.session()) &&
      this.visibility() !== 'ended' &&
      this.visibility() !== 'unattached'
    );
  });

  protected readonly pausedFollow = computed(
    () => this.isLiveRunning() && this.monitor.pausedFollow(),
  );

  // --- 局所コントローラ 2: サーバークエリ・J1939 再構成・最新値/保持統計・10 Hz スロットル ---
  private readonly querySync = new CanPageQuerySyncController({
    queryController: this.queryController,
    monitor: this.monitor,
    server: this.server,
    simTime: this.simTime,
    variablesState: this.variablesState,
    viewKind: this.viewKind,
    mode: this.mode,
    busFilter: this.busFilter,
    dataFilter: this.dataFilter,
    renderWindow: this.renderWindow,
    isReplay: this.isReplay,
    isServerReplay: this.isServerReplay,
    serverReplayRunId: this.replaySync.serverReplayRunId,
    replayModel: this.replayModel,
    replayLoading: this.replayLoading,
    replayError: this.replayError,
    focusAtMs: this.focusAtMs,
    replayCursorAtMs: this.replayCursorAtMs,
    externalMonitor: this.externalMonitor,
    visibility: this.visibility,
    isLiveRunning: this.isLiveRunning,
    pausedFollow: this.pausedFollow,
    searchCriteriaKey: this.searchCriteriaKey,
    serverFilterParams: this.serverFilterParams,
    isFilterUnsatisfiable: this.isFilterUnsatisfiable,
    hasActiveFilters: this.hasActiveFilters,
    clientFramePredicate: this.clientFramePredicate,
    j1939FilterParams: this.j1939FilterParams,
    isJ1939FilterUnsatisfiable: this.isJ1939FilterUnsatisfiable,
    clientJ1939Predicate: this.clientJ1939Predicate,
    selectedJ1939Message: this.selectedJ1939Message,
  });

  protected readonly queryState = this.querySync.queryState;
  protected readonly serverSearchPending = this.querySync.serverSearchPending;
  protected readonly j1939SearchPending = this.querySync.j1939SearchPending;
  protected readonly hasServerRingLog = this.querySync.hasServerRingLog;
  protected readonly isQueryBacked = this.querySync.isQueryBacked;
  protected readonly isScrollback = this.querySync.isScrollback;
  protected readonly isJ1939Scrollback = this.querySync.isJ1939Scrollback;
  protected readonly serverRetention = this.querySync.serverRetention;
  protected readonly retentionOldestMs = this.querySync.retentionOldestMs;
  protected readonly traceStreamMode = this.querySync.traceStreamMode;
  protected readonly useReconstructedJ1939 = this.querySync.useReconstructedJ1939;
  protected readonly j1939DegradedReason = this.querySync.j1939DegradedReason;
  protected readonly renderedJ1939Messages = this.querySync.renderedJ1939Messages;
  protected readonly isTraceQueryLoading = this.querySync.isTraceQueryLoading;
  protected readonly hasUnscannedTraceRange = this.querySync.hasUnscannedTraceRange;
  protected readonly activeScanProgress = this.querySync.activeScanProgress;
  protected readonly activeRequestedEvicted = this.querySync.activeRequestedEvicted;
  protected readonly j1939Error = this.querySync.j1939Error;
  protected readonly rawQueryError = this.querySync.rawQueryError;
  protected readonly hasServerOlder = this.querySync.hasServerOlder;
  protected readonly hasServerNewer = this.querySync.hasServerNewer;
  protected readonly hasDeepServerHistory = this.querySync.hasDeepServerHistory;
  protected readonly selectedJ1939Detail = this.querySync.selectedJ1939Detail;
  protected readonly selectedJ1939DetailLoading = this.querySync.selectedJ1939DetailLoading;
  protected readonly selectedJ1939DetailError = this.querySync.selectedJ1939DetailError;
  protected readonly activeJ1939Message = this.querySync.activeJ1939Message;

  protected readonly isExternalActive = computed(() => {
    const state = this.externalMonitor()?.state;
    return state === 'connecting' || state === 'recording';
  });

  /** 表示中のフレーム列（サーバーリプレイ / ローカルリプレイ / サーバー履歴 / ライブ 10 Hz スナップショット）。 */
  protected readonly displayFrames = computed<readonly CanFrame[]>(() => {
    if (this.isServerReplay()) return this.queryState().frames;
    if (this.isReplay()) return this.replayModel()?.frames ?? [];
    if (this.externalMonitor() === null && this.queryState().mode === 'scrollback') {
      return this.queryState().frames;
    }
    return this.querySync.throttledLive().frames;
  });

  protected readonly hasUntimedFrames = computed(() =>
    this.displayFrames().some((frame) => frame.atMs === null),
  );

  /** 現在のモードとフィルターに一致するフレーム列（古い順）。Raw 無絞り込み時はコピーせず O(1) で返す。 */
  protected readonly filteredFrames = computed<readonly CanFrame[]>(() => {
    const frames = this.displayFrames();
    if (this.mode() === 'raw' && !this.hasActiveFilters()) {
      return frames;
    }
    const match = this.frameMatcher();
    return frames.filter(match);
  });

  /** DOM に描画する境界付きスライス（最新の `renderWindow()` 件）。 */
  protected readonly renderedFrames = computed<readonly CanFrame[]>(() => {
    const all = this.filteredFrames();
    const limit = this.renderWindow();
    return all.length > limit ? all.slice(all.length - limit) : all;
  });

  /** 描画ウィンドウで隠れている古い一致フレーム件数。 */
  protected readonly hiddenEarlierCount = computed(() =>
    Math.max(0, this.filteredFrames().length - this.renderedFrames().length),
  );

  /** フォーカス時刻（`?at=<ms>`）に最も近い一致フレーム集合（遠距離フレームへの誤ジャンプを抑止）。 */
  protected readonly focusMatch = computed(() =>
    this.isReplay()
      ? findNearestFrameMatch(this.filteredFrames(), this.focusAtMs(), {
          ...(this.isServerReplay()
            ? { hasOlder: this.hasServerOlder(), hasNewer: this.hasServerNewer() }
            : {}),
          maxDistanceMs: FOCUS_NEAREST_MAX_DISTANCE_MS,
        })
      : null,
  );

  /** 再構成済み J1939 トレースでフォーカス時刻（`?at=<ms>`）に最も近いメッセージ集合（遠距離メッセージへの誤ジャンプを抑止）。 */
  protected readonly focusJ1939Match = computed(() =>
    this.isReplay() && this.useReconstructedJ1939()
      ? findNearestJ1939MessageMatch(this.renderedJ1939Messages(), this.focusAtMs(), {
          ...(this.isServerReplay()
            ? { hasOlder: this.hasServerOlder(), hasNewer: this.hasServerNewer() }
            : {}),
          maxDistanceMs: FOCUS_NEAREST_MAX_DISTANCE_MS,
        })
      : null,
  );

  /** ローカルリプレイの `.canlog` サイドカーに対し、インライン収録分が未読込・部分収録・欠落しているか。 */
  private readonly hasIncompleteLocalCanLog = computed<boolean>(() => {
    if (!this.isReplay() || this.isServerReplay()) return false;
    const model = this.replayModel();
    if (!model || model.canLog === null) return false;
    return (
      model.frames.length < model.canLog.retainedFrames ||
      model.frames.length < model.canLog.totalFrames ||
      model.canLog.droppedFrames > 0
    );
  });

  /** リプレイのフォーカス時刻付近に一致するフレーム／J1939 メッセージが存在しないか（未読込ページ外・部分収録は除外）。 */
  protected readonly focusNoMatch = computed<boolean>(() => {
    if (!this.isReplay() || this.viewKind() !== 'trace') return false;
    const targetMs = this.focusAtMs();
    if (targetMs === null) return false;
    if (
      this.replayLoading() ||
      this.replayError() !== null ||
      this.replayModel() === null ||
      this.isTraceQueryLoading() ||
      this.replayRecordingState() === 'not-recorded' ||
      this.replayRecordingState() === 'empty' ||
      this.hasIncompleteLocalCanLog()
    ) {
      return false;
    }
    const hasOlder = this.isServerReplay() && this.hasServerOlder();
    const hasNewer = this.isServerReplay() && this.hasServerNewer();
    if (this.useReconstructedJ1939()) {
      if (this.j1939Error() !== null || this.focusJ1939Match() !== null) return false;
      const msgs = this.renderedJ1939Messages();
      if (msgs.length === 0) return false;
      if (hasOlder && Number.isFinite(msgs[0].at_ms) && targetMs < msgs[0].at_ms - 1e-9) {
        return false;
      }
      const last = msgs[msgs.length - 1];
      if (hasNewer && Number.isFinite(last.at_ms) && targetMs > last.at_ms + 1e-9) {
        return false;
      }
      return true;
    }
    if (this.rawQueryError() !== null || this.focusMatch() !== null) return false;
    const frames = this.filteredFrames();
    if (frames.length === 0) return false;
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    for (const f of frames) {
      if (f.atMs !== null && Number.isFinite(f.atMs)) {
        firstAt = f.atMs;
        break;
      }
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      const at = frames[i].atMs;
      if (at !== null && Number.isFinite(at)) {
        lastAt = at;
        break;
      }
    }
    if (hasOlder && firstAt !== null && targetMs < firstAt - 1e-9) return false;
    if (hasNewer && lastAt !== null && targetMs > lastAt + 1e-9) return false;
    return true;
  });

  /** リプレイタイムラインに含まれる通信障害一覧。 */
  protected readonly replayFaults = computed<readonly CanReplayFault[]>(() =>
    this.isReplay() ? (this.replayModel()?.faults ?? []) : [],
  );

  /** 現在のリプレイカーソル時刻で有効な通信障害一覧（半開区間 `[effectiveStartMs, effectiveEndMs)`）。 */
  protected readonly activeFaults = computed<readonly CanReplayFault[]>(() =>
    this.isReplay() ? activeFaultsAt(this.replayFaults(), this.replayCursorAtMs()) : [],
  );

  /** 有効な障害にタップ位置非対称性（RX 遮断・両方向遮断・ECU ゲート）が含まれるか。 */
  protected readonly tapAsymmetryActive = computed(() => hasTapAsymmetryFault(this.activeFaults()));

  /** 全表示フレームを `(network, id, extended)` 単位で集計した固定行一覧（C++ リング／`.canlog` 裏付け時は `/can/latest` が正）。 */
  protected readonly allLatestEntries = computed<readonly CanLatestEntry[]>(() => {
    if (this.hasServerRingLog()) return this.queryState().latestEntries;
    return this.isReplay()
      ? (this.replayModel()?.latest ?? [])
      : this.querySync.throttledLive().latest;
  });

  /** サーバーの ID 別最新値（`/can/latest`）を初回読み込み中か（ライブ更新時は既存行を保持したまま無点滅で差し替える）。 */
  protected readonly isLatestLoading = computed(
    () =>
      this.hasServerRingLog() && !this.queryState().latestLoaded && this.queryState().latestLoading,
  );

  /** サーバーの ID 別最新値（`/can/latest`）取得エラー。 */
  protected readonly latestError = computed<string | null>(() =>
    this.hasServerRingLog() && !this.queryState().latestLoaded
      ? this.queryState().latestError
      : null,
  );

  /** ユニーク CAN ID 上限（`max_keys`）超過により集計対象外となった未登録 ID のフレーム総数。 */
  protected readonly effectiveLatestOverflow = computed(() => {
    if (this.hasServerRingLog()) return this.queryState().latestOverflow;
    return this.isReplay() ? 0 : this.snapshot().latestOverflow;
  });

  /** 4,000 件のライブ表示ウィンドウから外れた古いフレーム数（C++ リング自体の押し出しとは区別する）。 */
  protected readonly liveWindowOmitted = computed(() => {
    if (this.isReplay()) return 0;
    const snap = this.snapshot();
    return Math.max(snap.clientEvicted, this.hasServerRingLog() ? snap.serverTailEvicted : 0);
  });

  /** ID 別最新値ビューの集計対象スコープ区分。 */
  protected readonly latestScopeKind = computed<LatestScopeKind | null>(() => {
    if (this.hasServerRingLog()) {
      return (this.serverRetention()?.dropped_frames ?? 0) > 0 ? 'ring-evicted' : 'ring-full';
    }
    if (this.isReplay()) {
      return this.replayModel() !== null && !this.replayError() && !this.replayLoading()
        ? 'inline-timeline'
        : null;
    }
    const extState = this.externalMonitor()?.state;
    const v = this.visibility();
    if (v === 'recording' || v === 'ended' || extState === 'recording' || extState === 'ended') {
      return 'ws-tail';
    }
    return null;
  });

  /**
   * ローカル `.timeline.json` が外部 `.canlog` サイドカーを宣言しているときのインラインプレビュー情報。
   * 単体ファイル選択では隣接 `.canlog` ファイルの有無や内容を参照できないため、常にプレビュー表示であることを明示する。
   */
  protected readonly localSidecarUnread = computed<{
    readonly kind: 'empty' | 'partial' | 'preview';
    readonly totalFrames: number;
    readonly retainedFrames: number;
    readonly inlineFrames: number;
  } | null>(() => {
    if (!this.isReplay() || this.isServerReplay() || this.replayLoading() || this.replayError()) {
      return null;
    }
    const model = this.replayModel();
    if (!model || model.canLog === null || this.replayRecordingState() !== 'recorded') {
      return null;
    }
    const inlineFrames = model.frames.length;
    const totalFrames = model.canLog.totalFrames;
    const retainedFrames = model.canLog.retainedFrames;
    const kind: 'empty' | 'partial' | 'preview' =
      inlineFrames === 0 && totalFrames > 0
        ? 'empty'
        : inlineFrames < retainedFrames ||
            inlineFrames < totalFrames ||
            model.canLog.droppedFrames > 0
          ? 'partial'
          : 'preview';
    return {
      kind,
      totalFrames,
      retainedFrames,
      inlineFrames,
    };
  });

  /** リプレイ時のステータス帯に表示する総フレーム数（サーバー `.canlog` 経由時はリング総数）。 */
  protected readonly replayTotalFrames = computed(() => {
    if (this.isServerReplay()) {
      const retention = this.serverRetention();
      if (retention !== null) return retention.total_frames;
    }
    return this.replayModel()?.frames.length ?? 0;
  });

  /** リプレイ時の実効 CAN 記録状態（`.canlog` にフレームがあれば `recorded` として扱う）。 */
  protected readonly replayRecordingState = computed(() => {
    if (
      this.isServerReplay() &&
      ((this.serverRetention()?.total_frames ?? 0) > 0 ||
        (this.serverRetention()?.retained_frames ?? 0) > 0)
    ) {
      return 'recorded' as const;
    }
    return this.replayModel()?.recordingState ?? 'not-recorded';
  });

  /** ライブ時のステータス帯に表示する保持フレーム数（C++ `CanRingLog` がある場合はサーバー保持数を反映）。 */
  protected readonly liveBufferedFrames = computed(() => {
    const displayed = this.displayFrames().length;
    if (!this.hasServerRingLog()) return displayed;
    const retention = this.serverRetention();
    return retention ? Math.max(displayed, retention.retained_frames) : displayed;
  });

  /** ライブ時のステータス帯に表示する総フレーム数（同一実行の WS 要約・リング保持統計・表示保持数の整合を取る）。 */
  protected readonly liveTotalFrames = computed(() => {
    const summaryTotal = this.summary()?.total_frames;
    let total =
      summaryTotal !== undefined && Number.isFinite(summaryTotal) && summaryTotal >= 0
        ? summaryTotal
        : 0;
    if (this.isReplay()) return total;
    const runId = this.monitor.runId();
    const sameLiveRingRun =
      this.externalMonitor() === null &&
      this.hasServerRingLog() &&
      runId !== null &&
      this.queryState().runId === runId;
    const retention = sameLiveRingRun ? this.serverRetention() : null;
    if (
      retention !== null &&
      Number.isFinite(retention.total_frames) &&
      retention.total_frames >= 0
    ) {
      total = Math.max(total, retention.total_frames);
    }
    const buffered = this.liveBufferedFrames();
    if (
      Number.isFinite(buffered) &&
      buffered >= 0 &&
      (sameLiveRingRun || !this.hasServerRingLog() || this.serverRetention() === null)
    ) {
      total = Math.max(total, buffered);
    }
    return total;
  });

  /** 絞り込み結果が 0 件のときに表示する母数（ローカル・サーバーともに記録の総件数を表示）。 */
  protected readonly traceEmptyTotalCount = computed(() => {
    if (this.isServerReplay()) return this.replayTotalFrames();
    if (this.isQueryBacked()) return this.liveBufferedFrames();
    return this.displayFrames().length;
  });

  /** カウントバーの母数（確定 0 件時は記録全体の件数、それ以外は表示中ウィンドウ件数）。 */
  protected readonly traceCountDenominator = computed(() =>
    this.filteredFrames().length === 0 && !this.isTraceQueryLoading()
      ? this.traceEmptyTotalCount()
      : this.displayFrames().length,
  );

  /** 表示中ウィンドウの時刻範囲（密度バーのハイライト用）。 */
  protected readonly activeTimeSpanMs = computed<{
    readonly fromMs: number | null;
    readonly toMs: number | null;
  }>(() => {
    if (this.useReconstructedJ1939()) {
      const msgs = this.renderedJ1939Messages();
      if (msgs.length === 0) return { fromMs: null, toMs: null };
      return { fromMs: msgs[0].at_ms, toMs: msgs[msgs.length - 1].at_ms };
    }
    const frames = this.renderedFrames();
    let fromMs: number | null = null;
    let toMs: number | null = null;
    for (const frame of frames) {
      const at = frame.atMs;
      if (at !== null && Number.isFinite(at)) {
        fromMs = at;
        break;
      }
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      const at = frames[i].atMs;
      if (at !== null && Number.isFinite(at)) {
        toMs = at;
        break;
      }
    }
    return { fromMs, toMs };
  });

  /** 選択可能なバス一覧（サーバー要約/リプレイのネットワーク + 最新値エントリ/表示フレームに現れたネットワーク）。 */
  protected readonly availableBuses = computed<readonly string[]>(() => {
    const names = new Set<string>(
      this.isReplay() ? (this.replayModel()?.networks ?? []) : (this.summary()?.networks ?? []),
    );
    if (this.isQueryBacked()) {
      for (const net of this.queryState().networkSummaries) {
        if (net.name) names.add(net.name);
      }
    }
    for (const entry of this.allLatestEntries()) {
      if (entry.latestFrame.network) names.add(entry.latestFrame.network);
    }
    if (this.effectiveLatestOverflow() > 0) {
      for (const frame of this.displayFrames()) {
        if (frame.network) names.add(frame.network);
      }
    }
    return [...names].sort();
  });

  /** J1939 モードで除外された 11-bit 標準フレーム等（非 J1939 フレーム）件数。 */
  protected readonly excludedStdCount = computed(() => {
    if (this.useReconstructedJ1939()) {
      return this.queryState().j1939SkippedNonJ1939Frames;
    }
    let count = 0;
    for (const frame of this.displayFrames()) {
      if (!frame.extended) count += 1;
    }
    return count;
  });

  /** ID 別最新値に集計された総フレーム数（リング押し出しの影響を受けない）。 */
  protected readonly latestTotalFrames = computed(() => {
    let total = 0;
    for (const entry of this.allLatestEntries()) {
      total += entry.count;
    }
    return total;
  });

  /**
   * 停滞判定の基準仮想時刻。
   * リプレイ時は記録終了時刻または最大フレーム時刻、ライブ時は一時停止時点または最新仮想時刻を使う。
   */
  protected readonly staleReferenceTimeMs = computed<number | null>(() => {
    if (this.isReplay()) {
      const m = this.replayModel();
      const base = m ? (m.durationMs ?? m.maxAtMs) : null;
      if (this.isServerReplay()) {
        const latestMs = this.serverRetention()?.latest_ms ?? null;
        if (latestMs !== null && Number.isFinite(latestMs)) {
          return base !== null ? Math.max(base, latestMs) : latestMs;
        }
      }
      return base;
    }
    const maxFrame = this.querySync.throttledLive().maxAtMs;
    if (this.externalMonitor() !== null) {
      return maxFrame;
    }
    const simMs = this.pausedFollow() ? this.monitor.pausedSimMs() : this.simTime.simMs();
    const validSim = simMs !== null && Number.isFinite(simMs) ? simMs : null;
    if (validSim === null) return maxFrame;
    if (maxFrame === null) return validSim;
    return Math.max(validSim, maxFrame);
  });

  /** 現在のモードとフィルターに一致する ID 別最新値行（固定順）。 */
  protected readonly latestRows = computed<readonly CanLatestRow[]>(() => {
    const match = this.frameMatcher();
    const refTime = this.staleReferenceTimeMs();
    const rows: CanLatestRow[] = [];
    for (const entry of this.allLatestEntries()) {
      if (!match(entry.latestFrame)) continue;
      // 基準時刻は仮想時刻のため、一時停止中は時刻が進まず健全な ID が誤停滞にならない。
      // すでに仮想時刻上で更新が途絶えていた ID は一時停止・ステップ実行中も停滞のまま維持する。
      const stale = isCanLatestStale(entry, refTime, false);
      const status: CanLatestStatus = stale ? 'stale' : entry.hasChanges ? 'changed' : 'active';
      rows.push({
        entry,
        bytes: splitSpacedBytes(entry.latestFrame.dataSpaced),
        status,
      });
    }
    return rows;
  });

  /** 欠落カウントの内訳（0 より大きい項目のみ）。 */
  protected readonly dropBreakdown = computed<readonly DropBreakdownItem[]>(() => {
    if (this.isServerReplay()) {
      return computeServerReplayDropBreakdown(this.serverRetention()?.untimed_dropped ?? 0);
    }
    if (this.isReplay()) {
      return computeReplayDropBreakdown(this.replayModel()?.dropped);
    }
    const snap = this.snapshot();
    return computeLiveDropBreakdown(snap.summary?.dropped, snap.ringLogBacked, snap.clientDropped);
  });

  /** 欠落の合計（リプレイ時は記録欠落、ライブ時は `CanFeed` の実欠落集計）。 */
  protected readonly totalDropped = computed(() => {
    if (this.isServerReplay()) {
      return this.serverRetention()?.untimed_dropped ?? 0;
    }
    if (this.isReplay()) {
      return this.replayModel()?.droppedCount ?? 0;
    }
    return this.snapshot().droppedTotal;
  });

  /** 状態バッジの識別値。 */
  protected readonly badgeVisibility = computed<CanVisibilityState | 'replay' | 'replay-error'>(
    () => {
      if (this.isReplay()) {
        return this.replayError() ? 'replay-error' : 'replay';
      }
      if (this.externalMonitor()?.state === 'failed') {
        return 'not-recording';
      }
      return this.visibility();
    },
  );

  /** 状態のラベル。 */
  protected readonly visibilityLabel = computed(() => {
    if (this.isReplay()) {
      return computeReplayVisibilityLabel(this.replayLoading(), Boolean(this.replayError()));
    }
    const ext = this.externalMonitor();
    if (ext) {
      const extLabel = computeExternalMonitorVisibilityLabel(ext.state);
      if (extLabel !== null) return extLabel;
    }
    return computeLiveVisibilityLabel(this.visibility());
  });

  /** `not-recording` 時の理由区分。 */
  protected readonly notRecordingReasonKind = computed<
    'not-requested' | 'no-can-networks' | 'unsupported' | 'other'
  >(() => {
    const reason = this.summary()?.reason;
    if (reason === 'not-requested') return 'not-requested';
    if (reason === 'no-can-networks' || reason === 'no_can_networks') return 'no-can-networks';
    if (reason === 'unsupported') return 'unsupported';
    return 'other';
  });

  /** 選択中フレームに対応するタイムライン識別子（`api/timeline/<id>` / `local:after` / `local:before` または現在の実行のタイムライン）。 */
  protected readonly inspectorTimelineUrl = computed<string | null>(() => {
    if (this.isReplay()) {
      return normalizeTimelineSourceToken(this.replayModel()?.sourceUrl ?? null);
    }
    if (this.externalMonitor() !== null) {
      return null;
    }
    return normalizeTimelineApiPath(this.server.session()?.timelineUrl ?? null);
  });

  /** 選択中のフレームまたは再構成済み J1939 メッセージの仮想時刻（ms）。 */
  private readonly selectedInspectorAtMs = computed<number | null>(() => {
    const frame = this.selectedFrame();
    if (frame !== null) return frame.atMs;
    const msg = this.activeJ1939Message();
    return msg !== null ? msg.at_ms : null;
  });

  /** Run 画面（`/`）のタイムラインへ直接 Router 遷移できるか（有効なサーバーパスまたは有効なローカルスロットで時刻選択済み）。 */
  protected readonly canOpenInRunTimeline = computed(() => {
    const target = this.inspectorTimelineUrl();
    const atMs = this.selectedInspectorAtMs();
    if (target === null || atMs === null) return false;
    if (isLocalTimelineSlot(target)) {
      return this.compareStore.getLocal(target) !== null;
    }
    return normalizeTimelineApiPath(target) !== null;
  });

  /** 選択中フレーム／メッセージの時刻を別タブのスタンドアロン時間の軸ページで開く URL（サーバーパスのみ。比較相手もサーバーパスなら `compareRole` に応じて After/Before 順序を保って `&compare=` を付与）。 */
  protected readonly standaloneTimelineHref = computed<string | null>(() => {
    const atMs = this.selectedInspectorAtMs();
    const target = this.inspectorTimelineUrl();
    if (atMs === null || !target) return null;
    const serverTarget = normalizeTimelineApiPath(target);
    if (!serverTarget) return null;
    const serverPeer = this.isReplay() ? normalizeTimelineApiPath(this.comparePeerToken()) : null;
    if (this.isReplay() && this.activeCompareRole() === 'before' && serverPeer !== null) {
      return buildStandaloneTimelineUrl(serverPeer, this.language.current, atMs, serverTarget);
    }
    return buildStandaloneTimelineUrl(serverTarget, this.language.current, atMs, serverPeer);
  });

  protected readonly tableRegionLabel = computed(() =>
    this.viewKind() === 'latest' ? $localize`ID 別最新 CAN 値一覧` : $localize`CAN トレース一覧`,
  );

  // --- 局所コントローラ 3: 仮想スクロール調停・追従・フォーカス・Raw ジャンプ ---
  private readonly traceScroll = new CanTraceScrollController({
    monitor: this.monitor,
    simTime: this.simTime,
    traceViewport: this.traceViewport,
    viewKind: this.viewKind,
    useReconstructedJ1939: this.useReconstructedJ1939,
    renderedFrames: this.renderedFrames,
    renderedJ1939Messages: this.renderedJ1939Messages,
    filteredFrames: this.filteredFrames,
    queryState: this.queryState,
    isReplay: this.isReplay,
    isServerReplay: this.isServerReplay,
    isQueryBacked: this.isQueryBacked,
    isLiveRunning: this.isLiveRunning,
    pausedFollow: this.pausedFollow,
    externalMonitor: this.externalMonitor,
    isScrollback: this.isScrollback,
    isJ1939Scrollback: this.isJ1939Scrollback,
    hiddenEarlierCount: this.hiddenEarlierCount,
    hasServerOlder: this.hasServerOlder,
    isTraceQueryLoading: this.isTraceQueryLoading,
    focusMatch: this.focusMatch,
    focusJ1939Match: this.focusJ1939Match,
    focusRequestSeq: this.replaySync.focusRequestSeq,
    selection: this.selection,
    loadEarlier: () => this.loadEarlier(),
    triggerServerLoadOlder: () => this.querySync.triggerServerLoadOlder(),
  });

  protected readonly traceHeaderOffsetPx = this.traceScroll.traceHeaderOffsetPx;

  // --- 局所コントローラ 4: Codec 管理・デコード・ASC エクスポート ---
  private readonly codecExport = new CanPageCodecExportController({
    front: this.front,
    guiClient: this.guiClient,
    auth: this.auth,
    server: this.server,
    monitor: this.monitor,
    rowDecode: this.rowDecode,
    isReplay: this.isReplay,
    serverReplayRunId: this.replaySync.serverReplayRunId,
    replayModel: this.replayModel,
    externalMonitor: this.externalMonitor,
    visibility: this.visibility,
    isLiveRunning: this.isLiveRunning,
    queryState: this.queryState,
    viewKind: this.viewKind,
    mode: this.mode,
    useReconstructedJ1939: this.useReconstructedJ1939,
    activeSourceKey: this.activeSourceKey,
    selection: this.selection,
    selectedFrame: this.selectedFrame,
    activeJ1939Message: this.activeJ1939Message,
    renderedFrames: this.renderedFrames,
    renderedJ1939Messages: this.renderedJ1939Messages,
    traceRenderedRange: this.traceScroll.traceRenderedRange,
    latestRows: this.latestRows,
  });

  protected readonly codecPanelOpen = this.codecExport.codecPanelOpen;
  protected readonly codecsAvailable = this.codecExport.codecsAvailable;
  protected readonly codecsUnavailableReason = this.codecExport.codecsUnavailableReason;
  protected readonly codecs = this.codecExport.codecs;
  protected readonly codecSyncWarnings = this.codecExport.codecSyncWarnings;
  protected readonly codecsLoading = this.codecExport.codecsLoading;
  protected readonly codecsBusy = this.codecExport.codecsBusy;
  protected readonly codecError = this.codecExport.codecError;
  protected readonly codecConflictDetail = this.codecExport.codecConflictDetail;
  protected readonly codecInvalidDetail = this.codecExport.codecInvalidDetail;
  protected readonly decodeResult = this.codecExport.decodeResult;
  protected readonly decodeLoading = this.codecExport.decodeLoading;
  protected readonly decodeError = this.codecExport.decodeError;
  protected readonly exportPanelOpen = this.codecExport.exportPanelOpen;
  protected readonly exportBusy = this.codecExport.exportBusy;
  protected readonly exportResult = this.codecExport.exportResult;
  protected readonly exportError = this.codecExport.exportError;
  protected readonly exportableRunId = this.codecExport.exportableRunId;
  protected readonly exportDisabledReason = this.codecExport.exportDisabledReason;
  protected readonly exportRecordingTitle = this.codecExport.exportRecordingTitle;
  protected readonly activeConfigFile = this.codecExport.activeConfigFile;
  protected readonly selectedBusCodecCount = this.codecExport.selectedBusCodecCount;
  protected readonly selectedBusJ1939CodecCount = this.codecExport.selectedBusJ1939CodecCount;

  protected readonly formatTime = formatTimeMs;
  protected readonly formatDelta = formatDeltaMs;
  protected readonly destText = formatCanDestText;
  protected readonly j1939DestText = formatJ1939DestText;
  protected readonly j1939LengthText = formatJ1939LengthText;
  protected readonly j1939FullDataSpaced = formatJ1939FullDataSpaced;
  protected readonly j1939TransportLabel = j1939TransportLabel;
  protected readonly j1939StatusLabel = j1939StatusLabel;
  protected readonly j1939StatusSeverity = j1939StatusSeverity;

  /** `can-page.spec.ts` のスクロール追従一時停止テスト互換アクセサ。 */
  protected get lastScrollTop(): number {
    return this.traceScroll.lastScrollTop;
  }

  protected set lastScrollTop(value: number) {
    this.traceScroll.lastScrollTop = value;
  }

  constructor() {
    this.rowDecode.attachQueryController(this.queryController);
    this.querySync.attachRuntime({
      filteredFrames: this.filteredFrames,
      hasPendingRawJump: () => this.traceScroll.hasPendingRawJump(),
      requestFocusTimeScroll: () => this.traceScroll.requestFocusTimeScroll(),
      clearScrollIntent: () => this.traceScroll.clearScrollIntent(),
      isProbingCurrentReplay: () => this.replaySync.isProbingCurrentReplay(),
      isFocusAutoSelected: () => this.replaySync.isFocusAutoSelected(),
    });
    this.replaySync.attachRuntime({
      queryState: this.queryState,
      traceStreamMode: this.traceStreamMode,
      useReconstructedJ1939: this.useReconstructedJ1939,
      renderedJ1939Messages: this.renderedJ1939Messages,
      filteredFrames: this.filteredFrames,
      focusMatch: this.focusMatch,
      focusJ1939Match: this.focusJ1939Match,
      renderWindow: this.renderWindow,
      selection: this.selection,
      querySync: this.querySync,
      traceScroll: this.traceScroll,
      selectJ1939Message: (msg, options) => this.selectJ1939Message(msg, options),
    });

    this.destroyRef.onDestroy(() => {
      this.abortJ1939SwitchResolve();
      this.replaySync.dispose();
      this.querySync.stopSubscription();
      this.rowDecode.dispose();
      this.codecExport.dispose();
      this.traceScroll.dispose();
      this.querySync.dispose();
      this.queryController.dispose();
    });

    // 1–4: Export / Codec list / Row decode / Visible batch decode
    this.codecExport.registerEffects();

    // 5: ライブ表示中のみ watch_can を購読し、リプレイ中は unwatch_can で停止する（DestroyRef を増やさない）
    effect((onCleanup) => {
      if (this.isReplay()) return;
      const stopWatch = this.monitor.watchManual();
      onCleanup(() => stopWatch());
    });

    // 6–15: QueryTarget / Server filter / J1939 query & follow & detail / 10Hz throttle / Live summary & latest
    this.querySync.registerEffects();

    // 16–17: URL queryParamMap 復元 / ?at= 最寄り行自動選択
    this.replaySync.registerEffects();

    // 17a: Run・リプレイ・フォーカス・検索条件・モード・ビュー切替時は進行中の J1939 候補詳細照合を即時中断し遅延応答の上書きを防ぐ
    effect(() => {
      this.activeSourceKey();
      this.replaySync.focusRequestSeq();
      this.searchCriteriaKey();
      this.mode();
      this.viewKind();
      untracked(() => this.abortJ1939SwitchResolve());
    });

    // 17b: Raw -> 再構成 J1939 インスペクター切替時の対象メッセージ自動選択
    effect(() => {
      const pending = this.pendingJ1939Switch();
      if (pending === null) return;
      if (!this.useReconstructedJ1939()) {
        if (
          this.mode() === 'j1939' &&
          this.viewKind() === 'trace' &&
          this.queryState().j1939Unsupported
        ) {
          untracked(() => {
            this.cancelPendingJ1939Switch();
            if (this.selection() === null) {
              this.selection.set({ kind: 'trace-frame', frame: pending.frame });
            }
          });
        } else {
          untracked(() => this.cancelPendingJ1939Switch());
        }
        return;
      }
      const qs = this.queryState();
      if (qs.j1939Loading || this.j1939SearchPending()) return;
      const msgs = this.renderedJ1939Messages();
      const bounds = {
        hasOlder: this.hasServerOlder(),
        hasNewer: this.hasServerNewer(),
        maxDistanceMs: FOCUS_NEAREST_MAX_DISTANCE_MS,
      };
      const resolution = resolveJ1939MessageForSwitch(
        msgs,
        pending.atMs,
        pending.preference,
        bounds,
      );
      untracked(() => {
        if (resolution.kind === 'matched') {
          this.cancelPendingJ1939Switch();
          const matched = msgs[resolution.index];
          this.selectJ1939Message(matched);
          this.traceScroll.requestJ1939SeqScroll(matched.seq);
          return;
        }
        if (resolution.kind === 'ambiguous') {
          this.pendingJ1939Switch.set(null);
          const candidates = resolution.candidateIndices.map((idx) => msgs[idx]);
          void this.resolveAmbiguousJ1939Switch(
            qs.runId,
            pending.atMs,
            pending.preference,
            candidates,
          );
          return;
        }
        this.cancelPendingJ1939Switch();
      });
    });

    // 18–19: 仮想スクロール範囲監視 / 単一スクロール調停 afterRenderEffect
    this.traceScroll.registerEffects();
  }

  protected setViewKind(next: CanViewKind): void {
    if (next !== 'trace') {
      this.cancelPendingJ1939Switch();
      if (this.traceScroll.hasPendingRawJump()) {
        this.traceScroll.clearScrollIntent();
      }
    }
    this.viewKind.set(next);
    if (next === 'latest') {
      this.querySync.ensureServerLatestLoaded({ retryOnError: true });
    }
  }

  protected retryLatest(): void {
    this.querySync.ensureServerLatestLoaded({ retryOnError: true });
  }

  protected setMode(next: CanTraceMode): void {
    this.cancelPendingJ1939Switch();
    if (this.mode() !== next && this.traceScroll.hasPendingRawJump()) {
      this.traceScroll.clearScrollIntent();
    }
    this.mode.set(next);
    this.replaySync.clearIncompatibleSelectionForMode(next);
  }

  protected switchModeFromInspector(next: CanTraceMode): void {
    const selected = this.selectedFrame();
    const atMs = selected?.atMs ?? null;
    const isTpFrame =
      selected?.j1939 !== null &&
      selected?.j1939 !== undefined &&
      (selected.j1939.pgn === 0xec00 || selected.j1939.pgn === 0xeb00);
    if (next === 'j1939' && this.viewKind() === 'latest' && isTpFrame) {
      this.viewKind.set('trace');
    }
    this.setMode(next);
    if (next !== 'j1939' || selected === null) {
      return;
    }
    if (this.useReconstructedJ1939() && atMs !== null && Number.isFinite(atMs)) {
      if (this.isReplay()) {
        this.replaySync.retireCurrentFocus();
      }
      this.pendingJ1939Switch.set({
        frame: selected,
        atMs,
        preference: {
          network: selected.network,
          seq: selected.seq,
          pgn: selected.j1939?.pgn ?? null,
          sa: selected.j1939?.sa ?? null,
          da: selected.j1939?.da ?? null,
          isTpFrame,
        },
      });
      if (!this.querySync.jumpJ1939ForSwitch(atMs)) {
        this.cancelPendingJ1939Switch();
      }
      return;
    }
    if (!this.useReconstructedJ1939() && this.isReplay() && this.selection() !== null) {
      this.replaySync.markCurrentFocusApplied();
    }
  }

  protected openFilePicker(): void {
    this.fileInput()?.nativeElement.click();
  }

  protected onFileSelected(event: Event): Promise<void> {
    return this.replaySync.onFileSelected(event);
  }

  protected returnToLive(): void {
    this.replaySync.returnToLive();
  }

  protected focusAtFailure(): void {
    this.cancelPendingJ1939Switch();
    this.replaySync.focusAtFailure();
  }

  protected focusAtFault(fault: CanReplayFault): void {
    this.cancelPendingJ1939Switch();
    this.replaySync.focusAtFault(fault);
  }

  protected openTimelineAt(atMs: number | null): void {
    this.replaySync.openTimelineAt(atMs);
  }

  protected returnToTimeline(atMs: number | null = this.replaySync.computeCarryAtMs()): void {
    this.replaySync.returnToTimeline(atMs);
  }

  protected switchCompareRole(role: CanCompareRole): void {
    this.replaySync.switchCompareSide(role);
  }

  protected swapCompareSide(): void {
    this.replaySync.switchCompareSide();
  }

  protected dismissCompareReloadNotice(): void {
    this.replaySync.dismissReloadNotice();
  }

  protected isFocusNearest(frame: CanFrame): boolean {
    return this.focusMatch()?.nearestSeqs.has(frame.seq) ?? false;
  }

  protected isJ1939FocusNearest(msg: CanJ1939MessageItem): boolean {
    return this.focusJ1939Match()?.nearestSeqs.has(msg.seq) ?? false;
  }

  protected toggleCodecPanel(): void {
    this.codecExport.toggleCodecPanel();
  }

  protected toggleExportPanel(): void {
    this.codecExport.toggleExportPanel();
  }

  protected closeExportPanel(): void {
    this.codecExport.closeExportPanel();
  }

  protected runCanExport(request: CanExportCreateRequest): Promise<void> {
    return this.codecExport.runCanExport(request);
  }

  protected registerCodec(request: CanCodecRegisterRequest): Promise<void> {
    return this.codecExport.registerCodec(request);
  }

  protected unregisterCodec(request: CanCodecUnregisterRequest): Promise<void> {
    return this.codecExport.unregisterCodec(request);
  }

  protected togglePauseFollow(): void {
    if (!this.isLiveRunning()) {
      if (this.monitor.pausedFollow()) this.resumeFollow();
      return;
    }
    if (this.pausedFollow()) {
      this.resumeFollow();
    } else {
      this.monitor.pauseFollow(this.externalMonitor() !== null ? null : this.simTime.simMs());
    }
  }

  protected resumeFollow(): void {
    this.cancelPendingJ1939Switch();
    this.querySync.resumeFollow();
  }

  protected toggleExternalPanel(): void {
    this.externalPanelOpen.update((open) => !open);
  }

  protected returnToLiveTail(): void {
    this.cancelPendingJ1939Switch();
    this.querySync.returnToLiveTail();
  }

  protected clearBuffer(): void {
    this.cancelPendingJ1939Switch();
    this.querySync.clearBuffer();
  }

  protected clearFilters(): void {
    this.cancelPendingJ1939Switch();
    this.busFilter.set('');
    this.dataFilter.set('');
    this.formatFilter.set('all');
    this.canIdFilter.set('');
    this.j1939SrcFilter.set('');
    this.j1939DestMode.set('all');
    this.j1939DestAddr.set('');
    this.j1939PgnFilter.set('');
  }

  protected loadEarlier(): void {
    this.cancelPendingJ1939Switch();
    this.querySync.loadEarlier(this.hiddenEarlierCount());
  }

  protected loadNewer(): void {
    this.cancelPendingJ1939Switch();
    this.querySync.loadNewer();
  }

  protected jumpToBucketMs(targetMs: number): void {
    this.cancelPendingJ1939Switch();
    this.querySync.jumpToBucketMs(targetMs);
  }

  protected cancelScan(): void {
    this.querySync.cancelScan();
  }

  protected retryRawQuery(): void {
    this.querySync.retryRawQuery();
  }

  protected retryJ1939(): void {
    this.querySync.retryJ1939();
  }

  protected resetRenderWindow(): void {
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
  }

  protected selectFrame(frame: CanFrame): void {
    this.cancelPendingJ1939Switch();
    this.querySync.clearJ1939Detail();
    this.selection.set({ kind: 'trace-frame', frame });
    if (this.isReplay()) {
      this.replaySync.retireCurrentFocus();
      this.replayCursorAtMs.set(
        frame.atMs !== null && Number.isFinite(frame.atMs) ? frame.atMs : null,
      );
    }
  }

  protected selectLatestRow(row: CanLatestRow): void {
    this.cancelPendingJ1939Switch();
    this.querySync.clearJ1939Detail();
    this.selection.set({
      kind: 'latest-row',
      frame: row.entry.latestFrame,
      meta: {
        key: row.entry.key,
        prevDataSpaced: row.entry.prevDataSpaced,
        changedBytes: row.entry.changedBytes,
        changedByteCount: row.entry.changedBytes.filter(Boolean).length,
        lengthChanged: row.entry.lengthChanged,
        count: row.entry.count,
        lastIntervalMs: row.entry.lastIntervalMs,
      },
    });
    if (this.isReplay()) {
      this.replaySync.retireCurrentFocus();
      const at = row.entry.latestFrame.atMs;
      this.replayCursorAtMs.set(at !== null && Number.isFinite(at) ? at : null);
    }
  }

  protected selectJ1939Message(
    msg: CanJ1939MessageItem,
    options: { fromFocus?: boolean } = {},
  ): void {
    if (!options.fromFocus) {
      this.cancelPendingJ1939Switch();
    }
    this.querySync.recordSelectedJ1939Detail(msg);
    this.selection.set({ kind: 'j1939-message', message: msg });
    if (this.isReplay() && !options.fromFocus) {
      this.replaySync.retireCurrentFocus();
      this.replayCursorAtMs.set(Number.isFinite(msg.at_ms) ? msg.at_ms : null);
    }
    this.querySync.loadJ1939Detail(msg.seq);
  }

  protected jumpToRawConstituentFrame(cf: CanJ1939ConstituentFrame): void {
    this.cancelPendingJ1939Switch();
    const raw = cf.frame;
    const rawFrame = queryItemToCanFrame(raw);
    const commitBuckets = this.querySync.beginRawConstituentJump();
    this.clearFilters();
    this.viewKind.set('trace');
    this.mode.set('raw');
    this.querySync.resetJ1939DetailSyncAndClear();
    this.selection.set({ kind: 'trace-frame', frame: rawFrame });
    if (this.isReplay()) {
      this.replaySync.retireCurrentFocus();
      this.replayCursorAtMs.set(
        raw.at_ms !== null && Number.isFinite(raw.at_ms) ? raw.at_ms : null,
      );
    }
    commitBuckets();
    if (this.isLiveRunning() && !this.pausedFollow()) {
      this.monitor.pauseFollow(this.simTime.simMs());
    }
    this.traceScroll.requestRawSeqScroll(raw.seq);

    // すでにライブ末尾ウィンドウに該当 seq が入っていれば再フェッチせずそのままスクロールする
    if (!this.isServerReplay() && !this.isScrollback()) {
      const liveFrames = untracked(() => this.querySync.throttledLive().frames);
      const idx = liveFrames.findIndex((f) => f.seq === raw.seq);
      if (idx >= 0) {
        const needed = liveFrames.length - idx;
        if (untracked(() => this.renderWindow()) < needed) {
          this.renderWindow.set(needed);
        }
        this.selection.set({ kind: 'trace-frame', frame: liveFrames[idx] });
        return;
      }
    }

    this.querySync.jumpToRawSeq(raw.seq);
  }

  protected closeInspector(): void {
    this.cancelPendingJ1939Switch();
    if (this.isReplay()) {
      this.replaySync.retireCurrentFocus();
    }
    this.selection.set(null);
    this.querySync.clearJ1939Detail();
  }

  private abortJ1939SwitchResolve(): void {
    this.j1939SwitchResolveGen += 1;
    if (this.j1939SwitchResolveAbort !== null) {
      this.j1939SwitchResolveAbort.abort();
      this.j1939SwitchResolveAbort = null;
    }
  }

  private cancelPendingJ1939Switch(): void {
    this.abortJ1939SwitchResolve();
    this.pendingJ1939Switch.set(null);
  }

  /**
   * 複数の並行 J1939 TP 転送（または単一 TP 転送の中間 `seq`）が候補になった際、
   * 既存の J1939 詳細 API の構成フレーム `seq` 列から所属転送を一意に確定する。
   * 待機中に行選択・モード切替・Run/リプレイ切替が起きた場合は遅延応答を破棄する。
   */
  private async resolveAmbiguousJ1939Switch(
    runId: string | null,
    atMs: number,
    preference: CanJ1939SwitchPreference,
    candidates: readonly CanJ1939MessageItem[],
  ): Promise<void> {
    this.abortJ1939SwitchResolve();
    const rawSeq = preference.seq;
    if (
      runId === null ||
      rawSeq === undefined ||
      !Number.isFinite(rawSeq) ||
      candidates.length === 0 ||
      typeof this.guiClient.getCanJ1939MessageDetail !== 'function'
    ) {
      return;
    }

    const gen = this.j1939SwitchResolveGen;
    const expectedSourceKey = untracked(() => this.activeSourceKey());
    const expectedFocusReqSeq = untracked(() => this.replaySync.focusRequestSeq());
    const expectedCriteriaKey = untracked(() => this.searchCriteriaKey());
    const ac = new AbortController();
    this.j1939SwitchResolveAbort = ac;

    const isStillCurrent = (): boolean =>
      !ac.signal.aborted &&
      this.j1939SwitchResolveGen === gen &&
      untracked(() => this.activeSourceKey()) === expectedSourceKey &&
      untracked(() => this.replaySync.focusRequestSeq()) === expectedFocusReqSeq &&
      untracked(() => this.searchCriteriaKey()) === expectedCriteriaKey &&
      untracked(() => this.queryState().runId) === runId &&
      untracked(() => this.useReconstructedJ1939()) &&
      untracked(() => this.mode()) === 'j1939' &&
      untracked(() => this.viewKind()) === 'trace' &&
      untracked(() => !this.queryState().j1939Loading && !this.j1939SearchPending()) &&
      untracked(() => this.selection()) === null;

    const constituentSeqsByMessageSeq = new Map<number, ReadonlySet<number>>();
    const batchSize = 2;
    try {
      for (let start = 0; start < candidates.length; start += batchSize) {
        if (!isStillCurrent()) return;
        const batch = candidates.slice(start, start + batchSize);
        const settled = await Promise.allSettled(
          batch.map((cand) =>
            this.guiClient.getCanJ1939MessageDetail(runId, cand.seq, { signal: ac.signal }),
          ),
        );
        if (!isStillCurrent()) return;
        for (let i = 0; i < batch.length; i++) {
          const result = settled[i];
          if (result.status === 'fulfilled' && result.value.found) {
            constituentSeqsByMessageSeq.set(
              batch[i].seq,
              new Set(result.value.frames.map((cf) => cf.frame.seq)),
            );
          }
        }
      }

      if (!isStillCurrent()) return;
      const currentMsgs = untracked(() => this.renderedJ1939Messages());
      const matchedIdx = findJ1939MessageIndexForSwitch(
        currentMsgs,
        atMs,
        preference,
        {
          hasOlder: untracked(() => this.hasServerOlder()),
          hasNewer: untracked(() => this.hasServerNewer()),
          maxDistanceMs: FOCUS_NEAREST_MAX_DISTANCE_MS,
        },
        constituentSeqsByMessageSeq,
      );
      if (matchedIdx === null) return;
      const matched = currentMsgs[matchedIdx];
      this.j1939SwitchResolveAbort = null;
      this.selectJ1939Message(matched);
      this.traceScroll.requestJ1939SeqScroll(matched.seq);
    } finally {
      if (this.j1939SwitchResolveAbort === ac) {
        this.j1939SwitchResolveAbort = null;
      }
    }
  }

  protected onRowKeydown(event: KeyboardEvent, frame: CanFrame): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectFrame(frame);
    }
  }

  protected onJ1939RowKeydown(event: KeyboardEvent, msg: CanJ1939MessageItem): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectJ1939Message(msg);
    }
  }

  protected onTableScroll(): void {
    this.traceScroll.onTableScroll();
  }

  protected syncTraceHeaderOffset(): void {
    this.traceScroll.syncTraceHeaderOffset();
  }

  protected j1939DataPreview(msg: CanJ1939MessageItem): string {
    if (msg.status !== 'complete') return '';
    return formatJ1939DataPreview(msg.data, 32);
  }
}
