import type {
  CanFrameModel,
  EcuEventGroup,
  EcuEventModel,
  EcuEventSeverity,
  J1939DaKind,
  J1939Decoded,
  TimelineView,
} from './types.ts';

export function eventSeverityRank(level: string): number {
  if (level === 'error') return 3;
  if (level === 'warning') return 2;
  return 1;
}

export function eventSeverityClass(level: string): EcuEventSeverity {
  if (level === 'error' || level === 'warning' || level === 'info') return level;
  return 'info';
}

/** Groups structured ECU events with identical virtual `atMs`, ordered by ascending `atMs`. */
export function groupEventsByTime(events: readonly EcuEventModel[]): EcuEventGroup[] {
  const byAt = new Map<number, EcuEventGroup>();
  for (const ev of events) {
    let grp = byAt.get(ev.atMs);
    if (!grp) {
      grp = { atMs: ev.atMs, severity: eventSeverityClass(ev.level), events: [] };
      byAt.set(ev.atMs, grp);
    }
    grp.events.push(ev);
    if (eventSeverityRank(ev.level) > eventSeverityRank(grp.severity)) {
      grp.severity = eventSeverityClass(ev.level);
    }
  }
  return [...byAt.values()].sort((a, b) => a.atMs - b.atMs);
}

export interface EcuEventFilterOptions {
  participant?: string;
  level?: string;
  query?: string;
  visibleOnly?: boolean;
  view?: TimelineView | null;
}

