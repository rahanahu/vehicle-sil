import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import {
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CAN_FLAG_RTR,
  CanFrame,
  CanLatestEntry,
  aggregateCanLatest,
  createLazyCanFrame,
} from '@vehicle-sil/gui-client';
import { Observable, catchError, map, of } from 'rxjs';

const TIMELINE_API_PATH_RE = /^\/?api\/timeline\/([A-Za-z0-9_.-]+)$/;
const EXPECTED_TIMELINE_FORMAT = 2;
const MAX_STD_CAN_ID = 0x7ff;
const MAX_EXT_CAN_ID = 0x1fffffff;
const MAX_CAN_FD_DLC = 64;

/** タイムラインにおける CAN 記録の有無と件数区分。 */
export type CanReplayRecordingState = 'recorded' | 'empty' | 'not-recorded';

/** タイムラインに記録された CAN 欠落件数の内訳。 */
export interface CanReplayDropSummary {
  /** 合計欠落件数（記録上限超過 + 時刻なし除外）。 */
  total: number;
  /** ネットワーク上限・総数上限などによる欠落件数。 */
  limit: number;
  /** 仮想時刻開始前（timestamp < 0）の時刻なしフレーム除外件数。 */
  untimed: number;
}

/** 選択的通信障害で記録されたドロップ件数の内訳。 */
export interface CanReplayFaultDropCounts {
  readonly txCanceled: number;
  readonly rxSuppressed: number;
}

/** タイムライン `faults[]` に記録された選択的通信障害 1 件の正規化モデル。 */
export interface CanReplayFault {
  readonly index: number;
  readonly placement: string;
  readonly network: string;
  readonly participant: string;
  readonly controller: string | null;
  readonly direction: string;
  readonly requestedStartMs: number;
  readonly requestedEndMs: number | null;
  readonly effectiveStartMs: number | null;
  readonly effectiveEndMs: number | null;
  readonly endReason: string;
  readonly dropCounts: CanReplayFaultDropCounts;
  readonly matchedControllers: number;
  /** `effectiveStartMs` / `effectiveEndMs` がともに有限値かつ `effectiveEndMs >= effectiveStartMs` のとき true。 */
  readonly applied: boolean;
}

/** `/can` のポストラン・リプレイ表示用モデル。 */
export interface CanReplayModel {
  readonly frames: readonly CanFrame[];
  readonly latest: readonly CanLatestEntry[];
  readonly networks: readonly string[];
  readonly faults: readonly CanReplayFault[];
  readonly droppedCount: number;
  readonly dropped: CanReplayDropSummary;
  readonly recordingState: CanReplayRecordingState;
  readonly title: string;
  readonly failureAtMs: number | null;
  readonly durationMs: number | null;
  readonly sourceUrl: string | null;
  readonly maxAtMs: number | null;
}

/** タイムライン検証・読み込みエラーの分類。 */
export type CanReplayErrorCode =
  | 'invalid-url'
  | 'http-error'
  | 'file-read-error'
  | 'invalid-json'
  | 'not-timeline'
  | 'unsupported-format'
  | 'invalid-structure';

/** パース・読み込みの結果。 */
export type CanReplayLoadResult =
  | { readonly ok: true; readonly model: CanReplayModel }
  | {
      readonly ok: false;
      readonly code: CanReplayErrorCode;
      readonly status?: number;
      readonly detail?: string;
    };

/** フォーカス時刻に最も近いフレームの一致結果。 */
export interface CanFocusMatch {
  readonly primaryIndex: number;
  readonly nearestSeqs: ReadonlySet<number>;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * `?timeline=` クエリ引数およびサーバーのタイムライン URL を厳密に検証し、
 * 同一オリジンの相対 API パス（`api/timeline/<run_id>`）へ正規化する。
 * 外部 URL・`//`・`..` トラバーサル・クエリ・フラグメントはすべて `null` で拒否する。
 */
export function normalizeTimelineApiPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const match = TIMELINE_API_PATH_RE.exec(raw);
  if (!match) return null;
  const runId = match[1];
  if (runId === '.' || runId === '..' || runId.includes('..')) return null;
  return `api/timeline/${runId}`;
}

