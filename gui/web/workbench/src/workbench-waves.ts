import type { VariableRef } from '@vehicle-sil/gui-client';
import { toWaveformSegments, type WaveformGapKind } from '@vehicle-sil/gui-client/ui';

export type WaveSelection = VariableRef & { type: string; unit: string };
export type WavePoint = {
  sampleMs: number;
  value: number | boolean | null;
  readonly gapBefore?: true;
  readonly gapKind?: WaveformGapKind;
};
export type WaveEntry = {
  key: string;
  trace: WaveSelection | null;
  revision: number;
  actor: string;
};
export type WaveMessage =
  | { kind: 'request'; instance: string; session: string | null; requester: string }
  | { kind: 'snapshot'; instance: string; target: string; entries: WaveEntry[] }
  | { kind: 'selection'; instance: string; entries: WaveEntry[] }
  | {
      kind: 'history';
      instance: string;
      session: string;
      histories: [string, WavePoint[]][];
    };

export type WaveDomain = { start: number; end: number };
export type WaveDot = { readonly x: number; readonly y: number; readonly d: string };
export type WaveTrack = {
  trace: WaveSelection;
  path: string;
  dots: readonly WaveDot[];
  segments: number;
  gaps: number;
  min: number;
  max: number;
  id: string;
};

export const WAVE_STORAGE = 'vehicle-sil-workbench-waves';
export const waveStorageKey = (instance: string) => `${WAVE_STORAGE}:${instance}`;
export const WAVE_STORAGE_HEAD = `${WAVE_STORAGE}:last-instance`;
export const PIN_STORAGE = 'vehicle-sil-workbench-pins';
export const WAVE_HEAD_LOCK = 'vehicle-sil-workbench-wave-head';
export const WAVE_HISTORY_LIMIT = 600;

const VALID_GAP_KINDS = new Set<WaveformGapKind>([
  'peer-change',
  'peer-disconnected',
  'resync',
  'unavailable',
]);

export const refKey = ({ peer, name }: VariableRef) => JSON.stringify([peer, name]);

export function savedArray<T>(text: string | null, valid: (item: unknown) => item is T): T[] {
  try {
    const parsed: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(valid) : [];
  } catch {
    return [];
  }
}

export const isPin = (item: unknown): item is string => typeof item === 'string';

export const isTrace = (item: unknown): item is WaveSelection => {
  if (!item || typeof item !== 'object') return false;
  const trace = item as Record<string, unknown>;
  return ['peer', 'name', 'type', 'unit'].every((key) => typeof trace[key] === 'string');
};

export function readStored<T>(key: string, valid: (item: unknown) => item is T): T[] {
  try {
    return savedArray(localStorage.getItem(key), valid);
  } catch {
    return [];
  }
}

export function saveStored(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Site data can be disabled: the current tab remains usable without persistence.
    return false;
  }
}

export function restoreTraces(instance: string): { traces: WaveSelection[]; persisted: boolean } {
  let traces: WaveSelection[] = [];
  let create = false;
  let persisted = false;
  const parse = (raw: string | null): WaveSelection[] | null => {
    if (raw === null) return null;
    try {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value.filter(isTrace) : null;
    } catch {
      return null;
    }
  };
  try {
    let saved = parse(localStorage.getItem(waveStorageKey(instance)));
    const previous = localStorage.getItem(WAVE_STORAGE_HEAD);
    if (saved === null) {
      create = true;
      saved =
        previous && previous !== instance
          ? parse(localStorage.getItem(waveStorageKey(previous)))
          : null;
      saved ??= parse(localStorage.getItem(WAVE_STORAGE)); // Before instance-scoped storage.
    } else persisted = true;
    traces = saved ?? [];
  } catch {
    // Site data may be unavailable, while the current tab and run still work.
  }
  if (create) persisted = saveStored(waveStorageKey(instance), traces);
  return { traces, persisted };
}

