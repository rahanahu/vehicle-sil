import {
  decodeJ1939Id,
  formatCanDataHex as clientFormatCanDataHex,
  formatCanIdHex,
  matchesJ1939Pgn,
  matchesRawCanId,
  parseCanHexId,
} from '../../client/src/can-j1939.ts';
import type {
  CanFrameModel,
  EcuEventGroup,
  EcuEventModel,
  EcuEventSeverity,
  TimelineView,
} from './types.ts';

export { decodeJ1939Id, formatCanIdHex };

/**
 * Formats an ECU event participant label, appending `(gen N)` when generation is present
 * and `(gen N, reset R)` when both generation and generationReset are present.
 */
export function formatEventParticipant(
  participant: string,
  generation?: number,
  generationReset?: number,
): string {
  if (generation === undefined) return participant;
  return generationReset !== undefined
    ? `${participant} (gen ${generation}, reset ${generationReset})`
    : `${participant} (gen ${generation})`;
}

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
      const partLabel = formatEventParticipant(ev.participant, ev.generation, ev.generationReset);
      const hay = `${partLabel} ${ev.level} ${ev.text}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

export function formatCanDataHex(data: unknown): string {
  return typeof data === 'string' ? clientFormatCanDataHex(data) : '';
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

function parseHexValue(input: string, max: number): number | null {
  const parsed = parseCanHexId(input);
  if (parsed === null || parsed > max) return null;
  return parsed;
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
      const fmt = fr.extended ? 'ext' : 'std';
      const flags = `${fmt} ${fr.rtr ? 'rtr ' : ''}${fr.fd ? 'fd ' : ''}`;
      if (mode === 'j1939') {
        const j = fr.j1939;
        const daText = j ? (j.daHex ?? '—') : '';
        const jStr = j
          ? `p${j.priority} pgn ${j.pgnHex} ${j.pgnHex.slice(2)} ${j.saHex} ${daText} ${j.saHex}->${daText} ${j.saHex}→${daText}`
          : '';
        const hay =
          `${fr.network} ${fr.idHex} ${fr.idHex.slice(2)} ${flags}${jStr} ${fr.data} ${fr.dataSpaced}`.toLowerCase();
        if (!hay.includes(query)) return false;
      } else {
        const nonIdHay = `${fr.network} ${flags}${fr.data} ${fr.dataSpaced}`.toLowerCase();
        if (!matchesRawCanId(fr.id, fr.extended, query) && !nonIdHay.includes(query)) return false;
      }
    }
    return true;
  });
}