/** タイムライン API パスが同一オリジンの安全な形式かを返す。 */
export function isValidTimelineApiPath(raw: string | null | undefined): boolean {
  return normalizeTimelineApiPath(raw) !== null;
}

/** クエリ引数 `at` を 0 以上の有限ミリ秒へ変換する（不正値は `null`）。 */
export function parseFiniteNonNegativeMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** クエリ引数 `view` を検証する。 */
export function parseCanViewParam(raw: string | null | undefined): 'trace' | 'latest' | null {
  return raw === 'trace' || raw === 'latest' ? raw : null;
}

/** クエリ引数 `mode` を検証する。 */
export function parseCanModeParam(raw: string | null | undefined): 'raw' | 'j1939' | null {
  return raw === 'raw' || raw === 'j1939' ? raw : null;
}

/**
 * 別タブで開くスタンドアロン時間の軸ページ（`timeline/?src=...&at=...&lang=...`）の URL を組み立てる。
 * トークンは URL に入れず、`rel="opener"` による sessionStorage 継承を使う。
 */
export function buildStandaloneTimelineUrl(
  timelineUrl: string | null | undefined,
  language: string,
  atMs?: number | null,
): string | null {
  const normalized = normalizeTimelineApiPath(timelineUrl);
  if (!normalized) return null;
  const atPart =
    atMs !== null && atMs !== undefined && Number.isFinite(atMs) && atMs >= 0
      ? `&at=${encodeURIComponent(String(atMs))}`
      : '';
  return `timeline/?src=${encodeURIComponent(`/${normalized}`)}${atPart}&lang=${encodeURIComponent(language)}`;
}

/**
 * 表示中フレーム列から `targetMs` に最も近いフレーム（同距離の同時刻フレームをすべて含む）を求める。
 */
export function findNearestFrameMatch(
  frames: readonly CanFrame[],
  targetMs: number | null,
): CanFocusMatch | null {
  if (targetMs === null || !Number.isFinite(targetMs) || frames.length === 0) return null;
  let bestDist = Number.POSITIVE_INFINITY;
  let primaryIndex = -1;
  for (let i = 0; i < frames.length; i++) {
    const atMs = frames[i].atMs;
    if (atMs === null || !Number.isFinite(atMs)) continue;
    const dist = Math.abs(atMs - targetMs);
    if (dist < bestDist - 1e-9) {
      bestDist = dist;
      primaryIndex = i;
    }
  }
  if (primaryIndex < 0) return null;
  const nearestSeqs = new Set<number>();
  for (const frame of frames) {
    if (frame.atMs === null || !Number.isFinite(frame.atMs)) continue;
    if (Math.abs(Math.abs(frame.atMs - targetMs) - bestDist) <= 1e-9) {
      nearestSeqs.add(frame.seq);
    }
  }
  return { primaryIndex, nearestSeqs };
}

/**
 * タイムラインの省略可能フィールド `faults[]` を安全に正規化する。
 * `faults` を持たない従来の format-2 タイムラインでも空配列を返し、読み込みを壊さない。
 */
