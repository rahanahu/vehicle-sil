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
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CAN_FLAG_RTR,
  CanFilterParams,
  CanFrame,
  CanFramePredicate,
  CanJ1939ConstituentFrame,
  CanJ1939FrameRole,
  CanJ1939MessageFilterParams,
  CanJ1939MessageItem,
  CanJ1939MessagePredicate,
  CanJ1939MessageStatus,
  CanLatestEntry,
  CanQueryFrameItem,
  CanQueryState,
  CanVisibilityState,
  DEFAULT_CAN_QUERY_PAGE_SIZE,
  MAX_WINDOW_ROWS,
  createCanQueryController,
  createLazyCanFrame,
  errorMessage,
  formatCanDataHex,
  isCanLatestStale,
  isRunActive,
  parseCanHexId,
} from '@vehicle-sil/gui-client';
import { EMPTY, Subject, map, switchMap, takeUntil } from 'rxjs';
import { AuthToken } from '../core/auth/auth-token';
import { LanguageChoice } from '../core/i18n/language-choice';
import { CanMonitor } from '../core/session/can-monitor';
import { GUI_CLIENT, readableSignal } from '../core/session/gui-client';
import { ServerConnection } from '../core/session/server-connection';
import { SimulationTime } from '../core/session/simulation-time';
import { CanDensityBar } from './can-density-bar';
import { CanFaultBanner } from './can-fault-banner';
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

/** 表示ビューの種類: 時系列トレースまたは ID 別最新値（固定行）。 */
export type CanViewKind = 'trace' | 'latest';

/** トレースの表示モード。29-bit 拡張フレームを暗黙に J1939 とみなさないため、明示的に切り替える。 */
export type CanTraceMode = 'raw' | 'j1939';

/** Raw CAN モードのフォーマット絞り込み。 */
export type CanFormatFilter = 'all' | 'std' | 'ext';

/** J1939 モードの宛先アドレス（DA）絞り込みモード。 */
export type J1939DestFilterMode = 'all' | 'specific' | 'global' | 'none';

/** ID 別最新値行の状態区分。 */
export type CanLatestStatus = 'changed' | 'active' | 'stale';

/** ID 別最新値テーブル 1 行分の表示モデル。 */
export interface CanLatestRow {
  entry: CanLatestEntry;
  bytes: readonly string[];
  status: CanLatestStatus;
}

/** ID 別最新値ビューから開いたインスペクターに付随する集計メタデータ。 */
export interface SelectedLatestMeta {
  key: string;
  prevDataSpaced: string | null;
  changedBytes: readonly boolean[];
  changedByteCount: number;
  lengthChanged: boolean;
  count: number;
  lastIntervalMs: number | null;
}

/** 既定で DOM に描画する最新フレーム件数の上限（仮想スクロールと併用して古い範囲を段階表示）。 */
export const DEFAULT_RENDER_WINDOW = 300;
/** 「さらに表示」で広げる件数。 */
export const RENDER_WINDOW_STEP = 500;
/** 仮想スクロール 1 行あたりの固定高さ（px）。CSS の `.tr` / `td` と一致させる。 */
export const CAN_TRACE_ROW_PX = 28;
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

const HEX_DIGITS_RE = /^(?:0[xX])?([0-9a-fA-F]+)$/;

function normalizeHexQuery(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = HEX_DIGITS_RE.exec(trimmed);
  return match ? match[1].toUpperCase() : '';
}

function parseHexByte(input: string, max = 0xff): number | null {
  const value = parseCanHexId(input);
  if (value === null || value > max) return null;
  return value;
}

