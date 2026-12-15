import { clientBatchCoordinator, clientErrorSink, isClientVariableStale } from './client';
import { sameData } from './front-compose';
import { ActionError, type Control, type Front, type VariableView } from './front-types';
import { refOf, variableEditorBridge, viewOf, type VariableEditorBridge } from './front-variable';
import { isHolding, isRunActive, launcherAnswer } from './session-state';
import { Writable, rethrowLater } from './values';
import type { BoundVariable } from './variable-binding';
import { pauseStopPointOf, valueCondition, writeBlock, type WriteStatus } from './variable-state';
import {
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  type VariableInfo,
  type VariableReading,
  type VariableRef,
  type VariableValue,
  type VariablesState,
} from './variables';

const WATCH_VARIABLES_OPTION_FIELDS = new Set(['periodMs', 'immediate']);
const IDLE: WriteStatus = { kind: 'idle' };
const NO_TRACK = { writing: false, problem: null };

export type VariableRefMap = Readonly<Record<string, string | VariableRef>>;

export interface VariableGroupSnapshot<T extends VariableRefMap> {
  readonly sim_ms: number | null;
  readonly paused: boolean;
  readonly values: { readonly [K in keyof T]: VariableValue };
  readonly views: { readonly [K in keyof T]: VariableView };
}

