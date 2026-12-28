import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { CanFrame, CanLatestEntry } from '@vehicle-sil/gui-client';
import {
  aggregateCanLatest,
  CAN_FLAG_EXTENDED,
  CAN_FLAG_FD,
  CAN_FLAG_RTR,
  createLazyCanFrame,
} from '@vehicle-sil/gui-client/can';
import {
  VehicleSilTimelineFault,
  VehicleSilTimelineFaultDropCounts,
  isFaultActiveAt,
  readFaults,
} from '@vehicle-sil/gui-client/timeline';
import { Observable, catchError, map, of } from 'rxjs';

const TIMELINE_API_PATH_RE = /^\/?api\/timeline\/([A-Za-z0-9_.-]+)$/;
const SUPPORTED_TIMELINE_FORMATS = new Set<number>([2, 3, 4]);
const MAX_STD_CAN_ID = 0x7ff;
const MAX_EXT_CAN_ID = 0x1fffffff;
const MAX_CAN_DLC = 15;
const CAN_FD_PAYLOAD_LENGTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64] as const;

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

/** タイムライン `can_log` に記録されたサイドカー `.canlog` の保持メタデータ。 */
export interface CanReplayCanLogMeta {
  readonly format: number;
  readonly maxBytes: number;
  readonly totalFrames: number;
  readonly retainedFrames: number;
  readonly droppedFrames: number;
  readonly untimedDropped: number;
  readonly oldestSeq: number;
  readonly latestSeq: number;
  readonly oldestMs: number | null;
  readonly latestMs: number | null;
}

/** 選択的通信障害で記録されたドロップ件数の内訳。 */
export type CanReplayFaultDropCounts = VehicleSilTimelineFaultDropCounts;

/** タイムライン `faults[]` に記録された選択的通信障害 1 件の正規化モデル。 */
export type CanReplayFault = VehicleSilTimelineFault;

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
  readonly runId: string | null;
  readonly canLog: CanReplayCanLogMeta | null;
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
 * `?timeline=` クエリ引数およびサーバーのタイムライン URL から `<run_id>` を抽出する。
 * 不正なパス・トラバーサル・外部 URL は `null` を返す。
 */
export function extractTimelineRunId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const match = TIMELINE_API_PATH_RE.exec(raw);
  if (!match) return null;
  const runId = match[1];
  if (runId === '.' || runId === '..' || runId.includes('..')) return null;
  return runId;
}

/**
 * `?timeline=` クエリ引数およびサーバーのタイムライン URL を厳密に検証し、
 * 同一オリジンの相対 API パス（`api/timeline/<run_id>`）へ正規化する。
 * 外部 URL・`//`・`..` トラバーサル・クエリ・フラグメントはすべて `null` で拒否する。
 */