function splitSpacedBytes(dataSpaced: string): readonly string[] {
  const trimmed = dataSpaced.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/**
 * Raw CAN ID 検索の判定。
 *
 * 16 進文字列（先頭 `0x` 任意）について、次のいずれかに一致するフレームを採用する:
 * 1. 数値としての完全一致（先頭ゼロを無視、8 桁・`0x1FFFFFFF` 以下）
 * 2. ゼロ埋め表示（11-bit STD は 3 桁、29-bit EXT は 8 桁）の前方一致
 * 3. 先頭ゼロなし 16 進表記の前方一致
 */
export function matchesRawCanId(frame: CanFrame, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const hex = normalizeHexQuery(trimmed);
  if (hex === '') return false;
  if (hex === null) return true;
  const parsed = parseCanHexId(trimmed);
  if (parsed !== null && frame.id === parsed) return true;
  const padded = frame.idHex.slice(2);
  const unpadded = frame.id.toString(16).toUpperCase();
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}

/**
 * J1939 PGN 検索の判定。
 *
 * 16 進文字列（先頭 `0x` 任意）について、次のいずれかに一致する PGN（18-bit: `0x0000`〜`0x3FFFF`）を採用する:
 * 1. 数値としての完全一致（先頭ゼロを無視）
 * 2. 表示表記（`0x0000`〜`0xFFFF` は 4 桁、`0x10000`〜`0x3FFFF` は 5 桁）の前方一致
 * 3. 先頭ゼロなし 16 進表記の前方一致
 */
export function matchesJ1939Pgn(pgn: number, pgnHex: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const hex = normalizeHexQuery(trimmed);
  if (hex === '') return false;
  if (hex === null) return true;
  const parsed = parseCanHexId(trimmed);
  if (parsed !== null && pgn === parsed) return true;
  const padded = pgnHex.slice(2);
  const unpadded = pgn.toString(16).toUpperCase();
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}

/** CAN 検索バーの全条件スナップショット。 */
export interface CanSearchCriteria {
  readonly mode: CanTraceMode;
  readonly bus: string;
  readonly format: CanFormatFilter;
  readonly canId: string;
  readonly j1939Src: string;
  readonly j1939DestMode: J1939DestFilterMode;
  readonly j1939DestAddr: string;
  readonly j1939Pgn: string;
  readonly data: string;
}

/**
 * UI の検索条件から導出するサーバー REST クエリ計画。
 *
 * - `params`: サーバー側で適用しても UI 検索の一致フレームを 1 件も落とさない非排他フィルターのみを含む。
 * - `hasClientOnlyFilter`: `params` だけでは表現できない条件（前方一致・先頭ゼロ付き 29-bit 前方一致・
 *   データ/テキスト検索など）が残り、クライアント側 `predicate` での絞り込み・ページ走査が必要なとき `true`。
 * - `unsatisfiable`: 不正な 16 進入力や範囲外の完全一致など、どのフレームにも一致し得ないとき `true`。
 */
export interface CanServerQueryPlan {
  readonly params: CanFilterParams;
  readonly hasClientOnlyFilter: boolean;
  readonly unsatisfiable: boolean;
}

export function buildCanServerQueryPlan(criteria: CanSearchCriteria): CanServerQueryPlan {
  const params: CanFilterParams = {};
  if (criteria.bus) params.networks = [criteria.bus];

  let hasClientOnlyFilter = criteria.data.trim().length > 0;
  let unsatisfiable = false;

  if (criteria.mode === 'raw') {
    if (criteria.format === 'std') params.extended = false;
    else if (criteria.format === 'ext') params.extended = true;

    const idRaw = criteria.canId.trim();
    if (idRaw) {
      const idHex = normalizeHexQuery(idRaw);
      const idParsed = parseCanHexId(idRaw);
      if (idHex === '' || (idHex !== null && idHex.length > 8)) {
        unsatisfiable = true;
      } else if (criteria.format === 'std') {
        if (idHex !== null && idHex.length >= 3) {
          if (idParsed !== null && idParsed <= 0x7ff) {
            params.can_ids = [idParsed];
          } else {
            unsatisfiable = true;
          }
        } else {
          hasClientOnlyFilter = true;
        }
      } else if (idHex !== null && idHex.length === 8) {
        if (idParsed !== null) {
          params.can_ids = [idParsed];
        } else {
          unsatisfiable = true;
        }
      } else {
        // Format = all / ext で 8 桁未満の入力（例: "123", "0123", "00123"）は
        // 数値一致と 29-bit 前方一致の両方に当たり得るため、サーバー can_ids は渡さない。
        hasClientOnlyFilter = true;
      }
    }

    return {
      params,
      hasClientOnlyFilter: !unsatisfiable && hasClientOnlyFilter,
      unsatisfiable,
    };
  }

  params.extended = true;
  const srcRaw = criteria.j1939Src.trim();
  if (srcRaw) {
    const srcParsed = parseHexByte(srcRaw, 0xff);
    if (srcParsed !== null) params.sas = [srcParsed];
    else unsatisfiable = true;
  }

  if (criteria.j1939DestMode !== 'all') {
    params.da_kind = criteria.j1939DestMode;
  }
  if (criteria.j1939DestMode === 'specific') {
    const destRaw = criteria.j1939DestAddr.trim();
    if (destRaw) {
      const destParsed = parseHexByte(destRaw, 0xfe);
      if (destParsed !== null) params.das = [destParsed];
      else unsatisfiable = true;
    }
  }

  const pgnRaw = criteria.j1939Pgn.trim();
  if (pgnRaw) {
    const pgnHex = normalizeHexQuery(pgnRaw);
    const pgnParsed = parseCanHexId(pgnRaw);
    if (pgnHex === '' || (pgnHex !== null && pgnHex.length > 8)) {
      unsatisfiable = true;
    } else if (pgnHex !== null && pgnHex.length >= 5) {
      if (pgnParsed !== null && pgnParsed <= 0x3ffff) {
        params.pgns = [pgnParsed];
      } else {
        unsatisfiable = true;
      }
    } else if (
      pgnParsed !== null &&
      pgnHex !== null &&
      pgnHex.length === 4 &&
      (pgnParsed < 0x1000 || pgnParsed > 0x3fff)
    ) {
      // 先頭が 0 または 4..F の 4 桁 PGN（例: 00EE, F004）は 5 桁 PGN (0x10000..0x3FFFF) の接頭辞にならないため完全一致に限定可能。
      params.pgns = [pgnParsed];
    } else {
      // 3 桁以下、および先頭 1..3 の 4 桁（例: "1F00" は 0x1F00 と 0x1F000..0x1F00F に一致）は
      // サーバー pgns（完全一致）を渡さずクライアント側で判定する。
      hasClientOnlyFilter = true;
    }
  }

  return {
    params,
    hasClientOnlyFilter: !unsatisfiable && hasClientOnlyFilter,
    unsatisfiable,
  };
}

/**
 * 再構成済み J1939 メッセージ REST クエリ計画（`/can/j1939/messages`）。
 *
 * `pgn_prefix` をそのまま C++ バックエンドへ渡し、再構成後の元 PGN に対して
 * `matchesJ1939Pgn` と同一の前方一致・数値一致規則で絞り込む。
 */
export interface CanJ1939QueryPlan {
  readonly params: CanJ1939MessageFilterParams;
  readonly hasClientOnlyFilter: boolean;
  readonly unsatisfiable: boolean;
}

export function buildCanJ1939QueryPlan(criteria: CanSearchCriteria): CanJ1939QueryPlan {
  const params: CanJ1939MessageFilterParams = {};
  if (criteria.bus) params.networks = [criteria.bus];

  let unsatisfiable = false;
  const srcRaw = criteria.j1939Src.trim();
  if (srcRaw) {
    const srcParsed = parseHexByte(srcRaw, 0xff);
    if (srcParsed !== null) params.sas = [srcParsed];
    else unsatisfiable = true;
  }

  if (criteria.j1939DestMode !== 'all') {
    params.da_kind = criteria.j1939DestMode;
  }
  if (criteria.j1939DestMode === 'specific') {
    const destRaw = criteria.j1939DestAddr.trim();
    if (destRaw) {
      const destParsed = parseHexByte(destRaw, 0xfe);
      if (destParsed !== null) params.das = [destParsed];
      else unsatisfiable = true;
    }
  }

  const pgnRaw = criteria.j1939Pgn.trim();
  if (pgnRaw) {
    const pgnHex = normalizeHexQuery(pgnRaw);
    const pgnParsed = parseCanHexId(pgnRaw);
    if (pgnHex === '' || (pgnHex !== null && pgnHex.length > 8)) {
      unsatisfiable = true;
    } else if (pgnHex !== null && pgnHex.length >= 5) {
      if (pgnParsed !== null && pgnParsed <= 0x3ffff) {
        params.pgn_prefix = pgnRaw;
      } else {
        unsatisfiable = true;
      }
    } else {
      params.pgn_prefix = pgnRaw;
    }
  }

  const hasClientOnlyFilter = !unsatisfiable && criteria.data.trim().length > 0;
  return {
    params,
    hasClientOnlyFilter,
    unsatisfiable,
  };
}

export function matchesJ1939MessageDataOrText(msg: CanJ1939MessageItem, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const compactHex = trimmed.replace(/\s+/g, '').toUpperCase();
  if (compactHex.length > 0 && msg.data.toUpperCase().includes(compactHex)) return true;
  const spaced = formatCanDataHex(msg.data);
  if (spaced.toLowerCase().includes(lower)) return true;
  if (msg.network.toLowerCase().includes(lower)) return true;
  if (msg.pgn_hex?.toLowerCase().includes(lower)) return true;
  if (msg.sa_hex.toLowerCase().includes(lower)) return true;
  if (msg.da_hex?.toLowerCase().includes(lower)) return true;
  if (msg.transport.toLowerCase().includes(lower)) return true;
  if (msg.status.toLowerCase().includes(lower)) return true;
  return false;
}

function queryItemToCanFrame(item: CanQueryFrameItem): CanFrame {
  let flags = 0;
  if (item.extended) flags |= CAN_FLAG_EXTENDED;
  if (item.rtr) flags |= CAN_FLAG_RTR;
  if (item.fd) flags |= CAN_FLAG_FD;
  return createLazyCanFrame(
    {
      seq: item.seq,
      atMs: item.at_ms,
      deltaMs: null,
      netIdx: 0,
      id: item.id,
      flags,
      dlc: item.dlc,
      dataHex: item.data,
    },
    [item.network],
  );
}

function findNearestJ1939MessageMatch(
  messages: readonly CanJ1939MessageItem[],
  targetMs: number | null,
): { primaryIndex: number; nearestSeqs: ReadonlySet<number> } | null {
  if (targetMs === null || !Number.isFinite(targetMs) || messages.length === 0) return null;
  let bestDiff = Number.POSITIVE_INFINITY;
  let primaryIndex = -1;
  const nearestSeqs = new Set<number>();
  for (let i = 0; i < messages.length; i++) {
    const at = messages[i].at_ms;
    if (!Number.isFinite(at)) continue;
    const diff = Math.abs(at - targetMs);
    if (diff < bestDiff - 1e-9) {
      bestDiff = diff;
      primaryIndex = i;
      nearestSeqs.clear();
      nearestSeqs.add(messages[i].seq);
    } else if (Math.abs(diff - bestDiff) <= 1e-9) {
      nearestSeqs.add(messages[i].seq);
    }
  }
  return primaryIndex >= 0 ? { primaryIndex, nearestSeqs } : null;
}

function formatJ1939DataPreview(dataHex: string, maxBytes = 32): string {
  const clean = dataHex.replace(/\s+/g, '');
  if (!clean) return '—';
  const totalBytes = Math.floor(clean.length / 2);
  if (totalBytes <= maxBytes) return formatCanDataHex(clean);
  const head = formatCanDataHex(clean.slice(0, maxBytes * 2));
  return `${head} … (+${totalBytes - maxBytes} B)`;
}

function matchesDataOrText(frame: CanFrame, query: string, mode: CanTraceMode): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const compactHex = trimmed.replace(/\s+/g, '').toUpperCase();
  if (compactHex.length > 0 && frame.dataHex.toUpperCase().includes(compactHex)) return true;
  if (frame.dataSpaced.toLowerCase().includes(lower)) return true;
  if (frame.network.toLowerCase().includes(lower)) return true;
  if (frame.idHex.toLowerCase().includes(lower)) return true;
  if (mode === 'j1939' && frame.j1939) {
    if (frame.j1939.pgnHex.toLowerCase().includes(lower)) return true;
    if (frame.j1939.saHex.toLowerCase().includes(lower)) return true;
    if (frame.j1939.daHex?.toLowerCase().includes(lower)) return true;
  }
  return false;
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

export function formatAsciiPreview(dataHex: string): string {
  const clean = dataHex.replace(/\s+/g, '');
  if (!clean) return '';
  let out = '';
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = Number.parseInt(clean.slice(i, i + 2), 16);
    out += code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '.';
  }
  return out;
}

export function formatTimeMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}

export function formatDeltaMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '+';
  return `${sign}${Math.abs(value).toFixed(3)}`;
}