export function mergeWaveEntriesMap(
  entriesMap: Map<string, WaveEntry>,
  entries: readonly WaveEntry[],
  currentRevision: number,
): { changed: boolean; revision: number; traces: WaveSelection[] } {
  let changed = false;
  let revision = currentRevision;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.key !== 'string' ||
      typeof entry.actor !== 'string' ||
      !Number.isSafeInteger(entry.revision) ||
      entry.revision < 0 ||
      (entry.trace !== null && (!isTrace(entry.trace) || refKey(entry.trace) !== entry.key))
    )
      continue;
    revision = Math.max(revision, entry.revision);
    const old = entriesMap.get(entry.key);
    if (
      !old ||
      entry.revision > old.revision ||
      (entry.revision === old.revision && entry.actor > old.actor)
    ) {
      entriesMap.set(entry.key, entry);
      changed = true;
    }
  }
  const traces = changed
    ? [...entriesMap.values()]
        .filter((entry) => entry.trace !== null)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map((entry) => entry.trace!)
    : [];
  return { changed, revision, traces };
}

function sanitizeWavePoint(raw: unknown): WavePoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const sampleMs = candidate['sampleMs'];
  if (typeof sampleMs !== 'number' || !Number.isFinite(sampleMs)) return null;
  const rawVal = candidate['value'];
  const value: number | boolean | null =
    rawVal === null ||
    typeof rawVal === 'boolean' ||
    (typeof rawVal === 'number' && Number.isFinite(rawVal))
      ? rawVal
      : null;
  if (candidate['gapBefore'] === true) {
    const rawKind = candidate['gapKind'];
    if (typeof rawKind === 'string' && VALID_GAP_KINDS.has(rawKind as WaveformGapKind)) {
      return { sampleMs, value, gapBefore: true, gapKind: rawKind as WaveformGapKind };
    }
    return { sampleMs, value, gapBefore: true };
  }
  return { sampleMs, value };
}

function mergeSingleWaveHistory(
  newest: readonly WavePoint[],
  previous: readonly WavePoint[],
): WavePoint[] {
  if (newest.length === 0) return previous.slice(-WAVE_HISTORY_LIMIT);
  if (previous.length === 0) return newest.slice(-WAVE_HISTORY_LIMIT);

  const firstNewMs = newest[0].sampleMs;
  if (typeof firstNewMs !== 'number' || !Number.isFinite(firstNewMs)) {
    return [...previous, ...newest].slice(-WAVE_HISTORY_LIMIT);
  }

  const prefix: WavePoint[] = [];
  let sawExactMatch = false;
  let checkedFirstAfter = false;
  let inheritedGap: WavePoint | undefined;

  for (const point of previous) {
    if (point.sampleMs < firstNewMs) {
      prefix.push(point);
      continue;
    }
    if (point.sampleMs === firstNewMs) {
      sawExactMatch = true;
      if (point.gapBefore && !inheritedGap) {
        inheritedGap = point;
      }
      continue;
    }
    if (!sawExactMatch && !checkedFirstAfter) {
      checkedFirstAfter = true;
      if (
        !inheritedGap &&
        prefix.length > 0 &&
        point.gapBefore &&
        !newest.some(
          (n, i) =>
            n.gapBefore &&
            (i === 0 ||
              (typeof newest[i - 1]?.sampleMs === 'number' &&
                newest[i - 1]!.sampleMs < point.sampleMs)),
        )
      ) {
        inheritedGap = point;
      }
    }
  }

  let mergedNewest: readonly WavePoint[] = newest;
  if (inheritedGap && !newest[0].gapBefore) {
    const first: WavePoint = inheritedGap.gapKind
      ? { ...newest[0], gapBefore: true, gapKind: inheritedGap.gapKind }
      : { ...newest[0], gapBefore: true };
    mergedNewest = [first, ...newest.slice(1)];
  }

  return [...prefix, ...mergedNewest].slice(-WAVE_HISTORY_LIMIT);
}