export interface WatchVariablesOptions {
  periodMs?: number;
  immediate?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseRefEntry(key: string, entry: unknown): VariableRef {
  if (typeof entry === 'string') {
    return refOf(entry);
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new ActionError(
      'invalid-argument',
      `refs.${key} must be "ECU.variable" or { peer, name }`,
      'refused',
    );
  }
  const record = entry as Record<string, unknown>;
  const peer = record['peer'];
  const name = record['name'];
  if (
    typeof peer !== 'string' ||
    peer.length === 0 ||
    typeof name !== 'string' ||
    name.length === 0
  ) {
    throw new ActionError(
      'invalid-argument',
      `refs.${key} must have non-empty string peer and name`,
      'refused',
    );
  }
  return { peer, name };
}

function validateWatchVariablesOptions(options: unknown): {
  periodMs?: number;
  immediate: boolean;
} {
  if (options === undefined) return { immediate: true };
  if (!isPlainObject(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of watchVariables must be a plain object',
      'refused',
    );
  }
  const unknown = Object.keys(options).filter((k) => !WATCH_VARIABLES_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of watchVariables have ${unknown.join(', ')}, which watchVariables does not know: the fields are ${[...WATCH_VARIABLES_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const periodMs = options['periodMs'];
  if (
    periodMs !== undefined &&
    (typeof periodMs !== 'number' ||
      !Number.isFinite(periodMs) ||
      periodMs < WATCH_PERIOD_MS_MIN ||
      periodMs > WATCH_PERIOD_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `options.periodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
      'refused',
    );
  }
  const immediate = options['immediate'];
  if (immediate !== undefined && typeof immediate !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.immediate must be a boolean', 'refused');
  }
  return {
    ...(periodMs !== undefined ? { periodMs } : {}),
    immediate: immediate ?? true,
  };
}

interface ParsedEntry {
  readonly key: string;
  readonly refKey: string;
}

interface UniqueTarget {
  readonly refKey: string;
  readonly ref: VariableRef;
  readonly bridge: VariableEditorBridge | undefined;
}

function resolveBridge(front: Front, ref: VariableRef): VariableEditorBridge | undefined {
  if (typeof front.variable !== 'function') return undefined;
  try {
    const arg = ref.peer.includes('.') ? ref : `${ref.peer}.${ref.name}`;
    return variableEditorBridge(front.variable(arg));
  } catch {
    return undefined;
  }
}

/**
 * Watches multiple variables under a single subscription and notifies `listener` once per update
 * with an aligned snapshot of all values, full `VariableView` entries, `sim_ms`, and `paused`.
 */
export function watchVariables<T extends VariableRefMap>(
  front: Front,
  refs: T,
  listener: (snapshot: VariableGroupSnapshot<T>) => void,
  options?: WatchVariablesOptions,
): () => void {
  if (
    typeof front !== 'object' ||
    front === null ||
    typeof front.low !== 'object' ||
    front.low === null ||
    typeof front.low.variables !== 'object' ||
    front.low.variables === null
  ) {
    throw new ActionError(
      'invalid-argument',
      'watchVariables requires a Front instance',
      'refused',
    );
  }
  if (!isPlainObject(refs)) {
    throw new ActionError(
      'invalid-argument',
      'refs must be a plain object mapping keys to variables',
      'refused',
    );
  }
  if (typeof listener !== 'function') {
    throw new ActionError('invalid-argument', 'listener must be a function', 'refused');
  }
  const { periodMs, immediate } = validateWatchVariablesOptions(options);

  const entries: ParsedEntry[] = [];
  const uniqueByKey = new Map<string, UniqueTarget>();
  const uniqueRefs: VariableRef[] = [];
  for (const [key, rawRef] of Object.entries(refs)) {
    const ref = parseRefEntry(key, rawRef);
    const refKey = `${ref.peer}\u0000${ref.name}`;
    entries.push({ key, refKey });
    if (!uniqueByKey.has(refKey)) {
      uniqueRefs.push(ref);
      uniqueByKey.set(refKey, {
        refKey,
        ref,
        bridge: resolveBridge(front, ref),
      });
    }
  }
  const targets = [...uniqueByKey.values()];

  const low = front.low;
  const onError = clientErrorSink(low) ?? rethrowLater;
  const isStaleFn = (low.variables as { isStale?(ref: VariableRef): boolean }).isStale;
  const groupWatch = low.variables.watch(
    uniqueRefs,
    periodMs !== undefined ? { periodMs } : undefined,
  );

  let tableOf: VariablesState['peers'] | null = null;
  let table = new Map<string, Map<string, VariableInfo>>();
  let connectedPeers = new Set<string>();
  const lookUp = (peers: VariablesState['peers']): void => {
    if (peers === tableOf) return;
    tableOf = peers;
    table = new Map();
    connectedPeers = new Set();
    for (const peer of peers) {
      table.set(peer.name, new Map(peer.variables.map((v) => [v.name, v])));
      if (peer.connected) connectedPeers.add(peer.name);
    }
  };

  const compute = (): VariableGroupSnapshot<T> => {
    const varsState = low.variables.state.get();
    lookUp(varsState.peers);
    const session = low.session?.session?.get() ?? null;
    const status = front.status.get();
    const connected = low.session?.ready ? low.session.ready.get() : status.link === 'online';
    const beforeStart = isHolding(session);
    const launcherAns = launcherAnswer(session?.launcherState ?? null, 'write');
    const readFailing = varsState.status === 'ready' && varsState.reason !== null;
    const activeRun =
      session !== null
        ? isRunActive(session) && session.result === null && varsState.session === session.id
        : status.run !== 'ended' && status.run !== 'crashed' && status.run !== 'none';

    const fallbackLauncher: Control =
      status.link !== 'online'
        ? {
            ok: false,
            reason: status.problem ?? { code: status.link, message: status.link },
            caution: null,
          }
        : !activeRun
          ? {
              ok: false,
              reason: { code: 'not-running', message: 'no run is going: start one first' },
              caution: null,
            }
          : session !== null
            ? {
                ok: launcherAns.reason === null,
                reason: launcherAns.reason,
                caution: launcherAns.caution,
              }
            : { ok: true, reason: null, caution: null };

    const pauseStopPoint = pauseStopPointOf(session);
    const viewByKey = new Map<string, VariableView>();
    const readings: VariableReading[] = [];
    for (const { refKey, ref, bridge } of targets) {
      const info = table.get(ref.peer)?.get(ref.name);
      const peerConnected = connectedPeers.has(ref.peer);
      const reading = groupWatch.value(ref);
      if (reading) readings.push(reading);
      const awaitingRefresh = isStaleFn
        ? isStaleFn.call(low.variables, ref)
        : isClientVariableStale(low, ref);
      const condition = valueCondition({
        status: varsState.status,
        known: info !== undefined,
        reading,
        connected,
        peerConnected,
        readFailing,
        awaitingRefresh,
        pauseStopPoint,
      });
      const launcherRefuses =
        bridge !== undefined || session !== null ? launcherAns.reason !== null : false;
      const block = writeBlock({
        info,
        status: varsState.status,
        connected,
        beforeStart,
        peerConnected,
        launcherRefuses,
      });
      const bound: BoundVariable = {
        ref,
        info,
        availability: varsState.availability.get(ref.peer)?.get(ref.name) ?? 'unknown',
        reading,
        condition,
        block,
        launcherReason: block === 'launcher' ? launcherAns.reason : null,
        writeStatus: IDLE,
        pending: null,
      };
      const view = bridge ? bridge.viewFor(bound) : viewOf(bound, NO_TRACK, fallbackLauncher);
      viewByKey.set(refKey, view);
    }

    let simMs = front.clock.get().sim_ms;
    if (activeRun) {
      for (const reading of readings) {
        if (reading.simMs !== null) {
          simMs = simMs === null ? reading.simMs : Math.max(simMs, reading.simMs);
        }
      }
    }
    const relevantViews = [...viewByKey.values()].filter((v) => v.condition.kind !== 'missing');
    let paused = false;
    if (
      activeRun &&
      relevantViews.length > 0 &&
      relevantViews.every((v) => v.condition.kind === 'paused')
    ) {
      let commonSimNs: bigint | null | undefined = undefined;
      let commonEpoch: number | null | undefined = undefined;
      let aligned = true;
      for (const view of relevantViews) {
        const reading = (view.condition as { kind: 'paused'; reading: VariableReading }).reading;
        const rSimNs = reading.simNs ?? null;
        const rEpoch = reading.timeEpoch ?? null;
        if (commonSimNs === undefined) {
          commonSimNs = rSimNs;
          commonEpoch = rEpoch;
        } else if (commonSimNs !== rSimNs || commonEpoch !== rEpoch) {
          aligned = false;
          break;
        }
      }
      paused = aligned;
    }

    const values: Record<string, VariableValue> = {};
    const views: Record<string, VariableView> = {};
    for (const { key, refKey } of entries) {
      const view = viewByKey.get(refKey)!;
      Object.defineProperty(values, key, {
        value: view.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(views, key, {
        value: view,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    return {
      sim_ms: simMs,
      paused,
      values: values as VariableGroupSnapshot<T>['values'],
      views: views as VariableGroupSnapshot<T>['views'],
    };
  };

  const batch = clientBatchCoordinator(low);
  let closed = false;
  let dirty = false;
  const stops: (() => void)[] = [];
  const stop = (): void => {
    if (closed) return;
    closed = true;
    dirty = false;
    for (const unsub of stops) unsub();
    stops.length = 0;
    groupWatch.close();
  };

  let state: Writable<VariableGroupSnapshot<T>>;
  try {
    state = new Writable<VariableGroupSnapshot<T>>(compute(), sameData, onError);
    const flush = (): void => {
      if (closed || !dirty) return;
      dirty = false;
      state.set(compute());
    };
    const refresh = (): void => {
      if (closed) return;
      if (batch?.isBatching()) {
        dirty = true;
        return;
      }
      dirty = false;
      state.set(compute());
    };
    stops.push(
      groupWatch.values.subscribe(refresh),
      low.variables.state.subscribe(refresh),
      front.status.subscribe(refresh),
    );
    if (low.session?.session) {
      stops.push(low.session.session.subscribe(refresh));
    }
    if (low.session?.ready) {
      stops.push(low.session.ready.subscribe(refresh));
    }
    if (batch) {
      stops.push(batch.onFlush(flush));
    }
    for (const { bridge } of targets) {
      if (bridge) {
        stops.push(bridge.subscribeWriteMeta(refresh));
      }
    }
    stops.push(
      state.subscribe((snapshot) => {
        if (!closed) listener(snapshot);
      }),
    );
  } catch (error) {
    stop();
    throw error;
  }

  if (immediate) {
    try {
      listener(state.get());
    } catch (error) {
      stop();
      throw error;
    }
  }

  return stop;
}
