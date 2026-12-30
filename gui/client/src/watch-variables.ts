import {
  clientBatchCoordinator,
  clientErrorSink,
  clientVariableBinder,
  isClientVariableStale,
  registerObservableBatch,
} from './client';
import { tryGetLowClient } from './front-low';
import { sameData } from './front-compose';
import {
  ActionError,
  type Control,
  type Front,
  type FrontStatus,
  type VariableGroupSnapshot,
  type VariableRefMap,
  type VariableSubscribeOptions,
  type VariableView,
} from './front-types';
import { refOf, viewOf } from './front-variable';
import { isHolding, isRunActive, launcherAnswer } from './session-state';
import {
  Writable,
  rethrowLater,
  subscribeReadable,
  type Readable,
  type SubscribeOptions,
} from './values';
import type { BoundVariable } from './variable-binding';
import { IDLE_WRITE_STATUS, pauseStopPointOf, valueCondition, writeBlock } from './variable-state';
import {
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  type VariableInfo,
  type VariableReading,
  type VariableRef,
  type VariableValue,
  type VariableWatch,
  type VariablesState,
} from './variables';

const VARIABLE_GROUP_OPTION_FIELDS = new Set(['periodMs']);

export type { VariableGroupSnapshot, VariableRefMap } from './front-types';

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

