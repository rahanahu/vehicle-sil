import {
  CanFilterParams,
  CanFrame,
  CanFramePredicate,
  CanJ1939MessageFilterParams,
  CanJ1939MessageItem,
  CanJ1939MessagePredicate,
  formatCanDataHex,
  matchesJ1939Pgn as clientMatchesJ1939Pgn,
  matchesRawCanId as clientMatchesRawCanId,
  parseCanHexId,
} from '@vehicle-sil/gui-client';

/** トレースの表示モード。29-bit 拡張フレームを暗黙に J1939 とみなさないため、明示的に切り替える。 */
export type CanTraceMode = 'raw' | 'j1939';

/** Raw CAN モードのフォーマット絞り込み。 */
export type CanFormatFilter = 'all' | 'std' | 'ext';

/** J1939 モードの宛先アドレス（DA）絞り込みモード。 */
export type J1939DestFilterMode = 'all' | 'specific' | 'global' | 'none';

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

/** 再構成済み J1939 メッセージ列でフォーカス時刻に最も近い一致結果。 */
export interface CanJ1939FocusMatch {
  readonly primaryIndex: number;
  readonly nearestSeqs: ReadonlySet<number>;
}

/** Raw フレームから再構成済み J1939 メッセージへ切り替える際の優先一致条件。 */
export interface CanJ1939SwitchPreference {
  readonly network: string;
  readonly seq?: number;
  readonly pgn?: number | null;
  readonly sa?: number | null;
  readonly da?: number | null;
  readonly isTpFrame?: boolean;
}

/** Raw CAN インスペクターから再構成済み J1939 タブへ切り替えた際の候補解決結果。 */
export type CanJ1939SwitchResolution =
  | { readonly kind: 'matched'; readonly index: number }
  | { readonly kind: 'ambiguous'; readonly candidateIndices: readonly number[] }
  | { readonly kind: 'none' };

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

/**
 * Raw CAN ID 検索の判定（`@vehicle-sil/gui-client` の 3 規則マッチャーへ委譲）。
 */
export function matchesRawCanId(frame: CanFrame, query: string): boolean {
  return clientMatchesRawCanId(frame.id, frame.extended, query);
}

/**
 * J1939 PGN 検索の判定（`@vehicle-sil/gui-client` の 3 規則マッチャーを再エクスポート）。
 */
export const matchesJ1939Pgn = clientMatchesJ1939Pgn;

/** Raw / J1939 フレームに対するデータ・フリーテキスト検索判定。 */
export function matchesDataOrText(frame: CanFrame, query: string, mode: CanTraceMode): boolean {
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

/** 再構成済み J1939 メッセージに対するデータ・フリーテキスト検索判定。 */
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

/** UI 検索条件の変更を検知するための正規化キー（クライアント限定フィルターの変更も含む）。 */
export function buildSearchCriteriaKey(criteria: CanSearchCriteria): string {
  return JSON.stringify([
    criteria.mode,
    criteria.bus,
    criteria.mode === 'raw' ? criteria.format : '',
    criteria.mode === 'raw' ? criteria.canId.trim().toUpperCase() : '',
    criteria.mode === 'j1939' ? criteria.j1939Src.trim().toUpperCase() : '',
    criteria.mode === 'j1939' ? criteria.j1939DestMode : '',
    criteria.mode === 'j1939' && criteria.j1939DestMode === 'specific'
      ? criteria.j1939DestAddr.trim().toUpperCase()
      : '',
    criteria.mode === 'j1939' ? criteria.j1939Pgn.trim().toUpperCase() : '',
    criteria.data.trim(),
  ]);
}

/** いずれかの検索フィルターが入力・選択されているかを返す。 */
export function hasActiveCanFilters(criteria: CanSearchCriteria): boolean {
  if (criteria.bus !== '' || criteria.data.trim() !== '') return true;
  if (criteria.mode === 'raw') {
    return criteria.format !== 'all' || criteria.canId.trim() !== '';
  }
  return (
    criteria.j1939Src.trim() !== '' ||
    criteria.j1939DestMode !== 'all' ||
    criteria.j1939Pgn.trim() !== ''
  );
}

/** 現在のモードとフィルター条件に一致するかを判定するクライアント側フレーム述語を生成する。 */
export function buildCanFrameMatcher(criteria: CanSearchCriteria): CanFramePredicate {
  const { mode, bus, data } = criteria;

  if (mode === 'raw') {
    const { format, canId } = criteria;
    return (frame) => {
      if (bus && frame.network !== bus) return false;
      if (format === 'std' && frame.extended) return false;
      if (format === 'ext' && !frame.extended) return false;
      if (!matchesRawCanId(frame, canId)) return false;
      return matchesDataOrText(frame, data, 'raw');
    };
  }

  const srcQuery = criteria.j1939Src.trim();
  const srcParsed = srcQuery ? parseHexByte(srcQuery, 0xff) : null;
  const destMode = criteria.j1939DestMode;
  const destAddrQuery = criteria.j1939DestAddr.trim();
  const destAddrParsed = destAddrQuery ? parseHexByte(destAddrQuery, 0xfe) : null;
  const pgnQuery = criteria.j1939Pgn;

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
          params.can_id_prefix = idRaw;
        }
      } else if (idHex !== null && idHex.length === 8) {
        if (idParsed !== null) {
          params.can_ids = [idParsed];
        } else {
          unsatisfiable = true;
        }
      } else {
        // Format = all / ext で 8 桁未満の入力（例: "123", "0123", "18FF"）も
        // C++ バックエンドの can_id_prefix（matchesRawCanId と同一 3 規則）へプッシュダウンする。
        params.can_id_prefix = idRaw;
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

/** 再構成済み J1939 メッセージ一覧へ UI 条件を即時反映する（デバウンス中の旧行残留を防ぐ）。 */
export function filterReconstructedJ1939Messages(
  items: readonly CanJ1939MessageItem[],
  params: CanJ1939MessageFilterParams,
  predicate?: CanJ1939MessagePredicate,
): readonly CanJ1939MessageItem[] {
  const hasNet = params.networks !== undefined && params.networks.length > 0;
  const hasSa = params.sas !== undefined && params.sas.length > 0;
  const hasDa = params.das !== undefined && params.das.length > 0;
  const hasDaKind = params.da_kind !== undefined;
  const pgnPrefix = params.pgn_prefix ?? '';
  if (!hasNet && !hasSa && !hasDa && !hasDaKind && !pgnPrefix && !predicate) {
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
    if (predicate && !predicate(msg)) return false;
    return true;
  });
}

