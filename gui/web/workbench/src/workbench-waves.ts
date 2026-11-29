import type { VariableRef } from '@vehicle-sil/gui-client';

export type WaveSelection = VariableRef & { type: string; unit: string };
export type WavePoint = { sampleMs: number; value: number | boolean | null };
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
  | { kind: 'history'; instance: string; session: string; histories: [string, WavePoint[]][] };

export type WaveDomain = { start: number; end: number };
export type WaveTrack = {
  trace: WaveSelection;
  path: string;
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

export function mergeWaveHistories(
  traces: readonly WaveSelection[],
  live: ReadonlyMap<string, readonly WavePoint[]>,
  inherited: ReadonlyMap<string, readonly WavePoint[]>,
): WavePoint[][] {
  return traces.map((trace) => {
    const key = refKey(trace);
    const newest = live.get(key) ?? [];
    const previous = inherited.get(key) ?? [];
    return [
      ...previous.filter((point) => !newest.length || point.sampleMs < newest[0].sampleMs),
      ...newest,
    ].slice(-WAVE_HISTORY_LIMIT);
  });
}

export function mergeInheritedHistories(
  current: ReadonlyMap<string, WavePoint[]>,
  incoming: readonly [string, WavePoint[]][],
): Map<string, WavePoint[]> {
  const result = new Map(current);
  for (const [key, points] of incoming) {
    if (points.length > (result.get(key)?.length ?? 0))
      result.set(key, points.slice(-WAVE_HISTORY_LIMIT));
  }
  return result;
}

export function computeWaveDomain(histories: readonly (readonly WavePoint[])[]): WaveDomain {
  const populated = histories.filter((points) => points.length);
  const start = populated.length ? Math.min(...populated.map((points) => points[0].sampleMs)) : 0;
  return {
    start,
    end: populated.length
      ? Math.max(start + 1, ...populated.map((points) => points.at(-1)!.sampleMs))
      : 1,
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
    const values = (histories[index] ?? []).flatMap(({ sampleMs, value }) =>
      value == null || !Number.isFinite(Number(value)) ? [] : [{ sampleMs, value: Number(value) }],
    );
    const min =
      trace.type === 'bool' ? 0 : values.length ? Math.min(...values.map((p) => p.value)) : 0;
    const max =
      trace.type === 'bool' ? 1 : values.length ? Math.max(...values.map((p) => p.value)) : 1;
    let previousY: number | undefined;
    const path = values
      .map(({ sampleMs, value }) => {
        const x = computeWaveX(sampleMs, domain);
        const y = 100 - (min === max ? 44 : ((value - min) / (max - min)) * 86);
        const command =
          previousY === undefined
            ? `M ${x} ${y}`
            : ['bool', 'enum'].includes(trace.type)
              ? `H ${x} V ${y}`
              : `L ${x} ${y}`;
        previousY = y;
        return command;
      })
      .join(' ');
    return { trace, path, min, max, id: refKey(trace) };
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