export function mergeWaveHistories(
  traces: readonly WaveSelection[],
  live: ReadonlyMap<string, readonly WavePoint[]>,
  inherited: ReadonlyMap<string, readonly WavePoint[]>,
): WavePoint[][] {
  return traces.map((trace) => {
    const key = refKey(trace);
    const newest = live.get(key) ?? [];
    const previous = inherited.get(key) ?? [];
    return mergeSingleWaveHistory(newest, previous);
  });
}

export function mergeInheritedHistories(
  current: ReadonlyMap<string, WavePoint[]>,
  incoming: unknown,
): Map<string, WavePoint[]> {
  const result = new Map(current);
  if (!Array.isArray(incoming) || incoming.length === 0) return result;
  for (const entry of incoming) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [key, rawPoints] = entry as [unknown, unknown];
    if (typeof key !== 'string' || !Array.isArray(rawPoints)) continue;
    const points: WavePoint[] = [];
    for (const rawPoint of rawPoints) {
      const point = sanitizeWavePoint(rawPoint);
      if (point) points.push(point);
    }
    const existing = result.get(key);
    if (
      points.length > (existing?.length ?? 0) ||
      (existing !== undefined &&
        points.length === existing.length &&
        points.some((p) => p.gapBefore) &&
        !existing.some((p) => p.gapBefore))
    ) {
      result.set(key, points.slice(-WAVE_HISTORY_LIMIT));
    }
  }
  return result;
}

export interface ScopedInheritedWaves {
  readonly ownerKey: string | null;
  readonly histories: ReadonlyMap<string, WavePoint[]>;
}

const EMPTY_WAVE_HISTORIES: ReadonlyMap<string, WavePoint[]> = new Map();

export function emptyInheritedWaves(): ScopedInheritedWaves {
  return {
    ownerKey: null,
    histories: EMPTY_WAVE_HISTORIES,
  };
}

export function readScopedInheritedWaves(
  state: ScopedInheritedWaves,
  ownerKey: string | null,
): ReadonlyMap<string, WavePoint[]> {
  if (ownerKey !== null && state.ownerKey === ownerKey) {
    return state.histories;
  }
  return EMPTY_WAVE_HISTORIES;
}

export function mergeScopedInheritedWaves(
  current: ScopedInheritedWaves,
  ownerKey: string | null,
  histories: unknown,
): ScopedInheritedWaves {
  if (ownerKey === null) return emptyInheritedWaves();
  const base = readScopedInheritedWaves(current, ownerKey);
  return {
    ownerKey,
    histories: mergeInheritedHistories(base, histories),
  };
}

export function computeWaveDomain(histories: readonly (readonly WavePoint[])[]): WaveDomain {
  let start = Infinity;
  let end = -Infinity;
  for (const points of histories) {
    for (const point of points) {
      if (point && typeof point.sampleMs === 'number' && Number.isFinite(point.sampleMs)) {
        if (point.sampleMs < start) start = point.sampleMs;
        if (point.sampleMs > end) end = point.sampleMs;
      }
    }
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { start: 0, end: 1 };
  }
  return {
    start,
    end: Math.max(start + 1, end),
  };
}

export function computeWaveX(time: number, { start, end }: WaveDomain): number {
  return ((time - start) * 1000) / (end - start);
}