export function parseReplayFaults(raw: unknown): CanReplayFault[] {
  if (!Array.isArray(raw)) return [];
  const faults: CanReplayFault[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (!hasOwn(item, 'requested_start_ms') || !isFiniteNonNegative(item['requested_start_ms'])) {
      continue;
    }
    const requestedStartMs = item['requested_start_ms'];
    const rawIndex = hasOwn(item, 'index') ? item['index'] : undefined;
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0
        ? rawIndex
        : faults.length;
    const requestedEndMs =
      hasOwn(item, 'requested_end_ms') && isFiniteNonNegative(item['requested_end_ms'])
        ? item['requested_end_ms']
        : null;
    const effectiveStartMs =
      hasOwn(item, 'effective_start_ms') && isFiniteNonNegative(item['effective_start_ms'])
        ? item['effective_start_ms']
        : null;
    const effectiveEndMs =
      hasOwn(item, 'effective_end_ms') && isFiniteNonNegative(item['effective_end_ms'])
        ? item['effective_end_ms']
        : null;
    const applied =
      effectiveStartMs !== null && effectiveEndMs !== null && effectiveEndMs >= effectiveStartMs;

    const rawDrop =
      hasOwn(item, 'drop_counts') && isPlainObject(item['drop_counts'])
        ? item['drop_counts']
        : null;
    const txCanceled =
      rawDrop && hasOwn(rawDrop, 'tx_canceled') && isFiniteNonNegative(rawDrop['tx_canceled'])
        ? Math.trunc(rawDrop['tx_canceled'])
        : 0;
    const rxSuppressed =
      rawDrop && hasOwn(rawDrop, 'rx_suppressed') && isFiniteNonNegative(rawDrop['rx_suppressed'])
        ? Math.trunc(rawDrop['rx_suppressed'])
        : 0;
    const matchedControllers =
      hasOwn(item, 'matched_controllers') && isFiniteNonNegative(item['matched_controllers'])
        ? Math.trunc(item['matched_controllers'])
        : 0;

    faults.push({
      index,
      placement:
        hasOwn(item, 'placement') && typeof item['placement'] === 'string' ? item['placement'] : '',
      network:
        hasOwn(item, 'network') && typeof item['network'] === 'string' ? item['network'] : '',
      participant:
        hasOwn(item, 'participant') && typeof item['participant'] === 'string'
          ? item['participant']
          : '',
      controller: hasOwn(item, 'controller') ? nonEmptyString(item['controller']) : null,
      direction:
        hasOwn(item, 'direction') && typeof item['direction'] === 'string' ? item['direction'] : '',
      requestedStartMs,
      requestedEndMs,
      effectiveStartMs,
      effectiveEndMs,
      endReason:
        hasOwn(item, 'end_reason') && typeof item['end_reason'] === 'string'
          ? item['end_reason']
          : '',
      dropCounts: { txCanceled, rxSuppressed },
      matchedControllers,
      applied,
    });
  }
  return faults;
}

/**
 * 指定仮想時刻 `atMs` において有効な通信障害一覧を返す。
 * 適用済み区間は半開区間 `[effectiveStartMs, effectiveEndMs)`、点障害（`start === end`）は `atMs === start` で有効とみなす。
 */
export function activeFaultsAt(
  faults: readonly CanReplayFault[],
  atMs: number | null,
): readonly CanReplayFault[] {
  if (atMs === null || !Number.isFinite(atMs) || faults.length === 0) return [];
  return faults.filter((fault) => {
    if (!fault.applied || fault.effectiveStartMs === null || fault.effectiveEndMs === null) {
      return false;
    }
    if (fault.effectiveStartMs === fault.effectiveEndMs) {
      return atMs === fault.effectiveStartMs;
    }
    return atMs >= fault.effectiveStartMs && atMs < fault.effectiveEndMs;
  });
}

/**
 * 有効な障害の中にタップ位置の非対称性（バス上の観測点にはフレームが出ても対象 ECU に届かない可能性）を
 * 生じさせる障害（`rx` / `both` / `ecu_gate`）が含まれるかを返す。
 */
export function hasTapAsymmetryFault(activeFaults: readonly CanReplayFault[]): boolean {
  return activeFaults.some(
    (fault) =>
      fault.direction === 'rx' || fault.direction === 'both' || fault.placement === 'ecu_gate',
  );
}

