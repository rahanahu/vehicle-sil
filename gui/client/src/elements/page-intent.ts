// Thin, Front-free compatibility store (`pageIntent`) for parentless `<vsil-*>` elements.
// Backed by pure `reduceLaunchDraft` so `setFile()`/`reset()` atomically clear `FILE_SCOPED_FIELDS`
// without holding any `Front` references; parentless elements borrow a ref-counted `LaunchDraft` +
// `SpeedPreference` bridge while mounted and dispose it on disconnect (0 leaked `Front` subscriptions).
import {
  FILE_SCOPED_FIELDS,
  createInitialLaunchDraftState,
  createLaunchDraft,
  createSpeedPreference,
  reduceLaunchDraft,
} from '../index';
import type {
  DraftSpeed,
  Front,
  Intent,
  LaunchDraft,
  LaunchDraftAction,
  LaunchDraftCoreState,
  LaunchDraftPatch,
  SpeedPreference,
  SubscribeOptions,
} from '../index';

type Listener = (intent: Intent) => void;

/** Patch accepted by `IntentStore.update()`. */
export type IntentPatch = Intent | { readonly [K in keyof Intent]?: Intent[K] | '' | undefined };

/** Compatibility store exposing the page-level draft `Intent` + selected `file` for parentless `<vsil-*>` elements. */
export interface IntentStore {
  readonly get: () => Intent;
  readonly getFile: () => string | null;
  readonly setFile: (file: string | null) => void;
  readonly subscribe: (
    listener: (intent: Intent) => void,
    options?: SubscribeOptions,
  ) => () => void;
  update(patch: IntentPatch): void;
  reset(next?: Intent): void;
}

type ArrayIntentKey = 'disable' | 'enable' | 'manual' | 'record';
type BoolIntentKey = 'record_events' | 'record_can' | 'start_paused' | 'strict';

const ARRAY_KEYS: readonly ArrayIntentKey[] = ['disable', 'enable', 'manual', 'record'];
const BOOL_KEYS: readonly BoolIntentKey[] = [
  'record_events',
  'record_can',
  'start_paused',
  'strict',
];
const FILE_SCOPED_SET = new Set<string>(FILE_SCOPED_FIELDS);

// Intent contains scalars, lists of strings and two dictionaries of scalars.
// Copy the containers without freezing the caller or requiring cloneable framework proxies.
export function copyIntent(value: Intent | null): Intent | null {
  if (value == null) return null;
  const copy = { ...value };
  for (const key of ARRAY_KEYS) {
    if (Array.isArray(copy[key])) copy[key] = [...copy[key]];
  }
  if (copy.params) copy.params = { ...copy.params };
  if (copy.connect) copy.connect = { ...copy.connect };
  return copy;
}

function normalizeFile(raw: string | null | undefined): string | null {
  return raw === null || raw === undefined || raw === '' ? null : raw;
}

function isValidDraftSpeed(value: unknown): value is DraftSpeed {
  return value === 'max' || (typeof value === 'number' && Number.isFinite(value) && value > 0);
}

/**
 * Converts a legacy `IntentPatch` into a `LaunchDraftPatch` (excluding `speed`, which belongs to `SpeedPreference`).
 * Empty strings and `undefined` clear the corresponding field cleanly.
 */
