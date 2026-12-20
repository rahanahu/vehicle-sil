import {
  ActionError,
  type CanFrame,
  type CanJ1939MessageItem,
  type CanMonitorState,
  type CanVisibilityState,
} from '@vehicle-sil/gui-client';
import {
  DEFAULT_CAN_QUERY_PAGE_SIZE,
  type CanCodecDecodeRequest,
  type CanJ1939MessageFilterParams,
} from '@vehicle-sil/gui-client/can';
import { HttpError } from '@vehicle-sil/gui-client/low';
import { SelectedLatestMeta } from './can-inspector';
import { CanReplayLoadResult } from './can-replay';
import { CanTraceMode } from './can-search';

/** 表示ビューの種類: 時系列トレースまたは ID 別最新値（固定行）。 */
export type CanViewKind = 'trace' | 'latest';

/**
 * Trace ストリームの動作モード（`viewKind` タブ切替から独立）。
 * - `'raw'`: Raw CAN フレーム表示
 * - `'j1939-reconstructed'`: C++ バックエンドによる 1 メッセージ = 1 行の J1939 再構成
 * - `'j1939-degraded'`: 単一フレームの 29-bit ID 解釈のみ（外部モニター・インラインタイムライン・未対応バックエンド）
 */
export type CanTraceStreamMode = 'raw' | 'j1939-reconstructed' | 'j1939-degraded';

/** ID 別最新値ビューの集計対象スコープ区分。 */
export type LatestScopeKind = 'ring-full' | 'ring-evicted' | 'ws-tail' | 'inline-timeline';

/** インスペクターで選択中の行を表す単一の判別共用体 SSOT。 */
export type CanSelection =
  | { readonly kind: 'trace-frame'; readonly frame: CanFrame }
  | { readonly kind: 'latest-row'; readonly frame: CanFrame; readonly meta: SelectedLatestMeta }
  | { readonly kind: 'j1939-message'; readonly message: CanJ1939MessageItem }
  | null;

export type CanQueryTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'live'; readonly runId: string }
  | { readonly kind: 'server-replay'; readonly runId: string };

export type ActiveDecodeTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable'; readonly reason: string | null }
  | {
      readonly kind: 'decode';
      readonly key: string;
      readonly request: CanCodecDecodeRequest;
    };

export interface LiveDisplaySlice {
  readonly runId: string | null;
  readonly frames: readonly CanFrame[];
  readonly latest: readonly import('@vehicle-sil/gui-client').CanLatestEntry[];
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
export type TraceScrollIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'focus-time'; retries: number }
  | { readonly kind: 'raw-seq'; readonly seq: number; retries: number }
  | { readonly kind: 'j1939-seq'; readonly seq: number; retries: number };

/** 欠落カウントの内訳 1 項目。 */
export interface DropBreakdownItem {
  key: 'queue' | 'stream' | 'untimed' | 'buffer' | 'client';
  label: string;
  count: number;
}

/** 既定で DOM に描画する最新フレーム件数の上限（仮想スクロールと併用して古い範囲を段階表示）。 */
export const DEFAULT_RENDER_WINDOW = 300;
/** 「さらに表示」で広げる件数。 */
export const RENDER_WINDOW_STEP = 500;
/** 仮想スクロール表ヘッダーの目安高さ（px）。 */
export const CAN_TRACE_HEADER_PX = 34;
/** ライブ追従中の WS `can_frames` バーストを UI シグナルへ反映する最小間隔（10 Hz）。 */
export const LIVE_UPDATE_THROTTLE_MS = 100;
/** ライブ実行中に ID 別最新値（`/can/latest`）を再取得する最小間隔（ms）。 */
export const LIVE_LATEST_REFRESH_MS = 150;
/** サーバー検索フィルターのデバウンス間隔（ms）。 */
export const SERVER_FILTER_DEBOUNCE_MS = 150;
/** サーバーリプレイで `?at=<ms>` フォーカス先へジャンプする際に前方へ含める文脈フレーム件数。 */
export const SERVER_REPLAY_JUMP_CONTEXT_BEFORE = Math.floor(DEFAULT_CAN_QUERY_PAGE_SIZE / 2);
/** 仮想スクロールのスペーサー反映待ちリトライ間隔（ms）と上限回数。 */
export const FOCUS_SCROLL_RETRY_MS = 16;
export const MAX_FOCUS_SCROLL_RETRIES = 12;

export function sameQueryTarget(a: CanQueryTarget, b: CanQueryTarget): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'none' || (b.kind !== 'none' && a.runId === b.runId);
}

