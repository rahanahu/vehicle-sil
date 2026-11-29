import type {
  CanFrameModel,
  EcuEventGroup,
  EcuEventModel,
  EcuEventSeverity,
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

/** Stateless 29-bit J1939 identifier decode matching `vehicle_sil::j1939::Identifier::decode`. */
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
  const da = pdu1 ? ps : 0xff;
  return {
    priority,
    pgn,
    pgnHex: `0x${pgn.toString(16).toUpperCase().padStart(4, '0')}`,
    sa,
    saHex: `0x${sa.toString(16).toUpperCase().padStart(2, '0')}`,
    da,
    daHex: `0x${da.toString(16).toUpperCase().padStart(2, '0')}`,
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

export interface CanFrameFilterOptions {
  network?: string;
  query?: string;
  visibleOnly?: boolean;
  view?: TimelineView | null;
}

/** Filters recorded CAN frames by network, ID/PGN/hex query, and optional visible zoom window. */
export function filterCanFrames(
  frames: readonly CanFrameModel[],
  opts?: CanFrameFilterOptions,
): CanFrameModel[] {
  const network = opts?.network || '';
  const query = (opts?.query || '').trim().toLowerCase();
  const visibleOnly = Boolean(opts?.visibleOnly);
  const view = opts?.view;
  return frames.filter((fr) => {
    if (network && fr.network !== network) return false;
    if (visibleOnly && Array.isArray(view) && view.length === 2) {
      if (fr.atMs < view[0] - 1e-9 || fr.atMs > view[1] + 1e-9) return false;
    }
    if (query) {
      const j = fr.j1939;
      const jStr = j
        ? `p${j.priority} pgn ${j.pgnHex} ${j.pgnHex.slice(2)} ${j.saHex}->${j.daHex} ${j.saHex}→${j.daHex}`
        : '';
      const flags = `${fr.rtr ? 'rtr ' : ''}${fr.fd ? 'fd ' : ''}`;
      const hay =
        `${fr.network} ${fr.idHex} ${fr.idHex.slice(2)} ${flags}${jStr} ${fr.data} ${fr.dataSpaced}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}