export function intentPatchToLaunchDraftPatch(patch: IntentPatch): {
  readonly draftPatch: LaunchDraftPatch;
  readonly hasSpeed: boolean;
  readonly speed: DraftSpeed | null;
} {
  const out: Record<string, unknown> = {};
  const raw = patch as Record<string, unknown>;
  let hasSpeed = false;
  let speed: DraftSpeed | null = null;

  if ('speed' in raw) {
    hasSpeed = true;
    const val = raw['speed'];
    speed = isValidDraftSpeed(val) ? val : null;
  }
  if ('variant' in raw) {
    const val = raw['variant'];
    out['variant'] = typeof val === 'string' && val !== '' ? val : null;
  }
  if ('scenario' in raw) {
    const val = raw['scenario'];
    out['scenario'] = typeof val === 'string' && val !== '' ? val : null;
  }
  if ('case' in raw) {
    const val = raw['case'];
    out['case'] = typeof val === 'string' && val !== '' ? val : null;
  }
  if ('params' in raw) {
    const val = raw['params'];
    out['params'] = val && typeof val === 'object' ? val : {};
  }
  if ('after_scenario' in raw) {
    const val = raw['after_scenario'];
    out['after_scenario'] = val === 'pause' ? 'pause' : 'stop';
  }
  if ('record_after_fail_ms' in raw) {
    const val = raw['record_after_fail_ms'];
    out['record_after_fail_ms'] = typeof val === 'number' && Number.isFinite(val) ? val : null;
  }
  for (const key of ARRAY_KEYS) {
    if (key in raw) {
      const val = raw[key];
      out[key] = Array.isArray(val) ? val : [];
    }
  }
  for (const key of BOOL_KEYS) {
    if (key in raw) {
      out[key] = raw[key] === true;
    }
  }
  if ('can_max_bytes' in raw) {
    const val = raw['can_max_bytes'];
    out['can_max_bytes'] = typeof val === 'number' && Number.isFinite(val) ? val : null;
  }
  if ('stop_at_ms' in raw) {
    const val = raw['stop_at_ms'];
    out['stop_at_ms'] = typeof val === 'number' && Number.isFinite(val) ? val : null;
  }
  if ('late_tolerance_ms' in raw) {
    const val = raw['late_tolerance_ms'];
    out['late_tolerance_ms'] = typeof val === 'number' && Number.isFinite(val) ? val : null;
  }
  if ('connect' in raw) {
    const val = raw['connect'];
    out['connect'] = val && typeof val === 'object' ? val : {};
  }
  if ('time_policy' in raw) {
    const val = raw['time_policy'];
    out['time_policy'] = typeof val === 'string' && val !== '' ? val : null;
  }

  return { draftPatch: out as LaunchDraftPatch, hasSpeed, speed };
}

interface ListenerEntry {
  readonly fn: Listener;
  active: boolean;
}

let coreState: LaunchDraftCoreState = createInitialLaunchDraftState();
let compatSpeed: DraftSpeed | null = null;
let compatSpeedSeq = 0;
const explicitEmptyArrays = new Set<ArrayIntentKey>();
const explicitFalseBooleans = new Set<BoolIntentKey>();
let explicitAfterScenarioStop = false;
let rawConnectExtras: Record<string, string> = {};
let version = 0;

const publicEntries = new Set<ListenerEntry>();
const internalListeners = new Set<() => void>();

function projectIntent(): Intent {
  const s = coreState.selection;
  const out: Record<string, unknown> = {};

  if (s.variant !== null) out['variant'] = s.variant;
  if (s.scenario !== null) out['scenario'] = s.scenario;
  if (s.case !== null) out['case'] = s.case;
  if (Object.keys(s.params).length > 0) out['params'] = { ...s.params };
  if (s.after_scenario === 'pause') out['after_scenario'] = 'pause';
  else if (explicitAfterScenarioStop) out['after_scenario'] = 'stop';
  if (s.record_after_fail_ms !== null) out['record_after_fail_ms'] = s.record_after_fail_ms;

  for (const key of ARRAY_KEYS) {
    if (s[key].length > 0) out[key] = [...s[key]];
    else if (explicitEmptyArrays.has(key)) out[key] = [];
  }
  for (const key of BOOL_KEYS) {
    if (s[key]) out[key] = true;
    else if (explicitFalseBooleans.has(key)) out[key] = false;
  }
  if (s.can_max_bytes !== null) out['can_max_bytes'] = s.can_max_bytes;
  if (s.stop_at_ms !== null) out['stop_at_ms'] = s.stop_at_ms;
  if (s.late_tolerance_ms !== null) out['late_tolerance_ms'] = s.late_tolerance_ms;

  const connectEntries: Record<string, string> = { ...rawConnectExtras, ...s.connect };
  if (Object.keys(connectEntries).length > 0) out['connect'] = connectEntries;
  if (s.time_policy !== null) out['time_policy'] = s.time_policy;
  if (compatSpeed !== null) out['speed'] = compatSpeed;

  return out as Intent;
}

let cachedIntent: Intent = projectIntent();

