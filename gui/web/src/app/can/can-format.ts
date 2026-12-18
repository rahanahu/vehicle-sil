import type { CanFrame, CanJ1939MessageItem, CanJ1939MessageStatus } from '@vehicle-sil/gui-client';
import {
  formatCanDataHex,
  type CanJ1939ConstituentFrame,
  type CanJ1939FrameRole,
} from '@vehicle-sil/gui-client/can';

/** 仮想スクロール 1 行あたりの固定高さ（px）。CSS の `.tr` / `td` と一致させる。 */
export const CAN_TRACE_ROW_PX = 28;

export function splitSpacedBytes(dataSpaced: string): readonly string[] {
  const trimmed = dataSpaced.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

export function formatJ1939DataPreview(dataHex: string, maxBytes = 32): string {
  const clean = dataHex.replace(/\s+/g, '');
  if (!clean) return '—';
  const totalBytes = Math.floor(clean.length / 2);
  if (totalBytes <= maxBytes) return formatCanDataHex(clean);
  const head = formatCanDataHex(clean.slice(0, maxBytes * 2));
  return `${head} … (+${totalBytes - maxBytes} B)`;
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

/**
 * インスペクタの物理値を IEEE 754 浮動小数点の丸めノイズを抑えて整形する。
 * 64-bit 整数厳密値（`sig.raw` / `sig.raw_hex`）には使用しない。
 */
export function formatInspectorPhysical(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return String(value);
  return Number(value.toPrecision(12)).toString();
}

export function formatCanDestText(frame: CanFrame): string {
  const j = frame.j1939;
  if (!j) return '—';
  if (j.daKind === 'global' || j.daKind === 'specific') return j.daHex ?? '—';
  return '—';
}

export function formatJ1939DestText(msg: CanJ1939MessageItem): string {
  if (msg.da_kind === 'specific') return msg.da_hex ?? '—';
  if (msg.da_kind === 'global') {
    return msg.transport === 'bam' ? '0xFF (BAM)' : '0xFF (PDU1)';
  }
  return '— (PDU2)';
}

export function formatJ1939LengthText(msg: CanJ1939MessageItem): string {
  if (msg.status === 'complete') return `${msg.length} B`;
  if (msg.expected_length > 0) return `0 / ${msg.expected_length} B`;
  return '0 B';
}

export function formatJ1939FullDataSpaced(dataHex: string): string {
  return formatCanDataHex(dataHex) || '—';
}

export function j1939TransportLabel(transport: CanJ1939MessageItem['transport']): string {
  switch (transport) {
    case 'single':
      return $localize`:@@canJ1939TransportSingle:単一フレーム`;
    case 'bam':
      return 'BAM';
    case 'rts_cts':
      return 'RTS/CTS';
  }
}

export function j1939StatusLabel(status: CanJ1939MessageStatus): string {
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

export function j1939StatusSeverity(status: CanJ1939MessageStatus): 'ok' | 'warn' | 'err' {
  if (status === 'complete') return 'ok';
  if (status === 'in_progress') return 'warn';
  return 'err';
}

export function j1939FrameRoleLabel(cf: CanJ1939ConstituentFrame): string {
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

export function j1939AbortReasonText(code: number): string {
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