function validateVariableGroupOptions(options: unknown): { periodMs?: number } {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of variables must be a plain object',
      'refused',
    );
  }
  const unknown = Object.keys(options).filter((k) => !VARIABLE_GROUP_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of variables have ${unknown.join(', ')}, which variables does not know: the fields are ${[...VARIABLE_GROUP_OPTION_FIELDS].join(', ')}`,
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
  return periodMs !== undefined ? { periodMs } : {};
}

interface ParsedEntry {
  readonly key: string;
  readonly refKey: string;
}

interface UniqueTarget {
  readonly refKey: string;
  readonly ref: VariableRef;
}

/**
 * Creates a lazy ref-counted `Readable<VariableGroupSnapshot<M>>` backing `front.variables(refs, options?)`.
 * Zero upstream server watches or store subscriptions are opened while unsubscribed; when subscribed,
 * shares one `VariableWatch` across all listeners and tears it down when the last subscriber leaves.
 */
export function createVariableGroup<const M extends VariableRefMap>(
  front: Front,
  refs: M,
  options?: Pick<VariableSubscribeOptions, 'periodMs'>,
  rawStatus?: Readable<FrontStatus>,
): Readable<VariableGroupSnapshot<M>> {
  const low = tryGetLowClient(front);
  if (
    typeof front !== 'object' ||
    front === null ||
    !low ||
    typeof low.variables !== 'object' ||
    low.variables === null
  ) {
    throw new ActionError('invalid-argument', 'variables requires a Front instance', 'refused');
  }
  if (!isPlainObject(refs)) {
    throw new ActionError(
      'invalid-argument',
      'refs must be a plain object mapping keys to variables',
      'refused',
    );
  }
  const { periodMs } = validateVariableGroupOptions(options);

  const entries: ParsedEntry[] = [];
  const uniqueByKey = new Map<string, UniqueTarget>();
  const uniqueRefs: VariableRef[] = [];
  for (const [key, rawRef] of Object.entries(refs)) {
    const ref = parseRefEntry(key, rawRef);
    const refKey = `${ref.peer}\u0000${ref.name}`;
    entries.push({ key, refKey });
    if (!uniqueByKey.has(refKey)) {
      uniqueRefs.push(ref);
      uniqueByKey.set(refKey, { refKey, ref });
    }
  }
  const targets = [...uniqueByKey.values()];

  const binder = clientVariableBinder(low);
  const batch = clientBatchCoordinator(low);
  const onError = clientErrorSink(low) ?? rethrowLater;
  const isStaleFn = (low.variables as { isStale?(ref: VariableRef): boolean }).isStale;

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

  let activeCount = 0;
  let groupWatch: VariableWatch | null = null;
  let stops: (() => void)[] = [];
  let dirty = false;
  let peeked: VariableGroupSnapshot<M> | null = null;
  const state = new Writable<VariableGroupSnapshot<M> | null>(null, sameData, onError);

  const compute = (): VariableGroupSnapshot<M> => {
    const varsState = low.variables.state.get();
    lookUp(varsState.peers);
    const session = low.session?.session?.get() ?? null;
    const status = (rawStatus ?? front.status).get();
    const connected = low.session?.ready ? low.session.ready.get() : status.link === 'online';
    const beforeStart = isHolding(session);
    const launcherAns = launcherAnswer(session?.launcherState ?? null, 'write');
    const readFailing = varsState.status === 'ready' && varsState.reason !== null;
    const activeRun =
      session !== null
        ? isRunActive(session) && session.result === null && varsState.run_id === session.id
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
    for (const { refKey, ref } of targets) {
      const reading = groupWatch?.value(ref);
      if (reading) readings.push(reading);
      let view: VariableView;
      if (binder) {
        const bound = binder.snapshotFor(ref, reading);
        view = viewOf(bound, binder.hasActiveWrite(ref), binder.problem(ref), fallbackLauncher, {
          run: status.run,
          peers: varsState.peers,
          writePhase: binder.phase(ref),
          pendingValue: binder.pendingLatestValue(ref),
          peerConnected: binder.peerConnectedStatus(ref.peer),
        });
      } else {
        const info = table.get(ref.peer)?.get(ref.name);
        const peerInRun = table.has(ref.peer);
        const peerConnected = connectedPeers.has(ref.peer);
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
        const launcherRefuses = session !== null ? launcherAns.reason !== null : false;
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
          writeStatus: IDLE_WRITE_STATUS,
          pending: null,
        };
        view = viewOf(bound, false, null, fallbackLauncher, {
          run: status.run,
          peers: varsState.peers,
          peerConnected: peerInRun ? peerConnected : null,
        });
      }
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
      pauseStopPoint?.paused === true &&
      !pauseStopPoint.holding &&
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
      run: status.run,
      run_id: status.run_id,
      sim_ms: simMs,
      paused,
      values: values as VariableGroupSnapshot<M>['values'],
      views: views as VariableGroupSnapshot<M>['views'],
    };
  };

  const publish = (): void => {
    const next = compute();
    peeked = null;
    state.set(next);
  };

  const flush = (): void => {
    if (activeCount === 0 || !dirty) return;
    dirty = false;
    publish();
  };

  const refresh = (): void => {
    if (activeCount === 0) return;
    if (batch?.isDeferring()) {
      dirty = true;
      batch.markFlush();
      return;
    }
    dirty = false;
    publish();
  };

  const teardownUpstream = (): void => {
    dirty = false;
    peeked = null;
    const oldStops = stops;
    stops = [];
    for (const unsub of oldStops) unsub();
    const w = groupWatch;
    groupWatch = null;
    w?.close();
    state.set(null);
  };

  const activateUpstream = (): void => {
    try {
      groupWatch = low.variables.watch(
        uniqueRefs,
        periodMs !== undefined ? { periodMs } : undefined,
      );
      stops = [
        ...(batch ? [batch.trackSubscriber()] : []),
        groupWatch.values.subscribe(refresh),
        low.variables.state.subscribe(refresh),
        (rawStatus ?? front.status).subscribe(refresh),
      ];
      if (front.clock?.subscribe) {
        stops.push(front.clock.subscribe(refresh));
      }
      if (low.session?.session) {
        stops.push(low.session.session.subscribe(refresh));
      }
      if (low.session?.ready) {
        stops.push(low.session.ready.subscribe(refresh));
      }
      if (batch) {
        stops.push(batch.onFlush(flush));
      }
      if (binder) {
        stops.push(binder.onCompoundChange(refresh));
        for (const { ref } of targets) {
          stops.push(binder.onChange(ref, refresh));
        }
      }
      publish();
    } catch (error) {
      teardownUpstream();
      throw error;
    }
  };

  const get = (): VariableGroupSnapshot<M> => {
    const next = compute();
    if (activeCount > 0) {
      const current = state.get();
      if (current !== null && sameData(current, next)) {
        return current;
      }
    }
    if (!peeked || !sameData(peeked, next)) peeked = next;
    return peeked;
  };

  const subscribe = (
    listener: (snapshot: VariableGroupSnapshot<M>) => void,
    subOptions?: SubscribeOptions,
  ): (() => void) => {
    if (typeof listener !== 'function') {
      throw new ActionError('invalid-argument', 'listener must be a function', 'refused');
    }
    return subscribeReadable(
      {
        get,
        subscribeRaw: (fn) => {
          if (activeCount === 0) {
            activeCount = 1;
            try {
              activateUpstream();
            } catch (error) {
              activeCount = 0;
              throw error;
            }
          } else {
            activeCount += 1;
          }
          let done = false;
          const off = state.subscribe((snap) => {
            if (done || !snap) return;
            fn(snap);
          });
          return () => {
            if (done) return;
            done = true;
            off();
            activeCount -= 1;
            if (activeCount === 0) {
              teardownUpstream();
            }
          };
        },
      },
      listener,
      subOptions,
    );
  };

  const group: Readable<VariableGroupSnapshot<M>> = { get, subscribe };
  if (batch) registerObservableBatch(group, batch);
  return group;
}