function clearFileScopedMeta(): void {
  for (const key of ARRAY_KEYS) {
    if (FILE_SCOPED_SET.has(key)) explicitEmptyArrays.delete(key);
  }
  for (const key of BOOL_KEYS) {
    if (FILE_SCOPED_SET.has(key)) explicitFalseBooleans.delete(key);
  }
  if (FILE_SCOPED_SET.has('after_scenario')) explicitAfterScenarioStop = false;
  if (FILE_SCOPED_SET.has('connect')) rawConnectExtras = {};
}

function notifyAll(skipInternal?: () => void): void {
  cachedIntent = projectIntent();
  const currentVersion = ++version;
  const snapshot = cachedIntent;
  for (const listener of [...internalListeners]) {
    if (version !== currentVersion) return;
    if (listener === skipInternal) continue;
    if (!internalListeners.has(listener)) continue;
    listener();
  }
  for (const entry of [...publicEntries]) {
    if (version !== currentVersion) return;
    if (!entry.active) continue;
    entry.fn(snapshot);
  }
}

function trackExplicitCompatFields(patch: IntentPatch): void {
  const raw = patch as Record<string, unknown>;
  for (const key of ARRAY_KEYS) {
    if (!(key in raw)) continue;
    const val = raw[key];
    if (Array.isArray(val) && val.length === 0) explicitEmptyArrays.add(key);
    else explicitEmptyArrays.delete(key);
  }
  for (const key of BOOL_KEYS) {
    if (!(key in raw)) continue;
    if (raw[key] === false) explicitFalseBooleans.add(key);
    else explicitFalseBooleans.delete(key);
  }
  if ('after_scenario' in raw) {
    explicitAfterScenarioStop = raw['after_scenario'] === 'stop';
  }
  if ('connect' in raw) {
    const val = raw['connect'];
    rawConnectExtras = {};
    if (val && typeof val === 'object') {
      for (const [net, target] of Object.entries(val as Record<string, unknown>)) {
        if (target === 'none') rawConnectExtras[net] = 'none';
      }
    }
  }
}

/** Default page-level `IntentStore` used by `<vsil-*>` elements outside any `<vsil-session>`. */
export const pageIntent: IntentStore = {
  get: (): Intent => cachedIntent,
  getFile: (): string | null =>
    coreState.selection.file.kind === 'explicit' ? coreState.selection.file.file : null,
  setFile(nextFile: string | null): void {
    const normalized = normalizeFile(nextFile);
    const action: LaunchDraftAction =
      normalized !== null ? { type: 'set-file', file: normalized } : { type: 'clear-file' };
    const reduced = reduceLaunchDraft(coreState, action);
    if (!reduced.changed) return;
    coreState = reduced.state;
    if (reduced.fileChanged) clearFileScopedMeta();
    notifyAll();
  },
  subscribe(listener: Listener, options?: SubscribeOptions): () => void {
    const signal = options?.signal;
    if (signal?.aborted) return () => undefined;
    const entry: ListenerEntry = { fn: listener, active: true };
    const onAbort = () => unsub();
    const unsub = (): void => {
      if (!entry.active) return;
      entry.active = false;
      publicEntries.delete(entry);
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      }
    };
    publicEntries.add(entry);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (options?.immediate) {
      try {
        if (entry.active) listener(cachedIntent);
      } catch (error) {
        unsub();
        throw error;
      }
    }
    return unsub;
  },
  update(patch: IntentPatch): void {
    const { draftPatch, hasSpeed, speed } = intentPatchToLaunchDraftPatch(patch);
    trackExplicitCompatFields(patch);
    if (hasSpeed) {
      compatSpeed = speed;
      compatSpeedSeq += 1;
    }
    const reduced = reduceLaunchDraft(coreState, { type: 'update', patch: draftPatch });
    coreState = reduced.state;
    notifyAll();
  },
  reset(next?: Intent): void {
    explicitEmptyArrays.clear();
    explicitFalseBooleans.clear();
    explicitAfterScenarioStop = false;
    rawConnectExtras = {};
    compatSpeed = null;
    compatSpeedSeq += 1;
    coreState = reduceLaunchDraft(coreState, {
      type: 'reset',
      keepFile: Object.freeze({ kind: 'unset' } as const),
    }).state;
    if (next && Object.keys(next).length > 0) {
      const { draftPatch, hasSpeed, speed } = intentPatchToLaunchDraftPatch(next);
      trackExplicitCompatFields(next);
      if (hasSpeed) {
        compatSpeed = speed;
        compatSpeedSeq += 1;
      }
      coreState = reduceLaunchDraft(coreState, { type: 'update', patch: draftPatch }).state;
    }
    notifyAll();
  },
};