function extractFailureAtMs(steps: readonly unknown[]): number | null {
  for (const rawStep of steps) {
    if (!isPlainObject(rawStep) || rawStep['status'] !== 'failed') continue;
    const failed = hasOwn(rawStep, 'failed') ? rawStep['failed'] : null;
    if (isPlainObject(failed) && isFiniteNonNegative(failed['at_ms'])) {
      return failed['at_ms'];
    }
    if (isFiniteNonNegative(rawStep['at_ms'])) {
      return rawStep['at_ms'];
    }
    return null;
  }
  return null;
}

function extractTitle(
  doc: Record<string, unknown>,
  fallbackLabel: string | null,
  sourceUrl: string | null,
): string {
  const scenario =
    hasOwn(doc, 'scenario') && isPlainObject(doc['scenario']) ? doc['scenario'] : null;
  return (
    (scenario ? nonEmptyString(scenario['name']) : null) ??
    (scenario ? nonEmptyString(scenario['file']) : null) ??
    (hasOwn(doc, 'file') ? nonEmptyString(doc['file']) : null) ??
    nonEmptyString(fallbackLabel) ??
    nonEmptyString(sourceUrl) ??
    'timeline.json'
  );
}

/**
 * `vehicle_sil_timeline` (format 2) の JSON 文字列またはオブジェクトを検証し、`CanReplayModel` へ変換する。
 *
 * - `can_frames === undefined`（未記録）、`can_frames: []`（0 件記録）、欠落（`limits.can_dropped` /
 *   `can_frames_dropped`）を厳密に区別する。
 * - 不正 JSON・非タイムラインファイル・未対応フォーマット・不正フィールドを明示エラーで返す。
 */