export function buildWaveTracks(
  traces: readonly WaveSelection[],
  histories: readonly (readonly WavePoint[])[],
  domain: WaveDomain,
): WaveTrack[] {
  return traces.map((trace, index) => {
    const id = refKey(trace);
    const segments = toWaveformSegments(histories[index] ?? []);
    let min = Infinity;
    let max = -Infinity;
    for (const segment of segments) {
      for (const point of segment.points) {
        if (point.value < min) min = point.value;
        if (point.value > max) max = point.value;
      }
    }
    if (trace.type === 'bool') {
      min = 0;
      max = 1;
    } else if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 1;
    }

    const stepped = trace.type === 'bool' || trace.type === 'enum';
    const toY = (value: number) => 100 - (min === max ? 44 : ((value - min) / (max - min)) * 86);
    const commands: string[] = [];
    const dots: WaveDot[] = [];
    for (const segment of segments) {
      const first = segment.points[0];
      const x0 = computeWaveX(first.sampleMs, domain);
      const y0 = toY(first.value);
      commands.push(`M ${x0} ${y0}`);
      if (segment.points.length === 1) {
        dots.push({ x: x0, y: y0, d: `M ${x0} ${y0} h 0` });
        continue;
      }
      for (let i = 1; i < segment.points.length; i += 1) {
        const pt = segment.points[i];
        const x = computeWaveX(pt.sampleMs, domain);
        const y = toY(pt.value);
        commands.push(stepped ? `H ${x} V ${y}` : `L ${x} ${y}`);
      }
    }
    return {
      trace,
      path: commands.join(' '),
      dots,
      segments: segments.length,
      gaps: Math.max(0, segments.length - 1),
      min,
      max,
      id,
    };
  });
}

export interface WaveHeadPromoter {
  promote(instance: string): void;
  reset(): void;
  destroy(): void;
}

export function createWaveHeadPromoter(deps: {
  currentInstance: () => string | null;
  pageToken: string | null;
}): WaveHeadPromoter {
  let working = false;
  let wanted: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abort: AbortController | null = null;
  let delay = 1000;
  let destroyed = false;

  const promote = (instance: string) => {
    // A random instance ID has no ordering. Serialize claims across tabs and check the actual
    // server under that lock: a late response from an old instance cannot reclaim the head.
    // Without Web Locks, keep the old head rather than risk overwriting a newer one.
    if (!navigator.locks) return;
    wanted = instance;
    if (working || timer !== null || destroyed) return;
    working = true;
    void (async () => {
      let completed = false;
      const targetInstance = wanted!;
      const controller = new AbortController();
      abort = controller;
      const timeout = setTimeout(() => controller.abort(), 3000);
      try {
        // Bound both the lock wait and the response body; aborting fetch releases the lock.
        const signal = controller.signal;
        completed = await navigator.locks.request(WAVE_HEAD_LOCK, { signal }, async () => {
          if (deps.currentInstance() !== targetInstance) return true;
          if (localStorage.getItem(WAVE_STORAGE_HEAD) === targetInstance) return true;
          const response = await fetch(new URL('/api/app', location.href), {
            headers: deps.pageToken ? { Authorization: `Bearer ${deps.pageToken}` } : {},
            cache: 'no-store',
            signal,
          });
          if (response.status === 401 || response.status === 403) return true;
          if (!response.ok) return false;
          const app: unknown = await response.json();
          if (
            app &&
            typeof app === 'object' &&
            typeof (app as { instance?: unknown }).instance === 'string' &&
            (app as { instance: string }).instance !== targetInstance
          )
            return true;
          if (
            signal.aborted ||
            !app ||
            typeof app !== 'object' ||
            (app as { instance?: unknown }).instance !== targetInstance ||
            deps.currentInstance() !== targetInstance ||
            localStorage.getItem(waveStorageKey(targetInstance)) === null
          )
            return false;
          localStorage.setItem(WAVE_STORAGE_HEAD, targetInstance);
          return true;
        });
      } catch {
        // Storage, locks and the network are optional for the current tab.
      } finally {
        clearTimeout(timeout);
        abort = null;
        working = false;
        if (wanted === targetInstance && completed) wanted = null;
        if (wanted && !destroyed) {
          const superseded = wanted !== targetInstance;
          const nextDelay = completed || superseded ? 0 : delay;
          delay = completed || superseded ? 1000 : Math.min(delay * 2, 30000);
          timer = setTimeout(() => {
            timer = null;
            if (wanted) promote(wanted);
          }, nextDelay);
        } else if (completed) delay = 1000;
      }
    })();
  };

  const reset = () => {
    wanted = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    delay = 1000;
    abort?.abort();
  };

  const destroy = () => {
    destroyed = true;
    if (timer !== null) clearTimeout(timer);
    abort?.abort();
  };

  return { promote, reset, destroy };
}