/** 再構成済み J1939 メッセージ列から `targetMs` に最も近い行（同時刻の全行を含む）を求める。 */
export function findNearestJ1939MessageMatch(
  messages: readonly CanJ1939MessageItem[],
  targetMs: number | null,
  bounds?: {
    readonly hasOlder?: boolean;
    readonly hasNewer?: boolean;
    readonly maxDistanceMs?: number;
  },
): CanJ1939FocusMatch | null {
  if (targetMs === null || !Number.isFinite(targetMs) || messages.length === 0) return null;
  if (bounds?.hasOlder || bounds?.hasNewer) {
    let firstAtMs: number | null = null;
    let lastAtMs: number | null = null;
    for (const msg of messages) {
      const at = msg.at_ms;
      if (Number.isFinite(at)) {
        firstAtMs = at;
        break;
      }
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const at = messages[i].at_ms;
      if (Number.isFinite(at)) {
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
  if (primaryIndex < 0) return null;
  if (
    bounds?.maxDistanceMs !== undefined &&
    Number.isFinite(bounds.maxDistanceMs) &&
    bestDiff > bounds.maxDistanceMs + 1e-9
  ) {
    return null;
  }
  return { primaryIndex, nearestSeqs };
}

/**
 * Raw CAN インスペクターから再構成済み J1939 タブへ切り替えた際に、元の 29-bit フレームに
 * 対応する再構成済み J1939 メッセージ候補を解決する。
 *
 * 1. 同一バス上で `first_seq <= seq <= last_seq` を満たす候補を集める。
 *    - `first_seq === seq` または `last_seq === seq` が 1 件に一意一致すれば即確定する
 *      （単一フレーム・RTS/BAM 開始・EOMA/最終 DT など）。
 *    - 複数転送が重複する区間やマルチパケットの中間 `seq` は `ambiguous` を返し、
 *      呼び出し元が詳細 API の構成フレーム `seq` で所属転送を確定できるようにする
 *      （CTS/EndOfMsgACK は SA/DA が反転するため、Raw SA/DA スコアで推測しない）。
 * 2. TP フレームで `seq` がどの候補の `[first_seq, last_seq]` にも入らない場合は
 *    別転送への誤選択を防ぐため `none` を返す。
 * 3. 非 TP フレームで `seq` 一致がない場合（モックや seq 体系差など）は同一バス内の
 *    `targetMs` 最寄り行から PGN・SA・DA の一致度でタイブレークする。別バスへは誤フォールバックしない。
 */
export function resolveJ1939MessageForSwitch(
  messages: readonly CanJ1939MessageItem[],
  targetMs: number | null,
  preference: CanJ1939SwitchPreference,
  bounds?: {
    readonly hasOlder?: boolean;
    readonly hasNewer?: boolean;
    readonly maxDistanceMs?: number;
  },
): CanJ1939SwitchResolution {
  if (messages.length === 0) return { kind: 'none' };

  if (preference.seq !== undefined && Number.isFinite(preference.seq)) {
    const rawSeq = preference.seq;
    const seqCandidates: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.network !== preference.network) continue;
      if (rawSeq < msg.first_seq || rawSeq > msg.last_seq) continue;
      if (
        preference.isTpFrame === false &&
        msg.transport !== 'single' &&
        msg.first_seq < rawSeq &&
        rawSeq < msg.last_seq
      ) {
        continue;
      }
      seqCandidates.push(i);
    }
    if (seqCandidates.length > 0) {
      const endpointMatches = seqCandidates.filter(
        (i) => messages[i].first_seq === rawSeq || messages[i].last_seq === rawSeq,
      );
      if (endpointMatches.length === 1) {
        return { kind: 'matched', index: endpointMatches[0] };
      }
      if (endpointMatches.length > 1) {
        return { kind: 'ambiguous', candidateIndices: endpointMatches };
      }
      return { kind: 'ambiguous', candidateIndices: seqCandidates };
    }
    if (preference.isTpFrame === true) {
      return { kind: 'none' };
    }
  }

  if (targetMs === null || !Number.isFinite(targetMs)) return { kind: 'none' };
  if (bounds?.hasOlder || bounds?.hasNewer) {
    let firstAtMs: number | null = null;
    let lastAtMs: number | null = null;
    for (const msg of messages) {
      if (Number.isFinite(msg.at_ms)) {
        firstAtMs = msg.at_ms;
        break;
      }
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      if (Number.isFinite(messages[i].at_ms)) {
        lastAtMs = messages[i].at_ms;
        break;
      }
    }
    if (bounds.hasOlder && firstAtMs !== null && targetMs < firstAtMs - 1e-9) {
      return { kind: 'none' };
    }
    if (bounds.hasNewer && lastAtMs !== null && targetMs > lastAtMs + 1e-9) {
      return { kind: 'none' };
    }
  }

  const scoreMessage = (msg: CanJ1939MessageItem): number => {
    let score = 0;
    if (preference.seq !== undefined && msg.seq === preference.seq) score += 8;
    if (preference.isTpFrame) {
      if (msg.transport !== 'single') score += 4;
      if (
        Number.isFinite(msg.started_at_ms) &&
        Number.isFinite(msg.at_ms) &&
        msg.started_at_ms <= targetMs + 1e-9 &&
        targetMs <= msg.at_ms + 1e-9
      ) {
        score += 4;
      }
    } else if (preference.pgn != null && msg.pgn === preference.pgn) {
      score += 4;
    }
    if (preference.sa != null && msg.sa === preference.sa) score += 2;
    if (preference.da != null && msg.da === preference.da) score += 1;
    return score;
  };

  let bestIdx = -1;
  let bestDiff = Number.POSITIVE_INFINITY;
  let bestScore = -1;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.network !== preference.network) continue;
    if (preference.isTpFrame === false && msg.transport !== 'single') continue;
    const at = msg.at_ms;
    if (!Number.isFinite(at)) continue;
    const diff =
      preference.isTpFrame &&
      Number.isFinite(msg.started_at_ms) &&
      msg.started_at_ms <= targetMs + 1e-9 &&
      targetMs <= at + 1e-9
        ? 0
        : Math.abs(at - targetMs);
    const score = scoreMessage(msg);
    if (diff < bestDiff - 1e-9 || (Math.abs(diff - bestDiff) <= 1e-9 && score > bestScore)) {
      bestDiff = diff;
      bestScore = score;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return { kind: 'none' };
  if (
    bounds?.maxDistanceMs !== undefined &&
    Number.isFinite(bounds.maxDistanceMs) &&
    bestDiff > bounds.maxDistanceMs + 1e-9
  ) {
    return { kind: 'none' };
  }
  return { kind: 'matched', index: bestIdx };
}

/**
 * Raw CAN インスペクターから再構成済み J1939 タブへ切り替えた際に、元の 29-bit フレームに
 * 対応する再構成済み J1939 メッセージのインデックスを求める。
 *
 * 複数転送の `[first_seq, last_seq]` が重複する場合は `constituentSeqsByMessageSeq`（詳細 API の
 * 構成フレーム `seq` 集合）で一意に所属するメッセージのみを返し、確定できない場合は `null` を返す。
 */
export function findJ1939MessageIndexForSwitch(
  messages: readonly CanJ1939MessageItem[],
  targetMs: number | null,
  preference: CanJ1939SwitchPreference,
  bounds?: {
    readonly hasOlder?: boolean;
    readonly hasNewer?: boolean;
    readonly maxDistanceMs?: number;
  },
  constituentSeqsByMessageSeq?: ReadonlyMap<number, ReadonlySet<number>>,
): number | null {
  const resolution = resolveJ1939MessageForSwitch(messages, targetMs, preference, bounds);
  if (resolution.kind === 'matched') return resolution.index;
  if (resolution.kind === 'none') return null;

  const rawSeq = preference.seq;
  if (constituentSeqsByMessageSeq !== undefined) {
    if (rawSeq === undefined || !Number.isFinite(rawSeq)) return null;
    const owners = resolution.candidateIndices.filter(
      (idx) => constituentSeqsByMessageSeq.get(messages[idx].seq)?.has(rawSeq) === true,
    );
    return owners.length === 1 ? owners[0] : null;
  }

  return resolution.candidateIndices.length === 1 ? resolution.candidateIndices[0] : null;
}