export function parseCanReplayTimeline(
  input: unknown,
  options: { label?: string | null; sourceUrl?: string | null } = {},
): CanReplayLoadResult {
  let doc: unknown = input;
  if (typeof input === 'string') {
    try {
      doc = JSON.parse(input);
    } catch (err) {
      return {
        ok: false,
        code: 'invalid-json',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!isPlainObject(doc) || !hasOwn(doc, 'vehicle_sil_timeline')) {
    return { ok: false, code: 'not-timeline' };
  }

  const formatVersion = doc['vehicle_sil_timeline'];
  if (formatVersion !== EXPECTED_TIMELINE_FORMAT) {
    return {
      ok: false,
      code: 'unsupported-format',
      detail: String(formatVersion),
    };
  }

  if (hasOwn(doc, 'scenario') && doc['scenario'] !== null && !isPlainObject(doc['scenario'])) {
    return { ok: false, code: 'invalid-structure', detail: 'scenario' };
  }
  if (hasOwn(doc, 'steps') && doc['steps'] !== undefined && !Array.isArray(doc['steps'])) {
    return { ok: false, code: 'invalid-structure', detail: 'steps' };
  }
  if (
    hasOwn(doc, 'limits') &&
    doc['limits'] !== undefined &&
    doc['limits'] !== null &&
    !isPlainObject(doc['limits'])
  ) {
    return { ok: false, code: 'invalid-structure', detail: 'limits' };
  }

  const hasCanFramesProp = hasOwn(doc, 'can_frames') && doc['can_frames'] !== undefined;
  if (hasCanFramesProp && !Array.isArray(doc['can_frames'])) {
    return { ok: false, code: 'invalid-structure', detail: 'can_frames' };
  }

  const frames: CanFrame[] = [];
  const networkTable: string[] = [];
  const networkIndex = new Map<string, number>();
  const networkSet = new Set<string>();
  let prevAtMs: number | null = null;
  let maxAtMs: number | null = null;

  if (hasCanFramesProp) {
    const rawFrames = doc['can_frames'] as unknown[];
    for (let i = 0; i < rawFrames.length; i++) {
      const raw = rawFrames[i];
      if (!isPlainObject(raw)) {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}]` };
      }
      if (!hasOwn(raw, 'at_ms') || !isFiniteNonNegative(raw['at_ms'])) {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].at_ms` };
      }
      const atMs = raw['at_ms'];

      if (
        hasOwn(raw, 'extended') &&
        raw['extended'] !== undefined &&
        typeof raw['extended'] !== 'boolean'
      ) {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].extended` };
      }
      const extended = raw['extended'] === true;

      if (!hasOwn(raw, 'id') || typeof raw['id'] !== 'number' || !Number.isInteger(raw['id'])) {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].id` };
      }
      const id = raw['id'];
      const maxId = extended ? MAX_EXT_CAN_ID : MAX_STD_CAN_ID;
      if (id < 0 || id > maxId) {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].id` };
      }

      if (
        hasOwn(raw, 'network') &&
        raw['network'] !== undefined &&
        typeof raw['network'] !== 'string'
      ) {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].network` };
      }
      const network = typeof raw['network'] === 'string' ? raw['network'] : '';

      if (hasOwn(raw, 'data') && raw['data'] !== undefined && typeof raw['data'] !== 'string') {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].data` };
      }
      const dataHex =
        typeof raw['data'] === 'string' ? raw['data'].replace(/\s+/g, '').toUpperCase() : '';

      if (hasOwn(raw, 'dlc') && raw['dlc'] !== undefined) {
        if (
          typeof raw['dlc'] !== 'number' ||
          !Number.isInteger(raw['dlc']) ||
          raw['dlc'] < 0 ||
          raw['dlc'] > MAX_CAN_FD_DLC
        ) {
          return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].dlc` };
        }
      }
      const dlc =
        hasOwn(raw, 'dlc') && typeof raw['dlc'] === 'number'
          ? raw['dlc']
          : Math.floor(dataHex.length / 2);

      if (hasOwn(raw, 'rtr') && raw['rtr'] !== undefined && typeof raw['rtr'] !== 'boolean') {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].rtr` };
      }
      if (hasOwn(raw, 'fd') && raw['fd'] !== undefined && typeof raw['fd'] !== 'boolean') {
        return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].fd` };
      }
      const rtr = raw['rtr'] === true;
      const fd = raw['fd'] === true;

      const deltaMs = prevAtMs !== null ? atMs - prevAtMs : null;
      prevAtMs = atMs;
      if (maxAtMs === null || atMs > maxAtMs) {
        maxAtMs = atMs;
      }
      let netIdx = -1;
      if (network) {
        networkSet.add(network);
        const existingIdx = networkIndex.get(network);
        if (existingIdx !== undefined) {
          netIdx = existingIdx;
        } else {
          netIdx = networkTable.length;
          networkTable.push(network);
          networkIndex.set(network, netIdx);
        }
      }
      const flags =
        (extended ? CAN_FLAG_EXTENDED : 0) | (rtr ? CAN_FLAG_RTR : 0) | (fd ? CAN_FLAG_FD : 0);

      frames.push(
        createLazyCanFrame(
          {
            seq: i + 1,
            atMs,
            deltaMs,
            netIdx,
            id,
            flags,
            dlc,
            dataHex,
          },
          networkTable,
        ),
      );
    }
  }

  let limitDropped = 0;
  let untimedDropped = 0;
  let sawLimitsCanDropped = false;
  const limits = hasOwn(doc, 'limits') && isPlainObject(doc['limits']) ? doc['limits'] : null;
  if (limits && hasOwn(limits, 'can_dropped') && Array.isArray(limits['can_dropped'])) {
    sawLimitsCanDropped = true;
    for (const entry of limits['can_dropped'] as unknown[]) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry['network'] === 'string' && entry['network']) {
        networkSet.add(entry['network']);
      }
      if (
        hasOwn(entry, 'dropped') &&
        typeof entry['dropped'] === 'number' &&
        Number.isFinite(entry['dropped']) &&
        entry['dropped'] > 0
      ) {
        limitDropped += Math.trunc(entry['dropped']);
      }
      if (
        hasOwn(entry, 'untimed_dropped') &&
        typeof entry['untimed_dropped'] === 'number' &&
        Number.isFinite(entry['untimed_dropped']) &&
        entry['untimed_dropped'] > 0
      ) {
        untimedDropped += Math.trunc(entry['untimed_dropped']);
      }
    }
  }
  if (
    !sawLimitsCanDropped &&
    hasOwn(doc, 'can_frames_dropped') &&
    typeof doc['can_frames_dropped'] === 'number' &&
    Number.isFinite(doc['can_frames_dropped']) &&
    doc['can_frames_dropped'] > 0
  ) {
    limitDropped += Math.trunc(doc['can_frames_dropped']);
  }

  const droppedCount = limitDropped + untimedDropped;
  const recordingState: CanReplayRecordingState = !hasCanFramesProp
    ? 'not-recorded'
    : frames.length === 0
      ? 'empty'
      : 'recorded';

  const recordedToMs =
    hasOwn(doc, 'recorded_to_ms') && isFiniteNonNegative(doc['recorded_to_ms'])
      ? doc['recorded_to_ms']
      : null;
  const durationMs =
    recordedToMs !== null && maxAtMs !== null
      ? Math.max(recordedToMs, maxAtMs)
      : (recordedToMs ?? maxAtMs);

  const steps =
    hasOwn(doc, 'steps') && Array.isArray(doc['steps']) ? (doc['steps'] as unknown[]) : [];
  const failureAtMs = extractFailureAtMs(steps);
  const faults = parseReplayFaults(hasOwn(doc, 'faults') ? doc['faults'] : undefined);
  const sourceUrl = options.sourceUrl ?? null;

  return {
    ok: true,
    model: {
      frames,
      latest: aggregateCanLatest(frames),
      networks: [...networkSet].sort(),
      faults,
      droppedCount,
      dropped: {
        total: droppedCount,
        limit: limitDropped,
        untimed: untimedDropped,
      },
      recordingState,
      title: extractTitle(doc, options.label ?? null, sourceUrl),
      failureAtMs,
      durationMs,
      sourceUrl,
      maxAtMs,
    },
  };
}