export function formatIntervalMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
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
    CanDensityBar,
    CanFaultBanner,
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
  private readonly latestViewport = viewChild<CdkVirtualScrollViewport>('latestViewport');
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly cancelUrlLoad$ = new Subject<void>();
  private lastScrollTop = 0;
  private fileLoadSeq = 0;
  private focusAppliedKey: string | null = null;
  private pendingFocusScroll = false;
  private focusScrollRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private focusScrollRetryCount = 0;
  private liveThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private liveSummaryTimer: ReturnType<typeof setTimeout> | null = null;
  private liveLatestTimer: ReturnType<typeof setTimeout> | null = null;
  private liveJ1939Timer: ReturnType<typeof setTimeout> | null = null;
  private serverFilterTimer: ReturnType<typeof setTimeout> | null = null;
  private j1939FilterTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLiveFlushAt = Number.NEGATIVE_INFINITY;
  private lastLiveSummaryFlushAt = Number.NEGATIVE_INFINITY;
  private lastLiveLatestFlushAt = Number.NEGATIVE_INFINITY;
  private lastLiveJ1939FlushAt = Number.NEGATIVE_INFINITY;
  private lastObservedRunId: string | null = this.monitor.runId();
  private lastObservedPaused = this.monitor.pausedFollow();
  private lastFetchedOverviewKey: string | null = null;
  private lastLiveSummaryKey: string | null = null;
  private liveSummaryInFlight = false;
  private readonly liveSummaryTick = signal(0);
  private lastLiveLatestKey: string | null = null;
  private lastLiveLatestAttemptKey: string | null = null;
  private lastLiveJ1939Key: string | null = null;
  private lastLiveJ1939AttemptKey: string | null = null;
  private lastJ1939QueryKey: string | null = null;
  private lastServerFilterKey = '';
  private lastSearchCriteriaKey = '';
  private lastReconstructedJ1939 = false;
  private lastJ1939DetailSyncSig: string | null = null;
  private pendingBucketsRefresh = false;
  private pendingLiveSlice: LiveDisplaySlice | null = null;
  private pendingRawJumpSeq: number | null = null;

  protected readonly queryState = signal<CanQueryState>(this.queryController.state());
  protected readonly serverSearchPending = signal(false);
  protected readonly j1939SearchPending = signal(false);
  protected readonly j1939Scrollback = signal(false);

  protected readonly traceRowPx = CAN_TRACE_ROW_PX;
  protected readonly traceMinBufferPx = CAN_TRACE_ROW_PX * 5;
  protected readonly traceMaxBufferPx = CAN_TRACE_ROW_PX * 10;
  protected readonly traceHeaderOffsetPx = signal(0);
  protected readonly latestHeaderOffsetPx = signal(0);
  private readonly traceRangeTick = signal(0);
  protected readonly trackFrameBySeq = (_index: number, frame: CanFrame) => frame.seq;
  protected readonly trackJ1939MessageBySeq = (_index: number, msg: CanJ1939MessageItem) => msg.seq;
  protected readonly trackLatestRow = (_index: number, row: CanLatestRow) => row.entry.key;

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
  /** 現在の表示が C++ `CanRingLog` または `.canlog` で裏付けられているか（ライブは WS `ring_log_backed` が正）。 */
  protected readonly hasServerRingLog = computed(() =>
    this.isReplay()
      ? this.isServerReplay()
      : this.externalMonitor() === null && this.snapshot().ringLogBacked,
  );
  /** `CanQueryController`（保持統計・密度バケット・スクロールバック）を画面に反映する対象か。 */
  protected readonly isQueryBacked = computed(
    () => this.isServerReplay() || (!this.isReplay() && this.externalMonitor() === null),
  );

  /** リプレイ時のフォーカス仮想時刻（`?at=<ms>`）。 */
  protected readonly focusAtMs = signal<number | null>(null);
  /** リプレイ時の現在カーソル仮想時刻（`?at=<ms>`・行選択・障害ジャンプチップに連動）。 */
  protected readonly replayCursorAtMs = signal<number | null>(null);
  private readonly focusRequestSeq = signal(0);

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
   * 選択中のフレームのスナップショット。リングバッファから古いフレームが押し出されても、
   * インスペクターの表示は消えない（実行やリプレイが切り替わったときだけ解除する）。
   */
  protected readonly selectedFrame = linkedSignal<string, CanFrame | null>({
    source: this.activeSourceKey,
    computation: () => null,
  });

  /** ID 別最新値ビューから選択したときの付随メタデータ（前回データ・変化バイト数・受信回数・間隔）。 */
  protected readonly selectedLatestMeta = linkedSignal<string, SelectedLatestMeta | null>({
    source: this.activeSourceKey,
    computation: () => null,
  });

  /** 再構成済み J1939 トレースで選択中のメッセージ（インスペクターで詳細・構成フレームを表示）。 */
  protected readonly selectedJ1939Message = linkedSignal<string, CanJ1939MessageItem | null>({
    source: this.activeSourceKey,
    computation: () => null,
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
  private readonly searchCriteriaKey = computed(() => {
    const c = this.searchCriteria();
    return JSON.stringify([
      c.mode,
      c.bus,
      c.mode === 'raw' ? c.format : '',
      c.mode === 'raw' ? c.canId.trim().toUpperCase() : '',
      c.mode === 'j1939' ? c.j1939Src.trim().toUpperCase() : '',
      c.mode === 'j1939' ? c.j1939DestMode : '',
      c.mode === 'j1939' && c.j1939DestMode === 'specific'
        ? c.j1939DestAddr.trim().toUpperCase()
        : '',
      c.mode === 'j1939' ? c.j1939Pgn.trim().toUpperCase() : '',
      c.data.trim(),
    ]);
  });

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
   * J1939 Trace ビューで C++ バックエンドによる 1 メッセージ = 1 行再構成を使うか。
   * ライブ C++ リングまたはサーバー `.canlog` 裏付けで、バックエンドが未対応を返していないとき true。
   */
  protected readonly useReconstructedJ1939 = computed(
    () =>
      this.viewKind() === 'trace' &&
      this.mode() === 'j1939' &&
      this.hasServerRingLog() &&
      !this.queryState().j1939Unsupported,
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
    if (this.useReconstructedJ1939()) {
      const out: CanFilterParams = { extended: true };
      if (this.busFilter()) out.networks = [this.busFilter()];
      return out;
    }
    return this.serverFilterParams();
  });

  /** 再構成済み J1939 メッセージ一覧（デバウンス中も現在の UI フィルターに不一致な旧行を残さない）。 */
  protected readonly renderedJ1939Messages = computed<readonly CanJ1939MessageItem[]>(() => {
    if (!this.useReconstructedJ1939() || this.isJ1939FilterUnsatisfiable()) return [];
    const items = this.queryState().j1939Messages;
    const params = this.j1939FilterParams();
    const pred = this.clientJ1939Predicate();
    const hasNet = params.networks !== undefined && params.networks.length > 0;
    const hasSa = params.sas !== undefined && params.sas.length > 0;
    const hasDa = params.das !== undefined && params.das.length > 0;
    const hasDaKind = params.da_kind !== undefined;
    const pgnPrefix = params.pgn_prefix ?? '';
    if (!hasNet && !hasSa && !hasDa && !hasDaKind && !pgnPrefix && !pred) {
      return items;
    }
    return items.filter((msg) => {
      if (hasNet && !params.networks!.includes(msg.network)) return false;
      if (hasSa && !params.sas!.includes(msg.sa)) return false;
      if (hasDaKind && msg.da_kind !== params.da_kind) return false;
      if (hasDa && (msg.da === null || !params.das!.includes(msg.da))) return false;
      if (pgnPrefix) {
        if (msg.pgn === null || msg.pgn_hex === null) return false;
        if (!matchesJ1939Pgn(msg.pgn, msg.pgn_hex, pgnPrefix)) return false;
      }
      if (pred && !pred(msg)) return false;
      return true;
    });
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
  protected readonly hasActiveFilters = computed(() => {
    if (this.busFilter() !== '' || this.dataFilter().trim() !== '') return true;
    if (this.mode() === 'raw') {
      return this.formatFilter() !== 'all' || this.canIdFilter().trim() !== '';
    }
    return (
      this.j1939SrcFilter().trim() !== '' ||
      this.j1939DestMode() !== 'all' ||
      this.j1939PgnFilter().trim() !== ''
    );
  });

  /** 現在のモードとフィルター条件に一致するかを判定する共通関数。 */
  private readonly frameMatcher = computed<(frame: CanFrame) => boolean>(() => {
    const mode = this.mode();
    const bus = this.busFilter();
    const data = this.dataFilter();

    if (mode === 'raw') {
      const format = this.formatFilter();
      const idQuery = this.canIdFilter();
      return (frame) => {
        if (bus && frame.network !== bus) return false;
        if (format === 'std' && frame.extended) return false;
        if (format === 'ext' && !frame.extended) return false;
        if (!matchesRawCanId(frame, idQuery)) return false;
        return matchesDataOrText(frame, data, 'raw');
      };
    }

    const srcQuery = this.j1939SrcFilter().trim();
    const srcParsed = srcQuery ? parseHexByte(srcQuery, 0xff) : null;
    const destMode = this.j1939DestMode();
    const destAddrQuery = this.j1939DestAddr().trim();
    const destAddrParsed = destAddrQuery ? parseHexByte(destAddrQuery, 0xfe) : null;
    const pgnQuery = this.j1939PgnFilter();

    return (frame) => {
      if (!frame.extended || frame.j1939 === null) return false;
      if (bus && frame.network !== bus) return false;
      const j = frame.j1939;
      if (srcQuery) {
        if (srcParsed === null || j.sa !== srcParsed) return false;
      }
      if (destMode === 'specific') {
        if (j.daKind !== 'specific') return false;
        if (destAddrQuery && (destAddrParsed === null || j.da !== destAddrParsed)) return false;
      } else if (destMode === 'global') {
        if (j.daKind !== 'global') return false;
      } else if (destMode === 'none') {
        if (j.daKind !== 'none') return false;
      }
      if (!matchesJ1939Pgn(j.pgn, j.pgnHex, pgnQuery)) return false;
      return matchesDataOrText(frame, data, 'j1939');
    };
  });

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
    this.isReplay() ? findNearestFrameMatch(this.filteredFrames(), this.focusAtMs()) : null,
  );

  /** 再構成済み J1939 トレースでフォーカス時刻（`?at=<ms>`）に最も近いメッセージ集合。 */
  protected readonly focusJ1939Match = computed(() =>
    this.isReplay() && this.useReconstructedJ1939()
      ? findNearestJ1939MessageMatch(this.renderedJ1939Messages(), this.focusAtMs())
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

  protected readonly selectedJ1939PayloadSpaced = computed(() => {
    const msg = this.activeJ1939Message();
    if (!msg || msg.status !== 'complete' || !msg.data) return '';
    return formatCanDataHex(msg.data);
  });

  protected readonly selectedJ1939Ascii = computed(() => {
    const msg = this.activeJ1939Message();
    if (!msg || msg.status !== 'complete' || !msg.data) return '';
    return formatAsciiPreview(msg.data);
  });

  /** 選択中フレームの ASCII プレビュー。 */
  protected readonly selectedAscii = computed(() => {
    const frame = this.selectedFrame();
    return frame ? formatAsciiPreview(frame.dataHex) : '';
  });

  /** 選択中フレームのバイト配列（最新値ビュー経由の差分強調に使用）。 */
  protected readonly selectedPayloadBytes = computed<readonly string[]>(() => {
    const frame = this.selectedFrame();
    return frame ? splitSpacedBytes(frame.dataSpaced) : [];
  });

  protected readonly tableRegionLabel = computed(() =>
    this.viewKind() === 'latest' ? $localize`ID 別最新 CAN 値一覧` : $localize`CAN トレース一覧`,
  );

  protected readonly defaultRenderWindow = DEFAULT_RENDER_WINDOW;
  protected readonly formatTime = formatTimeMs;
  protected readonly formatDelta = formatDeltaMs;
  protected readonly formatInterval = formatIntervalMs;

  constructor() {
    const stopQuerySub = this.queryController.subscribe((next) => this.queryState.set(next));
    this.destroyRef.onDestroy(() => {
      this.replayVersion.update((v) => v + 1);
      stopQuerySub();
      this.clearFocusScrollRetry();
      this.clearLiveThrottleTimer();
      this.clearLiveSummaryTimer();
      this.clearLiveLatestTimer();
      this.clearLiveJ1939Timer();
      this.clearServerFilterTimer();
      this.clearJ1939FilterTimer();
      this.queryController.dispose();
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

    // 実行切替・記録開始/終了時にサーバーの保持統計と密度バケットを同期する（リプレイ・外部接続・切断時はリセット）
    effect(() => {
      if (this.isReplay()) return;
      if (this.externalMonitor() !== null) {
        this.clearServerFilterTimer();
        this.clearJ1939FilterTimer();
        this.clearLiveSummaryTimer();
        this.clearLiveLatestTimer();
        this.clearLiveJ1939Timer();
        this.lastFetchedOverviewKey = null;
        this.lastLiveSummaryKey = null;
        this.liveSummaryInFlight = false;
        this.lastLiveLatestKey = null;
        this.lastLiveLatestAttemptKey = null;
        this.lastLiveJ1939Key = null;
        this.lastLiveJ1939AttemptKey = null;
        this.lastJ1939QueryKey = null;
        this.j1939Scrollback.set(false);
        this.queryController.setRun(null);
        return;
      }
      const runId = this.monitor.runId();
      const vis = this.visibility();
      if (!runId || (vis !== 'recording' && vis !== 'ended')) {
        this.clearServerFilterTimer();
        this.clearJ1939FilterTimer();
        this.clearLiveSummaryTimer();
        this.clearLiveLatestTimer();
        this.clearLiveJ1939Timer();
        this.lastFetchedOverviewKey = null;
        this.lastLiveSummaryKey = null;
        this.liveSummaryInFlight = false;
        this.lastLiveLatestKey = null;
        this.lastLiveLatestAttemptKey = null;
        this.lastLiveJ1939Key = null;
        this.lastLiveJ1939AttemptKey = null;
        this.lastJ1939QueryKey = null;
        this.j1939Scrollback.set(false);
        this.queryController.setRun(null);
        return;
      }
      if (this.queryController.state().runId !== runId) {
        this.clearLiveSummaryTimer();
        this.clearLiveLatestTimer();
        this.clearLiveJ1939Timer();
        this.clearJ1939FilterTimer();
        this.lastLiveSummaryKey = null;
        this.liveSummaryInFlight = false;
        this.lastLiveLatestKey = null;
        this.lastLiveLatestAttemptKey = null;
        this.lastLiveJ1939Key = null;
        this.lastLiveJ1939AttemptKey = null;
        this.lastJ1939QueryKey = null;
        this.j1939Scrollback.set(false);
      }
      this.queryController.setRun(runId);
      const overviewKey = `${runId}:${vis}`;
      if (overviewKey !== this.lastFetchedOverviewKey) {
        this.lastFetchedOverviewKey = overviewKey;
        const filter = untracked(() => this.bucketFilterParams());
        const initialTotal = untracked(() =>
          Math.max(this.summary()?.total_frames ?? 0, this.throttledLive().frames.length),
        );
        this.triggerLiveSummaryRefresh(initialTotal > 0 ? `${runId}:${vis}:${initialTotal}` : null);
        void this.queryController.loadBuckets(filter);
      }
    });

    // クライアント保持上限を超える長期記録（およびサーバーリプレイ）でフィルターが変わったらサーバー側クエリと密度バーを更新する
    effect(() => {
      const deep = this.hasDeepServerHistory();
      const reconstructedJ1939 = this.useReconstructedJ1939();
      const bucketFilter = this.bucketFilterParams();
      const searchKey = this.searchCriteriaKey();
      const activeFilters = this.hasActiveFilters();
      const unsatisfiable = this.isFilterUnsatisfiable();
      const filterKey = JSON.stringify(bucketFilter);
      const isServerRep = this.isServerReplay();
      if (!deep) {
        this.clearServerFilterTimer();
        this.lastServerFilterKey = filterKey;
        this.lastSearchCriteriaKey = searchKey;
        this.lastReconstructedJ1939 = reconstructedJ1939;
        return;
      }
      const exitedReconstructedJ1939 = this.lastReconstructedJ1939 && !reconstructedJ1939;
      if (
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
          exitedReconstructedJ1939 && this.isServerReplay() && this.pendingRawJumpSeq === null
            ? this.focusAtMs()
            : null;
        if (replayAtMs !== null) {
          this.armFocusScroll();
          void this.queryController.jumpToTime(replayAtMs, {
            filter: currentFilter,
            predicate: currentPredicate,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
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
      if (this.viewKind() !== 'trace' || this.mode() !== 'j1939' || !this.hasServerRingLog()) {
        this.clearJ1939FilterTimer();
        this.lastJ1939QueryKey = null;
        return;
      }
      const runId = this.isServerReplay() ? this.serverReplayRunId() : this.monitor.runId();
      if (!runId) {
        this.clearJ1939FilterTimer();
        this.lastJ1939QueryKey = null;
        return;
      }
      const vis = this.visibility();
      if (!this.isReplay() && vis !== 'recording' && vis !== 'ended') {
        this.clearJ1939FilterTimer();
        this.lastJ1939QueryKey = null;
        return;
      }
      // ライブ接続直後の grpc-connecting や、実行終了で .canlog が登録されたタイミング（timelineUrl 付与）では自動再試行する
      const varsState = this.variablesState().status;
      const timelineReady =
        !this.isReplay() &&
        this.server.session()?.timelineUrl !== null &&
        this.server.session()?.timelineUrl !== undefined;
      const qs = this.queryState();
      if (qs.j1939Unsupported) {
        const reason = qs.j1939UnsupportedReason;
        const transientRetry =
          (reason === 'grpc-connecting' &&
            (varsState === 'ready' || vis === 'ended' || timelineReady || this.isServerReplay())) ||
          (reason !== 'no-can-log' &&
            reason !== 'inline-timeline' &&
            !this.isReplay() &&
            (vis === 'ended' || timelineReady));
        if (!transientRetry) {
          this.clearJ1939FilterTimer();
          return;
        }
      }
      const totalFrames = this.isServerReplay()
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
      const queryKey = JSON.stringify([runId, params, dataQuery, unsatisfiable, retryStage]);
      if (queryKey === this.lastJ1939QueryKey) return;
      const wasSameRun =
        this.lastJ1939QueryKey !== null &&
        this.lastJ1939QueryKey.startsWith(`[${JSON.stringify(runId)},`);
      this.lastJ1939QueryKey = queryKey;
      this.clearJ1939FilterTimer();
      this.clearLiveJ1939Timer();
      this.queryController.cancelJ1939();
      this.j1939Scrollback.set(false);
      if (unsatisfiable) return;

      const executeQuery = () => {
        const curParams = untracked(() => this.j1939FilterParams());
        const curPred = untracked(() => this.clientJ1939Predicate());
        if (!this.isReplay()) {
          const curRun = this.monitor.runId();
          const curVis = this.visibility();
          const curTl = this.server.session()?.timelineUrl ? 'tl' : 'no-tl';
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.serverRetention()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          if (curRun) {
            const liveKey = `${curRun}:${curVis}:${curTl}:${curTotal}:${queryKey}`;
            this.lastLiveJ1939Key = liveKey;
            this.lastLiveJ1939AttemptKey = liveKey;
            this.lastLiveJ1939FlushAt = Date.now();
          }
        }
        const atMs = untracked(() => (this.isServerReplay() ? this.focusAtMs() : null));
        if (!wasSameRun && atMs !== null) {
          this.armFocusScroll();
          void this.queryController.jumpJ1939ToTime(atMs, {
            filter: curParams,
            predicate: curPred,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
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
    effect(() => {
      if (this.isReplay() || !this.useReconstructedJ1939()) {
        this.clearLiveJ1939Timer();
        return;
      }
      const runId = this.monitor.runId();
      const vis = this.visibility();
      const timelineReady = Boolean(this.server.session()?.timelineUrl);
      if (!runId || (vis !== 'recording' && vis !== 'ended')) {
        this.clearLiveJ1939Timer();
        this.lastLiveJ1939Key = null;
        this.lastLiveJ1939AttemptKey = null;
        return;
      }
      if (this.isJ1939FilterUnsatisfiable() || this.j1939SearchPending()) {
        this.clearLiveJ1939Timer();
        return;
      }
      const qs = this.queryState();
      if (!qs.j1939Loaded || qs.j1939Loading) return;
      if (this.pausedFollow() || this.j1939Scrollback()) {
        this.clearLiveJ1939Timer();
        return;
      }
      const totalFrames = Math.max(
        this.summary()?.total_frames ?? 0,
        this.serverRetention()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      if (totalFrames <= 0) return;
      const tlTag = timelineReady ? 'tl' : 'no-tl';
      const targetKey = `${runId}:${vis}:${tlTag}:${totalFrames}:${this.lastJ1939QueryKey ?? ''}`;
      if (targetKey === this.lastLiveJ1939Key) return;
      if (qs.j1939Error !== null && targetKey === this.lastLiveJ1939AttemptKey) return;

      const runRefresh = (key: string) => {
        this.clearLiveJ1939Timer();
        this.lastLiveJ1939FlushAt = Date.now();
        this.lastLiveJ1939Key = key;
        this.lastLiveJ1939AttemptKey = key;
        void this.queryController.queryJ1939Latest(
          untracked(() => this.j1939FilterParams()),
          {
            predicate: untracked(() => this.clientJ1939Predicate()),
            silent: true,
          },
        );
      };

      if (vis === 'ended' || timelineReady) {
        untracked(() => runRefresh(targetKey));
        return;
      }
      const elapsed = Date.now() - this.lastLiveJ1939FlushAt;
      if (elapsed >= LIVE_LATEST_REFRESH_MS) {
        untracked(() => runRefresh(targetKey));
        return;
      }
      if (this.liveJ1939Timer === null) {
        const delay = Math.max(1, LIVE_LATEST_REFRESH_MS - elapsed);
        this.liveJ1939Timer = setTimeout(() => {
          this.liveJ1939Timer = null;
          if (
            this.isReplay() ||
            !this.useReconstructedJ1939() ||
            this.pausedFollow() ||
            this.j1939Scrollback() ||
            this.isJ1939FilterUnsatisfiable() ||
            this.j1939SearchPending()
          ) {
            return;
          }
          const curRunId = this.monitor.runId();
          const curVis = this.visibility();
          const curTl = this.server.session()?.timelineUrl ? 'tl' : 'no-tl';
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.serverRetention()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          if (!curRunId || curTotal <= 0) return;
          const curKey = `${curRunId}:${curVis}:${curTl}:${curTotal}:${this.lastJ1939QueryKey ?? ''}`;
          if (curKey === this.lastLiveJ1939Key) return;
          runRefresh(curKey);
        }, delay);
      }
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
      const sig = `${latest.seq}|${latest.status}|${latest.at_ns}|${latest.ack_at_ns ?? ''}|${latest.length}|${latest.packets_received}|${latest.frame_count}|${latest.retransmit_count}|${latest.conflicting_packets}`;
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
      if (this.isReplay() || !this.hasServerRingLog() || this.viewKind() !== 'trace') {
        this.clearLiveSummaryTimer();
        return;
      }
      const runId = this.monitor.runId();
      const vis = this.visibility();
      if (!runId || (vis !== 'recording' && vis !== 'ended')) {
        this.clearLiveSummaryTimer();
        this.lastLiveSummaryKey = null;
        return;
      }
      const liveTotal = Math.max(
        this.summary()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      const retention = this.serverRetention();
      if (liveTotal <= 0 || (retention !== null && retention.total_frames >= liveTotal)) {
        this.clearLiveSummaryTimer();
        return;
      }
      const targetKey = `${runId}:${vis}:${liveTotal}`;
      if (targetKey === this.lastLiveSummaryKey || this.liveSummaryInFlight) {
        return;
      }
      if (retention === null || vis === 'ended') {
        untracked(() => this.triggerLiveSummaryRefresh(targetKey));
        return;
      }
      const elapsed = Date.now() - this.lastLiveSummaryFlushAt;
      if (elapsed >= LIVE_LATEST_REFRESH_MS) {
        untracked(() => this.triggerLiveSummaryRefresh(targetKey));
        return;
      }
      if (this.liveSummaryTimer === null) {
        const delay = Math.max(1, LIVE_LATEST_REFRESH_MS - elapsed);
        this.liveSummaryTimer = setTimeout(() => {
          this.liveSummaryTimer = null;
          if (this.isReplay() || !this.hasServerRingLog() || this.viewKind() !== 'trace') {
            return;
          }
          const curRunId = this.monitor.runId();
          const curVis = this.visibility();
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          const curRetention = this.serverRetention();
          if (
            !curRunId ||
            curTotal <= 0 ||
            (curRetention !== null && curRetention.total_frames >= curTotal)
          ) {
            return;
          }
          const curKey = `${curRunId}:${curVis}:${curTotal}`;
          if (curKey === this.lastLiveSummaryKey || this.liveSummaryInFlight) return;
          this.triggerLiveSummaryRefresh(curKey);
        }, delay);
      }
    });

    // ライブまたは終了済みの C++ リング裏付け実行で ID 別最新値ビューが開かれている間、権威ある `/can/latest` を同期する
    effect(() => {
      if (this.isReplay() || !this.hasServerRingLog() || this.viewKind() !== 'latest') {
        this.clearLiveLatestTimer();
        return;
      }
      const runId = this.monitor.runId();
      const vis = this.visibility();
      if (!runId || (vis !== 'recording' && vis !== 'ended')) {
        this.clearLiveLatestTimer();
        this.lastLiveLatestKey = null;
        this.lastLiveLatestAttemptKey = null;
        return;
      }
      const totalFrames = Math.max(
        this.summary()?.total_frames ?? 0,
        this.serverRetention()?.total_frames ?? 0,
        this.throttledLive().frames.length,
      );
      if (totalFrames <= 0) {
        this.clearLiveLatestTimer();
        return;
      }
      const qs = this.queryState();
      if (this.pausedFollow() && qs.latestLoaded) {
        this.clearLiveLatestTimer();
        return;
      }
      const targetKey = `${runId}:${vis}:${totalFrames}`;
      if (qs.latestLoaded && targetKey === this.lastLiveLatestKey) {
        return;
      }
      if (qs.latestLoading) {
        return;
      }
      if (qs.latestError !== null && targetKey === this.lastLiveLatestAttemptKey) {
        return;
      }
      if (!qs.latestLoaded || vis === 'ended') {
        this.clearLiveLatestTimer();
        this.lastLiveLatestFlushAt = Date.now();
        this.lastLiveLatestKey = targetKey;
        this.lastLiveLatestAttemptKey = targetKey;
        untracked(() => {
          void this.queryController.loadLatest();
        });
        return;
      }
      const elapsed = Date.now() - this.lastLiveLatestFlushAt;
      if (elapsed >= LIVE_LATEST_REFRESH_MS) {
        this.clearLiveLatestTimer();
        this.lastLiveLatestFlushAt = Date.now();
        this.lastLiveLatestKey = targetKey;
        this.lastLiveLatestAttemptKey = targetKey;
        untracked(() => {
          void this.queryController.loadLatest();
        });
        return;
      }
      if (this.liveLatestTimer === null) {
        const delay = Math.max(1, LIVE_LATEST_REFRESH_MS - elapsed);
        this.liveLatestTimer = setTimeout(() => {
          this.liveLatestTimer = null;
          if (
            this.isReplay() ||
            !this.hasServerRingLog() ||
            this.viewKind() !== 'latest' ||
            (this.pausedFollow() && this.queryState().latestLoaded)
          ) {
            return;
          }
          const curRunId = this.monitor.runId();
          const curVis = this.visibility();
          const curTotal = Math.max(
            this.summary()?.total_frames ?? 0,
            this.serverRetention()?.total_frames ?? 0,
            this.throttledLive().frames.length,
          );
          if (!curRunId || curTotal <= 0) return;
          const curKey = `${curRunId}:${curVis}:${curTotal}`;
          if (this.queryState().latestLoaded && curKey === this.lastLiveLatestKey) return;
          this.lastLiveLatestFlushAt = Date.now();
          this.lastLiveLatestKey = curKey;
          this.lastLiveLatestAttemptKey = curKey;
          void this.queryController.loadLatest();
        }, delay);
      }
    });

    // クエリ引数（?timeline=&at=&view=&mode=）からリプレイ表示・フォーカス・表示モードを復元する
    this.route?.queryParamMap
      .pipe(
        takeUntilDestroyed(),
        switchMap((params) => {
          const viewParam = parseCanViewParam(params.get('view'));
          if (viewParam) this.viewKind.set(viewParam);
          const modeParam = parseCanModeParam(params.get('mode'));
          if (modeParam) this.mode.set(modeParam);
          const nextAt = parseFiniteNonNegativeMs(params.get('at'));
          this.focusAtMs.set(nextAt);
          this.replayCursorAtMs.set(nextAt);
          if (nextAt !== null) this.focusRequestSeq.update((v) => v + 1);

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
            if (nextAt !== null) this.armFocusScroll();
            else this.clearFocusScroll();
            if (this.isServerReplay()) {
              if (viewParam === 'latest') {
                this.ensureServerLatestLoaded({ retryOnError: true });
              }
              if (this.useReconstructedJ1939()) {
                if (nextAt !== null) {
                  this.jumpJ1939ServerReplayTo(nextAt);
                } else {
                  this.clearJ1939FilterTimer();
                  this.j1939Scrollback.set(false);
                  if (!this.isJ1939FilterUnsatisfiable()) {
                    void this.queryController.queryJ1939Latest(this.j1939FilterParams(), {
                      predicate: this.clientJ1939Predicate(),
                    });
                  }
                }
              } else if (nextAt !== null) {
                this.jumpServerReplayTo(nextAt);
              } else {
                this.clearServerFilterTimer();
                this.renderWindow.set(MAX_WINDOW_ROWS);
                if (!this.isFilterUnsatisfiable()) {
                  void this.queryController.queryLatest(this.serverFilterParams(), {
                    predicate: this.clientFramePredicate(),
                  });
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
          if (nextAt !== null) this.armFocusScroll();
          else this.clearFocusScroll();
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
      if (this.pendingRawJumpSeq !== null) return;
      const atMs = this.focusAtMs();
      const model = this.replayModel();
      const reqSeq = this.focusRequestSeq();
      if (atMs === null || !model) return;
      const serverBacked = this.isServerReplay();
      if (this.useReconstructedJ1939()) {
        if (this.queryState().j1939Loading) return;
        const msgs = this.renderedJ1939Messages();
        const match = findNearestJ1939MessageMatch(msgs, atMs);
        if (!match) return;
        const key = `${this.replayVersion()}:j1939:${atMs}:${reqSeq}`;
        if (this.focusAppliedKey !== key) {
          this.focusAppliedKey = key;
          untracked(() => this.selectJ1939Message(msgs[match.primaryIndex]));
          this.armFocusScroll();
        }
        return;
      }
      if (serverBacked && this.queryState().loading) return;
      const filtered = this.filteredFrames();
      const match = findNearestFrameMatch(filtered, atMs);
      if (!match) return;

      const key = `${this.replayVersion()}:${serverBacked ? 'server' : 'inline'}:${atMs}:${reqSeq}`;
      if (this.focusAppliedKey !== key) {
        const needed = filtered.length - match.primaryIndex;
        if (untracked(() => this.renderWindow()) < needed) {
          this.renderWindow.set(needed);
        }
        this.focusAppliedKey = key;
        this.selectedFrame.set(filtered[match.primaryIndex]);
        this.selectedLatestMeta.set(null);
        this.selectedJ1939Message.set(null);
        this.armFocusScroll();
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

    effect((onCleanup) => {
      const viewport = this.latestViewport();
      if (!viewport) return;
      const sub = viewport.renderedRangeStream.subscribe(() => {
        this.syncLatestHeaderOffset();
      });
      onCleanup(() => sub.unsubscribe());
    });

    // ライブ追従中は末尾へ、リプレイのフォーカス時は最寄り行へ仮想スクロールする
    afterRenderEffect(() => {
      if (this.viewKind() === 'latest') {
        const count = this.latestRows().length;
        const viewport = this.latestViewport();
        if (viewport && count > 0) {
          viewport.checkViewportSize();
          this.syncLatestHeaderOffset();
        }
        return;
      }

      const isJ1939 = this.useReconstructedJ1939();
      const rowCount = isJ1939 ? this.renderedJ1939Messages().length : this.renderedFrames().length;
      const viewport = this.traceViewport();
      this.traceRangeTick();
      if (!viewport || rowCount === 0) return;

      viewport.checkViewportSize();
      const vpSize = viewport.getViewportSize();

      // J1939 構成フレームから Raw CAN モードへジャンプした際の指定 seq スクロール
      if (!isJ1939 && this.pendingRawJumpSeq !== null) {
        if (this.queryState().loading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const rows = this.renderedFrames();
        const targetIdx = rows.findIndex((f) => f.seq === this.pendingRawJumpSeq);
        if (targetIdx < 0) {
          this.pendingRawJumpSeq = null;
          this.syncTraceHeaderOffset();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rows.length, targetIdx);
        if (settled) {
          const matched = rows[targetIdx];
          if (matched) this.selectedFrame.set(matched);
          this.pendingRawJumpSeq = null;
          this.clearFocusScroll();
        }
        return;
      }

      if (this.isReplay()) {
        // focusMatch()・focusRequestSeq()・サーバーリプレイ読み込み状態と描画更新を購読し、
        // 仮想スクロールのスペーサーとデータ長が確定したタイミングで最寄り行を中央へスクロールする
        const match = isJ1939 ? this.focusJ1939Match() : this.focusMatch();
        this.focusRequestSeq();
        const serverLoading =
          this.isServerReplay() &&
          (isJ1939 ? this.queryState().j1939Loading : this.queryState().loading);
        if (!this.pendingFocusScroll || !match || serverLoading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const renderedIdx = isJ1939
          ? match.primaryIndex
          : match.primaryIndex - (this.filteredFrames().length - rowCount);
        if (renderedIdx < 0 || renderedIdx >= rowCount) {
          this.scheduleFocusScrollRetry();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rowCount, renderedIdx);
        if (settled) {
          this.clearFocusScroll();
        }
        return;
      }

      const scrollbackActive = isJ1939 ? this.j1939Scrollback() : this.isScrollback();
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
    });
  }

  protected setViewKind(next: CanViewKind): void {
    this.viewKind.set(next);
    if (next === 'latest') {
      this.ensureServerLatestLoaded({ retryOnError: true });
    }
  }

  protected retryLatest(): void {
    this.ensureServerLatestLoaded({ retryOnError: true });
  }

  protected setMode(next: CanTraceMode): void {
    this.mode.set(next);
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
    this.replayCursorAtMs.set(null);
    this.replayVersion.update((v) => v + 1);
    this.focusAppliedKey = null;
    this.clearFocusScroll();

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
    if (at === null) return;
    this.viewKind.set('trace');
    this.focusAppliedKey = null;
    this.armFocusScroll();
    this.focusAtMs.set(at);
    this.replayCursorAtMs.set(at);
    this.focusRequestSeq.update((v) => v + 1);
    if (this.isServerReplay()) {
      if (this.useReconstructedJ1939()) this.jumpJ1939ServerReplayTo(at);
      else this.jumpServerReplayTo(at);
    }
  }

  protected focusAtFault(fault: CanReplayFault): void {
    const at = fault.effectiveStartMs ?? fault.requestedStartMs;
    if (!Number.isFinite(at) || at < 0) return;
    this.viewKind.set('trace');
    this.focusAppliedKey = null;
    this.armFocusScroll();
    this.focusAtMs.set(at);
    this.replayCursorAtMs.set(at);
    this.focusRequestSeq.update((v) => v + 1);
    if (this.isServerReplay()) {
      if (this.useReconstructedJ1939()) this.jumpJ1939ServerReplayTo(at);
      else this.jumpServerReplayTo(at);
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
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.j1939Scrollback.set(false);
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
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.j1939Scrollback.set(false);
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
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.j1939Scrollback.set(false);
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
      this.j1939Scrollback.set(true);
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
      this.j1939Scrollback.set(true);
      void this.queryController.jumpJ1939ToTime(targetMs, {
        filter: this.j1939FilterParams(),
        predicate: this.clientJ1939Predicate(),
        contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
      });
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

  protected retryJ1939(): void {
    if (!this.useReconstructedJ1939() || this.isJ1939FilterUnsatisfiable()) return;
    this.clearJ1939FilterTimer();
    void this.queryController.queryJ1939Latest(this.j1939FilterParams(), {
      predicate: this.clientJ1939Predicate(),
    });
  }

  protected resetRenderWindow(): void {
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
  }

  protected selectFrame(frame: CanFrame): void {
    this.selectedJ1939Message.set(null);
    this.queryController.clearJ1939Detail();
    this.selectedFrame.set(frame);
    this.selectedLatestMeta.set(null);
    if (this.isReplay()) {
      this.replayCursorAtMs.set(
        frame.atMs !== null && Number.isFinite(frame.atMs) ? frame.atMs : null,
      );
    }
  }

  protected selectLatestRow(row: CanLatestRow): void {
    this.selectedJ1939Message.set(null);
    this.queryController.clearJ1939Detail();
    this.selectedFrame.set(row.entry.latestFrame);
    this.selectedLatestMeta.set({
      key: row.entry.key,
      prevDataSpaced: row.entry.prevDataSpaced,
      changedBytes: row.entry.changedBytes,
      changedByteCount: row.entry.changedBytes.filter(Boolean).length,
      lengthChanged: row.entry.lengthChanged,
      count: row.entry.count,
      lastIntervalMs: row.entry.lastIntervalMs,
    });
    if (this.isReplay()) {
      const at = row.entry.latestFrame.atMs;
      this.replayCursorAtMs.set(at !== null && Number.isFinite(at) ? at : null);
    }
  }

  protected selectJ1939Message(msg: CanJ1939MessageItem): void {
    this.selectedFrame.set(null);
    this.selectedLatestMeta.set(null);
    this.lastJ1939DetailSyncSig = `${msg.seq}|${msg.status}|${msg.at_ns}|${msg.ack_at_ns ?? ''}|${msg.length}|${msg.packets_received}|${msg.frame_count}|${msg.retransmit_count}|${msg.conflicting_packets}`;
    this.selectedJ1939Message.set(msg);
    if (this.isReplay()) {
      this.replayCursorAtMs.set(Number.isFinite(msg.at_ms) ? msg.at_ms : null);
    }
    void this.queryController.loadJ1939Detail(msg.seq);
  }

  protected jumpToRawConstituentFrame(cf: CanJ1939ConstituentFrame): void {
    const raw = cf.frame;
    const rawFrame = queryItemToCanFrame(raw);
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.clearFilters();
    this.viewKind.set('trace');
    this.mode.set('raw');
    this.selectedJ1939Message.set(null);
    this.lastJ1939DetailSyncSig = null;
    this.queryController.clearJ1939Detail();
    this.selectedLatestMeta.set(null);
    this.selectedFrame.set(rawFrame);
    if (this.isReplay()) {
      this.replayCursorAtMs.set(
        raw.at_ms !== null && Number.isFinite(raw.at_ms) ? raw.at_ms : null,
      );
      const focusAt = untracked(() => this.focusAtMs());
      if (focusAt !== null) {
        const reqSeq = untracked(() => this.focusRequestSeq());
        const serverBacked = untracked(() => this.isServerReplay());
        this.focusAppliedKey = `${untracked(() => this.replayVersion())}:${serverBacked ? 'server' : 'inline'}:${focusAt}:${reqSeq}`;
      }
    }
    this.lastSearchCriteriaKey = untracked(() => this.searchCriteriaKey());
    this.lastServerFilterKey = JSON.stringify(untracked(() => this.bucketFilterParams()));
    this.lastReconstructedJ1939 = false;
    if (this.isLiveRunning() && !this.pausedFollow()) {
      this.monitor.pauseFollow(this.simTime.simMs());
    }
    this.pendingRawJumpSeq = raw.seq;
    this.armFocusScroll();

    // すでにライブ末尾ウィンドウに該当 seq が入っていれば再フェッチせずそのままスクロールする
    if (!this.isServerReplay() && !this.isScrollback()) {
      const liveFrames = untracked(() => this.throttledLive().frames);
      const idx = liveFrames.findIndex((f) => f.seq === raw.seq);
      if (idx >= 0) {
        const needed = liveFrames.length - idx;
        if (untracked(() => this.renderWindow()) < needed) {
          this.renderWindow.set(needed);
        }
        this.selectedFrame.set(liveFrames[idx]);
        this.traceRangeTick.update((v) => v + 1);
        return;
      }
    }

    this.renderWindow.set(MAX_WINDOW_ROWS);
    void this.queryController.jumpToSeq(raw.seq, {
      filter: {},
      contextBefore: 25,
    });
  }

  protected isLatestRowSelected(row: CanLatestRow): boolean {
    const meta = this.selectedLatestMeta();
    if (meta) return meta.key === row.entry.key;
    return this.selectedFrame()?.seq === row.entry.latestFrame.seq;
  }

  protected closeInspector(): void {
    this.selectedFrame.set(null);
    this.selectedLatestMeta.set(null);
    this.selectedJ1939Message.set(null);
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

  protected onLatestRowKeydown(event: KeyboardEvent, row: CanLatestRow): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectLatestRow(row);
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

  protected syncLatestHeaderOffset(): void {
    const offset = this.latestViewport()?.getOffsetToRenderedContentStart() ?? 0;
    if (offset !== untracked(() => this.latestHeaderOffsetPx())) {
      this.latestHeaderOffsetPx.set(offset);
    }
  }

  private armFocusScroll(): void {
    this.pendingFocusScroll = true;
    this.focusScrollRetryCount = 0;
    this.clearFocusScrollRetry();
  }

  private clearFocusScroll(): void {
    this.pendingFocusScroll = false;
    this.focusScrollRetryCount = 0;
    this.clearFocusScrollRetry();
  }

  private clearFocusScrollRetry(): void {
    if (this.focusScrollRetryTimer !== null) {
      clearTimeout(this.focusScrollRetryTimer);
      this.focusScrollRetryTimer = null;
    }
  }

  private scheduleFocusScrollRetry(): void {
    if (this.focusScrollRetryTimer !== null) {
      return;
    }
    if (this.focusScrollRetryCount >= MAX_FOCUS_SCROLL_RETRIES) {
      this.clearFocusScroll();
      return;
    }
    this.focusScrollRetryCount += 1;
    this.focusScrollRetryTimer = setTimeout(() => {
      this.focusScrollRetryTimer = null;
      if (this.pendingFocusScroll) {
        this.traceRangeTick.update((v) => v + 1);
      }
    }, FOCUS_SCROLL_RETRY_MS);
  }

  private clearLiveThrottleTimer(): void {
    if (this.liveThrottleTimer !== null) {
      clearTimeout(this.liveThrottleTimer);
      this.liveThrottleTimer = null;
    }
  }

  private triggerLiveSummaryRefresh(key: string | null): void {
    this.clearLiveSummaryTimer();
    this.lastLiveSummaryFlushAt = Date.now();
    if (key !== null) {
      this.lastLiveSummaryKey = key;
    }
    this.liveSummaryInFlight = true;
    void this.queryController.refreshSummary().finally(() => {
      this.liveSummaryInFlight = false;
      this.liveSummaryTick.update((n) => n + 1);
    });
  }

  private clearLiveSummaryTimer(): void {
    if (this.liveSummaryTimer !== null) {
      clearTimeout(this.liveSummaryTimer);
      this.liveSummaryTimer = null;
    }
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
      this.scheduleFocusScrollRetry();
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
      this.scheduleFocusScrollRetry();
      return false;
    }
    const expectedMaxScroll = Math.max(0, rowCount * CAN_TRACE_ROW_PX + headerHeight - vpSize);
    const clampedTarget = Math.min(rawTarget, Math.max(expectedMaxScroll, actualMaxScroll));
    this.lastScrollTop = Math.min(clampedTarget, actualMaxScroll);
    viewport.scrollToOffset(clampedTarget);
    this.lastScrollTop = el.scrollTop;
    this.syncTraceHeaderOffset();
    const settled = clampedTarget <= 1 || Math.abs(el.scrollTop - clampedTarget) <= 4;
    if (settled || this.focusScrollRetryCount >= MAX_FOCUS_SCROLL_RETRIES) {
      return true;
    }
    this.scheduleFocusScrollRetry();
    return false;
  }

  private clearLiveLatestTimer(): void {
    if (this.liveLatestTimer !== null) {
      clearTimeout(this.liveLatestTimer);
      this.liveLatestTimer = null;
    }
  }

  private clearLiveJ1939Timer(): void {
    if (this.liveJ1939Timer !== null) {
      clearTimeout(this.liveJ1939Timer);
      this.liveJ1939Timer = null;
    }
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

  protected statusLabel(status: CanLatestStatus): string {
    switch (status) {
      case 'changed':
        return $localize`変化あり`;
      case 'stale':
        return $localize`停滞`;
      case 'active':
        return $localize`更新中`;
    }
  }

  protected destText(frame: CanFrame): string {
    const j = frame.j1939;
    if (!j) return '—';
    if (j.daKind === 'global' || j.daKind === 'specific') return j.daHex ?? '—';
    return '—';
  }

  protected j1939DestText(msg: CanJ1939MessageItem): string {
    if (msg.da_kind === 'specific') return msg.da_hex ?? '—';
    if (msg.da_kind === 'global') {
      return msg.transport === 'bam' ? '0xFF (BAM)' : '0xFF (PDU1)';
    }
    return '— (PDU2)';
  }

  protected j1939LengthText(msg: CanJ1939MessageItem): string {
    if (msg.status === 'complete') return `${msg.length} B`;
    if (msg.expected_length > 0) return `0 / ${msg.expected_length} B`;
    return '0 B';
  }

  protected j1939DataPreview(msg: CanJ1939MessageItem): string {
    if (msg.status !== 'complete') return '';
    return formatJ1939DataPreview(msg.data, 32);
  }

  protected j1939FullDataSpaced(dataHex: string): string {
    return formatCanDataHex(dataHex) || '—';
  }

  protected j1939TransportLabel(transport: CanJ1939MessageItem['transport']): string {
    switch (transport) {
      case 'single':
        return $localize`:@@canJ1939TransportSingle:単一フレーム`;
      case 'bam':
        return 'BAM';
      case 'rts_cts':
        return 'RTS/CTS';
    }
  }

  protected j1939StatusLabel(status: CanJ1939MessageStatus): string {
    switch (status) {
      case 'complete':
        return $localize`:@@canJ1939StatusComplete:完了`;
      case 'in_progress':
        return $localize`:@@canJ1939StatusInProgress:受信中`;
      case 'incomplete':
        return $localize`:@@canJ1939StatusIncomplete:未完了`;
      case 'aborted_by_sender':
        return $localize`:@@canJ1939StatusAbortedSender:送信側中断`;
      case 'aborted_by_receiver':
        return $localize`:@@canJ1939StatusAbortedReceiver:受信側中断`;
      case 'timed_out':
        return $localize`:@@canJ1939StatusTimedOut:タイムアウト`;
      case 'replaced':
        return $localize`:@@canJ1939StatusReplaced:上書き中断`;
      case 'lost':
        return $localize`:@@canJ1939StatusLost:パケット欠落`;
      case 'refused':
        return $localize`:@@canJ1939StatusRefused:拒否`;
      case 'evicted':
        return $localize`:@@canJ1939StatusEvicted:リング押出`;
      case 'orphan':
        return $localize`:@@canJ1939StatusOrphan:孤立フレーム`;
    }
  }

  protected j1939StatusSeverity(status: CanJ1939MessageStatus): 'ok' | 'warn' | 'err' {
    if (status === 'complete') return 'ok';
    if (status === 'in_progress') return 'warn';
    return 'err';
  }

  protected j1939FrameRoleLabel(cf: CanJ1939ConstituentFrame): string {
    const role: CanJ1939FrameRole = cf.role;
    switch (role) {
      case 'single':
        return 'Single';
      case 'bam':
        return 'BAM';
      case 'rts':
        return 'RTS';
      case 'cts':
        return 'CTS';
      case 'dt':
        return cf.tp_seq !== null ? `TP.DT #${cf.tp_seq}` : 'TP.DT';
      case 'eom_ack':
        return 'EOMA';
      case 'abort':
        return 'Abort';
      case 'orphan_data':
        return cf.tp_seq !== null ? `Orphan DT #${cf.tp_seq}` : 'Orphan DT';
      case 'orphan_control':
        return 'Orphan CM';
      case 'malformed_announcement':
        return 'Malformed';
      case 'no_session':
        return 'No session';
    }
  }

  protected j1939AbortReasonText(code: number): string {
    const hex = `0x${code.toString(16).toUpperCase().padStart(2, '0')}`;
    switch (code) {
      case 1:
        return $localize`:@@canJ1939Abort1:${hex}:hex:（既存セッション重複）`;
      case 2:
        return $localize`:@@canJ1939Abort2:${hex}:hex:（リソース不足）`;
      case 3:
        return $localize`:@@canJ1939Abort3:${hex}:hex:（タイムアウト）`;
      case 4:
        return $localize`:@@canJ1939Abort4:${hex}:hex:（転送中の CTS 受信）`;
      case 5:
        return $localize`:@@canJ1939Abort5:${hex}:hex:（最大再送回数超過）`;
      case 6:
        return $localize`:@@canJ1939Abort6:${hex}:hex:（予期しないデータパケット）`;
      case 7:
        return $localize`:@@canJ1939Abort7:${hex}:hex:（不正なシーケンス番号）`;
      case 8:
        return $localize`:@@canJ1939Abort8:${hex}:hex:（重複シーケンス番号）`;
      case 9:
        return $localize`:@@canJ1939Abort9:${hex}:hex:（総メッセージ長 > 1785 B）`;
      case 250:
        return $localize`:@@canJ1939Abort250:${hex}:hex:（その他）`;
      default:
        return hex;
    }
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

  private jumpJ1939ServerReplayTo(atMs: number): void {
    this.clearJ1939FilterTimer();
    if (this.isJ1939FilterUnsatisfiable()) return;
    void this.queryController.jumpJ1939ToTime(atMs, {
      filter: this.j1939FilterParams(),
      predicate: this.clientJ1939Predicate(),
      contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
    });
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
    this.serverReplayRunId.set(null);
    this.queryController.setRun(null);
    this.queryController.setRun(runId);
    void this.queryController.refreshSummary().then((resp) => {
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
      this.lastReconstructedJ1939 = untracked(() => this.useReconstructedJ1939());
      if (resp.retention.retained_frames > 0) {
        this.renderWindow.set(MAX_WINDOW_ROWS);
        void this.queryController.loadBuckets(bucketFilter);
        if (untracked(() => this.viewKind()) === 'latest') {
          void this.queryController.loadLatest();
        }
        if (untracked(() => this.useReconstructedJ1939())) {
          // 専用 J1939 effect が serverReplayRunId 更新を受けて `/can/j1939/messages` を自動取得する
          return;
        }
        if (unsatisfiable) return;
        const atMs = untracked(() => this.focusAtMs());
        if (atMs !== null) {
          this.armFocusScroll();
          void this.queryController.jumpToTime(atMs, {
            filter,
            predicate,
            contextBefore: SERVER_REPLAY_JUMP_CONTEXT_BEFORE,
          });
        } else {
          void this.queryController.queryLatest(filter, { predicate });
        }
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
        const key = `${runId}:${vis}:${total}`;
        this.lastLiveLatestKey = key;
        this.lastLiveLatestAttemptKey = key;
        this.lastLiveLatestFlushAt = Date.now();
      }
    }
    void this.queryController.loadLatest();
  }

  private resetQueryForReplayTransition(): void {
    this.clearServerFilterTimer();
    this.clearJ1939FilterTimer();
    this.clearLiveLatestTimer();
    this.clearLiveJ1939Timer();
    this.lastFetchedOverviewKey = null;
    this.lastLiveLatestKey = null;
    this.lastLiveLatestAttemptKey = null;
    this.lastLiveJ1939Key = null;
    this.lastLiveJ1939AttemptKey = null;
    this.lastJ1939QueryKey = null;
    this.pendingRawJumpSeq = null;
    this.j1939Scrollback.set(false);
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
    this.replayCursorAtMs.set(null);
    this.focusAppliedKey = null;
    this.clearFocusScroll();
  }
}