/** @internal Returns true when `front` implements the full `Front` surface required by `createLaunchDraft`. */
export function isDraftCapableFront(front: Front): boolean {
  const low = front.low as
    | {
        app?: { get?: unknown; subscribe?: unknown };
        limits?: { get?: unknown; subscribe?: unknown };
        scenarios?: unknown;
      }
    | undefined;
  return (
    typeof front.status?.subscribe === 'function' &&
    typeof front.controls?.subscribe === 'function' &&
    typeof front.clock?.subscribe === 'function' &&
    typeof low?.app?.subscribe === 'function' &&
    typeof low?.limits?.subscribe === 'function' &&
    typeof low?.scenarios === 'function'
  );
}

/** @internal Applies a `LaunchDraftAction` directly to `pageIntent`'s backing state. */
export function applyPageIntentAction(action: LaunchDraftAction): boolean {
  const reduced = reduceLaunchDraft(coreState, action);
  if (!reduced.changed) return false;
  coreState = reduced.state;
  if (reduced.fileChanged) clearFileScopedMeta();
  notifyAll();
  return true;
}

interface ActivePageSpeedPref {
  readonly speedPreference: SpeedPreference;
  refs: number;
  readonly dispose: () => void;
}

interface ActivePageBridge {
  readonly draft: LaunchDraft;
  readonly speedPreference: SpeedPreference;
  refs: number;
  readonly dispose: () => void;
}

const activePageSpeedPrefs = new Map<Front, ActivePageSpeedPref>();
const activeBridges = new Map<Front, ActivePageBridge>();
const activeFixedBridges = new Map<Front, Map<string, ActivePageBridge>>();

/**
 * @internal Borrows the screen-scoped ref-counted `SpeedPreference` for parentless `<vsil-*>` elements bound to
 * `front`, shared across `<vsil-time-controls>`, default drafts, and fixed-file drafts. Disposes when `refs` hits 0.
 */
export function borrowPageSpeedPreference(front: Front): {
  readonly speedPreference: SpeedPreference;
  readonly release: () => void;
} {
  let entry = activePageSpeedPrefs.get(front);
  if (!entry) {
    let seenCompatSpeedSeq = compatSpeedSeq;
    const speedPreference = createSpeedPreference(front, {
      initialPreferred: compatSpeed,
    });
    const onSpeedChange = () => {
      if (compatSpeedSeq === seenCompatSpeedSeq) return;
      seenCompatSpeedSeq = compatSpeedSeq;
      speedPreference.setPreferred(compatSpeed);
    };
    internalListeners.add(onSpeedChange);
    let disposed = false;
    entry = {
      speedPreference,
      refs: 0,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        internalListeners.delete(onSpeedChange);
        speedPreference.dispose();
      },
    };
    activePageSpeedPrefs.set(front, entry);
  }
  entry.refs += 1;
  let released = false;
  return {
    speedPreference: entry.speedPreference,
    release: () => {
      if (released) return;
      released = true;
      entry!.refs -= 1;
      if (entry!.refs <= 0) {
        if (activePageSpeedPrefs.get(front) === entry) activePageSpeedPrefs.delete(front);
        entry!.dispose();
      }
    },
  };
}

function applyCoreStateToDraft(
  draft: LaunchDraft,
  targetState: LaunchDraftCoreState,
  expectedVersion: number,
): void {
  const targetSel = targetState.selection;
  const curSel = draft.get().selection;

  if (draft.get().mode !== 'fixed') {
    if (targetSel.file.kind === 'explicit') {
      if (curSel.file.kind !== 'explicit' || curSel.file.file !== targetSel.file.file) {
        draft.setFile(targetSel.file.file);
        if (version !== expectedVersion) return;
      }
    } else if (targetSel.file.kind === 'cleared') {
      if (curSel.file.kind !== 'cleared') {
        draft.clearFile();
        if (version !== expectedVersion) return;
      }
    } else if (curSel.file.kind !== 'unset') {
      draft.reset();
      if (version !== expectedVersion) return;
    }
  }

  draft.update({
    variant: targetSel.variant,
    scenario: targetSel.scenario,
    case: targetSel.case,
    params: targetSel.params,
    after_scenario: targetSel.after_scenario,
    record_after_fail_ms: targetSel.record_after_fail_ms,
    disable: targetSel.disable,
    enable: targetSel.enable,
    manual: targetSel.manual,
    record: targetSel.record,
    record_events: targetSel.record_events,
    record_can: targetSel.record_can,
    can_max_bytes: targetSel.can_max_bytes,
    start_paused: targetSel.start_paused,
    stop_at_ms: targetSel.stop_at_ms,
    late_tolerance_ms: targetSel.late_tolerance_ms,
    strict: targetSel.strict,
    connect: targetSel.connect,
    time_policy: targetSel.time_policy,
    freeRun: targetSel.freeRun,
  });
}

