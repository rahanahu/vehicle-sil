import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  CanCodecConflictDetail,
  CanCodecDecodeJ1939Request,
  CanCodecDecodeRawRequest,
  CanCodecDecodeRequest,
  CanCodecDecodeResponse,
  CanCodecInfo,
  CanCodecInvalidDetail,
  CanCodecRegisterRequest,
  CanCodecUnregisterRequest,
  CanExportCreateRequest,
  CanExportCreateResponse,
  CanFilterParams,
  CanFrame,
  CanFramePredicate,
  CanJ1939ConstituentFrame,
  CanJ1939MessageFilterParams,
  CanJ1939MessageItem,
  CanJ1939MessagePredicate,
  CanLatestEntry,
  CanQueryState,
  CanVisibilityState,
  DEFAULT_CAN_QUERY_PAGE_SIZE,
  HttpError,
  MAX_WINDOW_ROWS,
  createCanQueryController,
  errorMessage,
  extractCanCodecConflictDetail,
  extractCanCodecInvalidDetail,
  isCanCodecUnavailableError,
  isCanLatestStale,
  isRunActive,
  queryItemToCanFrame,
} from '@vehicle-sil/gui-client';
import { EMPTY, Subject, map, switchMap, takeUntil } from 'rxjs';
import { AuthToken } from '../core/auth/auth-token';
import { LanguageChoice } from '../core/i18n/language-choice';
import { CanMonitor } from '../core/session/can-monitor';
import { GUI_CLIENT, readableSignal } from '../core/session/gui-client';
import { ServerConnection } from '../core/session/server-connection';
import { SimulationTime } from '../core/session/simulation-time';
import { CanCodecPanel } from './can-codec-panel';
import { CanDensityBar } from './can-density-bar';
import { CanExportPanel } from './can-export-panel';
import { CanFaultBanner } from './can-fault-banner';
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
import { CancellableSlot, ThrottledRefreshSlot } from './can-page-slots';
import {
  CanReplayFault,
  CanReplayLoadResult,
  CanReplayLoader,
  CanReplayModel,
  CanReplayRawFetchResult,
  activeFaultsAt,
  buildStandaloneTimelineUrl,
  findNearestFrameMatch,
  hasTapAsymmetryFault,
  normalizeTimelineApiPath,
  parseCanModeParam,
  parseCanReplayTimeline,
  parseCanViewParam,
  parseFiniteNonNegativeMs,
} from './can-replay';
import {
  CanFormatFilter,
  CanJ1939QueryPlan,
  CanSearchCriteria,
  CanServerQueryPlan,
  CanTraceMode,
  J1939DestFilterMode,
  buildCanFrameMatcher,
  buildCanJ1939QueryPlan,
  buildCanServerQueryPlan,
  buildSearchCriteriaKey,
  filterReconstructedJ1939Messages,
  findNearestJ1939MessageMatch,
  hasActiveCanFilters,
  matchesJ1939MessageDataOrText,
  matchesJ1939Pgn,
  matchesRawCanId,
} from './can-search';

export type {
  CanFormatFilter,
  CanJ1939QueryPlan,
  CanLatestRow,
  CanLatestStatus,
  CanSearchCriteria,
  CanServerQueryPlan,
  CanTraceMode,
  J1939DestFilterMode,
  SelectedLatestMeta,
};
export {
  CAN_TRACE_ROW_PX,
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

/** 表示ビューの種類: 時系列トレースまたは ID 別最新値（固定行）。 */
export type CanViewKind = 'trace' | 'latest';

/**
 * Trace ストリームの動作モード（`viewKind` タブ切替から独立）。
 * - `'raw'`: Raw CAN フレーム表示
 * - `'j1939-reconstructed'`: C++ バックエンドによる 1 メッセージ = 1 行の J1939 再構成
 * - `'j1939-degraded'`: 単一フレームの 29-bit ID 解釈のみ（外部モニター・インラインタイムライン・未対応バックエンド）
 */
export type CanTraceStreamMode = 'raw' | 'j1939-reconstructed' | 'j1939-degraded';

/** インスペクターで選択中の行を表す単一の判別共用体 SSOT。 */
export type CanSelection =
  | { readonly kind: 'trace-frame'; readonly frame: CanFrame }
  | { readonly kind: 'latest-row'; readonly frame: CanFrame; readonly meta: SelectedLatestMeta }
  | { readonly kind: 'j1939-message'; readonly message: CanJ1939MessageItem }
  | null;

type CanQueryTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'live'; readonly runId: string }
  | { readonly kind: 'server-replay'; readonly runId: string };

type ActiveDecodeTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable'; readonly reason: string | null }
  | {
      readonly kind: 'decode';
      readonly key: string;
      readonly request: CanCodecDecodeRequest;
    };

function sameQueryTarget(a: CanQueryTarget, b: CanQueryTarget): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'none' || (b.kind !== 'none' && a.runId === b.runId);
}

function sameDecodeTarget(a: ActiveDecodeTarget, b: ActiveDecodeTarget): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'none':
      return true;
    case 'unavailable':
      return b.kind === 'unavailable' && a.reason === b.reason;
    case 'decode':
      return b.kind === 'decode' && a.key === b.key;
  }
}

function j1939DetailSyncSig(msg: CanJ1939MessageItem): string {
  return `${msg.seq}|${msg.status}|${msg.at_ns}|${msg.ack_at_ns ?? ''}|${msg.length}|${msg.packets_received}|${msg.frame_count}|${msg.retransmit_count}|${msg.conflicting_packets}`;
}

/** 既定で DOM に描画する最新フレーム件数の上限（仮想スクロールと併用して古い範囲を段階表示）。 */
export const DEFAULT_RENDER_WINDOW = 300;
/** 「さらに表示」で広げる件数。 */
export const RENDER_WINDOW_STEP = 500;
/** 仮想スクロール表ヘッダーの目安高さ（px）。 */
const CAN_TRACE_HEADER_PX = 34;
/** ライブ追従中の WS `can_frames` バーストを UI シグナルへ反映する最小間隔（10 Hz）。 */
export const LIVE_UPDATE_THROTTLE_MS = 100;
/** ライブ実行中に ID 別最新値（`/can/latest`）を再取得する最小間隔（ms）。 */
const LIVE_LATEST_REFRESH_MS = 150;
/** サーバー検索フィルターのデバウンス間隔（ms）。 */
const SERVER_FILTER_DEBOUNCE_MS = 150;
/** サーバーリプレイで `?at=<ms>` フォーカス先へジャンプする際に前方へ含める文脈フレーム件数。 */
const SERVER_REPLAY_JUMP_CONTEXT_BEFORE = Math.floor(DEFAULT_CAN_QUERY_PAGE_SIZE / 2);
/** 仮想スクロールのスペーサー反映待ちリトライ間隔（ms）と上限回数。 */
const FOCUS_SCROLL_RETRY_MS = 16;
const MAX_FOCUS_SCROLL_RETRIES = 12;

interface LiveDisplaySlice {
  readonly runId: string | null;
  readonly frames: readonly CanFrame[];
  readonly latest: readonly CanLatestEntry[];
  readonly maxAtMs: number | null;
}

/**
 * トレース表のプログラム的なスクロール意図（単一の調停状態）。
 *
 * - `none`: 進行中のジャンプなし（ライブ実行中かつ追従中は末尾へ自動追従）
 * - `focus-time`: リプレイ `?at=<ms>`・失敗時刻・通信障害ジャンプによる最寄り行へのスクロール待ち
 * - `raw-seq`: J1939 構成フレームから Raw CAN 指定 seq へのジャンプ待ち（`focus-time` より優先し、
 *   リプレイの `?at=` 自動選択に横取りさせない）
 */
type TraceScrollIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'focus-time'; retries: number }
  | { readonly kind: 'raw-seq'; readonly seq: number; retries: number };

function isAbortError(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 0 && error.statusText === 'aborted';
  }
  return error instanceof Error && error.name === 'AbortError';
}

function replayErrorText(result: Extract<CanReplayLoadResult, { ok: false }>): string {
  switch (result.code) {
    case 'invalid-url':
      return $localize`不正なタイムライン URL です。同一サーバーの api/timeline/<実行 ID> のみ開けます。`;
    case 'http-error':
      if (result.status === 401) {
        return $localize`認証トークンが必要です。GUI サーバーが示した URL から開き直してください。`;
      }
      if (result.status === 404) {
        return $localize`指定されたタイムラインが見つかりませんでした（HTTP 404）。`;
      }
      return $localize`タイムラインの取得に失敗しました（HTTP ${result.status ?? 0}:status:）。`;
    case 'file-read-error':
      return $localize`タイムラインファイルを読み込めませんでした。`;
    case 'invalid-json':
      return $localize`JSON として読み込めませんでした。壊れたファイルまたは JSON 形式ではありません。`;
    case 'not-timeline':
      return $localize`vehicle-sil のタイムラインファイル（.timeline.json）ではありません。`;
    case 'unsupported-format':
      return $localize`未対応のタイムライン形式（バージョン ${result.detail ?? '?'}:version:）です。形式 2 のみ開けます。`;
    case 'invalid-structure':
      return $localize`タイムラインファイルの構造が不正です（${result.detail ?? '?'}:field:）。`;
  }
}