/** Filters structured ECU events by participant, level, text query, and optional visible zoom window. */
export function filterEcuEvents(
  events: readonly EcuEventModel[],
  opts?: EcuEventFilterOptions,
): EcuEventModel[] {
  const participant = opts?.participant || '';
  const level = opts?.level || '';
  const query = (opts?.query || '').trim().toLowerCase();
  const visibleOnly = Boolean(opts?.visibleOnly);
  const view = opts?.view;
  return events.filter((ev) => {
    if (participant && ev.participant !== participant) return false;
    if (level && ev.level !== level) return false;
    if (visibleOnly && Array.isArray(view) && view.length === 2) {
      if (ev.atMs < view[0] - 1e-9 || ev.atMs > view[1] + 1e-9) return false;
    }
    if (query) {
      const hay = `${ev.participant} ${ev.level} ${ev.text}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

/**
 * Stateless 29-bit SAE J1939 identifier decode.
 *
 * Distinguishes PDU1 specific (`daKind: 'specific'`), PDU1 global (`daKind: 'global'`, `da: 0xFF`),
 * and PDU2 broadcast where PS is a Group Extension rather than a Destination Address (`da: null`, `daKind: 'none'`).
 */
export function decodeJ1939Id(id: number): J1939Decoded {
  const u = (id >>> 0) & 0x1fffffff;
  const priority = (u >>> 26) & 0x7;
  const edp = (u >>> 25) & 0x1;
  const dp = (u >>> 24) & 0x1;
  const pf = (u >>> 16) & 0xff;
  const ps = (u >>> 8) & 0xff;
  const sa = u & 0xff;
  const pdu1 = pf < 240;
  const pgn = (edp << 17) | (dp << 16) | (pf << 8) | (pdu1 ? 0 : ps);
  const da = pdu1 ? ps : null;
  const daHex = da === null ? null : `0x${da.toString(16).toUpperCase().padStart(2, '0')}`;
  const daKind: J1939DaKind = !pdu1 ? 'none' : ps === 0xff ? 'global' : 'specific';
  return {
    priority,
    pgn,
    pgnHex: `0x${pgn.toString(16).toUpperCase().padStart(4, '0')}`,
    sa,
    saHex: `0x${sa.toString(16).toUpperCase().padStart(2, '0')}`,
    da,
    daHex,
    daKind,
    pdu1,
  };
}

export function formatCanIdHex(id: number, extended: boolean): string {
  const u = id >>> 0;
  return `0x${u
    .toString(16)
    .toUpperCase()
    .padStart(extended ? 8 : 3, '0')}`;
}

export function formatCanDataHex(data: unknown): string {
  if (typeof data !== 'string' || data.length === 0) return '';
  const clean = data.replace(/\s+/g, '').toUpperCase();
  const bytes: string[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    bytes.push(clean.slice(i, i + 2));
  }
  return bytes.join(' ');
}

export type CanTraceMode = 'raw' | 'j1939';
export type J1939DestFilterMode = 'all' | 'specific' | 'global' | 'none';

export interface CanFrameFilterOptions {
  mode?: CanTraceMode;
  network?: string;
  query?: string;
  src?: string;
  destMode?: J1939DestFilterMode;
  destAddr?: string;
  pgn?: string;
  visibleOnly?: boolean;
  view?: TimelineView | null;
}

const HEX_DIGITS_RE = /^(?:0[xX])?([0-9a-fA-F]+)$/;

function parseHexValue(input: string, max: number): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = HEX_DIGITS_RE.exec(trimmed);
  if (!match) return null;
  const digits = match[1];
  if (digits.length > 8) return null;
  const parsed = Number.parseInt(digits, 16);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) return null;
  return parsed;
}

function matchesJ1939Pgn(pgn: number, pgnHex: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const match = HEX_DIGITS_RE.exec(trimmed);
  if (!match) return false;
  const hex = match[1].toUpperCase();
  const parsed = parseHexValue(trimmed, 0x3ffff);
  if (parsed !== null && pgn === parsed) return true;
  const padded = pgnHex.slice(2);
  const unpadded = pgn.toString(16).toUpperCase();
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}

/** Filters recorded CAN frames by mode (raw or explicit J1939), network, J1939 fields, query, and visible window. */
export function filterCanFrames(
  frames: readonly CanFrameModel[],
  opts?: CanFrameFilterOptions,
): CanFrameModel[] {
  const mode: CanTraceMode = opts?.mode === 'j1939' ? 'j1939' : 'raw';
  const network = opts?.network || '';
  const query = (opts?.query || '').trim().toLowerCase();
  const srcQuery = (opts?.src || '').trim();
  const srcParsed = srcQuery ? parseHexValue(srcQuery, 0xff) : null;
  const destMode: J1939DestFilterMode =
    opts?.destMode === 'specific' || opts?.destMode === 'global' || opts?.destMode === 'none'
      ? opts.destMode
      : 'all';
  const destAddrQuery = (opts?.destAddr || '').trim();
  const destAddrParsed = destAddrQuery ? parseHexValue(destAddrQuery, 0xfe) : null;
  const pgnQuery = opts?.pgn || '';
  const visibleOnly = Boolean(opts?.visibleOnly);
  const view = opts?.view;

  return frames.filter((fr) => {
    if (network && fr.network !== network) return false;
    if (visibleOnly && Array.isArray(view) && view.length === 2) {
      if (fr.atMs < view[0] - 1e-9 || fr.atMs > view[1] + 1e-9) return false;
    }
    if (mode === 'j1939') {
      if (!fr.extended || !fr.j1939) return false;
      const j = fr.j1939;
      if (srcQuery && (srcParsed === null || j.sa !== srcParsed)) return false;
      if (destMode === 'specific') {
        if (j.daKind !== 'specific') return false;
        if (destAddrQuery && (destAddrParsed === null || j.da !== destAddrParsed)) return false;
      } else if (destMode === 'global') {
        if (j.daKind !== 'global') return false;
      } else if (destMode === 'none') {
        if (j.daKind !== 'none') return false;
      }
      if (!matchesJ1939Pgn(j.pgn, j.pgnHex, pgnQuery)) return false;
    }
    if (query) {
      const j = mode === 'j1939' ? fr.j1939 : null;
      const daText = j ? (j.daHex ?? '—') : '';
      const jStr = j
        ? `p${j.priority} pgn ${j.pgnHex} ${j.pgnHex.slice(2)} ${j.saHex} ${daText} ${j.saHex}->${daText} ${j.saHex}→${daText}`
        : '';
      const fmt = fr.extended ? 'ext' : 'std';
      const flags = `${fmt} ${fr.rtr ? 'rtr ' : ''}${fr.fd ? 'fd ' : ''}`;
      const hay =
        `${fr.network} ${fr.idHex} ${fr.idHex.slice(2)} ${flags}${jStr} ${fr.data} ${fr.dataSpaced}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}