export function sameDecodeTarget(a: ActiveDecodeTarget, b: ActiveDecodeTarget): boolean {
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

export function j1939DetailSyncSig(msg: CanJ1939MessageItem): string {
  return `${msg.seq}|${msg.status}|${msg.at_ns}|${msg.ack_at_ns ?? ''}|${msg.length}|${msg.packets_received}|${msg.frame_count}|${msg.retransmit_count}|${msg.conflicting_packets}`;
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof ActionError) {
    return error.code === 'aborted';
  }
  if (error instanceof HttpError) {
    return error.status === 0 && error.statusText === 'aborted';
  }
  return error instanceof Error && error.name === 'AbortError';
}

export function replayErrorText(result: Extract<CanReplayLoadResult, { ok: false }>): string {
  switch (result.code) {
    case 'invalid-url':
      return $localize`不正なタイムライン URL です。同一サーバーの api/timeline/<実行 ID> のみ開けます。`;
    case 'http-error':
      if (result.status === 401) {
        return $localize`認証トークンが必要です。GUI サーバーが表示した新しい URL を新しいタブで開くか、アドレスバーに貼り付けて再読み込みしてください。`;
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
      return $localize`未対応のタイムライン形式（バージョン ${result.detail ?? '?'}:version:）です。形式 2 または 3 のみ開けます。`;
    case 'invalid-structure':
      return $localize`タイムラインファイルの構造が不正です（${result.detail ?? '?'}:field:）。`;
  }
}

export function buildFocusRequestKey(replayVersion: number, atMs: number, reqSeq: number): string {
  return `${replayVersion}:${atMs}:${reqSeq}`;
}

export function buildFocusKey(
  replayVersion: number,
  kind: 'j1939' | 'server' | 'inline',
  mode: CanTraceMode,
  atMs: number,
  reqSeq: number,
): string {
  return `${buildFocusRequestKey(replayVersion, atMs, reqSeq)}:${kind}:${mode}`;
}

export function formatJ1939QueryKey(
  runId: string,
  params: CanJ1939MessageFilterParams,
  dataQuery: string,
  unsatisfiable: boolean,
  retryStage: string,
): string {
  return JSON.stringify([runId, params, dataQuery, unsatisfiable, retryStage]);
}

export function computeServerReplayDropBreakdown(untimed: number): readonly DropBreakdownItem[] {
  return untimed > 0 ? [{ key: 'untimed', label: $localize`時刻なし除外`, count: untimed }] : [];
}

export function computeReplayDropBreakdown(
  dropped:
    { readonly total: number; readonly limit: number; readonly untimed: number } | null | undefined,
): readonly DropBreakdownItem[] {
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

export function computeLiveDropBreakdown(
  summaryDrops:
    | {
        readonly queue?: number;
        readonly stream?: number;
        readonly untimed?: number;
        readonly buffer?: number;
      }
    | null
    | undefined,
  ringLogBacked: boolean,
  clientDropped: number,
): readonly DropBreakdownItem[] {
  const items: DropBreakdownItem[] = [];
  if ((summaryDrops?.queue ?? 0) > 0) {
    items.push({ key: 'queue', label: $localize`キュー超過`, count: summaryDrops!.queue! });
  }
  if ((summaryDrops?.stream ?? 0) > 0) {
    items.push({ key: 'stream', label: $localize`ストリーム欠落`, count: summaryDrops!.stream! });
  }
  if ((summaryDrops?.untimed ?? 0) > 0) {
    items.push({ key: 'untimed', label: $localize`時刻なし除外`, count: summaryDrops!.untimed! });
  }
  if (!ringLogBacked && (summaryDrops?.buffer ?? 0) > 0) {
    items.push({
      key: 'buffer',
      label: $localize`サーバーバッファ上限`,
      count: summaryDrops!.buffer!,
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
}

export function computeReplayVisibilityLabel(loading: boolean, hasError: boolean): string {
  if (loading) return $localize`読み込み中`;
  if (hasError) return $localize`読み込みエラー`;
  return $localize`リプレイ`;
}

export function computeExternalMonitorVisibilityLabel(state: CanMonitorState): string | null {
  switch (state) {
    case 'connecting':
      return $localize`外部接続中`;
    case 'recording':
      return $localize`外部監視中`;
    case 'failed':
      return $localize`接続失敗`;
    case 'ended':
      return $localize`切断済み`;
    default:
      return null;
  }
}

export function computeLiveVisibilityLabel(v: CanVisibilityState): string {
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
}