/**
 * サーバーの `api/timeline/{run_id}` またはローカル `.timeline.json` から
 * CAN リプレイモデルを読み込むサービス。
 */
@Injectable({ providedIn: 'root' })
export class CanReplayLoader {
  private readonly http = inject(HttpClient);

  /**
   * タイムライン API パスを厳密検証し、`HttpClient`（`authInterceptor` 経由で認証トークン付与）で取得してパースする。
   */
  loadFromUrl(rawUrl: string): Observable<CanReplayLoadResult> {
    const normalized = normalizeTimelineApiPath(rawUrl);
    if (!normalized) {
      return of({ ok: false, code: 'invalid-url', detail: rawUrl });
    }
    return this.http.get(normalized, { responseType: 'text' }).pipe(
      map((text) => parseCanReplayTimeline(text, { label: normalized, sourceUrl: normalized })),
      catchError((err: unknown) => {
        if (err instanceof HttpErrorResponse) {
          return of({
            ok: false as const,
            code: 'http-error' as const,
            status: err.status,
            detail: err.statusText || err.message,
          });
        }
        return of({
          ok: false as const,
          code: 'http-error' as const,
          detail: err instanceof Error ? err.message : String(err),
        });
      }),
    );
  }

  /** ローカル `.timeline.json` ファイルを `File.text()` で読み込み、パースする。 */
  async loadFromFile(file: File): Promise<CanReplayLoadResult> {
    let text: string;
    try {
      text = await file.text();
    } catch (err) {
      return {
        ok: false,
        code: 'file-read-error',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    return parseCanReplayTimeline(text, { label: file.name, sourceUrl: null });
  }
}