export function normalizeTimelineApiPath(raw: string | null | undefined): string | null {
  const runId = extractTimelineRunId(raw);
  return runId ? `api/timeline/${runId}` : null;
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

/** `/can` 比較リプレイでの現在表示ロール（After 主 / Before 基準）。 */
export type CanCompareRole = 'after' | 'before';

/** クエリ引数 `compareRole` を検証する。 */
export function parseCanCompareRole(raw: string | null | undefined): CanCompareRole | null {
  return raw === 'after' || raw === 'before' ? raw : null;
}

/**
 * 別タブで開くスタンドアロン時間の軸ページ（`timeline/?src=...&compare=...&at=...&lang=...`）の URL を組み立てる。
 * トークンは URL に入れず、`rel="opener"` による sessionStorage 継承を使う。
 */
export function buildStandaloneTimelineUrl(
  timelineUrl: string | null | undefined,
  language: string,
  atMs?: number | null,
  compareUrl?: string | null,
): string | null {
  const normalized = normalizeTimelineApiPath(timelineUrl);
  if (!normalized) return null;
  const compareNormalized = normalizeTimelineApiPath(compareUrl);
  const comparePart = compareNormalized
    ? `&compare=${encodeURIComponent(`/${compareNormalized}`)}`
    : '';
  const atPart =
    atMs !== null && atMs !== undefined && Number.isFinite(atMs) && atMs >= 0
      ? `&at=${encodeURIComponent(String(atMs))}`
      : '';
  return `timeline/?src=${encodeURIComponent(`/${normalized}`)}${comparePart}${atPart}&lang=${encodeURIComponent(language)}`;
}

/** リプレイのフォーカス時刻（`?at=<ms>`）近傍とみなす最大時間差（ms）。これより遠い別時刻のフレームへ飛ばさない。 */
export const FOCUS_NEAREST_MAX_DISTANCE_MS = 250;

/** サーバーウィンドウの前後ページ有無および近傍許容幅（ウィンドウ外・遠距離フォーカスへの誤ハイライト抑止用）。 */
export interface CanFocusWindowBounds {
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly maxDistanceMs?: number;
}

/**
 * 表示中フレーム列から `targetMs` に最も近いフレーム（同距離の同時刻フレームをすべて含む）を求める。
 * `bounds` に前後ページあり（`hasOlder` / `hasNewer`）が指定され、`targetMs` が現在ウィンドウ外にあるとき、
 * または `maxDistanceMs` を超えて離れているときは `null` を返す。
 */
export function findNearestFrameMatch(
  frames: readonly CanFrame[],
  targetMs: number | null,
  bounds?: CanFocusWindowBounds,
): CanFocusMatch | null {
  if (targetMs === null || !Number.isFinite(targetMs) || frames.length === 0) return null;
  if (bounds?.hasOlder || bounds?.hasNewer) {
    let firstAtMs: number | null = null;
    let lastAtMs: number | null = null;
    for (const frame of frames) {
      const at = frame.atMs;
      if (at !== null && Number.isFinite(at)) {
        firstAtMs = at;
        break;
      }
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      const at = frames[i].atMs;
      if (at !== null && Number.isFinite(at)) {
        lastAtMs = at;
        break;
      }
    }
    if (bounds.hasOlder && firstAtMs !== null && targetMs < firstAtMs - 1e-9) {
      return null;
    }
    if (bounds.hasNewer && lastAtMs !== null && targetMs > lastAtMs + 1e-9) {
      return null;
    }
  }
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
  if (
    bounds?.maxDistanceMs !== undefined &&
    Number.isFinite(bounds.maxDistanceMs) &&
    bestDist > bounds.maxDistanceMs + 1e-9
  ) {
    return null;
  }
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
 * タイムラインの省略可能フィールド `faults[]` を `gui/timeline` の共通リーダーで正規化する。
 * `faults` を持たない従来の format-2 タイムラインでも空配列を返し、読み込みを壊さない。
 */
export function parseReplayFaults(raw: unknown): CanReplayFault[] {
  return readFaults(raw);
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
  return faults.filter((fault) => isFaultActiveAt(fault, atMs));
}

function payloadLengthToDlc(byteLength: number): number {
  if (byteLength <= 8) return Math.max(0, byteLength);
  for (let dlc = 9; dlc <= MAX_CAN_DLC; dlc++) {
    if (byteLength <= CAN_FD_PAYLOAD_LENGTHS[dlc]) return dlc;
  }
  return MAX_CAN_DLC;
}

function parseCanLogMeta(raw: unknown): CanReplayCanLogMeta | null {
  if (!isPlainObject(raw)) return null;
  const format = raw['format'];
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1) return null;
  const maxBytes =
    isFiniteNonNegative(raw['max_bytes']) && raw['max_bytes'] >= 1
      ? Math.trunc(raw['max_bytes'])
      : 0;
  const totalFrames = isFiniteNonNegative(raw['total_frames'])
    ? Math.trunc(raw['total_frames'])
    : 0;
  const retainedFrames = isFiniteNonNegative(raw['retained_frames'])
    ? Math.trunc(raw['retained_frames'])
    : 0;
  const droppedFrames = isFiniteNonNegative(raw['dropped_frames'])
    ? Math.trunc(raw['dropped_frames'])
    : 0;
  const untimedDropped = isFiniteNonNegative(raw['untimed_dropped'])
    ? Math.trunc(raw['untimed_dropped'])
    : 0;
  const oldestSeq = isFiniteNonNegative(raw['oldest_seq']) ? Math.trunc(raw['oldest_seq']) : 0;
  const latestSeq = isFiniteNonNegative(raw['latest_seq']) ? Math.trunc(raw['latest_seq']) : 0;
  const oldestMs = isFiniteNonNegative(raw['oldest_ms']) ? raw['oldest_ms'] : null;
  const latestMs = isFiniteNonNegative(raw['latest_ms']) ? raw['latest_ms'] : null;
  return {
    format,
    maxBytes,
    totalFrames,
    retainedFrames,
    droppedFrames,
    untimedDropped,
    oldestSeq,
    latestSeq,
    oldestMs,
    latestMs,
  };
}

/**
 * 有効な障害の中にタップ位置の非対称性（バス上の観測点にはフレームが出ても対象 ECU に届かない可能性）を
 * 生じさせる CAN 障害（または種別不明の旧 v2 障害）が含まれるかを返す。
 * LIN / Ethernet 障害に対しては CAN タップ前提の警告を出さない。
 */
export function hasTapAsymmetryFault(activeFaults: readonly CanReplayFault[]): boolean {
  return activeFaults.some(
    (fault) =>
      (fault.networkKind === 'can' || fault.networkKind === null) &&
      (fault.direction === 'rx' || fault.direction === 'both' || fault.placement === 'ecu_gate'),
  );
}

function normalizeZero(v: number): number {
  return v === 0 ? 0 : v;
}

function extractFailureAtMs(steps: readonly unknown[], scenario: unknown): number | null {
  if (
    isPlainObject(scenario) &&
    scenario['status'] === 'failed' &&
    hasOwn(scenario, 'failed_at_ms') &&
    isFiniteNonNegative(scenario['failed_at_ms'])
  ) {
    return normalizeZero(scenario['failed_at_ms']);
  }
  for (const rawStep of steps) {
    if (!isPlainObject(rawStep) || rawStep['status'] !== 'failed') continue;
    const failureObj = hasOwn(rawStep, 'failure')
      ? isPlainObject(rawStep['failure'])
        ? rawStep['failure']
        : null
      : hasOwn(rawStep, 'failed') && isPlainObject(rawStep['failed'])
        ? rawStep['failed']
        : null;
    if (failureObj !== null && isFiniteNonNegative(failureObj['at_ms'])) {
      return normalizeZero(failureObj['at_ms']);
    }
    if (isFiniteNonNegative(rawStep['at_ms'])) {
      return normalizeZero(rawStep['at_ms']);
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
 * `vehicle_sil_timeline` (format 2 / 3 / 4) の JSON 文字列またはオブジェクトを検証し、`CanReplayModel` へ変換する。
 *
 * - `can_frames === undefined`（未記録）、`can_frames: []`（0 件記録）、欠落（`limits.can_dropped`）を
 *   厳密に区別する。
 * - `skipInlineFrames: true` を指定すると、サーバー `.canlog` リプレイ時のためにインライン `can_frames` の
 *   フレーム構築・最新値集計を省略し、メタデータと障害情報のみを軽量に抽出する。
 * - 不正 JSON・非タイムラインファイル・未対応フォーマット・不正フィールドを明示エラーで返す。
 */
export function parseCanReplayTimeline(
  input: unknown,
  options: { label?: string | null; sourceUrl?: string | null; skipInlineFrames?: boolean } = {},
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
  if (typeof formatVersion !== 'number' || !SUPPORTED_TIMELINE_FORMATS.has(formatVersion)) {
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
  if (hasOwn(doc, 'series') && doc['series'] !== undefined && !Array.isArray(doc['series'])) {
    return { ok: false, code: 'invalid-structure', detail: 'series' };
  }
  if (formatVersion < 4) {
    if (hasOwn(doc, 'peer_generations') && doc['peer_generations'] !== undefined) {
      return { ok: false, code: 'invalid-structure', detail: 'peer_generations' };
    }
    if (hasOwn(doc, 'series') && Array.isArray(doc['series'])) {
      const rawSeries = doc['series'] as unknown[];
      for (let i = 0; i < rawSeries.length; i++) {
        const entry = rawSeries[i];
        if (isPlainObject(entry) && hasOwn(entry, 'gaps') && entry['gaps'] !== undefined) {
          return { ok: false, code: 'invalid-structure', detail: `series[${i}].gaps` };
        }
      }
    }
  }
  if (hasOwn(doc, 'events') && doc['events'] !== undefined && doc['events'] !== null) {
    if (!Array.isArray(doc['events'])) {
      return { ok: false, code: 'invalid-structure', detail: 'events' };
    }
    const rawEvents = doc['events'] as unknown[];
    for (let i = 0; i < rawEvents.length; i++) {
      const entry = rawEvents[i];
      if (!isPlainObject(entry)) {
        return { ok: false, code: 'invalid-structure', detail: `events[${i}]` };
      }
      const hasGen = hasOwn(entry, 'generation');
      if (hasGen) {
        if (formatVersion < 4) {
          return { ok: false, code: 'invalid-structure', detail: `events[${i}].generation` };
        }
        const gen = entry['generation'];
        if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 1) {
          return { ok: false, code: 'invalid-structure', detail: `events[${i}].generation` };
        }
      }
      if (hasOwn(entry, 'generation_reset') && entry['generation_reset'] !== undefined) {
        if (formatVersion < 4 || !hasGen) {
          return {
            ok: false,
            code: 'invalid-structure',
            detail: `events[${i}].generation_reset`,
          };
        }
        const genReset = entry['generation_reset'];
        if (typeof genReset !== 'number' || !Number.isSafeInteger(genReset) || genReset < 1) {
          return {
            ok: false,
            code: 'invalid-structure',
            detail: `events[${i}].generation_reset`,
          };
        }
      }
    }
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

  if (hasCanFramesProp && !options.skipInlineFrames) {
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
          raw['dlc'] > MAX_CAN_DLC
        ) {
          return { ok: false, code: 'invalid-structure', detail: `can_frames[${i}].dlc` };
        }
      }
      const dlc =
        hasOwn(raw, 'dlc') && typeof raw['dlc'] === 'number'
          ? raw['dlc']
          : payloadLengthToDlc(Math.floor(dataHex.length / 2));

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
  const limits = hasOwn(doc, 'limits') && isPlainObject(doc['limits']) ? doc['limits'] : null;
  if (limits && hasOwn(limits, 'can_dropped') && Array.isArray(limits['can_dropped'])) {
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

  const canLog = parseCanLogMeta(hasOwn(doc, 'can_log') ? doc['can_log'] : undefined);
  const droppedCount = limitDropped + untimedDropped;
  const recordingState: CanReplayRecordingState =
    !hasCanFramesProp && canLog === null
      ? 'not-recorded'
      : frames.length === 0 &&
          (canLog === null || (canLog.totalFrames === 0 && canLog.retainedFrames === 0))
        ? 'empty'
        : 'recorded';

  const recordedToMs =
    hasOwn(doc, 'recorded_to_ms') && isFiniteNonNegative(doc['recorded_to_ms'])
      ? doc['recorded_to_ms']
      : null;
  const effectiveMaxAtMs =
    canLog !== null && canLog.latestMs !== null
      ? maxAtMs !== null
        ? Math.max(maxAtMs, canLog.latestMs)
        : canLog.latestMs
      : maxAtMs;
  const durationMs =
    recordedToMs !== null && effectiveMaxAtMs !== null
      ? Math.max(recordedToMs, effectiveMaxAtMs)
      : (recordedToMs ?? effectiveMaxAtMs);

  const steps =
    hasOwn(doc, 'steps') && Array.isArray(doc['steps']) ? (doc['steps'] as unknown[]) : [];
  const failureAtMs = extractFailureAtMs(steps, hasOwn(doc, 'scenario') ? doc['scenario'] : null);
  const faults = parseReplayFaults(hasOwn(doc, 'faults') ? doc['faults'] : undefined);
  const sourceUrl = options.sourceUrl ?? null;
  const runId = extractTimelineRunId(sourceUrl);

  return {
    ok: true,
    model: {
      frames,
      latest: frames.length > 0 ? aggregateCanLatest(frames) : [],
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
      runId,
      canLog,
      maxAtMs: effectiveMaxAtMs,
    },
  };
}

/** タイムライン URL の生テキスト取得結果。 */
export type CanReplayRawFetchResult =
  | { readonly ok: true; readonly text: string; readonly normalizedUrl: string }
  | Extract<CanReplayLoadResult, { ok: false }>;

/**
 * サーバーの `api/timeline/{run_id}` またはローカル `.timeline.json` から
 * CAN リプレイモデルを読み込むサービス。
 */
@Injectable({ providedIn: 'root' })
export class CanReplayLoader {
  private readonly http = inject(HttpClient);

  /**
   * タイムライン API パスを厳密検証し、`HttpClient`（`authInterceptor` 経由で認証トークン付与）で生 JSON テキストを取得する。
   */
  fetchRawFromUrl(rawUrl: string): Observable<CanReplayRawFetchResult> {
    const normalized = normalizeTimelineApiPath(rawUrl);
    if (!normalized) {
      return of({ ok: false, code: 'invalid-url', detail: rawUrl });
    }
    return this.http.get(normalized, { responseType: 'text' }).pipe(
      map((text) => ({ ok: true as const, text, normalizedUrl: normalized })),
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

  /**
   * タイムライン API パスを厳密検証し、`HttpClient`（`authInterceptor` 経由で認証トークン付与）で取得してパースする。
   */
  loadFromUrl(rawUrl: string): Observable<CanReplayLoadResult> {
    return this.fetchRawFromUrl(rawUrl).pipe(
      map((res) =>
        res.ok
          ? parseCanReplayTimeline(res.text, {
              label: res.normalizedUrl,
              sourceUrl: res.normalizedUrl,
            })
          : res,
      ),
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