/** 欠落カウントの内訳 1 項目。 */
export interface DropBreakdownItem {
  key: 'queue' | 'stream' | 'untimed' | 'buffer' | 'client';
  label: string;
  count: number;
}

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
    CanDensityBar,
    CanExportPanel,
    CanFaultBanner,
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
  private readonly guiClient = inject(GUI_CLIENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly language = inject(LanguageChoice);
  private readonly replayLoader = inject(CanReplayLoader);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly router = inject(Router, { optional: true });
  private readonly variablesState = readableSignal(this.guiClient.variables.state);
  private readonly queryController = createCanQueryController(this.guiClient);

  private readonly traceViewport = viewChild<CdkVirtualScrollViewport>('traceViewport');
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly cancelUrlLoad$ = new Subject<void>();
  private lastScrollTop = 0;
  private fileLoadSeq = 0;
  private focusAppliedKey: string | null = null;
  private focusRetiredRequestKey: string | null = null;
  private scrollIntent: TraceScrollIntent = { kind: 'none' };
  private scrollRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private liveThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private serverFilterTimer: ReturnType<typeof setTimeout> | null = null;
  private j1939FilterTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLiveFlushAt = Number.NEGATIVE_INFINITY;
  private lastObservedRunId: string | null = this.monitor.runId();
  private lastObservedPaused = this.monitor.pausedFollow();
  private lastQueryTarget: CanQueryTarget = { kind: 'none' };
  private probingReplayVersion: number | null = null;
  private lastFetchedOverviewKey: string | null = null;
  private liveSummaryInFlight = false;
  private readonly liveSummaryTick = signal(0);
  private readonly liveSummaryRefresh = new ThrottledRefreshSlot(LIVE_LATEST_REFRESH_MS);
  private readonly liveLatestRefresh = new ThrottledRefreshSlot(LIVE_LATEST_REFRESH_MS);
  private readonly liveJ1939Refresh = new ThrottledRefreshSlot(LIVE_LATEST_REFRESH_MS);
  private lastJ1939QueryKey: string | null = null;
  private lastServerFilterKey = '';
  private lastSearchCriteriaKey = '';
  private lastReconstructedJ1939 = false;
  private lastDeepServerHistory = false;
  private lastJ1939DetailSyncSig: string | null = null;
  private pendingBucketsRefresh = false;
  private pendingLiveSlice: LiveDisplaySlice | null = null;
  private readonly codecListSlot = new CancellableSlot();
  private readonly codecActionSlot = new CancellableSlot();
  private readonly decodeSlot = new CancellableSlot();
  private readonly exportSlot = new CancellableSlot();
  private lastExportRunId: string | null = null;
  private codecInitRequested = false;
  private codecWasOpen = false;
  private codecHadDisconnect = false;
  private codecsLoaded = false;

  protected readonly queryState = signal<CanQueryState>(this.queryController.state());
  protected readonly serverSearchPending = signal(false);
  protected readonly j1939SearchPending = signal(false);

  protected readonly traceRowPx = CAN_TRACE_ROW_PX;
  protected readonly traceMinBufferPx = CAN_TRACE_ROW_PX * 5;
  protected readonly traceMaxBufferPx = CAN_TRACE_ROW_PX * 10;
  protected readonly traceHeaderOffsetPx = signal(0);
  private readonly traceRangeTick = signal(0);
  private readonly scrollIntentTick = signal(0);
  protected readonly trackFrameBySeq = (_index: number, frame: CanFrame) => frame.seq;
  protected readonly trackJ1939MessageBySeq = (_index: number, msg: CanJ1939MessageItem) => msg.seq;

  /** ライブ追従中の WS バーストを最大 10 Hz に間引いて反映する表示スライス。 */
  private readonly throttledLive = signal<LiveDisplaySlice>({
    runId: this.monitor.runId(),
    frames: this.monitor.displayFrames(),
    latest: this.monitor.displayLatest(),
    maxAtMs: this.monitor.displayMaxAtMs(),
  });

  /** リプレイのソース種別（null はライブモード）。 */
  protected readonly replaySourceKind = signal<'url' | 'file' | null>(null);
  protected readonly isReplay = computed(() => this.replaySourceKind() !== null);
  protected readonly replayModel = signal<CanReplayModel | null>(null);
  protected readonly replayLoading = signal(false);
  protected readonly replayError = signal<string | null>(null);
  private readonly replayVersion = signal(0);
  /** サーバー上の `.canlog` 経由でリプレイ中の実行 ID（ローカルファイル／フォールバック時は null）。 */
  private readonly serverReplayRunId = signal<string | null>(null);
  protected readonly isServerReplay = computed(
    () => this.isReplay() && this.serverReplayRunId() !== null,
  );
  /** `CanQueryController` が現在束縛すべき対象（ライブ管理実行・サーバーリプレイ・なし）。 */
  private readonly queryTarget = computed<CanQueryTarget>(
    () => {
      if (this.isReplay()) {
        const replayRunId = this.serverReplayRunId();
        return replayRunId !== null
          ? { kind: 'server-replay', runId: replayRunId }
          : { kind: 'none' };
      }
      if (this.externalMonitor() !== null) {
        return { kind: 'none' };
      }
      const runId = this.monitor.runId();
      const vis = this.visibility();
      if (!runId || (vis !== 'recording' && vis !== 'ended')) {
        return { kind: 'none' };
      }
      return { kind: 'live', runId };
    },
    { equal: sameQueryTarget },
  );

  /** 現在の表示が C++ `CanRingLog` または `.canlog` で裏付けられているか（WS `ring_log_backed` または `/can/summary` が正）。 */
  protected readonly hasServerRingLog = computed(() => {
    const target = this.queryTarget();
    if (target.kind === 'server-replay') {
      return true;
    }
    if (target.kind === 'none') {
      return !this.isReplay() && this.externalMonitor() === null && this.snapshot().ringLogBacked;
    }
    if (this.snapshot().ringLogBacked) {
      return true;
    }
    const qs = this.queryState();
    return (
      qs.runId === target.runId && qs.summaryFormat !== null && qs.retention?.available === true
    );
  });
  /** `CanQueryController`（保持統計・密度バケット・スクロールバック）を画面に反映する対象か。 */
  protected readonly isQueryBacked = computed(
    () => this.isServerReplay() || (!this.isReplay() && this.externalMonitor() === null),
  );

  /** リプレイ時のフォーカス仮想時刻（`?at=<ms>`）。 */
  protected readonly focusAtMs = signal<number | null>(null);
  private readonly focusRequestSeq = signal(0);
  /**
   * リプレイ時の現在カーソル仮想時刻（`?at=<ms>`・リプレイ切替・障害/失敗ジャンプで初期化され、
   * 行選択やバケットジャンプで更新、インスペクター閉鎖時は直前位置を保持する）。
   */
  protected readonly replayCursorAtMs = linkedSignal<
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

  /** ライブ実行またはリプレイ切替を識別するキー。 */
  private readonly activeSourceKey = computed(() =>
    this.isReplay() ? `replay:${this.replayVersion()}` : `live:${this.monitor.runId() ?? ''}`,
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

  /** 外部 SIL Kit レジストリ接続パネルの状態と入力。 */
  protected readonly externalPanelOpen = signal(false);
  protected readonly externalUri = signal('silkit://127.0.0.1:8500');
  protected readonly externalNetworks = signal('CAN1');
  protected readonly externalParticipantName = signal('');
  protected readonly externalBusy = signal(false);
  protected readonly externalActionError = linkedSignal<string, string | null>({
    source: this.activeSourceKey,
    computation: () => null,
  });
  private externalInputsDirty = false;

  /** CAN / J1939 シグナル定義（サーバー単位・ネットワーク単位）と選択行デコード状態。 */
  protected readonly codecPanelOpen = signal(false);
  protected readonly codecsAvailable = signal(true);
  protected readonly codecsUnavailableReason = signal<string | null>(null);
  protected readonly codecs = signal<readonly CanCodecInfo[]>([]);
  protected readonly codecsLoading = signal(false);
  protected readonly codecsBusy = signal(false);
  protected readonly codecError = signal<string | null>(null);
  protected readonly codecConflictDetail = signal<CanCodecConflictDetail | null>(null);
  protected readonly codecInvalidDetail = signal<CanCodecInvalidDetail | null>(null);
  private readonly codecRevision = signal(0);

  protected readonly decodeResult = signal<CanCodecDecodeResponse | null>(null);
  protected readonly decodeLoading = signal(false);
  protected readonly decodeError = signal<string | null>(null);

  /** 保存済み `.canlog` からの Vector ASC エクスポートパネルの状態。 */
  protected readonly exportPanelOpen = signal(false);
  protected readonly exportBusy = signal(false);
  protected readonly exportResult = signal<CanExportCreateResponse | null>(null);
  protected readonly exportError = signal<string | null>(null);

  /**
   * ASC エクスポート可能なサーバー側保存済み `.canlog` の実行 ID（不可時は null）。
   * サーバー `.canlog` リプレイ、または終了済みで保存済みタイムライン＋`/can/summary` で確認された `.canlog` を持つ実行のみ許可する。
   */
  protected readonly exportableRunId = computed<string | null>(() => {
    if (this.isReplay()) {
      return this.serverReplayRunId();
    }
    if (this.externalMonitor() !== null) {
      return null;
    }
    if (this.visibility() !== 'ended') {
      return null;
    }
    const runId = this.monitor.runId();
    const tlUrl = normalizeTimelineApiPath(this.server.session()?.timelineUrl ?? null);
    if (!runId || tlUrl !== `api/timeline/${runId}`) {
      return null;
    }
    const qs = this.queryState();
    if (
      qs.runId === runId &&
      qs.summaryFormat !== null &&
      qs.retention?.available === true &&
      qs.retention.recording === false
    ) {
      return runId;
    }
    return null;
  });

  /** ASC エクスポートボタンが無効な理由（有効時は null）。 */
  protected readonly exportDisabledReason = computed<string | null>(() => {
    if (this.exportableRunId() !== null) return null;
    if (this.externalMonitor() !== null) {
      return $localize`:@@canExportDisabledExternal:外部 CAN モニター接続には .canlog 記録がないためエクスポートできません。`;
    }
    if (this.isReplay()) {
      return $localize`:@@canExportDisabledInline:インラインまたはローカルのタイムラインには .canlog サイドカーがないためエクスポートできません。`;
    }
    if (this.isLiveRunning()) {
      return $localize`:@@canExportDisabledLive:実行を停止すると保存済み .canlog から ASC エクスポートできます。`;
    }
    return $localize`:@@canExportDisabledNoCanLog:保存済み .canlog 記録がある終了済み実行またはサーバーリプレイでのみエクスポートできます。`;
  });

  /** エクスポートパネルに表示する記録タイトル。 */
  protected readonly exportRecordingTitle = computed<string | null>(() =>
    this.isReplay() ? (this.replayModel()?.title ?? null) : (this.server.session()?.file ?? null),
  );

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

  private readonly codecCountsByNetwork = computed(() => {
    const counts = new Map<string, number>();
    for (const item of this.codecs()) {
      counts.set(item.network, (counts.get(item.network) ?? 0) + 1);
    }
    return counts;
  });

  protected readonly selectedBusCodecCount = computed(() => {
    const net = this.selectedFrame()?.network ?? this.activeJ1939Message()?.network ?? null;
    if (!net) return 0;
    return this.codecCountsByNetwork().get(net) ?? 0;
  });

  protected readonly snapshot = this.monitor.snapshot;
  protected readonly summary = this.monitor.summary;
  protected readonly externalMonitor = this.monitor.monitor;
  protected readonly isExternalActive = computed(() => {
    const state = this.externalMonitor()?.state;
    return state === 'connecting' || state === 'recording';
  });
  protected readonly externalErrorMessage = computed<string | null>(() => {
    const actionErr = this.externalActionError();
    if (actionErr) return actionErr;
    const ext = this.externalMonitor();
    if (ext?.state === 'failed') {
      return ext.error || $localize`外部 SIL Kit レジストリへの接続に失敗しました。`;
    }
    return null;
  });
  protected readonly hasUntimedFrames = computed(() =>
    this.displayFrames().some((frame) => frame.atMs === null),
  );
  protected readonly visibility = this.monitor.visibility;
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
  protected readonly newWhilePaused = this.monitor.newWhilePaused;

  /** サーバー履歴（scrollback）を表示中か。 */
  protected readonly isScrollback = computed(
    () =>
      !this.isReplay() &&
      this.externalMonitor() === null &&
      this.queryState().mode === 'scrollback',
  );

  /** 再構成 J1939 履歴（scrollback）を表示中か（`CanQueryController.j1939Mode` が正）。 */
  protected readonly isJ1939Scrollback = computed(
    () =>
      !this.isReplay() &&
      this.externalMonitor() === null &&
      this.queryState().j1939Mode === 'scrollback',
  );

  /** サーバーから取得した最新の保持・押し出しメタデータ（ローカルリプレイ・外部接続時は null）。 */
  protected readonly serverRetention = computed(() =>
    this.isQueryBacked() ? this.queryState().retention : null,
  );

  /** サーバーリングバッファに残っている最古時刻（ms）。 */
  protected readonly retentionOldestMs = computed<number | null>(() => {
    const r = this.serverRetention();
    if (!r) return null;
    if (r.oldest_ms !== null && Number.isFinite(r.oldest_ms)) return r.oldest_ms;
    if (r.oldest_at_ns !== null && Number.isFinite(r.oldest_at_ns)) return r.oldest_at_ns / 1e6;
    return null;
  });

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

  /**
   * Trace ストリームの動作モード（`viewKind` から独立し、`Trace → Latest` 切替で Raw クエリを誤発火させない）。
   */
  protected readonly traceStreamMode = computed<CanTraceStreamMode>(() => {
    if (this.mode() !== 'j1939') return 'raw';
    return this.hasServerRingLog() && !this.queryState().j1939Unsupported
      ? 'j1939-reconstructed'
      : 'j1939-degraded';
  });

  /**
   * J1939 Trace ビューで C++ バックエンドによる 1 メッセージ = 1 行再構成を使うか。
   * ライブ C++ リングまたはサーバー `.canlog` 裏付けで、バックエンドが未対応を返していないとき true。
   */
  protected readonly useReconstructedJ1939 = computed(
    () => this.viewKind() === 'trace' && this.traceStreamMode() === 'j1939-reconstructed',
  );

  /**
   * J1939 Trace ビューが縮退モード（単一フレームの 29-bit ID 解釈のみ・TP 再構成なし）で動作している理由。
   */
  protected readonly j1939DegradedReason = computed<
    'external-monitor' | 'inline-timeline' | 'unsupported-backend' | null
  >(() => {
    if (this.viewKind() !== 'trace' || this.mode() !== 'j1939') return null;
    if (this.externalMonitor() !== null) return 'external-monitor';
    if (this.isReplay()) {
      if (this.isServerReplay()) {
        if (!this.queryState().j1939Unsupported) return null;
        return this.queryState().j1939UnsupportedReason === 'inline-timeline'
          ? 'inline-timeline'
          : 'unsupported-backend';
      }
      return this.replayModel() !== null && !this.replayError() && !this.replayLoading()
        ? 'inline-timeline'
        : null;
    }
    if (this.hasServerRingLog()) {
      if (!this.queryState().j1939Unsupported) return null;
      return this.queryState().j1939UnsupportedReason === 'inline-timeline'
        ? 'inline-timeline'
        : 'unsupported-backend';
    }
    const vis = this.visibility();
    if (vis === 'recording' || vis === 'ended') {
      return 'unsupported-backend';
    }
    return null;
  });

  /** 密度バケット用のサーバー条件（再構成 J1939 モードでは TP.CM/TP.DT を落とさないよう元 PGN を渡さない）。 */
  private readonly bucketFilterParams = computed<CanFilterParams>(() => {
    if (this.traceStreamMode() === 'j1939-reconstructed') {
      const out: CanFilterParams = { extended: true };
      if (this.busFilter()) out.networks = [this.busFilter()];
      return out;
    }
    return this.serverFilterParams();
  });

  /** 再構成済み J1939 メッセージ一覧（デバウンス中も現在の UI フィルターに不一致な旧行を残さない）。 */
  protected readonly renderedJ1939Messages = computed<readonly CanJ1939MessageItem[]>(() => {
    if (!this.useReconstructedJ1939() || this.isJ1939FilterUnsatisfiable()) return [];
    return filterReconstructedJ1939Messages(
      this.queryState().j1939Messages,
      this.j1939FilterParams(),
      this.clientJ1939Predicate(),
    );
  });

  /** サーバー側のフレーム／J1939 メッセージ検索が実行中またはデバウンス待機中か。 */
  protected readonly isTraceQueryLoading = computed(() => {
    if (this.useReconstructedJ1939()) {
      const qs = this.queryState();
      return qs.j1939Loading || this.j1939SearchPending();
    }
    return this.isQueryBacked() && (this.queryState().loading || this.serverSearchPending());
  });

  /** サーバー側にまだ走査していない範囲が残っているか（残っている間は「該当なし」と断定しない）。 */
  protected readonly hasUnscannedTraceRange = computed(() => {
    if (this.useReconstructedJ1939()) {
      return !this.isJ1939FilterUnsatisfiable() && (this.hasServerOlder() || this.hasServerNewer());
    }
    return (
      this.isQueryBacked() &&
      !this.isFilterUnsatisfiable() &&
      (this.hasServerOlder() || this.hasServerNewer())
    );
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

  /** 現在の Trace 進捗状態（再構成 J1939 モードでは j1939Progress を参照）。 */
  protected readonly activeScanProgress = computed(() => {
    if (!this.isQueryBacked()) return null;
    return this.useReconstructedJ1939()
      ? this.queryState().j1939Progress
      : this.queryState().progress;
  });

  /** 要求範囲が押し出し済みか（再構成 J1939 モードも含む）。 */
  protected readonly activeRequestedEvicted = computed(
    () =>
      this.isQueryBacked() &&
      (this.useReconstructedJ1939()
        ? this.queryState().j1939RequestedEvicted
        : this.queryState().requestedEvicted),
  );

  /** 再構成 J1939 モードでの取得エラー。 */
  protected readonly j1939Error = computed<string | null>(() =>
    this.useReconstructedJ1939() ? this.queryState().j1939Error : null,
  );

  /** Raw CAN サーバークエリでの取得エラー。 */
  protected readonly rawQueryError = computed<string | null>(() =>
    !this.useReconstructedJ1939() && this.isQueryBacked() ? this.queryState().error : null,
  );

  /** 表示中のフレーム列（サーバーリプレイ / ローカルリプレイ / サーバー履歴 / ライブ 10 Hz スナップショット）。 */
  protected readonly displayFrames = computed<readonly CanFrame[]>(() => {
    if (this.isServerReplay()) return this.queryState().frames;
    if (this.isReplay()) return this.replayModel()?.frames ?? [];
    if (this.externalMonitor() === null && this.queryState().mode === 'scrollback') {
      return this.queryState().frames;
    }
    return this.throttledLive().frames;
  });

  /** サーバー側に現在の表示ウィンドウより古いフレーム／J1939 メッセージが存在し得るか。 */
  protected readonly hasServerOlder = computed(() => {
    if (this.useReconstructedJ1939()) {
      return !this.isJ1939FilterUnsatisfiable() && this.queryState().j1939HasOlder;
    }
    if (this.isFilterUnsatisfiable()) return false;
    if (this.isServerReplay()) return this.queryState().hasOlder;
    if (this.isReplay() || this.externalMonitor() !== null) return false;
    const runId = this.monitor.runId();
    const v = this.visibility();
    if (!runId || (v !== 'recording' && v !== 'ended')) return false;
    const qs = this.queryState();
    if (qs.mode === 'scrollback') return qs.hasOlder;
    const liveFrames = this.throttledLive().frames;
    const oldestAvailable = Math.max(1, qs.retention?.oldest_seq ?? 1);
    if (liveFrames.length > 0 && liveFrames[0].seq > oldestAvailable) return true;
    if (this.snapshot().clientEvicted > 0) return true;
    if (this.hasServerRingLog() && this.snapshot().serverTailEvicted > 0) return true;
    return (qs.retention?.retained_frames ?? 0) > liveFrames.length;
  });

  /** サーバー履歴表示中に新しい側のページがさらに残っているか。 */
  protected readonly hasServerNewer = computed(() => {
    if (this.useReconstructedJ1939()) {
      return !this.isJ1939FilterUnsatisfiable() && this.queryState().j1939HasNewer;
    }
    return (
      !this.isFilterUnsatisfiable() &&
      (this.isScrollback() || this.isServerReplay()) &&
      this.queryState().hasNewer
    );
  });

  /** クライアント 4,000 件ウィンドウを超える履歴がサーバーに存在し、フィルター時にサーバー検索すべきか。 */
  protected readonly hasDeepServerHistory = computed(() => {
    if (this.isServerReplay()) return true;
    if (this.isReplay() || this.externalMonitor() !== null) return false;
    const runId = this.monitor.runId();
    const v = this.visibility();
    if (!runId || (v !== 'recording' && v !== 'ended')) return false;
    if (this.isScrollback()) return true;
    if (this.snapshot().clientEvicted > 0) return true;
    if (this.hasServerRingLog() && this.snapshot().serverTailEvicted > 0) return true;
    const retention = this.serverRetention();
    return retention !== null && retention.retained_frames > this.throttledLive().frames.length;
  });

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

  /** いずれかのフィルターが入力・選択されているか。 */
  protected readonly hasActiveFilters = computed(() => hasActiveCanFilters(this.searchCriteria()));

  /** 現在のモードとフィルター条件に一致するかを判定する共通関数。 */
  private readonly frameMatcher = computed<CanFramePredicate>(() =>
    buildCanFrameMatcher(this.searchCriteria()),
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

  /** フォーカス時刻（`?at=<ms>`）に最も近い一致フレーム集合。 */
  protected readonly focusMatch = computed(() =>
    this.isReplay()
      ? findNearestFrameMatch(
          this.filteredFrames(),
          this.focusAtMs(),
          this.isServerReplay()
            ? { hasOlder: this.hasServerOlder(), hasNewer: this.hasServerNewer() }
            : undefined,
        )
      : null,
  );

  /** 再構成済み J1939 トレースでフォーカス時刻（`?at=<ms>`）に最も近いメッセージ集合。 */
  protected readonly focusJ1939Match = computed(() =>
    this.isReplay() && this.useReconstructedJ1939()
      ? findNearestJ1939MessageMatch(
          this.renderedJ1939Messages(),
          this.focusAtMs(),
          this.isServerReplay()
            ? { hasOlder: this.hasServerOlder(), hasNewer: this.hasServerNewer() }
            : undefined,
        )
      : null,
  );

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
    return this.isReplay() ? (this.replayModel()?.latest ?? []) : this.throttledLive().latest;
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
  protected readonly latestScopeKind = computed<
    'ring-full' | 'ring-evicted' | 'ws-tail' | 'inline-timeline' | null
  >(() => {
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
   * ローカル `.timeline.json` が隣接 `.canlog` サイドカーを持つため単体ファイル選択では
   * 全フレームを読み込めていない状態（特にインライン `can_frames` が空の場合）。
   */
  protected readonly localSidecarUnread = computed<{
    readonly totalFrames: number;
    readonly retainedFrames: number;
    readonly inlineFrames: number;
  } | null>(() => {
    if (!this.isReplay() || this.isServerReplay() || this.replayLoading() || this.replayError()) {
      return null;
    }
    const model = this.replayModel();
    if (!model || model.canLog === null) return null;
    if (model.frames.length >= model.canLog.retainedFrames) return null;
    return {
      totalFrames: model.canLog.totalFrames,
      retainedFrames: model.canLog.retainedFrames,
      inlineFrames: model.frames.length,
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
    if (this.isServerReplay() && (this.serverRetention()?.retained_frames ?? 0) > 0) {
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
    const maxFrame = this.throttledLive().maxAtMs;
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

  /** 欠落カウントの内訳（0 より大きい項目のみ）。 */
  protected readonly dropBreakdown = computed<readonly DropBreakdownItem[]>(() => {
    if (this.isServerReplay()) {
      const untimed = this.serverRetention()?.untimed_dropped ?? 0;
      return untimed > 0
        ? [{ key: 'untimed', label: $localize`時刻なし除外`, count: untimed }]
        : [];
    }
    if (this.isReplay()) {
      const dropped = this.replayModel()?.dropped;
      if (!dropped || dropped.total <= 0) return [];
      const items: DropBreakdownItem[] = [];
      if (dropped.limit > 0) {
        items.push({ key: 'buffer', label: $localize`記録上限超過`, count: dropped.limit });
      }
      if (dropped.untimed > 0) {
        items.push({ key: 'untimed', label: $localize`時刻なし除外`, count: dropped.untimed });
      }
      return items;
    }
    const snap = this.snapshot();
    const summaryDrops = snap.summary?.dropped;
    const clientDropped = snap.clientDropped;
    const items: DropBreakdownItem[] = [];
    if ((summaryDrops?.queue ?? 0) > 0) {
      items.push({ key: 'queue', label: $localize`キュー超過`, count: summaryDrops!.queue });
    }
    if ((summaryDrops?.stream ?? 0) > 0) {
      items.push({ key: 'stream', label: $localize`ストリーム欠落`, count: summaryDrops!.stream });
    }
    if ((summaryDrops?.untimed ?? 0) > 0) {
      items.push({ key: 'untimed', label: $localize`時刻なし除外`, count: summaryDrops!.untimed });
    }
    if (!snap.ringLogBacked && (summaryDrops?.buffer ?? 0) > 0) {
      items.push({
        key: 'buffer',
        label: $localize`サーバーバッファ上限`,
        count: summaryDrops!.buffer,
      });
    }
    if (clientDropped > 0) {
      items.push({
        key: 'client',
        label: $localize`クライアント遅延スキップ`,
        count: clientDropped,
      });
    }
    return items;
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
      if (this.replayLoading()) return $localize`読み込み中`;
      if (this.replayError()) return $localize`読み込みエラー`;
      return $localize`リプレイ`;
    }
    const ext = this.externalMonitor();
    if (ext) {
      switch (ext.state) {
        case 'connecting':
          return $localize`外部接続中`;
        case 'recording':
          return $localize`外部監視中`;
        case 'failed':
          return $localize`接続失敗`;
        case 'ended':
          return $localize`切断済み`;
      }
    }
    const v: CanVisibilityState = this.visibility();
    switch (v) {
      case 'unattached':
        return $localize`未接続`;
      case 'not-recording':
        return $localize`記録オフ`;
      case 'waiting':
        return $localize`待機中`;
      case 'recording':
        return $localize`記録中`;
      case 'ended':
        return $localize`実行終了`;
    }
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

  /** 選択中フレームに対応するタイムライン API パス（リプレイ元 URL または現在の実行のタイムライン）。 */
  protected readonly inspectorTimelineUrl = computed<string | null>(() => {
    if (this.isReplay()) {
      return this.replayModel()?.sourceUrl ?? null;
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

  /** Run 画面（`/`）のタイムラインへ直接 Router 遷移できるか（現在のセッションと一致する場合）。 */
  protected readonly canOpenInRunTimeline = computed(() => {
    const target = this.inspectorTimelineUrl();
    const sessionUrl = normalizeTimelineApiPath(this.server.session()?.timelineUrl ?? null);
    const atMs = this.selectedInspectorAtMs();
    return target !== null && sessionUrl !== null && target === sessionUrl && atMs !== null;
  });

  /** 選択中フレーム／メッセージの時刻を別タブのスタンドアロン時間の軸ページで開く URL。 */
  protected readonly standaloneTimelineHref = computed<string | null>(() => {
    const atMs = this.selectedInspectorAtMs();
    const target = this.inspectorTimelineUrl();
    if (atMs === null || !target) return null;
    return buildStandaloneTimelineUrl(target, this.language.current, atMs);
  });

  /** 選択中 J1939 メッセージの現在詳細レスポンス（seq が一致するときのみ有効）。 */
  protected readonly selectedJ1939Detail = computed(() => {
    const msg = this.selectedJ1939Message();
    const qs = this.queryState();
    if (!msg || qs.j1939DetailSeq !== msg.seq) return null;
    return qs.j1939Detail;
  });

  protected readonly selectedJ1939DetailLoading = computed(() => {
    const msg = this.selectedJ1939Message();
    const qs = this.queryState();
    return msg !== null && qs.j1939DetailSeq === msg.seq && qs.j1939DetailLoading;
  });

  protected readonly selectedJ1939DetailError = computed(() => {
    const msg = this.selectedJ1939Message();
    const qs = this.queryState();
    return msg !== null && qs.j1939DetailSeq === msg.seq ? qs.j1939DetailError : null;
  });

  /** 現在の再構成一覧内に存在する選択中 J1939 メッセージ（ライブ更新で即座に最新化される）。 */
  private readonly selectedJ1939ListMessage = computed<CanJ1939MessageItem | null>(() => {
    const sel = this.selectedJ1939Message();
    if (!sel) return null;
    return this.queryState().j1939Messages.find((m) => m.seq === sel.seq) ?? null;
  });

  /** 選択中 J1939 メッセージの最新メタデータ（ライブ一覧の最新値 → 詳細レスポンス → 選択時スナップショット）。 */
  protected readonly activeJ1939Message = computed<CanJ1939MessageItem | null>(() => {
    const msg = this.selectedJ1939Message();
    if (!msg) return null;
    return this.selectedJ1939ListMessage() ?? this.selectedJ1939Detail()?.message ?? msg;
  });

  protected readonly tableRegionLabel = computed(() =>
    this.viewKind() === 'latest' ? $localize`ID 別最新 CAN 値一覧` : $localize`CAN トレース一覧`,
  );

  protected readonly defaultRenderWindow = DEFAULT_RENDER_WINDOW;
  protected readonly formatTime = formatTimeMs;
  protected readonly formatDelta = formatDeltaMs;
  protected readonly destText = formatCanDestText;
  protected readonly j1939DestText = formatJ1939DestText;
  protected readonly j1939LengthText = formatJ1939LengthText;
  protected readonly j1939FullDataSpaced = formatJ1939FullDataSpaced;
  protected readonly j1939TransportLabel = j1939TransportLabel;
  protected readonly j1939StatusLabel = j1939StatusLabel;
  protected readonly j1939StatusSeverity = j1939StatusSeverity;

  /**
   * 選択中行（Raw フレームまたは完了済み J1939 メッセージ）に対するシグナルデコード要求の単一導出。
   * 値同値性により、内容不変な `j1939Messages` サイレント更新で再 POST しない。
   */
  private readonly activeDecodeTarget = computed<ActiveDecodeTarget>(
    () => {
      const sel = this.selection();
      if (sel === null) return { kind: 'none' };
      const sourceKey = this.activeSourceKey();
      const rev = this.codecRevision();
      const available = this.codecsAvailable();
      const busCodecCount = this.selectedBusCodecCount();

      if (sel.kind === 'j1939-message') {
        const j1939 = this.activeJ1939Message();
        if (j1939 === null || j1939.status !== 'complete') {
          // Q3 ガード: 未完了転送は物理値デコードを行わず、インスペクター側で転送状態のみ表示する
          return { kind: 'none' };
        }
        if (busCodecCount === 0) return { kind: 'none' };
        if (!available) return { kind: 'unavailable', reason: this.codecsUnavailableReason() };
        const dataHex = (j1939.data ?? '').replace(/\s+/g, '');
        const request: CanCodecDecodeJ1939Request = {
          kind: 'j1939',
          network: j1939.network,
          pgn: j1939.pgn,
          sa: j1939.sa,
          da: j1939.da,
          transport: j1939.transport,
          status: j1939.status,
          expected_length: j1939.expected_length,
          data: dataHex,
        };
        const key = `${sourceKey}|${rev}|j1939|${j1939.seq}|${j1939.network}|${j1939.pgn ?? ''}|${j1939.sa}|${j1939.da ?? ''}|${j1939.transport}|${j1939.status}|${j1939.expected_length}|${dataHex}`;
        return { kind: 'decode', key, request };
      }

      const frame = sel.frame;
      if (busCodecCount === 0) return { kind: 'none' };
      if (!available) return { kind: 'unavailable', reason: this.codecsUnavailableReason() };
      const j = frame.j1939;
      const decodeAsSingleJ1939 =
        this.mode() === 'j1939' &&
        j !== null &&
        !frame.rtr &&
        !frame.fd &&
        j.pgn !== 0xec00 &&
        j.pgn !== 0xeb00;
      const dataHex = frame.dataHex.replace(/\s+/g, '');
      if (decodeAsSingleJ1939) {
        const expectedLength = Math.floor(dataHex.length / 2);
        const request: CanCodecDecodeJ1939Request = {
          kind: 'j1939',
          network: frame.network,
          pgn: j.pgn,
          sa: j.sa,
          da: j.da,
          transport: 'single',
          status: 'complete',
          expected_length: expectedLength,
          data: dataHex,
        };
        const key = `${sourceKey}|${rev}|j1939-frame|${frame.seq}|${frame.network}|${j.pgn}|${j.sa}|${j.da ?? ''}|single|complete|${expectedLength}|${dataHex}`;
        return { kind: 'decode', key, request };
      }
      const request: CanCodecDecodeRawRequest = {
        kind: 'raw',
        network: frame.network,
        can_id: frame.id,
        extended: frame.extended,
        rtr: frame.rtr,
        data: dataHex,
      };
      const key = `${sourceKey}|${rev}|raw|${frame.seq}|${frame.network}|${frame.id}|${frame.extended ? 1 : 0}|${frame.rtr ? 1 : 0}|${dataHex}`;
      return { kind: 'decode', key, request };
    },
    { equal: sameDecodeTarget },
  );

  constructor() {
    const stopQuerySub = this.queryController.subscribe((next) => this.queryState.set(next));
    this.destroyRef.onDestroy(() => {
      this.replayVersion.update((v) => v + 1);
      stopQuerySub();
      this.codecListSlot.abort();
      this.codecActionSlot.abort();
      this.decodeSlot.abort();
      this.exportSlot.abort();
      this.clearScrollIntent();
      this.clearLiveThrottleTimer();
      this.liveSummaryRefresh.clearTimer();
      this.liveLatestRefresh.clearTimer();
      this.liveJ1939Refresh.clearTimer();
      this.clearServerFilterTimer();
      this.clearJ1939FilterTimer();
      this.queryController.dispose();
    });

    // ASC エクスポート対象 Run が切り替わった・無効になった際に進行中リクエストと結果・パネル開閉をリセットする
    effect(() => {
      const targetRunId = this.exportableRunId();
      if (targetRunId !== this.lastExportRunId) {
        this.lastExportRunId = targetRunId;
        this.exportSlot.abort();
        this.exportResult.set(null);
        this.exportError.set(null);
        this.exportBusy.set(false);
        if (targetRunId === null) {
          this.exportPanelOpen.set(false);
        }
      }
    });

    // 初回表示時および WebSocket 再接続時に登録済み CAN/J1939 シグナル定義一覧を同期する
    effect(() => {
      const authBlocked = this.auth.rejected() && !this.auth.token();
      const connState = this.server.connectionState();
      if (authBlocked) return;
      if (!this.codecInitRequested) {
        this.codecInitRequested = true;
        this.codecWasOpen = connState === 'open';
        void this.refreshCodecs({ silent: true });
        return;
      }
      if (connState === 'open' && !this.codecWasOpen) {
        this.codecWasOpen = true;
        if (this.codecHadDisconnect || !this.codecsLoaded) {
          this.codecHadDisconnect = false;
          void this.refreshCodecs({ silent: true });
        }
        return;
      }
      if (connState !== 'open') {
        if (this.codecWasOpen) {
          this.codecHadDisconnect = true;
        }
        this.codecWasOpen = false;
      }
    });

    // 選択行（Raw フレームまたは完了済み J1939 メッセージ）のシグナルデコード。
    // `activeDecodeTarget` の値変化時のみ発火し、選択切替・閉鎖・Run 切替・定義更新・破棄時に進行中を中断する。
    effect((onCleanup) => {
      const target = this.activeDecodeTarget();
      onCleanup(() => {
        this.decodeSlot.abort();
      });

      if (target.kind === 'none') {
        this.decodeResult.set(null);
        this.decodeLoading.set(false);
        this.decodeError.set(null);
        return;
      }
      if (target.kind === 'unavailable') {
        this.decodeResult.set(null);
        this.decodeLoading.set(false);
        this.decodeError.set(target.reason);
        return;
      }
      this.runRowDecode(target.request);
    });

    // ライブ表示中のみ watch_can を購読し、リプレイ中は unwatch_can で停止する（DestroyRef を増やさない）
    effect((onCleanup) => {
      if (this.isReplay()) return;
      const stopWatch = this.monitor.watchManual();
      onCleanup(() => stopWatch());
    });

    // 未編集の入力欄は接続中の外部モニター設定へ同期する
    effect(() => {
      const ext = this.externalMonitor();
      if (ext !== null && !this.externalInputsDirty) {
        this.externalUri.set(ext.registry_uri);
        this.externalNetworks.set(ext.networks.join(', '));
        this.externalParticipantName.set(ext.participant_name ?? '');
      }
    });

    // 単一 `queryTarget` 投影に基づいて `CanQueryController` 束縛・タイマークリア・ライブ概要同期を一元化する
    effect(() => {
      const target = this.queryTarget();
      const targetChanged = !sameQueryTarget(this.lastQueryTarget, target);
      this.lastQueryTarget = target;

      if (target.kind === 'none') {
        if (targetChanged && !this.isProbingCurrentReplay()) {
          this.resetQueryTimersAndKeys();
          this.queryController.setRun(null);
        }
        return;
      }

      if (target.kind === 'server-replay') {
        // probeServerReplay が先に setRun(runId) → refreshSummary() → 初期クエリを発行済みのため、
        // 同一 runId の再束縛・重複 /can/summary 発行を避ける。
        if (this.queryController.state().runId !== target.runId) {
          this.resetQueryTimersAndKeys();
          this.queryController.setRun(target.runId);
        }
        return;
      }

      const runChanged = this.queryController.state().runId !== target.runId;
      if (targetChanged || runChanged) {
        this.resetQueryTimersAndKeys();
      }
      this.queryController.setRun(target.runId);

      const vis = this.visibility();
      const tlReady =
        normalizeTimelineApiPath(this.server.session()?.timelineUrl ?? null) ===
        `api/timeline/${target.runId}`
          ? 'tl'
          : 'no-tl';
      const overviewKey = `${target.runId}:${vis}:${tlReady}`;
      if (overviewKey !== this.lastFetchedOverviewKey) {
        this.lastFetchedOverviewKey = overviewKey;
        const filter = untracked(() => this.bucketFilterParams());
        const initialTotal = untracked(() =>
          Math.max(this.summary()?.total_frames ?? 0, this.throttledLive().frames.length),
        );
        this.triggerLiveSummaryRefresh(
          initialTotal > 0 ? `${target.runId}:${vis}:${initialTotal}` : null,
        );
        void this.queryController.loadBuckets(filter);
      }
    });

    // クライアント保持上限を超える長期記録（およびサーバーリプレイ）でフィルターが変わったらサーバー側クエリと密度バーを更新する
    effect(() => {
      this.queryTarget();
      const deep = this.hasDeepServerHistory();
      const queryBacked = this.isQueryBacked();
      const isTraceView = this.viewKind() === 'trace';
      const reconstructedJ1939 = this.traceStreamMode() === 'j1939-reconstructed';
      const bucketFilter = this.bucketFilterParams();
      const searchKey = this.searchCriteriaKey();
      const activeFilters = this.hasActiveFilters();
      const unsatisfiable = this.isFilterUnsatisfiable();
      const filterKey = JSON.stringify(bucketFilter);
      const isServerRep = this.isServerReplay();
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
          untracked(() => this.queryController.state().runId !== null)
        ) {
          this.pendingBucketsRefresh = true;
          if (!unsatisfiable) {
            this.serverFilterTimer = setTimeout(() => {
              this.serverFilterTimer = null;
              this.pendingBucketsRefresh = false;
              void this.queryController.loadBuckets(this.bucketFilterParams());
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
          untracked(() => this.queryController.state().runId !== null)
        ) {
          this.pendingBucketsRefresh = true;
          if (!unsatisfiable) {
            this.serverFilterTimer = setTimeout(() => {
              this.serverFilterTimer = null;
              this.pendingBucketsRefresh = false;
              void this.queryController.loadBuckets(this.bucketFilterParams());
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
          void this.queryController.loadBuckets(bucketFilter);
        }
        return;
      }
      if (!activeFilters && !untracked(() => this.isScrollback()) && !isServerRep) {
        // ライブ末尾復帰後にフィルターを解除した場合も、密度バーを無フィルターへ戻す
        const refreshBuckets = this.pendingBucketsRefresh;
        this.clearServerFilterTimer();
        if (refreshBuckets) {
          void this.queryController.loadBuckets(bucketFilter);
        }
        return;
      }

      // 条件変更直後に古い検索リクエストを即座にキャンセルし、遅延応答で新しい状態を上書きしない
      const refreshBuckets = this.pendingBucketsRefresh;
      this.clearServerFilterTimer();
      this.queryController.cancel();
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
        if (this.isLiveRunning() && !this.pausedFollow()) {
          this.monitor.pauseFollow(this.externalMonitor() !== null ? null : this.simTime.simMs());
        }
        this.renderWindow.set(MAX_WINDOW_ROWS);
        const currentFilter = this.serverFilterParams();
        const currentPredicate = this.clientFramePredicate();
        const replayAtMs =
          this.isServerReplay() && !this.hasPendingRawJump() ? this.focusAtMs() : null;
        if (replayAtMs !== null) {
          this.requestFocusTimeScroll();
          void this.queryController.jumpToTime(replayAtMs, {
            filter: currentFilter,
            predicate: currentPredicate,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
          if (!exitedReconstructedJ1939) {
            this.clearScrollIntent();
          }
          void this.queryController.queryLatest(currentFilter, { predicate: currentPredicate });
        }
        if (shouldRefreshBuckets) {
          void this.queryController.loadBuckets(this.bucketFilterParams());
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
        this.viewKind() !== 'trace' ||
        this.mode() !== 'j1939' ||
        !this.hasServerRingLog() ||
        target.kind === 'none'
      ) {
        this.clearJ1939FilterTimer();
        this.lastJ1939QueryKey = null;
        return;
      }
      const runId = target.runId;
      const vis = this.visibility();
      // ライブ接続直後の grpc-connecting や、実行終了で .canlog が登録されたタイミング（timelineUrl 付与）では自動再試行する
      const varsState = this.variablesState().status;
      const timelineReady =
        target.kind === 'live' &&
        this.server.session()?.timelineUrl !== null &&
        this.server.session()?.timelineUrl !== undefined;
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
          : Math.max(
              this.summary()?.total_frames ?? 0,
              this.serverRetention()?.total_frames ?? 0,
              this.throttledLive().frames.length,
            );
      if (totalFrames <= 0) {
        return;
      }
      const params = this.j1939FilterParams();
      const unsatisfiable = this.isJ1939FilterUnsatisfiable();
      const dataQuery = this.dataFilter().trim();
      const retryStage = qs.j1939Unsupported
        ? `retry:${varsState}:${vis}:${timelineReady ? 'tl' : 'no-tl'}`
        : !qs.j1939Loaded && qs.j1939Error !== null && (vis === 'ended' || timelineReady)
          ? `err-retry:${vis}:${timelineReady ? 'tl' : 'no-tl'}`
          : 'ok';
      const queryKey = this.formatJ1939QueryKey(
        runId,
        params,
        dataQuery,
        unsatisfiable,
        retryStage,
      );
      if (queryKey === this.lastJ1939QueryKey) return;
      const wasSameRun =
        this.lastJ1939QueryKey !== null &&
        this.lastJ1939QueryKey.startsWith(`[${JSON.stringify(runId)},`);
      this.lastJ1939QueryKey = queryKey;
      this.clearJ1939FilterTimer();
      this.liveJ1939Refresh.clearTimer();
      this.queryController.cancelJ1939();
      if (unsatisfiable) return;

      const executeQuery = () => {
        const curParams = untracked(() => this.j1939FilterParams());
        const curPred = untracked(() => this.clientJ1939Predicate());
        if (target.kind === 'live') {
          const curRun = this.monitor.runId();
          const curVis = this.visibility();
          const curTl = this.server.session()?.timelineUrl ? 'tl' : 'no-tl';
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.serverRetention()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          if (curRun) {
            this.liveJ1939Refresh.markExecuted(
              `${curRun}:${curVis}:${curTl}:${curTotal}:${queryKey}`,
            );
          }
        }
        const atMs = untracked(() => (target.kind === 'server-replay' ? this.focusAtMs() : null));
        if (atMs !== null) {
          this.requestFocusTimeScroll();
          void this.queryController.jumpJ1939ToTime(atMs, {
            filter: curParams,
            predicate: curPred,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
          this.clearScrollIntent();
          void this.queryController.queryJ1939Latest(curParams, { predicate: curPred });
        }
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

    // 再構成 J1939 トレース: ライブ実行中はフレーム総数の増加・終了・timelineUrl 登録に合わせて無点滅更新する
    // `queryState().j1939Refreshing` でサイレント更新の再入（自爆キャンセル）を抑止する。
    effect(() => {
      const target = this.queryTarget();
      if (target.kind !== 'live' || !this.useReconstructedJ1939()) {
        this.liveJ1939Refresh.clearTimer();
        if (target.kind !== 'live') {
          this.liveJ1939Refresh.reset();
        }
        return;
      }
      if (this.isJ1939FilterUnsatisfiable() || this.j1939SearchPending()) {
        this.liveJ1939Refresh.clearTimer();
        return;
      }
      const qs = this.queryState();
      if (!qs.j1939Loaded || qs.j1939Loading || qs.j1939Refreshing) return;
      if (this.pausedFollow() || this.isJ1939Scrollback()) {
        this.liveJ1939Refresh.clearTimer();
        return;
      }
      const vis = this.visibility();
      const timelineReady = Boolean(this.server.session()?.timelineUrl);
      const totalFrames = Math.max(
        this.summary()?.total_frames ?? 0,
        this.serverRetention()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      if (totalFrames <= 0) return;
      const tlTag = timelineReady ? 'tl' : 'no-tl';
      const targetKey = `${target.runId}:${vis}:${tlTag}:${totalFrames}:${this.lastJ1939QueryKey ?? ''}`;
      if (targetKey === this.liveJ1939Refresh.lastKey) return;
      if (qs.j1939Error !== null && targetKey === this.liveJ1939Refresh.lastAttemptKey) return;

      const runRefresh = (key: string) => {
        this.liveJ1939Refresh.markExecuted(key);
        void this.queryController.queryJ1939Latest(
          untracked(() => this.j1939FilterParams()),
          {
            predicate: untracked(() => this.clientJ1939Predicate()),
            silent: true,
          },
        );
      };

      this.liveJ1939Refresh.schedule(
        vis === 'ended' || timelineReady,
        () => untracked(() => runRefresh(targetKey)),
        () => {
          const curTarget = this.queryTarget();
          const curQs = this.queryState();
          if (
            curTarget.kind !== 'live' ||
            !this.useReconstructedJ1939() ||
            this.pausedFollow() ||
            this.isJ1939Scrollback() ||
            this.isJ1939FilterUnsatisfiable() ||
            this.j1939SearchPending() ||
            curQs.j1939Loading ||
            curQs.j1939Refreshing
          ) {
            return;
          }
          const curVis = this.visibility();
          const curTl = this.server.session()?.timelineUrl ? 'tl' : 'no-tl';
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.serverRetention()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          if (curTotal <= 0) return;
          const curKey = `${curTarget.runId}:${curVis}:${curTl}:${curTotal}:${this.lastJ1939QueryKey ?? ''}`;
          if (curKey === this.liveJ1939Refresh.lastKey) return;
          runRefresh(curKey);
        },
      );
    });

    // 再構成 J1939 インスペクター: 開いている行（例: in_progress → complete）がライブ更新されたら構成フレームも無点滅再取得する
    effect(() => {
      const sel = this.selectedJ1939Message();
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
      if (this.isReplay()) {
        this.replayCursorAtMs.set(Number.isFinite(latest.at_ms) ? latest.at_ms : null);
      }
      untracked(() => {
        void this.queryController.loadJ1939Detail(latest.seq, { silent: true });
      });
    });

    // ライブ追従中の WS バーストを最大 10 Hz（100 ms 間隔）に集約する。
    // 一時停止・再開・クリア・実行切替・終了は即時反映し操作の応答性を損なわない。
    effect(() => {
      const runId = this.monitor.runId();
      const frames = this.monitor.displayFrames();
      const latest = this.monitor.displayLatest();
      const maxAtMs = this.monitor.displayMaxAtMs();
      const paused = this.monitor.pausedFollow();
      const running = this.isLiveRunning();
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
      if (!this.isLiveRunning() && untracked(() => this.monitor.pausedFollow())) {
        untracked(() => this.monitor.resumeFollow());
      }
    });

    // サーバーリプレイで ID 別最新値ビューが開かれたときだけ `/can/latest` を遅延取得する（初回 Trace 読み込みの競合を避ける）
    effect(() => {
      if (!this.isServerReplay() || this.viewKind() !== 'latest') return;
      if ((this.serverRetention()?.retained_frames ?? 0) <= 0) return;
      const qs = this.queryState();
      if (qs.latestLoaded || qs.latestLoading || qs.latestError !== null) return;
      untracked(() => {
        void this.queryController.loadLatest();
      });
    });

    // ライブまたは終了済みの C++ リング裏付け実行で Trace ビュー表示中も保持・押し出し統計（`serverRetention`）を追従更新する
    effect(() => {
      this.liveSummaryTick();
      const target = this.queryTarget();
      if (target.kind !== 'live' || !this.hasServerRingLog() || this.viewKind() !== 'trace') {
        this.liveSummaryRefresh.clearTimer();
        if (target.kind !== 'live') {
          this.liveSummaryRefresh.reset();
        }
        return;
      }
      const vis = this.visibility();
      const liveTotal = Math.max(
        this.summary()?.total_frames ?? 0,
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
            this.viewKind() !== 'trace'
          ) {
            return;
          }
          const curVis = this.visibility();
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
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
      if (target.kind !== 'live' || !this.hasServerRingLog() || this.viewKind() !== 'latest') {
        this.liveLatestRefresh.clearTimer();
        if (target.kind !== 'live') {
          this.liveLatestRefresh.reset();
        }
        return;
      }
      const vis = this.visibility();
      const totalFrames = Math.max(
        this.summary()?.total_frames ?? 0,
        this.serverRetention()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      if (totalFrames <= 0) {
        this.liveLatestRefresh.clearTimer();
        return;
      }
      const qs = this.queryState();
      if (this.pausedFollow() && qs.latestLoaded) {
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
            void this.queryController.loadLatest();
          });
        },
        () => {
          const curTarget = this.queryTarget();
          if (
            curTarget.kind !== 'live' ||
            !this.hasServerRingLog() ||
            this.viewKind() !== 'latest' ||
            (this.pausedFollow() && this.queryState().latestLoaded)
          ) {
            return;
          }
          const curVis = this.visibility();
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.serverRetention()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          if (curTotal <= 0) return;
          const curKey = `${curTarget.runId}:${curVis}:${curTotal}`;
          if (this.queryState().latestLoaded && curKey === this.liveLatestRefresh.lastKey) return;
          this.liveLatestRefresh.markExecuted(curKey);
          void this.queryController.loadLatest();
        },
      );
    });

    // クエリ引数（?timeline=&at=&view=&mode=）からリプレイ表示・フォーカス・表示モードを復元する
    this.route?.queryParamMap
      .pipe(
        takeUntilDestroyed(),
        switchMap((params) => {
          const viewParam = parseCanViewParam(params.get('view'));
          if (viewParam) this.viewKind.set(viewParam);
          const modeParam = parseCanModeParam(params.get('mode'));
          if (modeParam) {
            this.mode.set(modeParam);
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
            if (nextAt !== null) this.requestFocusTimeScroll();
            else this.clearScrollIntent();
            if (this.isServerReplay()) {
              if (viewParam === 'latest') {
                this.ensureServerLatestLoaded({ retryOnError: true });
              }
              if (this.traceStreamMode() === 'j1939-reconstructed') {
                if (this.viewKind() === 'trace') {
                  const runId = untracked(() => this.serverReplayRunId());
                  if (nextAt !== null) {
                    this.jumpJ1939ServerReplayTo(nextAt);
                  } else {
                    this.clearJ1939FilterTimer();
                    if (this.isJ1939FilterUnsatisfiable()) {
                      this.queryController.cancelJ1939();
                    } else {
                      void this.queryController.queryJ1939Latest(this.j1939FilterParams(), {
                        predicate: this.clientJ1939Predicate(),
                      });
                    }
                    if (runId !== null) {
                      this.syncLastJ1939QueryKey(runId);
                    }
                  }
                }
              } else {
                const prevFilterKey = this.lastServerFilterKey;
                const hadPendingBuckets = this.pendingBucketsRefresh;
                this.clearServerFilterTimer();
                const nextBucketFilter = untracked(() => this.bucketFilterParams());
                const nextFilterKey = JSON.stringify(nextBucketFilter);
                const bucketsDirty = nextFilterKey !== prevFilterKey || hadPendingBuckets;
                this.lastServerFilterKey = nextFilterKey;
                this.lastSearchCriteriaKey = untracked(() => this.searchCriteriaKey());
                this.lastReconstructedJ1939 = false;
                this.lastDeepServerHistory = true;
                if (this.isFilterUnsatisfiable()) {
                  this.queryController.cancel();
                  this.pendingBucketsRefresh = bucketsDirty;
                } else {
                  if (nextAt !== null) {
                    this.jumpServerReplayTo(nextAt);
                  } else {
                    this.renderWindow.set(MAX_WINDOW_ROWS);
                    void this.queryController.queryLatest(this.serverFilterParams(), {
                      predicate: this.clientFramePredicate(),
                    });
                  }
                  if (bucketsDirty) {
                    void this.queryController.loadBuckets(nextBucketFilter);
                  }
                }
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
          if (nextAt !== null) this.requestFocusTimeScroll();
          else this.clearScrollIntent();
          return this.replayLoader.fetchRawFromUrl(rawTimeline).pipe(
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
      if (this.hasPendingRawJump()) return;
      const atMs = this.focusAtMs();
      const model = this.replayModel();
      const reqSeq = this.focusRequestSeq();
      if (atMs === null || !model) return;
      const currentMode = this.mode();
      const serverBacked = this.isServerReplay();
      const focusRetired = this.focusRetiredRequestKey === this.buildFocusRequestKey(atMs, reqSeq);
      if (this.useReconstructedJ1939()) {
        if (this.queryState().j1939Loading) return;
        const msgs = this.renderedJ1939Messages();
        const match = this.focusJ1939Match();
        if (!match) {
          const sel = untracked(() => this.selection());
          if (sel?.kind === 'trace-frame') {
            this.selection.set(null);
            this.queryController.clearJ1939Detail();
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
          untracked(() => this.selectJ1939Message(msgs[match.primaryIndex], { fromFocus: true }));
          this.requestFocusTimeScroll();
        }
        return;
      }
      if (serverBacked && this.queryState().loading) return;
      const filtered = this.filteredFrames();
      const match = this.focusMatch();
      if (!match) {
        if (currentMode === 'j1939') {
          const sel = untracked(() => this.selection());
          if (sel?.kind === 'trace-frame' && !sel.frame.extended) {
            this.selection.set(null);
            this.queryController.clearJ1939Detail();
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
        if (untracked(() => this.renderWindow()) < needed) {
          this.renderWindow.set(needed);
        }
        this.focusAppliedKey = key;
        this.queryController.clearJ1939Detail();
        this.selection.set({ kind: 'trace-frame', frame: filtered[match.primaryIndex] });
        this.requestFocusTimeScroll();
      }
    });

    // 仮想スクロールの描画範囲更新（初回アタッチ含む）に合わせてヘッダー位置とスクロール追従を同期する
    effect((onCleanup) => {
      const viewport = this.traceViewport();
      if (!viewport) return;
      const sub = viewport.renderedRangeStream.subscribe(() => {
        this.syncTraceHeaderOffset();
        this.traceRangeTick.update((v) => v + 1);
      });
      onCleanup(() => sub.unsubscribe());
    });

    // ライブ追従・リプレイ時刻フォーカス・J1939→Raw 構成フレームジャンプのスクロールを単一の調停パスで実行する
    afterRenderEffect(() => {
      if (this.viewKind() === 'latest') {
        return;
      }

      const isJ1939 = this.useReconstructedJ1939();
      const rowCount = isJ1939 ? this.renderedJ1939Messages().length : this.renderedFrames().length;
      const viewport = this.traceViewport();
      this.scrollIntentTick();
      this.traceRangeTick();
      const qs = this.queryState();
      const replay = this.isReplay();
      const replayMatch = replay ? (isJ1939 ? this.focusJ1939Match() : this.focusMatch()) : null;
      if (replay) {
        this.focusRequestSeq();
      }
      if (this.scrollIntent.kind === 'raw-seq' && (isJ1939 || (!qs.loading && rowCount === 0))) {
        this.clearScrollIntent();
      } else if (this.scrollIntent.kind === 'focus-time' && !replay) {
        this.clearScrollIntent();
      }
      if (!viewport || rowCount === 0) return;

      viewport.checkViewportSize();
      const vpSize = viewport.getViewportSize();
      this.applyTraceScrollIntent(viewport, vpSize, isJ1939, rowCount, qs, replay, replayMatch);
    });
  }

  protected setViewKind(next: CanViewKind): void {
    if (next !== 'trace' && this.hasPendingRawJump()) {
      this.clearScrollIntent();
    }
    this.viewKind.set(next);
    if (next === 'latest') {
      this.ensureServerLatestLoaded({ retryOnError: true });
    }
  }

  protected retryLatest(): void {
    this.ensureServerLatestLoaded({ retryOnError: true });
  }

  protected setMode(next: CanTraceMode): void {
    if (this.mode() !== next && this.hasPendingRawJump()) {
      this.clearScrollIntent();
    }
    this.mode.set(next);
    this.clearIncompatibleSelectionForMode(next);
  }

  protected setFormatFilter(value: string): void {
    if (value === 'all' || value === 'std' || value === 'ext') {
      this.formatFilter.set(value);
    }
  }

  protected setJ1939DestMode(value: string): void {
    if (value === 'all' || value === 'specific' || value === 'global' || value === 'none') {
      this.j1939DestMode.set(value);
    }
  }

  protected openFilePicker(): void {
    this.fileInput()?.nativeElement.click();
  }

  protected async onFileSelected(event: Event): Promise<void> {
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
    this.clearScrollIntent();

    if (this.route?.snapshot.queryParamMap.has('timeline')) {
      void this.router?.navigate(['/can'], {
        queryParams: { timeline: null, at: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }

    const result = await this.replayLoader.loadFromFile(file);
    if (seq !== this.fileLoadSeq || this.replaySourceKind() !== 'file') return;
    this.applyReplayLoadResult(result, 'file');
  }

  protected returnToLive(): void {
    this.cancelUrlLoad$.next();
    this.fileLoadSeq += 1;
    this.clearReplayState();
    void this.router?.navigate(['/can'], {
      queryParams: { timeline: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  protected focusAtFailure(): void {
    const at = this.replayModel()?.failureAtMs ?? null;
    if (at !== null) this.focusReplayAt(at);
  }

  protected focusAtFault(fault: CanReplayFault): void {
    this.focusReplayAt(fault.effectiveStartMs ?? fault.requestedStartMs);
  }

  private focusReplayAt(atMs: number): void {
    if (!Number.isFinite(atMs) || atMs < 0) return;
    this.viewKind.set('trace');
    this.focusAppliedKey = null;
    this.focusRetiredRequestKey = null;
    this.requestFocusTimeScroll();
    this.focusAtMs.set(atMs);
    this.focusRequestSeq.update((v) => v + 1);
    if (this.isServerReplay()) {
      if (this.useReconstructedJ1939()) this.jumpJ1939ServerReplayTo(atMs);
      else this.jumpServerReplayTo(atMs);
    }
  }

  protected openTimelineAt(atMs: number | null): void {
    if (atMs === null || !Number.isFinite(atMs) || atMs < 0) return;
    void this.router?.navigate(['/'], { queryParams: { at: atMs } });
  }

  protected isFocusNearest(frame: CanFrame): boolean {
    return this.focusMatch()?.nearestSeqs.has(frame.seq) ?? false;
  }

  protected isJ1939FocusNearest(msg: CanJ1939MessageItem): boolean {
    return this.focusJ1939Match()?.nearestSeqs.has(msg.seq) ?? false;
  }

  protected toggleCodecPanel(): void {
    const nextOpen = !this.codecPanelOpen();
    this.codecPanelOpen.set(nextOpen);
    if (nextOpen && !this.codecsLoaded && !this.codecsLoading()) {
      void this.refreshCodecs();
    }
  }

  protected toggleExportPanel(): void {
    if (this.exportableRunId() === null) {
      this.exportPanelOpen.set(false);
      return;
    }
    this.exportPanelOpen.update((open) => !open);
  }

  protected closeExportPanel(): void {
    this.exportPanelOpen.set(false);
  }

  protected async runCanExport(request: CanExportCreateRequest): Promise<void> {
    const runId = this.exportableRunId();
    if (!runId || this.exportBusy()) return;
    const token = this.exportSlot.begin();
    this.exportBusy.set(true);
    this.exportError.set(null);
    this.exportResult.set(null);
    try {
      const resp = await this.guiClient.createCanExport(runId, request, { signal: token.signal });
      if (!token.isCurrent() || this.exportableRunId() !== runId) return;
      this.exportResult.set(resp);
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      this.exportError.set(errorMessage(err));
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.exportBusy.set(false);
      }
    }
  }

  protected async registerCodec(request: CanCodecRegisterRequest): Promise<void> {
    if (this.codecsBusy()) return;
    const token = this.codecActionSlot.begin();
    this.codecsBusy.set(true);
    this.clearCodecErrors();
    try {
      await this.guiClient.registerCanCodec(request, { signal: token.signal });
      if (!token.isCurrent()) return;
      await this.refreshCodecs();
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      this.applyCodecActionError(err);
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.codecsBusy.set(false);
      }
    }
  }

  protected async unregisterCodec(request: CanCodecUnregisterRequest): Promise<void> {
    if (this.codecsBusy()) return;
    const token = this.codecActionSlot.begin();
    this.codecsBusy.set(true);
    this.clearCodecErrors();
    try {
      await this.guiClient.unregisterCanCodec(request, { signal: token.signal });
      if (!token.isCurrent()) return;
      await this.refreshCodecs();
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      this.applyCodecActionError(err);
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.codecsBusy.set(false);
      }
    }
  }

  private async refreshCodecs(options: { silent?: boolean } = {}): Promise<void> {
    const token = this.codecListSlot.begin();
    this.codecsLoading.set(true);
    try {
      const resp = await this.guiClient.listCanCodecs(undefined, { signal: token.signal });
      if (!token.isCurrent()) return;
      this.codecsLoaded = true;
      this.codecsAvailable.set(resp.available);
      this.codecsUnavailableReason.set(resp.reason);
      this.codecs.set(resp.items);
      this.codecRevision.update((v) => v + 1);
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      if (isCanCodecUnavailableError(err)) {
        this.codecsLoaded = true;
        this.codecsAvailable.set(false);
        this.codecsUnavailableReason.set(errorMessage(err));
      } else if (!options.silent) {
        this.codecError.set(errorMessage(err));
      }
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.codecsLoading.set(false);
      }
    }
  }

  private runRowDecode(request: CanCodecDecodeRequest): void {
    const token = this.decodeSlot.begin();
    this.decodeLoading.set(true);
    this.decodeError.set(null);
    this.decodeResult.set(null);
    void this.guiClient
      .decodeCanRow(request, { signal: token.signal })
      .then((res) => {
        if (!token.isCurrent()) return;
        this.decodeResult.set(res);
        this.decodeLoading.set(false);
      })
      .catch((err: unknown) => {
        if (!token.isCurrent() || isAbortError(err)) return;
        this.decodeLoading.set(false);
        if (isCanCodecUnavailableError(err)) {
          this.codecsAvailable.set(false);
          this.codecsUnavailableReason.set(errorMessage(err));
        }
        this.decodeError.set(errorMessage(err));
      })
      .finally(() => {
        token.release();
      });
  }

  private clearCodecErrors(): void {
    this.codecError.set(null);
    this.codecConflictDetail.set(null);
    this.codecInvalidDetail.set(null);
  }

  private applyCodecActionError(err: unknown): void {
    if (isCanCodecUnavailableError(err)) {
      this.codecsAvailable.set(false);
      this.codecsUnavailableReason.set(errorMessage(err));
      return;
    }
    const conflict = extractCanCodecConflictDetail(err);
    if (conflict && conflict.conflicts.length > 0) {
      this.codecConflictDetail.set(conflict);
      this.codecError.set(errorMessage(err));
      return;
    }
    const invalid = extractCanCodecInvalidDetail(err);
    if (invalid) {
      this.codecInvalidDetail.set(invalid);
      this.codecError.set(errorMessage(err));
      return;
    }
    this.codecError.set(errorMessage(err));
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
    this.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.queryController.returnToLive();
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
    this.monitor.resumeFollow();
    if (this.useReconstructedJ1939() && !this.isJ1939FilterUnsatisfiable()) {
      void this.queryController.queryJ1939Latest(this.j1939FilterParams(), {
        predicate: this.clientJ1939Predicate(),
        silent: true,
      });
    }
  }

  protected toggleExternalPanel(): void {
    this.externalPanelOpen.update((open) => !open);
  }

  protected onExternalUriInput(value: string): void {
    this.externalInputsDirty = true;
    this.externalUri.set(value);
  }

  protected onExternalNetworksInput(value: string): void {
    this.externalInputsDirty = true;
    this.externalNetworks.set(value);
  }

  protected onExternalNameInput(value: string): void {
    this.externalInputsDirty = true;
    this.externalParticipantName.set(value);
  }

  protected async connectExternal(): Promise<void> {
    const uri = this.externalUri().trim();
    const networks = [
      ...new Set(
        this.externalNetworks()
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    ];
    if (!uri) {
      this.externalActionError.set(
        $localize`Registry URI を入力してください（例: silkit://127.0.0.1:8500）。`,
      );
      return;
    }
    if (networks.length === 0) {
      this.externalActionError.set(
        $localize`監視する CAN ネットワーク名を 1 つ以上入力してください。`,
      );
      return;
    }
    const name = this.externalParticipantName().trim();
    this.externalActionError.set(null);
    this.externalBusy.set(true);
    try {
      await this.monitor.startExternalMonitor({
        registry_uri: uri,
        networks,
        ...(name ? { participant_name: name } : {}),
      });
      this.externalInputsDirty = false;
    } catch (error) {
      this.externalActionError.set(errorMessage(error));
    } finally {
      this.externalBusy.set(false);
    }
  }

  protected async disconnectExternal(): Promise<void> {
    this.externalActionError.set(null);
    this.externalBusy.set(true);
    try {
      await this.monitor.stopExternalMonitor();
    } catch (error) {
      this.externalActionError.set(errorMessage(error));
    } finally {
      this.externalBusy.set(false);
    }
  }

  protected returnToLiveTail(): void {
    this.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.queryController.returnToLive();
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
    if (this.monitor.pausedFollow()) {
      this.monitor.resumeFollow();
    }
    if (this.useReconstructedJ1939() && !this.isJ1939FilterUnsatisfiable()) {
      void this.queryController.queryJ1939Latest(this.j1939FilterParams(), {
        predicate: this.clientJ1939Predicate(),
        silent: true,
      });
    }
  }

  protected clearBuffer(): void {
    this.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.queryController.returnToLive();
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
    this.monitor.clear();
  }

  protected clearFilters(): void {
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
    if (this.useReconstructedJ1939()) {
      if (this.isJ1939FilterUnsatisfiable() || this.queryState().j1939Loading) return;
      this.clearJ1939FilterTimer();
      if (this.isLiveRunning() && !this.pausedFollow()) {
        this.monitor.pauseFollow(this.simTime.simMs());
      }
      if (this.hasServerOlder()) {
        void this.queryController.loadJ1939Older();
      }
      return;
    }
    if (this.hiddenEarlierCount() > 0) {
      this.renderWindow.update((n) => n + RENDER_WINDOW_STEP);
      return;
    }
    if (this.hasServerOlder() && !this.queryState().loading) {
      this.triggerServerLoadOlder();
    }
  }

  protected loadNewer(): void {
    if (this.useReconstructedJ1939()) {
      this.clearJ1939FilterTimer();
      if (this.isJ1939FilterUnsatisfiable() || this.queryState().j1939Loading) return;
      if (this.hasServerNewer()) {
        void this.queryController.loadJ1939Newer();
      }
      return;
    }
    const wasPending = this.serverSearchPending();
    const shouldRefreshBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    if (this.isFilterUnsatisfiable()) return;
    if (wasPending && (this.isScrollback() || this.isServerReplay())) {
      const filter = this.serverFilterParams();
      const predicate = this.clientFramePredicate();
      this.renderWindow.set(MAX_WINDOW_ROWS);
      void this.queryController.queryLatest(filter, { predicate });
      if (shouldRefreshBuckets) {
        void this.queryController.loadBuckets(this.bucketFilterParams());
      }
      return;
    }
    if (this.hasServerNewer() && !this.queryState().loading) {
      void this.queryController.loadNewer();
    }
  }

  protected jumpToBucketMs(targetMs: number): void {
    if (!this.isQueryBacked()) return;
    this.clearScrollIntent();
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    if (this.isLiveRunning() && !this.pausedFollow()) {
      this.monitor.pauseFollow(this.simTime.simMs());
    }
    if (this.isServerReplay()) {
      this.replayCursorAtMs.set(targetMs);
    }
    this.viewKind.set('trace');
    if (this.useReconstructedJ1939()) {
      if (this.isJ1939FilterUnsatisfiable()) return;
      const target = untracked(() => this.queryTarget());
      void this.queryController.jumpJ1939ToTime(targetMs, {
        filter: this.j1939FilterParams(),
        predicate: this.clientJ1939Predicate(),
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
      if (target.kind !== 'none') {
        this.syncLastJ1939QueryKey(target.runId);
      }
      return;
    }
    this.renderWindow.set(MAX_WINDOW_ROWS);
    if (this.isFilterUnsatisfiable()) return;
    void this.queryController.jumpToTime(targetMs, {
      filter: this.serverFilterParams(),
      predicate: this.clientFramePredicate(),
    });
  }

  protected cancelScan(): void {
    this.queryController.cancel();
    this.queryController.cancelJ1939();
  }

  protected retryRawQuery(): void {
    if (this.useReconstructedJ1939() || !this.isQueryBacked() || this.isFilterUnsatisfiable()) {
      return;
    }
    this.clearServerFilterTimer();
    const filter = this.serverFilterParams();
    const predicate = this.clientFramePredicate();
    const atMs = this.isServerReplay() ? this.focusAtMs() : null;
    if (atMs !== null) {
      this.requestFocusTimeScroll();
      void this.queryController.jumpToTime(atMs, {
        filter,
        predicate,
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
    } else {
      void this.queryController.queryLatest(filter, { predicate });
    }
  }

  protected retryJ1939(): void {
    if (!this.useReconstructedJ1939() || this.isJ1939FilterUnsatisfiable()) return;
    this.clearJ1939FilterTimer();
    const atMs = this.isServerReplay() ? this.focusAtMs() : null;
    if (atMs !== null) {
      this.requestFocusTimeScroll();
      void this.queryController.jumpJ1939ToTime(atMs, {
        filter: this.j1939FilterParams(),
        predicate: this.clientJ1939Predicate(),
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
    } else {
      void this.queryController.queryJ1939Latest(this.j1939FilterParams(), {
        predicate: this.clientJ1939Predicate(),
      });
    }
  }

  protected resetRenderWindow(): void {
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
  }

  protected selectFrame(frame: CanFrame): void {
    this.queryController.clearJ1939Detail();
    this.selection.set({ kind: 'trace-frame', frame });
    if (this.isReplay()) {
      this.retireCurrentReplayFocus();
      this.replayCursorAtMs.set(
        frame.atMs !== null && Number.isFinite(frame.atMs) ? frame.atMs : null,
      );
    }
  }

  protected selectLatestRow(row: CanLatestRow): void {
    this.queryController.clearJ1939Detail();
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
      this.retireCurrentReplayFocus();
      const at = row.entry.latestFrame.atMs;
      this.replayCursorAtMs.set(at !== null && Number.isFinite(at) ? at : null);
    }
  }

  protected selectJ1939Message(
    msg: CanJ1939MessageItem,
    options: { fromFocus?: boolean } = {},
  ): void {
    this.lastJ1939DetailSyncSig = j1939DetailSyncSig(msg);
    this.selection.set({ kind: 'j1939-message', message: msg });
    if (this.isReplay()) {
      if (!options.fromFocus) {
        this.retireCurrentReplayFocus();
      }
      this.replayCursorAtMs.set(Number.isFinite(msg.at_ms) ? msg.at_ms : null);
    }
    void this.queryController.loadJ1939Detail(msg.seq);
  }

  protected jumpToRawConstituentFrame(cf: CanJ1939ConstituentFrame): void {
    const raw = cf.frame;
    const rawFrame = queryItemToCanFrame(raw);
    const prevFilterKey = this.lastServerFilterKey;
    const hadPendingBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.clearFilters();
    this.viewKind.set('trace');
    this.mode.set('raw');
    this.lastJ1939DetailSyncSig = null;
    this.queryController.clearJ1939Detail();
    this.selection.set({ kind: 'trace-frame', frame: rawFrame });
    if (this.isReplay()) {
      this.replayCursorAtMs.set(
        raw.at_ms !== null && Number.isFinite(raw.at_ms) ? raw.at_ms : null,
      );
      this.markCurrentReplayFocusApplied();
    }
    const nextBucketFilter = untracked(() => this.bucketFilterParams());
    const nextFilterKey = JSON.stringify(nextBucketFilter);
    this.lastSearchCriteriaKey = untracked(() => this.searchCriteriaKey());
    this.lastServerFilterKey = nextFilterKey;
    this.lastReconstructedJ1939 = false;
    if (
      (nextFilterKey !== prevFilterKey || hadPendingBuckets) &&
      untracked(() => this.isQueryBacked() && this.queryController.state().runId !== null)
    ) {
      void this.queryController.loadBuckets(nextBucketFilter);
    }
    if (this.isLiveRunning() && !this.pausedFollow()) {
      this.monitor.pauseFollow(this.simTime.simMs());
    }
    this.requestRawSeqScroll(raw.seq);

    // すでにライブ末尾ウィンドウに該当 seq が入っていれば再フェッチせずそのままスクロールする
    if (!this.isServerReplay() && !this.isScrollback()) {
      const liveFrames = untracked(() => this.throttledLive().frames);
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

    this.renderWindow.set(MAX_WINDOW_ROWS);
    void this.queryController.jumpToSeq(raw.seq, {
      filter: {},
      contextBefore: 25,
    });
  }

  protected closeInspector(): void {
    if (this.isReplay()) {
      this.retireCurrentReplayFocus();
    }
    this.selection.set(null);
    this.queryController.clearJ1939Detail();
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
    this.syncTraceHeaderOffset();
    if (this.viewKind() !== 'trace') return;
    const el = this.traceViewport()?.elementRef.nativeElement;
    if (!el) return;
    const top = el.scrollTop;
    const nearBottom = el.scrollHeight - el.clientHeight - top < 24;
    const scrolledUp = top < this.lastScrollTop - 4;
    if (this.isLiveRunning() && !nearBottom && scrolledUp && !this.pausedFollow()) {
      this.monitor.pauseFollow(this.externalMonitor() !== null ? null : this.simTime.simMs());
    }
    if (
      this.isQueryBacked() &&
      top <= 8 &&
      scrolledUp &&
      (this.useReconstructedJ1939() || this.hiddenEarlierCount() === 0) &&
      this.hasServerOlder() &&
      !this.isTraceQueryLoading()
    ) {
      if (this.useReconstructedJ1939()) {
        this.loadEarlier();
      } else {
        this.triggerServerLoadOlder();
      }
    }
    this.lastScrollTop = top;
  }

  private triggerServerLoadOlder(): void {
    const wasPending = this.serverSearchPending();
    const shouldRefreshBuckets = this.pendingBucketsRefresh;
    this.clearServerFilterTimer();
    if (this.isLiveRunning() && !this.pausedFollow()) {
      this.monitor.pauseFollow(this.simTime.simMs());
    }
    this.renderWindow.set(MAX_WINDOW_ROWS);
    if (this.isFilterUnsatisfiable()) return;
    const filter = this.serverFilterParams();
    const predicate = this.clientFramePredicate();
    if (this.isScrollback() || this.isServerReplay()) {
      if (wasPending) {
        void this.queryController.queryLatest(filter, { predicate });
        if (shouldRefreshBuckets) {
          void this.queryController.loadBuckets(filter);
        }
        return;
      }
      void this.queryController.loadOlder();
      return;
    }
    const filteredLive = this.filteredFrames();
    if ((Object.keys(filter).length > 0 || predicate !== undefined) && filteredLive.length === 0) {
      void this.queryController.queryLatest(filter, { predicate });
      return;
    }
    void this.queryController.loadOlder(filteredLive, { filter, predicate });
  }

  protected syncTraceHeaderOffset(): void {
    const offset = this.traceViewport()?.getOffsetToRenderedContentStart() ?? 0;
    if (offset !== untracked(() => this.traceHeaderOffsetPx())) {
      this.traceHeaderOffsetPx.set(offset);
    }
  }

  private buildFocusRequestKey(atMs: number, reqSeq: number): string {
    return `${untracked(() => this.replayVersion())}:${atMs}:${reqSeq}`;
  }

  private buildFocusKey(
    kind: 'j1939' | 'server' | 'inline',
    mode: CanTraceMode,
    atMs: number,
    reqSeq: number,
  ): string {
    return `${this.buildFocusRequestKey(atMs, reqSeq)}:${kind}:${mode}`;
  }

  private retireCurrentReplayFocus(): void {
    const focusAt = untracked(() => this.focusAtMs());
    if (focusAt === null) return;
    const reqSeq = untracked(() => this.focusRequestSeq());
    this.focusRetiredRequestKey = this.buildFocusRequestKey(focusAt, reqSeq);
  }

  private clearIncompatibleSelectionForMode(nextMode: CanTraceMode): void {
    if (nextMode !== 'j1939') return;
    const sel = untracked(() => this.selection());
    if (
      sel !== null &&
      (sel.kind === 'trace-frame' || sel.kind === 'latest-row') &&
      !sel.frame.extended
    ) {
      this.selection.set(null);
      this.queryController.clearJ1939Detail();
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

  private markCurrentReplayFocusApplied(): void {
    const focusAt = untracked(() => this.focusAtMs());
    if (focusAt === null) return;
    const reqSeq = untracked(() => this.focusRequestSeq());
    const kind = untracked(() => this.isServerReplay()) ? 'server' : 'inline';
    const mode = untracked(() => this.mode());
    this.focusAppliedKey = this.buildFocusKey(kind, mode, focusAt, reqSeq);
  }

  private hasPendingRawJump(): boolean {
    return this.scrollIntent.kind === 'raw-seq';
  }

  private requestFocusTimeScroll(): void {
    this.clearScrollRetryTimer();
    this.scrollIntent = { kind: 'focus-time', retries: 0 };
    untracked(() => this.scrollIntentTick.update((v) => v + 1));
  }

  private requestRawSeqScroll(seq: number): void {
    this.clearScrollRetryTimer();
    this.scrollIntent = { kind: 'raw-seq', seq, retries: 0 };
    untracked(() => this.scrollIntentTick.update((v) => v + 1));
  }

  private clearScrollIntent(): void {
    this.clearScrollRetryTimer();
    this.scrollIntent = { kind: 'none' };
  }

  private clearScrollRetryTimer(): void {
    if (this.scrollRetryTimer !== null) {
      clearTimeout(this.scrollRetryTimer);
      this.scrollRetryTimer = null;
    }
  }

  private scheduleScrollRetry(): void {
    if (this.scrollRetryTimer !== null || this.scrollIntent.kind === 'none') {
      return;
    }
    if (this.scrollIntent.retries >= MAX_FOCUS_SCROLL_RETRIES) {
      this.clearScrollIntent();
      return;
    }
    this.scrollIntent.retries += 1;
    this.scrollRetryTimer = setTimeout(() => {
      this.scrollRetryTimer = null;
      if (this.scrollIntent.kind !== 'none') {
        this.traceRangeTick.update((v) => v + 1);
      }
    }, FOCUS_SCROLL_RETRY_MS);
  }

  private applyTraceScrollIntent(
    viewport: CdkVirtualScrollViewport,
    vpSize: number,
    isJ1939: boolean,
    rowCount: number,
    qs: CanQueryState,
    replay: boolean,
    replayMatch: { readonly primaryIndex: number } | null,
  ): void {
    const intent = this.scrollIntent;
    switch (intent.kind) {
      case 'raw-seq': {
        if (isJ1939) {
          this.clearScrollIntent();
          this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
          return;
        }
        if (qs.loading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const rows = this.renderedFrames();
        const targetIdx = rows.findIndex((f) => f.seq === intent.seq);
        if (targetIdx < 0) {
          this.clearScrollIntent();
          this.syncTraceHeaderOffset();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rows.length, targetIdx);
        if (settled) {
          const matched = rows[targetIdx];
          if (matched) this.selection.set({ kind: 'trace-frame', frame: matched });
          this.clearScrollIntent();
        }
        return;
      }

      case 'focus-time': {
        if (!replay) {
          this.clearScrollIntent();
          this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
          return;
        }
        const serverLoading = this.isServerReplay() && (isJ1939 ? qs.j1939Loading : qs.loading);
        if (!replayMatch || serverLoading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const renderedIdx = isJ1939
          ? replayMatch.primaryIndex
          : replayMatch.primaryIndex - (this.filteredFrames().length - rowCount);
        if (renderedIdx < 0 || renderedIdx >= rowCount) {
          this.scheduleScrollRetry();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rowCount, renderedIdx);
        if (settled) {
          this.clearScrollIntent();
        }
        return;
      }

      case 'none': {
        this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
        return;
      }
    }
  }

  private applyLiveTailScroll(
    viewport: CdkVirtualScrollViewport,
    isJ1939: boolean,
    rowCount: number,
    replay: boolean,
  ): void {
    if (replay) {
      this.syncTraceHeaderOffset();
      return;
    }
    const scrollbackActive = isJ1939 ? this.isJ1939Scrollback() : this.isScrollback();
    if (!this.isLiveRunning() || this.pausedFollow() || scrollbackActive) {
      this.syncTraceHeaderOffset();
      return;
    }
    const el = viewport.elementRef.nativeElement;
    const targetBottom = Math.max(
      0,
      el.scrollHeight - el.clientHeight,
      rowCount * CAN_TRACE_ROW_PX + CAN_TRACE_HEADER_PX - el.clientHeight,
    );
    if (targetBottom > 0) {
      viewport.scrollToOffset(targetBottom);
    }
    this.lastScrollTop = el.scrollTop;
    this.syncTraceHeaderOffset();
  }

  private clearLiveThrottleTimer(): void {
    if (this.liveThrottleTimer !== null) {
      clearTimeout(this.liveThrottleTimer);
      this.liveThrottleTimer = null;
    }
  }

  private triggerLiveSummaryRefresh(key: string | null): void {
    this.liveSummaryRefresh.markExecuted(key);
    this.liveSummaryInFlight = true;
    void this.queryController.refreshSummary().finally(() => {
      this.liveSummaryInFlight = false;
      this.liveSummaryTick.update((n) => n + 1);
    });
  }

  private scrollViewportToRowIndex(
    viewport: CdkVirtualScrollViewport,
    vpSize: number,
    rowCount: number,
    renderedIdx: number,
  ): boolean {
    const el = viewport.elementRef.nativeElement;
    const range = viewport.getRenderedRange();
    if (vpSize <= 0 || viewport.getDataLength() !== rowCount || range.end <= range.start) {
      this.scheduleScrollRetry();
      return false;
    }
    const headerHeight =
      el.querySelector('thead')?.getBoundingClientRect().height || CAN_TRACE_HEADER_PX;
    const visibleBodyHeight = Math.max(CAN_TRACE_ROW_PX, vpSize - headerHeight);
    const rawTarget = Math.max(
      0,
      renderedIdx * CAN_TRACE_ROW_PX - Math.max(0, (visibleBodyHeight - CAN_TRACE_ROW_PX) / 2),
    );
    const spacerMaxScroll = Math.max(0, rowCount * CAN_TRACE_ROW_PX - vpSize);
    const requiredSpacerScroll = Math.min(rawTarget, spacerMaxScroll);
    const actualMaxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (requiredSpacerScroll > 0 && actualMaxScroll + CAN_TRACE_ROW_PX < requiredSpacerScroll) {
      this.scheduleScrollRetry();
      return false;
    }
    const expectedMaxScroll = Math.max(0, rowCount * CAN_TRACE_ROW_PX + headerHeight - vpSize);
    const clampedTarget = Math.min(rawTarget, Math.max(expectedMaxScroll, actualMaxScroll));
    this.lastScrollTop = Math.min(clampedTarget, actualMaxScroll);
    viewport.scrollToOffset(clampedTarget);
    this.lastScrollTop = el.scrollTop;
    this.syncTraceHeaderOffset();
    const settled = clampedTarget <= 1 || Math.abs(el.scrollTop - clampedTarget) <= 4;
    const retries =
      this.scrollIntent.kind === 'none' ? MAX_FOCUS_SCROLL_RETRIES : this.scrollIntent.retries;
    if (settled || retries >= MAX_FOCUS_SCROLL_RETRIES) {
      return true;
    }
    this.scheduleScrollRetry();
    return false;
  }

  private clearServerFilterTimer(): void {
    if (this.serverFilterTimer !== null) {
      clearTimeout(this.serverFilterTimer);
      this.serverFilterTimer = null;
    }
    this.pendingBucketsRefresh = false;
    if (untracked(() => this.serverSearchPending())) {
      this.serverSearchPending.set(false);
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

  protected j1939DataPreview(msg: CanJ1939MessageItem): string {
    if (msg.status !== 'complete') return '';
    return formatJ1939DataPreview(msg.data, 32);
  }

  private jumpServerReplayTo(atMs: number): void {
    this.clearServerFilterTimer();
    this.renderWindow.set(MAX_WINDOW_ROWS);
    if (this.isFilterUnsatisfiable()) return;
    void this.queryController.jumpToTime(atMs, {
      filter: this.serverFilterParams(),
      predicate: this.clientFramePredicate(),
      contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
    });
  }

  private formatJ1939QueryKey(
    runId: string,
    params: CanJ1939MessageFilterParams,
    dataQuery: string,
    unsatisfiable: boolean,
    retryStage: string,
  ): string {
    return JSON.stringify([runId, params, dataQuery, unsatisfiable, retryStage]);
  }

  private syncLastJ1939QueryKey(runId: string): void {
    this.lastJ1939QueryKey = this.formatJ1939QueryKey(
      runId,
      untracked(() => this.j1939FilterParams()),
      untracked(() => this.dataFilter().trim()),
      untracked(() => this.isJ1939FilterUnsatisfiable()),
      'ok',
    );
  }

  private jumpJ1939ServerReplayTo(atMs: number): void {
    this.clearJ1939FilterTimer();
    const runId = untracked(() => this.serverReplayRunId());
    if (this.isJ1939FilterUnsatisfiable()) {
      this.queryController.cancelJ1939();
      if (runId !== null && untracked(() => this.viewKind() === 'trace')) {
        this.syncLastJ1939QueryKey(runId);
      }
      return;
    }
    void this.queryController.jumpJ1939ToTime(atMs, {
      filter: this.j1939FilterParams(),
      predicate: this.clientJ1939Predicate(),
      contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
    });
    if (runId !== null && untracked(() => this.viewKind() === 'trace')) {
      this.syncLastJ1939QueryKey(runId);
    }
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
    this.clearServerFilterTimer();
    this.probingReplayVersion = version;
    this.serverReplayRunId.set(null);
    this.queryController.setRun(null);
    this.queryController.setRun(runId);
    void this.queryController
      .refreshSummary()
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
          this.queryController.setRun(null);
          callbacks?.onFallback();
          return;
        }
        callbacks?.onServerReady();
        this.serverReplayRunId.set(runId);
        const bucketFilter = untracked(() => this.bucketFilterParams());
        const filter = untracked(() => this.serverFilterParams());
        const predicate = untracked(() => this.clientFramePredicate());
        const unsatisfiable = untracked(() => this.isFilterUnsatisfiable());
        this.lastServerFilterKey = JSON.stringify(bucketFilter);
        this.lastSearchCriteriaKey = untracked(() => this.searchCriteriaKey());
        this.lastReconstructedJ1939 = untracked(
          () => this.traceStreamMode() === 'j1939-reconstructed',
        );
        this.lastDeepServerHistory = true;
        if (resp.retention.retained_frames > 0) {
          this.renderWindow.set(MAX_WINDOW_ROWS);
          void this.queryController.loadBuckets(bucketFilter);
          if (untracked(() => this.viewKind()) === 'latest') {
            void this.queryController.loadLatest();
          }
          if (untracked(() => this.traceStreamMode() === 'j1939-reconstructed')) {
            // 専用 J1939 effect が serverReplayRunId 更新を受けて `/can/j1939/messages` を自動取得する
            return;
          }
          if (unsatisfiable) return;
          const atMs = untracked(() => this.focusAtMs());
          if (atMs !== null) {
            this.requestFocusTimeScroll();
            void this.queryController.jumpToTime(atMs, {
              filter,
              predicate,
              contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
            });
          } else {
            void this.queryController.queryLatest(filter, { predicate });
          }
        }
      })
      .finally(() => {
        if (this.probingReplayVersion === version) {
          this.probingReplayVersion = null;
        }
      });
  }

  private ensureServerLatestLoaded(options: { retryOnError?: boolean } = {}): void {
    if (!this.hasServerRingLog()) return;
    if (this.isServerReplay()) {
      if ((this.serverRetention()?.retained_frames ?? 0) <= 0) return;
    } else {
      const total = Math.max(
        this.summary()?.total_frames ?? 0,
        this.serverRetention()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      if (total <= 0) return;
    }
    const qs = this.queryState();
    if (qs.latestLoaded || qs.latestLoading) return;
    if (qs.latestError !== null && !options.retryOnError) return;
    if (!this.isReplay()) {
      const runId = this.monitor.runId();
      const vis = this.visibility();
      const total = Math.max(
        this.summary()?.total_frames ?? 0,
        this.serverRetention()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      if (runId) {
        this.liveLatestRefresh.markExecuted(`${runId}:${vis}:${total}`);
      }
    }
    void this.queryController.loadLatest();
  }

  private isProbingCurrentReplay(): boolean {
    return (
      this.probingReplayVersion !== null &&
      this.probingReplayVersion === untracked(() => this.replayVersion()) &&
      untracked(() => this.replaySourceKind()) === 'url'
    );
  }

  private resetQueryTimersAndKeys(): void {
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.liveSummaryRefresh.reset();
    this.liveLatestRefresh.reset();
    this.liveJ1939Refresh.reset();
    this.lastFetchedOverviewKey = null;
    this.liveSummaryInFlight = false;
    this.lastJ1939QueryKey = null;
    this.lastServerFilterKey = JSON.stringify(untracked(() => this.bucketFilterParams()));
    this.lastSearchCriteriaKey = untracked(() => this.searchCriteriaKey());
    this.lastReconstructedJ1939 = untracked(() => this.traceStreamMode() === 'j1939-reconstructed');
    this.lastDeepServerHistory = false;
    this.clearScrollIntent();
  }

  private resetQueryForReplayTransition(): void {
    this.probingReplayVersion = null;
    this.resetQueryTimersAndKeys();
    this.serverReplayRunId.set(null);
    this.queryController.setRun(null);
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
    this.clearScrollIntent();
  }
}