function mirrorDraftSelectionToPageIntent(
  draft: LaunchDraft,
  mirrorFile: boolean,
  originListener: () => void,
): void {
  const sel = draft.get().selection;
  let next = coreState;

  if (mirrorFile) {
    if (sel.file.kind === 'explicit') {
      const reduced = reduceLaunchDraft(next, { type: 'set-file', file: sel.file.file });
      if (reduced.fileChanged) clearFileScopedMeta();
      next = reduced.state;
    } else if (sel.file.kind === 'cleared') {
      const reduced = reduceLaunchDraft(next, { type: 'clear-file' });
      if (reduced.fileChanged) clearFileScopedMeta();
      next = reduced.state;
    }
  }

  const prevConnectKeys = new Set(Object.keys(next.selection.connect));
  for (const net of prevConnectKeys) {
    if (!Object.hasOwn(sel.connect, net)) {
      delete rawConnectExtras[net];
    }
  }

  const reduced = reduceLaunchDraft(next, {
    type: 'update',
    patch: {
      variant: sel.variant,
      scenario: sel.scenario,
      case: sel.case,
      params: sel.params,
      after_scenario: sel.after_scenario,
      record_after_fail_ms: sel.record_after_fail_ms,
      disable: sel.disable,
      enable: sel.enable,
      manual: sel.manual,
      record: sel.record,
      record_events: sel.record_events,
      record_can: sel.record_can,
      can_max_bytes: sel.can_max_bytes,
      start_paused: sel.start_paused,
      stop_at_ms: sel.stop_at_ms,
      late_tolerance_ms: sel.late_tolerance_ms,
      strict: sel.strict,
      connect: sel.connect,
      time_policy: sel.time_policy,
      freeRun: sel.freeRun,
    },
  });
  next = reduced.state;

  if (next !== coreState) {
    coreState = next;
    notifyAll(originListener);
  }
}

function createBridge(
  front: Front,
  options: {
    readonly fixedFile: string | null;
    readonly selectorMode: boolean;
    readonly loadScenarios: 'auto' | 'on-demand';
  },
): ActivePageBridge {
  const fixedFile = options.fixedFile;
  const pageMatchesFixed = (): boolean => {
    if (fixedFile === null) return true;
    const selFile = coreState.selection.file;
    return selFile.kind === 'explicit' && selFile.file === fixedFile;
  };
  let detachedFromPage = !pageMatchesFixed();

  const speedHandle = borrowPageSpeedPreference(front);
  const speedPreference = speedHandle.speedPreference;
  const mode = fixedFile !== null ? 'fixed' : options.selectorMode ? 'selector' : 'server-default';
  const draft = createLaunchDraft(front, {
    mode,
    ...(fixedFile !== null ? { file: fixedFile } : {}),
    ...(mode === 'selector' ? { initialFilePolicy: 'default' } : {}),
    loadScenarios: options.loadScenarios,
    preferredSpeed: speedPreference.preferred,
  });
  const unbindIdle = fixedFile === null ? speedPreference.bindIdleCheck(draft) : () => undefined;

  let applyingDepth = 0;
  let disposed = false;
  const stops: (() => void)[] = [];

  if (!detachedFromPage) {
    // Seed draft from pre-mount pageIntent state atomically when aligned with the target file.
    applyingDepth += 1;
    try {
      applyCoreStateToDraft(draft, coreState, version);
    } finally {
      applyingDepth -= 1;
    }
  }

  const onPageIntentChange = () => {
    const targetVersion = version;
    applyingDepth += 1;
    try {
      if (fixedFile !== null) {
        const matches = pageMatchesFixed();
        if (!matches) {
          // pageIntent now targets a different file: isolate this fixed-file draft immediately so
          // conditions from the other file NEVER contaminate it.
          if (!detachedFromPage) {
            detachedFromPage = true;
            draft.reset();
          }
          return;
        }
        if (detachedFromPage) {
          detachedFromPage = false;
        }
      }

      applyCoreStateToDraft(draft, coreState, targetVersion);
    } finally {
      applyingDepth -= 1;
    }
    if (disposed || version !== targetVersion || applyingDepth > 0 || detachedFromPage) return;
    // Mirror back any synchronous refinements made by draft subscribers during applyCoreStateToDraft.
    mirrorDraftSelectionToPageIntent(draft, fixedFile === null, onPageIntentChange);
  };
  internalListeners.add(onPageIntentChange);
  stops.push(() => internalListeners.delete(onPageIntentChange));

  stops.push(
    draft.subscribe(() => {
      if (applyingDepth > 0 || detachedFromPage) return;
      if (fixedFile !== null && !pageMatchesFixed()) {
        detachedFromPage = true;
        return;
      }
      mirrorDraftSelectionToPageIntent(draft, fixedFile === null, onPageIntentChange);
    }),
  );

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const stop of stops.splice(0)) stop();
    unbindIdle();
    draft.dispose();
    speedHandle.release();
  };

  return { draft, speedPreference, refs: 0, dispose };
}

/**
 * @internal Borrows a ref-counted temporary `LaunchDraft` + `SpeedPreference` bridge for parentless `<vsil-*>`
 * elements bound to `front`. Disposes immediately when the last borrower disconnects (0 leaked `Front` subscriptions).
 */
export function borrowPageBridge(
  front: Front,
  options?: {
    readonly explicitFile?: string | null;
    readonly selectorMode?: boolean;
    readonly loadScenarios?: 'auto' | 'on-demand';
  },
): {
  readonly draft: LaunchDraft;
  readonly speedPreference: SpeedPreference;
  readonly release: () => void;
} {
  const explicitFile = options?.explicitFile || null;
  const selectorMode = options?.selectorMode === true;
  const loadScenarios = options?.loadScenarios ?? 'auto';

  if (explicitFile !== null) {
    let byFile = activeFixedBridges.get(front);
    if (!byFile) {
      byFile = new Map();
      activeFixedBridges.set(front, byFile);
    }
    let entry = byFile.get(explicitFile);
    if (!entry) {
      entry = createBridge(front, {
        fixedFile: explicitFile,
        selectorMode: false,
        loadScenarios,
      });
      byFile.set(explicitFile, entry);
    } else if (loadScenarios === 'auto') {
      const snap = entry.draft.get();
      if (snap.file !== null && snap.scenarios.status === 'idle') {
        void entry.draft.reloadScenarios().catch(() => undefined);
      }
    }
    entry.refs += 1;
    let released = false;
    return {
      draft: entry.draft,
      speedPreference: entry.speedPreference,
      release: () => {
        if (released) return;
        released = true;
        entry!.refs -= 1;
        if (entry!.refs <= 0) {
          byFile?.delete(explicitFile);
          if (byFile && byFile.size === 0) activeFixedBridges.delete(front);
          entry!.dispose();
        }
      },
    };
  }

  let entry = activeBridges.get(front);
  if (!entry) {
    entry = createBridge(front, {
      fixedFile: null,
      selectorMode,
      loadScenarios,
    });
    activeBridges.set(front, entry);
  } else {
    if (selectorMode) {
      entry.draft.enableSelectorMode({ initialFilePolicy: 'default' });
    }
    if (loadScenarios === 'auto') {
      const snap = entry.draft.get();
      if (snap.file !== null && snap.scenarios.status === 'idle') {
        void entry.draft.reloadScenarios().catch(() => undefined);
      }
    }
  }
  entry.refs += 1;
  let released = false;
  return {
    draft: entry.draft,
    speedPreference: entry.speedPreference,
    release: () => {
      if (released) return;
      released = true;
      entry!.refs -= 1;
      if (entry!.refs <= 0) {
        if (activeBridges.get(front) === entry) activeBridges.delete(front);
        entry!.dispose();
      }
    },
  };
}
