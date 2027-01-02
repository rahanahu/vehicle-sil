// The front door of the client: `connect()` returns it. It owns a private `GuiClient` (accessible
// to advanced callers via `getLowClient(front)` from `@vehicle-sil/gui-client/low`), the launcher's `state` and the GUI server's `allowed`. It adds
// to the low client and changes nothing in it. The rules of what it shows are in front-compose.ts, the operations in
// front-actions.ts, the variable in front-variable.ts, Step-0 staging in front-staged.ts, sweeps in front-sweep.ts,
// wait helpers in front-wait.ts, and artifact/metadata fetches in front-artifacts.ts.
import {
  CLIENT_OPTION_FIELDS,
  PUBLIC_CLIENT_OPTION_FIELDS,
  type ClientOptions,
  type ClientParts,
  type GuiClient,
  buildClient,
  clientBatchCoordinator,
  clientPartsOf,
  clientVariableBinder,
  registerObservableBatch,
  copyOwnOptions,
  rejectHrefOption,
  validateClientOptions,
} from './client';
import type { SocketFactory } from './connection';
import type { HttpTransport } from './http';
import { PROTOCOL_VERSION, SAMPLE_PROVENANCE_FEATURE } from './protocol';
import { ANSWER_TIMEOUT_MS } from './time';
import { takeToken } from './token';
import { getLowClient, registerFrontLow } from './front-low';
import {
  type AbortSignalLike,
  ActionError,
  type ConnectOptions,
  type Control,
  type CreateFrontOptions,
  type Front,
  type FrontCan,
  type FrontClock,
  type FrontControls,
  type FrontScenario,
  type FrontStatus,
  type FrontVariable,
  type FrontQueuedOperation,
  type FrontWriteAppliedOptions,
  type FrontWriteOptions,
  type OperationName,
  type PublicConnectionOptions,
  type VariableWriteLatestOptions,
} from './front-types';
import {
  Candidate,
  Snapshot,
  clockOf,
  controlsOf,
  writeOf,
  linkProblem,
  newest,
  runOf,
  sameData,
  statusOf,
  linkOf,
} from './front-compose';
import { FrontActions, type WaitSyncResult, actionError, noFileError } from './front-actions';
import {
  type FrontArtifactDeps,
  fetchFrontConnections,
  fetchFrontDashboard,
  fetchFrontScenarios,
  fetchFrontTimeline,
} from './front-artifacts';
import { outsideRows } from './front-outside';
import { RunHandleRegistry } from './front-run-handle';
import { createLaunchDraft } from './launch-draft';
import { ownedManualInputs } from './manual-inputs';
import { createRunInputLifetime } from './run-input-lifetime';
import { createSpeedPreference } from './speed-preference';
import { runFrontSweep } from './front-sweep';
import {
  computeWriteDeadline,
  copyWriteTarget,
  enqueueFrontSingleVariable,
  enqueueFrontVariables,
  escalatePostPostWriteError,
  isStationaryPausedBeforeApply,
  makeVariable,
  normalizeFrontVariableWrites,
  refOf,
  runPausedError,
  validateFrontSubscribeOptions,
  validateFrontWriteOptions,
  validateWriteLatestOptions,
} from './front-variable';
import { bindRangeControl } from './front-range';
import { FRONT_ELEMENT_WRITE_SYMBOL, preserveWriteInitiator } from './variable-binding-types';
import type { WriteValue } from './variable-state';
import { createVariableGroup } from './watch-variables';
import { sameOptionalRunTarget, type RunTarget } from './session';
import { type CloseWaitHook, TIMER_MAX_MS, waitUntil } from './front-wait';
import { Readable, Writable, derived, subscribeReadable } from './values';
import {
  type VariablePeer,
  type WriteTargetRef,
  capturePeerTarget,
  copyWriteTargets,
  isAbortSignalLike,
  validateWriteTargetsMap,
} from './variables';

export type { ConnectOptions, UntilOptions } from './front-types';
export { until, watch } from './front-wait';
export { getLowClient } from './front-low';

/** Options of `createFrontWithTransport()` on `@vehicle-sil/gui-client/low`. */
export interface CreateFrontWithTransportOptions extends PublicConnectionOptions {
  /** Custom HTTP transport (default `fetchTransport`). */
  http?: HttpTransport | undefined;
  /** Custom WebSocket factory (default `webSocketFactory`). */
  socket?: SocketFactory | undefined;
  /** Automatically open the WebSocket and load `/api/app` (retrying `/api/app` on reconnect). Defaults to `true`. */
  readonly autoConnect?: boolean | undefined;
  /** Closes the created `Front` automatically when aborted. */
  readonly signal?: AbortSignalLike | undefined;
  /** Compile-time guard: `createFrontWithTransport()` is synchronous. */
  readonly waitForSync?: never;
}

/** Internal test-only connect options allowing custom transport injection. */
export interface InternalConnectWithTransportOptions extends ClientOptions {
  waitForSync?: boolean | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignalLike | undefined;
}

function makeFrontFromParts(parts: ClientParts, onClose: () => void, ownsClient = true): Front {
  const {
    client: low,
    http,
    onError,
    runControl,
    sessionFeed,
    lifecycleGate,
    connectionEpoch,
    valuesSimMs,
    baseUrl,
    answerTimeoutMs,
  } = parts;

  let counter = 0;
  const stamp = () => ++counter;
  const MAX_STAMPS = 16;
  const stamps = new Map<string, number>();
  const stampFor = (key: string) => {
    let value = stamps.get(key);
    if (value === undefined) {
      stamps.set(key, (value = stamp()));
      while (stamps.size > MAX_STAMPS) {
        const oldest = stamps.keys().next().value;
        if (oldest === undefined) break;
        stamps.delete(oldest);
      }
    }
    return value;
  };

  const initialFile = () => low.app.get()?.initial_file ?? null;
  // Late: the operations are made first, and the values below read them
  // eslint-disable-next-line prefer-const
  let actions: FrontActions;
  let runRegistry: RunHandleRegistry | null = null;
  const awaitingStartCell = new Writable<boolean>(false, Object.is, onError);
  const busyForSnapshot = (): ReadonlySet<OperationName> => {
    const busy = actions.busyForCurrent();
    if (!runRegistry?.awaitingNewRun.get() || busy.has('start')) return busy;
    const next = new Set(busy);
    next.add('start');
    return next;
  };
  const snapshot = (): Snapshot => ({
    connection: low.connection.state.get(),
    failures: low.connection.failures.get(),
    closedBefore: low.connection.lastClose.get() !== null,
    rejected: low.session.rejected.get(),
    incompatible: low.session.incompatible.get(),
    ready: low.session.ready.get(),
    instance: low.session.currentInstance(),
    session: low.session.session.get(),
    allowed: low.session.allowed.get(),
    limits: low.limits.get(),
    busy: busyForSnapshot(),
    stopConfirmed: actions.isStopConfirmed(),
    valuesSimMs: valuesSimMs.get(),
    valuesSession: low.variables.state.get().run_id,
  });

  const sources: Readable<unknown>[] = [
    low.connection.state,
    low.connection.failures,
    low.connection.lastClose,
    low.session.rejected,
    low.session.incompatible,
    low.session.ready,
    low.session.session,
    low.session.allowed,
    low.limits,
    low.app,
  ];

  const controls: Readable<FrontControls> = {
    get: () => controlsValue.get(),
    subscribe: (listener, subOptions) => controlsValue.subscribe(listener, subOptions),
  };
  const run = () => runOf(snapshot());
  actions = new FrontActions({
    low,
    http,
    startRun: (request, startOpts) => runControl.start(request, startOpts),
    stopConfirmedFor: runControl.stopConfirmedFor,
    captureStop: (target) => runControl.captureStop(target, false),
    hasUnobservedStart: () =>
      runControl.hasUnobservedStart() || (runRegistry?.awaitingNewRun.get() ?? false),
    runSwitchSeq: () => sessionFeed.runSwitchSeq(),
    connectionEpoch,
    snapshot,
    controls: () => controls.get(),
    run,
    initialFile,
    answerTimeoutMs,
    onError,
    stamp,
  });
  const clock: Readable<FrontClock> = derived(
    [...sources, valuesSimMs, awaitingStartCell],
    () => clockOf(snapshot()),
    sameData,
    onError,
  );
  const controlsValue = derived(
    [...sources, actions.busy, awaitingStartCell, runControl.stopConfirmedFor],
    () => {
      const s = snapshot();
      return controlsOf(s, runOf(s));
    },
    sameData,
    onError,
  );

  const variableGate = derived(
    [...sources, actions.busy, awaitingStartCell, runControl.stopConfirmedFor],
    () => {
      const s = snapshot();
      const r = runOf(s);
      return { control: writeOf(s, r), run: r };
    },
    sameData,
    onError,
  );
  const writeControl: Readable<Control> = {
    get: () => variableGate.get().control,
    subscribe: (listener, subOptions) =>
      variableGate.subscribe((next) => listener(next.control), subOptions),
  };

  const status: Readable<FrontStatus> = derived(
    [...sources, actions.busy, awaitingStartCell, runControl.stopConfirmedFor, actions.failure],
    () => {
      const s = snapshot();
      const base = statusOf(s, initialFile());
      let problem = linkProblem(s);
      if (!problem) {
        const id = s.session?.id;
        const candidates: Candidate[] = [];
        if (base.run === 'crashed' && base.result) {
          candidates.push({
            stamp: stampFor(`crashed:${id}`),
            problem: { code: 'launcher-crashed', message: base.result.message },
          });
        }
        if (base.run === 'ended' && base.result && !base.result.ok) {
          candidates.push({
            stamp: stampFor(`failed:${id}`),
            problem: { code: 'run-failed', message: base.result.message },
          });
        }
        const failure = actions.failure.get();
        if (failure && failure.run === base.run) {
          candidates.push({
            stamp: failure.stamp,
            problem: { code: failure.error.code, message: failure.error.message },
          });
        }
        problem = newest(candidates);
      }
      return { ...base, problem };
    },
    sameData,
    onError,
  );

  const scenario: Readable<FrontScenario | null> = derived(
    [low.session.session],
    () => {
      const view = low.session.session.get()?.scenario;
      return view
        ? {
            file: view.file,
            name: view.name,
            ...(view.case === undefined ? {} : { case: view.case }),
            ...(view.params === undefined ? {} : { params: view.params }),
            status: view.status,
            handed_over: view.handedOver,
            over_at_ms: view.overAtMs,
            steps: view.steps,
          }
        : null;
    },
    sameData,
    onError,
  );

  const timeline_url: Readable<string | null> = derived(
    [low.session.session],
    () => low.session.session.get()?.timelineUrl ?? null,
    Object.is,
    onError,
  );

  const peers: Readable<readonly VariablePeer[]> = derived(
    [low.variables.state],
    () => low.variables.state.get().peers,
    Object.is,
    onError,
  );

  const outside = outsideRows(low, onError);

  // L2 bounded variable cache: keep strong refs ONLY while subscribed or actively writing;
  // unsubscribed handles are weakly held so GC reclaims them and run switches prune dead/excess entries.
  const MAX_IDLE_VARIABLE_REFS = 64;
  const activeVariables = new Map<string, { variable: FrontVariable; refs: number }>();
  const variableRefs = new Map<string, WeakRef<FrontVariable>>();
  const variableFinalizer =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<string>((key) => {
          const wr = variableRefs.get(key);
          if (wr && wr.deref() === undefined) variableRefs.delete(key);
        })
      : null;
  const lookupVariable = (peer: string, name: string): FrontVariable | undefined => {
    const key = `${peer}\u0000${name}`;
    const active = activeVariables.get(key);
    if (active) return active.variable;
    const ref = variableRefs.get(key);
    if (!ref) return undefined;
    const deref = ref.deref();
    if (!deref) {
      variableRefs.delete(key);
      return undefined;
    }
    return deref;
  };
  let lastPruneSessionId: string | null = low.session.session.get()?.id ?? null;
  const stopVariablePrune = low.session.session.subscribe((s) => {
    const nextId = s?.id ?? null;
    if (nextId === lastPruneSessionId) return;
    lastPruneSessionId = nextId;
    for (const [key, ref] of variableRefs) {
      if (ref.deref() === undefined && !activeVariables.has(key)) {
        variableRefs.delete(key);
      }
    }
    if (variableRefs.size > activeVariables.size + MAX_IDLE_VARIABLE_REFS) {
      for (const key of variableRefs.keys()) {
        if (!activeVariables.has(key)) {
          variableRefs.delete(key);
          if (variableRefs.size <= activeVariables.size + MAX_IDLE_VARIABLE_REFS) break;
        }
      }
    }
  });
  const waitCancelers = new Set<() => void>();
  let closed = false;

  const closedRefusal = (what: string) =>
    new ActionError('closed', `the client was closed before ${what}`, 'refused');

  const batch = clientBatchCoordinator(low);
  const internalStops: (() => void)[] = [];

  const guardReadable = <T>(source: Readable<T>): Readable<T> => {
    const guarded: Readable<T> = {
      get: () => source.get(),
      subscribe: (listener, subOptions) =>
        closed ? () => undefined : source.subscribe(listener, subOptions),
    };
    if (batch) registerObservableBatch(guarded, batch);
    return guarded;
  };

  const makePublishedObservable = <T>(
    source: Readable<T>,
    eq: (a: T, b: T) => boolean,
  ): Readable<T> => {
    const published = new Writable<T>(source.get(), eq, onError);
    const sync = (): void => {
      if (closed) return;
      published.set(source.get());
    };
    const stopSource = source.subscribe(() => {
      if (closed) return;
      if (batch?.isDeferringStatus()) {
        batch.scheduleStatus(sync);
      } else {
        sync();
      }
    });
    internalStops.push(stopSource);
    const observable: Readable<T> = {
      get: () => source.get(),
      subscribe: (listener, subOptions) => {
        if (closed || subOptions?.signal?.aborted) return () => undefined;
        if (subOptions?.immediate === true) {
          const initial = source.get();
          let lastDelivered: T = initial;
          let hasDelivered = false;
          const wrapped = (next: T): void => {
            if (hasDelivered && eq(lastDelivered, next)) return;
            lastDelivered = next;
            hasDelivered = true;
            listener(next);
          };
          const off = published.subscribe(wrapped, { ...subOptions, immediate: false });
          try {
            if (!closed) {
              hasDelivered = true;
              listener(initial);
            }
          } catch (error) {
            off();
            throw error;
          }
          return off;
        }
        return published.subscribe(listener, subOptions);
      },
    };
    if (batch) registerObservableBatch(observable, batch);
    return observable;
  };

  const guardedStatus = makePublishedObservable(status, sameData);
  const guardedClock = guardReadable(clock);
  const guardedControls = guardReadable(controls);
  const guardedScenario = guardReadable(scenario);
  const guardedTimelineUrl = guardReadable(timeline_url);
  const guardedTimelines = guardReadable(low.session.timelines);
  const guardedRuntime = guardReadable(low.session.runtime);
  const guardedPeers = guardReadable(peers);
  const guardedOutside = guardReadable(outside.value);

  const makeCloseHook = (message: string, outcome: 'refused' | 'unknown'): CloseWaitHook => ({
    isClosed: () => closed,
    register: (cancel) => {
      waitCancelers.add(cancel);
      return () => waitCancelers.delete(cancel);
    },
    error: () => new ActionError('closed', message, outcome),
  });

  const linkFailureOf = (s: FrontStatus): ActionError | null =>
    s.link === 'rejected' || s.link === 'incompatible'
      ? new ActionError(s.link, s.problem?.message ?? s.link, 'refused')
      : null;

  const offlineFailureOf = (s: FrontStatus): ActionError | null =>
    s.link === 'offline'
      ? new ActionError('offline', s.problem?.message ?? 'offline', 'refused')
      : null;

  const refuseWriteForLink = (): ActionError | null => {
    if (closed) {
      return new ActionError(
        'closed',
        'the client was closed before the write was sent',
        'refused',
      );
    }
    const s = snapshot();
    const link = linkOf(s);
    if (link === 'rejected' || link === 'incompatible') {
      return new ActionError(link, writeControl.get().reason?.message ?? link, 'refused');
    }
    if (link === 'offline') {
      const why = linkProblem(s);
      return new ActionError('offline', why?.message ?? 'offline', 'refused');
    }
    return null;
  };

  const snapshotWriteTarget = (): RunTarget | null => {
    const current = low.session.currentTarget();
    return current ? { instance: current.instance, run_id: current.run_id } : null;
  };

  /**
   * Captures/validates per-peer target bindings once at invocation time so a reconnect (`connecting`
   * -> `online`) never silently rebinds an already-observed peer to a newer generation/connection.
   */
  const pinWritePeerTargets = <O extends FrontWriteOptions>(
    writePeers: readonly string[],
    entryTarget: RunTarget | null,
    writeOptions?: O,
  ): { readonly resolve: () => O | undefined } | { readonly error: ActionError } => {
    if (writeOptions?.targets !== undefined) {
      const validated = validateWriteTargetsMap(writeOptions.targets, writePeers);
      if ('error' in validated) {
        return {
          error: new ActionError(
            validated.error.code ?? 'invalid-argument',
            validated.error.message,
            'refused',
          ),
        };
      }
      return {
        resolve: () =>
          preserveWriteInitiator(writeOptions, {
            ...writeOptions,
            targets: copyWriteTargets(validated.targets),
          }),
      };
    }
    if (entryTarget === null || linkOf(snapshot()) !== 'connecting') {
      return { resolve: () => writeOptions };
    }
    const observed = low.variables.state.get().peers;
    const preObserved = new Map<string, WriteTargetRef>();
    for (const peerName of writePeers) {
      const cap = capturePeerTarget(observed, peerName);
      if (cap !== null) preObserved.set(peerName, cap);
    }
    if (preObserved.size === 0) return { resolve: () => writeOptions };
    return {
      resolve: () => {
        const syncedPeers = low.variables.state.get().peers;
        const merged: Record<string, WriteTargetRef> = {};
        for (const peerName of writePeers) {
          const targetRef = preObserved.get(peerName) ?? capturePeerTarget(syncedPeers, peerName);
          if (targetRef === null) return writeOptions;
          Object.defineProperty(merged, peerName, {
            value: targetRef,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return preserveWriteInitiator(writeOptions, {
          ...(writeOptions ?? ({} as O)),
          targets: merged,
        });
      },
    };
  };

  const waitWriteSync = (
    entryTarget: RunTarget | null,
    signal?: AbortSignalLike,
    timeoutMs?: number,
  ): Promise<WaitSyncResult> =>
    actions.waitForSync('write', false, undefined, signal, timeoutMs, entryTarget);

  const checkPostSyncWriteGate = (
    pin: WaitSyncResult,
    signal?: AbortSignalLike,
  ): { error: ActionError } | { target: RunTarget | null } => {
    if (closed) {
      return {
        error: new ActionError(
          'closed',
          'the client was closed before the write was sent',
          'refused',
        ),
      };
    }
    if (signal?.aborted) {
      return {
        error: new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
      };
    }
    const s = snapshot();
    const link = linkOf(s);
    if (link === 'rejected' || link === 'incompatible') {
      return {
        error: new ActionError(link, writeControl.get().reason?.message ?? link, 'refused'),
      };
    }
    const current = snapshotWriteTarget();
    if (pin.pinned && !sameOptionalRunTarget(pin.target, current)) {
      return {
        error: new ActionError(
          'session-changed',
          'the target run changed before the write was sent',
          'refused',
        ),
      };
    }
    const linkErr = refuseWriteForLink();
    if (linkErr) return { error: linkErr };
    if (link === 'connecting') {
      const why = linkProblem(s);
      return { error: new ActionError('offline', why?.message ?? 'offline', 'refused') };
    }
    return { target: pin.pinned ? pin.target : current };
  };

  const runRegistryInst = new RunHandleRegistry({
    low,
    http,
    sessionFeed,
    lifecycleGate,
    actions,
    status: guardedStatus,
    clock: guardedClock,
    timelineUrl: guardedTimelineUrl,
    snapshot,
    connectionEpoch,
    answerTimeoutMs,
    onError,
    isClosed: () => closed,
    makeCloseHook,
    refuseWriteForLink,
    getFront: () => front,
  });
  runRegistry = runRegistryInst;
  const stopAwaitingSync = runRegistryInst.awaitingNewRun.subscribe((v) =>
    awaitingStartCell.set(v),
  );

  const artifactDeps: FrontArtifactDeps = {
    low,
    http,
    baseUrl,
    timeline_url: guardedTimelineUrl,
    initialFile,
    isClosed: () => closed,
  };

  const frontCan: FrontCan = {
    get: () => low.can.state(),
    state: () => low.can.state(),
    subscribe: (listener, subOptions) =>
      closed
        ? () => undefined
        : subscribeReadable(
            { get: () => low.can.state(), subscribeRaw: (fn) => low.can.subscribe(fn) },
            listener,
            subOptions,
          ),
    watch: (watchOptions) => (closed ? () => undefined : low.can.watch(watchOptions)),
    clear: () => {
      if (!closed) low.can.clear();
    },
  };

  const front: Front = {
    status: guardedStatus,
    clock: guardedClock,
    controls: guardedControls,
    scenario: guardedScenario,
    timeline_url: guardedTimelineUrl,
    timelines: guardedTimelines,
    runtime: guardedRuntime,
    peers: guardedPeers,
    outside: guardedOutside,
    can: frontCan,
    canMonitor: {
      status: () =>
        closed
          ? Promise.reject(closedRefusal('checking the CAN monitor'))
          : low.canMonitor().catch((error: unknown) => {
              throw actionError(error);
            }),
      start: (request, startOptions) =>
        closed
          ? Promise.reject(closedRefusal('starting the CAN monitor'))
          : low.startCanMonitor(request, startOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
      ready: (readyOptions) =>
        closed
          ? Promise.reject(closedRefusal('waiting for the CAN monitor'))
          : low.waitCanMonitorReady(readyOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
      stop: () =>
        closed
          ? Promise.reject(closedRefusal('stopping the CAN monitor'))
          : low.stopCanMonitor().catch((error: unknown) => {
              throw actionError(error);
            }),
    },
    direct: {
      candidates: (reqOptions) =>
        closed
          ? Promise.reject(closedRefusal('listing direct diagnostic candidates'))
          : low.directCandidates(reqOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
      status: (reqOptions) =>
        closed
          ? Promise.reject(closedRefusal('checking direct diagnostic status'))
          : low.directStatus(reqOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
      prepare: (selection, reqOptions) =>
        closed
          ? Promise.reject(closedRefusal('preparing a direct diagnostic'))
          : low.prepareDirect(selection, reqOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
      start: (selection, reqOptions) =>
        closed
          ? Promise.reject(closedRefusal('starting a direct diagnostic'))
          : low.startDirect(selection, reqOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
      stopAll: (request, reqOptions) =>
        closed
          ? Promise.reject(closedRefusal('stopping direct diagnostics'))
          : low.stopAllDirect(request, reqOptions).catch((error: unknown) => {
              throw actionError(error);
            }),
    },
    createManualInputs: () => {
      if (closed) throw closedRefusal('creating manual inputs');
      return ownedManualInputs(front);
    },
    createLaunchDraft: (draftOptions) => {
      if (closed) throw closedRefusal('creating a launch draft');
      return createLaunchDraft(front, draftOptions);
    },
    createSpeedPreference: (speedOptions) => {
      if (closed) throw closedRefusal('creating a speed preference');
      return createSpeedPreference(front, speedOptions);
    },
    createRunInputLifetime: () => {
      if (closed) throw closedRefusal('creating a run input lifetime');
      return createRunInputLifetime(low);
    },
    sweep: (cases, sweepOptions) =>
      closed
        ? Promise.reject(closedRefusal('running the sweep'))
        : runFrontSweep(
            {
              front,
              low,
              status,
              answerTimeoutMs,
              makeCloseHook,
            },
            cases,
            sweepOptions,
          ),
    prepare: (prepareOptions = {}) => {
      if (closed) return Promise.reject(closedRefusal('preparing the runtime'));
      const file = prepareOptions.file ?? initialFile();
      if (file === null) {
        return Promise.reject(noFileError());
      }
      return low
        .prepare({
          file,
          ...(prepareOptions.variant !== undefined ? { variant: prepareOptions.variant } : {}),
          ...(prepareOptions.disable !== undefined ? { disable: prepareOptions.disable } : {}),
          ...(prepareOptions.enable !== undefined ? { enable: prepareOptions.enable } : {}),
          ...(prepareOptions.manual !== undefined ? { manual: prepareOptions.manual } : {}),
        })
        .then(
          () => low.session.runtime.get(),
          (error: unknown) => {
            throw actionError(error);
          },
        );
    },
    configs: (options) =>
      closed
        ? Promise.reject(closedRefusal('listing configurations'))
        : (options !== undefined ? low.configs(options) : low.configs()).catch((error: unknown) => {
            throw actionError(error);
          }),
    recording: () =>
      closed
        ? Promise.reject(closedRefusal('fetching the recording'))
        : low.recording().catch((error: unknown) => {
            throw actionError(error);
          }),
    saveScenario: (request) =>
      closed
        ? Promise.reject(closedRefusal('saving the scenario'))
        : low.saveScenario(request).catch((error: unknown) => {
            throw actionError(error);
          }),
    synced: (waitOptions) =>
      waitUntil(
        status,
        (s) => s.link === 'online',
        waitOptions,
        'synced',
        makeCloseHook('the client was closed while waiting for initial sync', 'refused'),
        answerTimeoutMs,
        linkFailureOf,
        offlineFailureOf,
      ),
    timeline: (timelineOptions) => fetchFrontTimeline(artifactDeps, timelineOptions),
    dashboard: (dashboardOptions) => fetchFrontDashboard(artifactDeps, dashboardOptions),
    connections: (request, listOptions) =>
      fetchFrontConnections(artifactDeps, request, listOptions),
    scenarios: (listOptions) => fetchFrontScenarios(artifactDeps, listOptions),
    check: (intent, checkOptions) => actions.check(intent, checkOptions),
    readConfig: (readOptions) => actions.readConfig(readOptions),
    describeAgain: (describeOptions) => actions.describeAgain(describeOptions),
    saveConfig: (saveOptions) => actions.saveConfig(saveOptions),
    run: runRegistryInst.asFrontRun(),
    time: {
      pause: (timeOptions) => actions.pause(timeOptions),
      resume: (timeOptions) => actions.resume(timeOptions),
      step: (ms, timeOptions) => actions.step(ms, timeOptions),
      setSpeed: (value, timeOptions) => actions.setSpeed(value, timeOptions),
      runUntil: (atMs, timeOptions) => actions.runUntil(atMs, timeOptions),
    },
    variable: (ref) => {
      const named = refOf(ref);
      const key = `${named.peer}\u0000${named.name}`;
      let variable = lookupVariable(named.peer, named.name);
      if (!variable) {
        const base = makeVariable(low, named, refuseWriteForLink, writeControl, { run });
        let strongEntry: { variable: FrontVariable; refs: number } | null = null;
        const retain = () => {
          if (!strongEntry) {
            strongEntry = { variable: wrapped, refs: 0 };
            activeVariables.set(key, strongEntry);
          }
          strongEntry.refs += 1;
        };
        const release = () => {
          if (!strongEntry) return;
          strongEntry.refs -= 1;
          if (strongEntry.refs <= 0) {
            if (activeVariables.get(key) === strongEntry) activeVariables.delete(key);
            strongEntry = null;
          }
        };
        const enqueueWithSync = (
          value: number | boolean | string,
          writeOptions?: FrontWriteAppliedOptions,
          deadline?: number,
          preSendPauseCheck = false,
        ) => {
          if (closed) {
            return Promise.reject(
              new ActionError(
                'closed',
                'the client was closed before the write was sent',
                'refused',
              ),
            );
          }
          const bad = validateFrontWriteOptions(writeOptions);
          if (bad) return Promise.reject(bad);
          if (writeOptions?.signal?.aborted) {
            return Promise.reject(
              new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
            );
          }
          const linkErr = refuseWriteForLink();
          if (linkErr) return Promise.reject(linkErr);
          const checkPauseIfNeeded = (): ActionError | null => {
            if (
              preSendPauseCheck &&
              writeOptions?.allowPausedWait !== true &&
              isStationaryPausedBeforeApply(
                low.session.session.get(),
                null,
                writeOptions?.atMs ?? null,
              )
            ) {
              return runPausedError(null, 'refused');
            }
            return null;
          };
          const refuseForWrite = (): ActionError | null =>
            refuseWriteForLink() ?? checkPauseIfNeeded();
          const explicitTarget = copyWriteTarget(writeOptions);
          const entryTarget = explicitTarget ?? snapshotWriteTarget();
          const pinnedPeers = pinWritePeerTargets([named.peer], entryTarget, writeOptions);
          if ('error' in pinnedPeers) return Promise.reject(pinnedPeers.error);
          retain();
          const send = (pinnedTarget: RunTarget | null) =>
            enqueueFrontSingleVariable(
              low,
              named,
              value,
              refuseForWrite,
              pinnedPeers.resolve(),
              pinnedTarget,
              deadline,
            );
          const promise =
            linkOf(snapshot()) !== 'connecting'
              ? (() => {
                  const gate = checkPostSyncWriteGate(
                    { pinned: true, target: entryTarget },
                    writeOptions?.signal,
                  );
                  if ('error' in gate) return Promise.reject(gate.error);
                  const pauseErr = checkPauseIfNeeded();
                  if (pauseErr) return Promise.reject(pauseErr);
                  return send(gate.target);
                })()
              : (() => {
                  const syncBudget = deadline !== undefined ? deadline - Date.now() : undefined;
                  if (syncBudget !== undefined && syncBudget <= 0) {
                    return Promise.reject(
                      new ActionError(
                        'timeout',
                        'the write timed out before it was sent',
                        'refused',
                      ),
                    );
                  }
                  return waitWriteSync(entryTarget, writeOptions?.signal, syncBudget).then(
                    (sync) => {
                      const gate = checkPostSyncWriteGate(sync, writeOptions?.signal);
                      if ('error' in gate) throw gate.error;
                      if (deadline !== undefined && Date.now() >= deadline) {
                        throw new ActionError(
                          'timeout',
                          'the write timed out before it was sent',
                          'refused',
                        );
                      }
                      const pauseErr = checkPauseIfNeeded();
                      if (pauseErr) throw pauseErr;
                      return send(gate.target);
                    },
                  );
                })();
          return promise.finally(release);
        };
        const wrapped: FrontVariable = {
          get: base.get,
          subscribe: (listener, subOptions) => {
            const validated = validateFrontSubscribeOptions(subOptions);
            if (closed || validated.signal?.aborted) {
              return () => undefined;
            }
            retain();
            let unsubbed = false;
            let baseUnsub: (() => void) | undefined;
            const sig = validated.signal;
            const onAbort = () => cleanup();
            const cleanup = (): void => {
              if (unsubbed) return;
              unsubbed = true;
              if (sig) {
                try {
                  sig.removeEventListener('abort', onAbort);
                } catch {
                  // Ignore removeEventListener errors during cleanup.
                }
              }
              try {
                baseUnsub?.();
              } finally {
                release();
              }
            };
            sig?.addEventListener('abort', onAbort, { once: true });
            try {
              baseUnsub = base.subscribe(listener, subOptions);
            } catch (error) {
              cleanup();
              throw error;
            }
            if (unsubbed) {
              baseUnsub();
            }
            return cleanup;
          },
          writeLatest: (value, latestOptions?: VariableWriteLatestOptions) => {
            const validated = validateWriteLatestOptions(latestOptions);
            if (closed || validated.signal?.aborted) return;
            if (refuseWriteForLink() !== null) return;
            const explicitTarget = copyWriteTarget(validated);
            const target = explicitTarget ?? snapshotWriteTarget();
            if (target === null) return;
            base.writeLatest(
              value,
              preserveWriteInitiator(latestOptions, { ...validated, target }),
            );
          },
          enqueue: (value, writeOptions) => enqueueWithSync(value, writeOptions),
          write: (value, writeOptions) => {
            const bad = validateFrontWriteOptions(writeOptions);
            if (bad) return Promise.reject(bad);
            const deadline = computeWriteDeadline(writeOptions);
            return enqueueWithSync(value, writeOptions, deadline, true).then((queued) => {
              const waitOpts = {
                ...(writeOptions?.allowPausedWait !== undefined
                  ? { allowPausedWait: writeOptions.allowPausedWait }
                  : {}),
                ...(writeOptions?.signal !== undefined ? { signal: writeOptions.signal } : {}),
              };
              const waitP = queued.appliedWithDeadline
                ? queued.appliedWithDeadline(deadline, waitOpts)
                : queued.applied(waitOpts);
              return waitP.catch((error: unknown) => {
                throw escalatePostPostWriteError(error, queued);
              });
            });
          },
          bindRange: (input, bindOptions) =>
            closed
              ? () => undefined
              : bindRangeControl(wrapped, low, named, input, bindOptions, onError),
        };
        if (batch) registerObservableBatch(wrapped, batch);
        variable = wrapped;
        variableRefs.set(key, new WeakRef(variable));
        variableFinalizer?.register(variable, key);
      }
      return variable;
    },
    variables: (refs, varOptions) =>
      guardReadable(createVariableGroup(front, refs, parts.binder, varOptions, status)),
    enqueueVariables: (writes, writeOptions) => {
      if (closed) {
        return Promise.reject(
          new ActionError('closed', 'the client was closed before the write was sent', 'refused'),
        );
      }
      const bad = validateFrontWriteOptions(writeOptions);
      if (bad) return Promise.reject(bad);
      if (writeOptions?.signal?.aborted) {
        return Promise.reject(
          new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
        );
      }
      let grouped: ReturnType<typeof normalizeFrontVariableWrites>;
      try {
        grouped = normalizeFrontVariableWrites(writes);
      } catch (error) {
        return Promise.reject(actionError(error));
      }
      return enqueueGroupedVariables(grouped, writeOptions);
    },
    writeVariables: (writes, writeOptions) => {
      if (closed) {
        return Promise.reject(
          new ActionError('closed', 'the client was closed before the write was sent', 'refused'),
        );
      }
      const bad = validateFrontWriteOptions(writeOptions);
      if (bad) return Promise.reject(bad);
      if (writeOptions?.signal?.aborted) {
        return Promise.reject(
          new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
        );
      }
      let grouped: ReturnType<typeof normalizeFrontVariableWrites>;
      try {
        grouped = normalizeFrontVariableWrites(writes);
      } catch (error) {
        return Promise.reject(actionError(error));
      }
      const linkErr = refuseWriteForLink();
      if (linkErr) return Promise.reject(linkErr);
      const deadline = computeWriteDeadline(writeOptions);
      const checkPauseIfNeeded = (): ActionError | null => {
        if (
          writeOptions?.allowPausedWait !== true &&
          isStationaryPausedBeforeApply(low.session.session.get(), null, writeOptions?.atMs ?? null)
        ) {
          return runPausedError(null, 'refused');
        }
        return null;
      };
      const refuseForWrite = (): ActionError | null => refuseWriteForLink() ?? checkPauseIfNeeded();
      const explicitTarget = copyWriteTarget(writeOptions);
      const entryTarget = explicitTarget ?? snapshotWriteTarget();
      const pinnedPeers = pinWritePeerTargets(Object.keys(grouped), entryTarget, writeOptions);
      if ('error' in pinnedPeers) return Promise.reject(pinnedPeers.error);
      const send = (pin: WaitSyncResult) => {
        const gate = checkPostSyncWriteGate(pin, writeOptions?.signal);
        if ('error' in gate) return Promise.reject(gate.error);
        if (Date.now() >= deadline) {
          return Promise.reject(
            new ActionError('timeout', 'the write timed out before it was sent', 'refused'),
          );
        }
        const pauseErr = checkPauseIfNeeded();
        if (pauseErr) return Promise.reject(pauseErr);
        return enqueueFrontVariables(
          low,
          grouped,
          refuseForWrite,
          pinnedPeers.resolve(),
          gate.target,
          deadline,
        );
      };
      const queuedPromise =
        linkOf(snapshot()) !== 'connecting'
          ? send({ pinned: true, target: entryTarget })
          : (() => {
              const syncBudget = deadline - Date.now();
              if (syncBudget <= 0) {
                return Promise.reject(
                  new ActionError('timeout', 'the write timed out before it was sent', 'refused'),
                );
              }
              return waitWriteSync(entryTarget, writeOptions?.signal, syncBudget).then((sync) =>
                send(sync),
              );
            })();
      return queuedPromise.then((queued) => {
        const waitOpts = {
          ...(writeOptions?.allowPausedWait !== undefined
            ? { allowPausedWait: writeOptions.allowPausedWait }
            : {}),
          ...(writeOptions?.signal !== undefined ? { signal: writeOptions.signal } : {}),
        };
        const waitP = queued.appliedWithDeadline
          ? queued.appliedWithDeadline(deadline, waitOpts)
          : queued.applied(waitOpts);
        return waitP.catch((error: unknown) => {
          throw escalatePostPostWriteError(error, queued);
        });
      });
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (ownsClient) {
        parts.seal();
      }
      for (const stop of internalStops.splice(0, internalStops.length)) stop();
      stopVariablePrune();
      stopAwaitingSync();
      for (const cancel of [...waitCancelers]) cancel();
      waitCancelers.clear();
      runRegistryInst.dispose();
      outside.stop();
      actions.dispose();
      if (ownsClient) {
        low.close();
      }
      activeVariables.clear();
      variableRefs.clear();
      stamps.clear();
      onClose();
    },
  };

  const enqueueGroupedVariables = (
    grouped: Record<string, Record<string, WriteValue>>,
    writeOptions?: FrontWriteOptions,
  ): Promise<FrontQueuedOperation> => {
    if (closed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before the write was sent', 'refused'),
      );
    }
    const bad = validateFrontWriteOptions(writeOptions);
    if (bad) return Promise.reject(bad);
    if (writeOptions?.signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
      );
    }
    const linkErr = refuseWriteForLink();
    if (linkErr) return Promise.reject(linkErr);
    const explicitTarget = copyWriteTarget(writeOptions);
    const entryTarget = explicitTarget ?? snapshotWriteTarget();
    const pinnedPeers = pinWritePeerTargets(Object.keys(grouped), entryTarget, writeOptions);
    if ('error' in pinnedPeers) return Promise.reject(pinnedPeers.error);
    const send = (pin: WaitSyncResult) => {
      const gate = checkPostSyncWriteGate(pin, writeOptions?.signal);
      if ('error' in gate) return Promise.reject(gate.error);
      return enqueueFrontVariables(
        low,
        grouped,
        refuseWriteForLink,
        pinnedPeers.resolve(),
        gate.target,
      );
    };
    if (linkOf(snapshot()) !== 'connecting') return send({ pinned: true, target: entryTarget });
    return waitWriteSync(entryTarget, writeOptions?.signal).then((sync) => send(sync));
  };

  const binder = clientVariableBinder(low);
  Object.defineProperty(front, FRONT_ELEMENT_WRITE_SYMBOL, {
    value: {
      enqueueGrouped: enqueueGroupedVariables,
      isCompoundStepActive: () => binder?.isCompoundStepActive() ?? false,
      onCompoundChange: (listener: () => void) =>
        binder ? binder.onCompoundChange(listener) : () => undefined,
    },
    enumerable: false,
    configurable: true,
    writable: false,
  });

  Object.defineProperty(front, Symbol.for('vehicle-sil.manual-factory'), {
    value: (targetFront: Front) => ownedManualInputs(targetFront),
  });
  registerFrontLow(front, low, () => closed);
  return front;
}

function makeFront(options: ClientOptions, onClose: () => void): Front {
  return makeFrontFromParts(buildClient(options), onClose, true);
}

/**
 * Internal helper for tests: builds an additional `Front` attached to an existing `GuiClient`
 * (sharing its underlying `RunLifecycleGate`, `SessionFeed`, and transports).
 * Does NOT close or seal the borrowed `GuiClient` when closed.
 */
export function createFrontFromClient(client: GuiClient): Front {
  const parts = clientPartsOf(client);
  if (!parts) {
    throw new ActionError(
      'invalid-argument',
      'createFrontFromClient requires a GuiClient returned by createClient()',
      'refused',
    );
  }
  return makeFrontFromParts(parts, () => undefined, false);
}

/** The connection that `connect()` without options shares (a promise, so that two callers at once get one connection). */
let shared: Promise<Front> | null = null;

function rejectTransportFields(record: Record<string, unknown>, fnName: string): void {
  const disallowed = (['http', 'socket'] as const).filter((k) => k in record);
  if (disallowed.length > 0) {
    throw new ActionError(
      'unknown-field',
      `options has ${disallowed.join(', ')}, which ${fnName} does not accept: use createFrontWithTransport() from '@vehicle-sil/gui-client/low' for custom transports`,
      'refused',
    );
  }
}

function splitConnectOptions(
  options: unknown,
  allowTransport: boolean,
): {
  clientOptions: ClientOptions;
  waitForSync: boolean;
  timeoutMs: number | undefined;
  signal: AbortSignalLike | undefined;
} {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError('invalid-argument', 'options must be an object with baseUrl', 'refused');
  }
  const record = options as Record<string, unknown>;
  if (!allowTransport) rejectTransportFields(record, 'connect');
  rejectHrefOption(record);
  const own = copyOwnOptions(record);
  if (!allowTransport) rejectTransportFields(own, 'connect');
  rejectHrefOption(own);
  const waitForSync = own['waitForSync'];
  if (waitForSync !== undefined && typeof waitForSync !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.waitForSync must be a boolean', 'refused');
  }
  const timeoutMs = own['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new ActionError(
      'invalid-argument',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'refused',
    );
  }
  const signal = own['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const clientOptions = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(own)) {
    if (key !== 'waitForSync' && key !== 'timeoutMs' && key !== 'signal') {
      clientOptions[key] = own[key];
    }
  }
  return {
    clientOptions: clientOptions as unknown as ClientOptions,
    waitForSync: waitForSync ?? true,
    timeoutMs: timeoutMs as number | undefined,
    signal: signal as AbortSignalLike | undefined,
  };
}

function awaitWithDeadlineAndSignal<T>(
  promise: Promise<T>,
  deadline: number,
  timeoutLabel: string,
  signal?: AbortSignalLike,
): Promise<T> {
  if (signal?.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new ActionError('aborted', 'connect was aborted', 'refused'));
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    promise.catch(() => undefined);
    return Promise.reject(new ActionError('timeout', timeoutLabel, 'unknown'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors.
        }
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ActionError('aborted', 'connect was aborted', 'unknown'));
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ActionError('timeout', timeoutLabel, 'unknown'));
      },
      Math.min(Math.max(0, remaining), TIMER_MAX_MS),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

async function openSplit(
  split: ReturnType<typeof splitConnectOptions>,
  onClose: () => void,
): Promise<Front> {
  const { clientOptions, waitForSync, timeoutMs, signal } = split;
  if (signal?.aborted) {
    throw new ActionError('aborted', 'connect was aborted before it started', 'refused');
  }
  const totalBudgetMs = timeoutMs ?? clientOptions.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  const deadline = Date.now() + totalBudgetMs;
  const front = makeFront(clientOptions, onClose);
  const low = getLowClient(front);
  low.connect();
  try {
    const appInfo = await awaitWithDeadlineAndSignal(
      low.loadApp(),
      deadline,
      `connect() did not finish loading /api/app within ${totalBudgetMs / 1000} s`,
      signal,
    );
    if (!appInfo.features.includes(SAMPLE_PROVENANCE_FEATURE)) {
      throw new ActionError(
        'incompatible',
        `the server does not advertise required feature '${SAMPLE_PROVENANCE_FEATURE}' ` +
          `(GUI protocol ${PROTOCOL_VERSION}): update the GUI server to match this client`,
        'refused',
      );
    }
    if (waitForSync) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ActionError(
          'timeout',
          `initial WebSocket sync did not complete within ${totalBudgetMs / 1000} s`,
          'unknown',
        );
      }
      // Tolerate transient initial WS disconnects (`link === 'offline'`) within the timeoutMs
      // budget so reconnect succeeds; still fail immediately on permanent rejected/incompatible.
      await waitUntil(
        front.status,
        (s) => s.link === 'online',
        { timeoutMs: remaining, ...(signal !== undefined ? { signal } : {}) },
        'connect.synced',
        undefined,
        remaining,
        (s) =>
          s.link === 'rejected' || s.link === 'incompatible'
            ? new ActionError(s.link, s.problem?.message ?? s.link, 'refused')
            : null,
      );
    }
  } catch (error) {
    front.close();
    throw actionError(error);
  }
  return front;
}

async function open(
  rawOptions: unknown,
  onClose: () => void,
  allowTransport = false,
): Promise<Front> {
  return openSplit(splitConnectOptions(rawOptions, allowTransport), onClose);
}

function safeTakeToken(page: Window): string | null {
  if (typeof page.location?.hash !== 'string') return null;
  if (typeof page.history?.replaceState !== 'function') {
    return takeToken({
      location: {
        hash: page.location.hash,
        pathname: typeof page.location.pathname === 'string' ? page.location.pathname : '/',
        search: typeof page.location.search === 'string' ? page.location.search : '',
      },
      history: { state: null, replaceState: () => undefined },
      sessionStorage: page.sessionStorage,
    });
  }
  return takeToken(page);
}

const CREATE_FRONT_PUBLIC_OPTION_FIELDS = new Set([
  ...PUBLIC_CLIENT_OPTION_FIELDS,
  'autoConnect',
  'signal',
]);
const CREATE_FRONT_TRANSPORT_OPTION_FIELDS = new Set([
  ...CLIENT_OPTION_FIELDS,
  'autoConnect',
  'signal',
]);

function resolveCreateFrontOptions(
  rawInput: string | CreateFrontOptions | CreateFrontWithTransportOptions | undefined,
  allowTransport: boolean,
): {
  clientOptions: ClientOptions;
  autoConnect: boolean;
  signal: CreateFrontOptions['signal'];
} {
  let rawOptions: CreateFrontOptions | CreateFrontWithTransportOptions | undefined;
  if (typeof rawInput === 'string') {
    rawOptions = { baseUrl: rawInput };
  } else {
    rawOptions = rawInput;
  }
  let autoConnect = true;
  let signal: CreateFrontOptions['signal'] = undefined;
  const clientCandidate = Object.create(null) as Record<string, unknown>;
  const allowedFields = allowTransport
    ? CREATE_FRONT_TRANSPORT_OPTION_FIELDS
    : CREATE_FRONT_PUBLIC_OPTION_FIELDS;
  const fnName = allowTransport ? 'createFrontWithTransport' : 'createFront';
  if (rawOptions !== undefined) {
    if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
      throw new ActionError(
        'invalid-argument',
        'options must be an object with baseUrl',
        'refused',
      );
    }
    const record = rawOptions as Record<string, unknown>;
    if (!allowTransport) rejectTransportFields(record, 'createFront');
    rejectHrefOption(record);
    const keys = Object.keys(record);
    const unknown = keys.filter((k) => !allowedFields.has(k));
    if (unknown.length > 0) {
      throw new ActionError(
        'unknown-field',
        `options has ${unknown.join(', ')}, which ${fnName} does not know: the fields are ${[...allowedFields].join(', ')}`,
        'refused',
      );
    }
    const own = copyOwnOptions(record, keys);
    if (own['autoConnect'] !== undefined) {
      if (typeof own['autoConnect'] !== 'boolean') {
        throw new ActionError(
          'invalid-argument',
          'options.autoConnect must be true or false',
          'refused',
        );
      }
      autoConnect = own['autoConnect'];
    }
    if (own['signal'] !== undefined) {
      if (!isAbortSignalLike(own['signal'])) {
        throw new ActionError(
          'invalid-argument',
          'options.signal must be an AbortSignal',
          'refused',
        );
      }
      signal = own['signal'];
    }
    for (const key of keys) {
      if (key !== 'autoConnect' && key !== 'signal') {
        clientCandidate[key] = own[key];
      }
    }
  }
  const candidate = clientCandidate as Partial<ClientOptions>;
  const page = (globalThis as { window?: Window }).window;
  const pageHref = typeof page?.location?.href === 'string' ? page.location.href : undefined;
  let clientOptions: ClientOptions;
  if (candidate.baseUrl === undefined) {
    if (!page || !pageHref) {
      throw new ActionError(
        'no-token',
        'createFront() without baseUrl works in a page that the GUI server served. In Node, pass { baseUrl } (and token unless the server runs with --no-auth)',
        'refused',
      );
    }
    let baseUrl: string;
    try {
      baseUrl = new URL('/', pageHref).href;
    } catch {
      throw new ActionError(
        'no-token',
        'createFront() without baseUrl works in a page that the GUI server served. In Node, pass { baseUrl } (and token unless the server runs with --no-auth)',
        'refused',
      );
    }
    const token = candidate.token !== undefined ? candidate.token : safeTakeToken(page);
    clientOptions = { ...candidate, baseUrl, token };
  } else if (
    candidate.token === undefined &&
    page &&
    pageHref &&
    typeof candidate.baseUrl === 'string' &&
    candidate.baseUrl.length > 0 &&
    !candidate.baseUrl.includes('#')
  ) {
    let sameOrigin: boolean;
    try {
      sameOrigin = new URL(candidate.baseUrl).origin === new URL(pageHref).origin;
    } catch {
      sameOrigin = false;
    }
    clientOptions = sameOrigin
      ? { ...(candidate as ClientOptions), token: safeTakeToken(page) }
      : (candidate as ClientOptions);
  } else {
    clientOptions = candidate as ClientOptions;
  }
  return { clientOptions, autoConnect, signal };
}

function createFrontInternal(
  urlOrOptions: string | CreateFrontOptions | CreateFrontWithTransportOptions | undefined,
  allowTransport: boolean,
  ...rest: unknown[]
): Front {
  if (rest.some((arg) => arg !== undefined)) {
    const fnName = allowTransport ? 'createFrontWithTransport' : 'createFront';
    throw new ActionError('invalid-argument', `${fnName}() takes at most one argument`, 'refused');
  }
  const { clientOptions, autoConnect, signal } = resolveCreateFrontOptions(
    urlOrOptions,
    allowTransport,
  );
  let closed = false;
  let stopConnSub: (() => void) | undefined;
  let appLoading = false;
  let frontRef: Front | null = null;
  const onAbort = () => {
    frontRef?.close();
  };
  const front = makeFront(clientOptions, () => {
    if (closed) return;
    closed = true;
    stopConnSub?.();
    stopConnSub = undefined;
    if (signal) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
    }
  });
  frontRef = front;
  if (signal?.aborted) {
    front.close();
    return front;
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  if (closed) return front;
  if (signal?.aborted) {
    front.close();
    return front;
  }
  if (autoConnect) {
    const low = getLowClient(front);
    const ensureAppLoaded = () => {
      if (closed || appLoading || low.app.get() !== null) return;
      appLoading = true;
      void low.loadApp().then(
        (appInfo) => {
          appLoading = false;
          if (!closed && !appInfo.features.includes(SAMPLE_PROVENANCE_FEATURE)) {
            clientPartsOf(low)?.sessionFeed.markIncompatible(
              `the server does not advertise required feature '${SAMPLE_PROVENANCE_FEATURE}' ` +
                `(GUI protocol ${PROTOCOL_VERSION}): update the GUI server to match this client`,
            );
          }
        },
        () => {
          appLoading = false;
        },
      );
    };
    stopConnSub = low.connection.state.subscribe((connState) => {
      if (connState === 'open') ensureAppLoaded();
    });
    low.connect();
    ensureAppLoaded();
  }
  return front;
}

/** @internal Implementation entry for `front-public.ts`, forwarding all runtime arguments intact for validation. */
export function createFrontPublic(urlOrOptions?: unknown, ...rest: unknown[]): Front {
  return createFrontInternal(
    urlOrOptions as string | CreateFrontOptions | undefined,
    false,
    ...rest,
  );
}

/**
 * Synchronously creates a `Front` handle for apps that need to render UI before the server answers or while offline.
 * By default (`autoConnect: true`), it starts the WebSocket connection and loads `/api/app` in the background (retrying
 * `/api/app` on reconnect if still unloaded). Pass `{ autoConnect: false }` to defer connection, and pass `{ signal }`
 * to close the `Front` automatically when aborted. Rejects `http`/`socket` transport injection (use
 * `createFrontWithTransport()` from `@vehicle-sil/gui-client/low`).
 * For scripts that want to await `/api/app` (or initial sync), use `await connect()`.
 */
export function createFront(urlOrOptions?: string | CreateFrontOptions): Front;
export function createFront(urlOrOptions?: string | CreateFrontOptions, ...rest: unknown[]): Front {
  return createFrontInternal(urlOrOptions, false, ...rest);
}

/**
 * Synchronously creates a `Front` handle with optional custom `http` / `socket` transports (`@vehicle-sil/gui-client/low`).
 * Preserves the same `autoConnect` (`true` default; `false` starts no transport) and owner `signal` close semantics as `createFront()`.
 */
export function createFrontWithTransport(
  urlOrOptions?: string | CreateFrontWithTransportOptions,
): Front;
export function createFrontWithTransport(
  urlOrOptions?: string | CreateFrontWithTransportOptions,
  ...rest: unknown[]
): Front {
  return createFrontInternal(urlOrOptions, true, ...rest);
}

/** Internal test-only helper allowing fake transport injection into `open()`. Never exported publicly. */
export function connectWithTransport(
  optionsOrUrl:
    (Omit<InternalConnectWithTransportOptions, 'baseUrl'> & { baseUrl?: string }) | string,
  extraOptions?: Omit<InternalConnectWithTransportOptions, 'baseUrl'> & {
    readonly baseUrl?: never;
  },
): Promise<Front> {
  return connectInternal(optionsOrUrl, extraOptions, true);
}

/** Where this page was opened from, in the browser (the server's root and, if present, the token of the URL it printed). */
function pageOptions(): ConnectOptions {
  const page = (globalThis as { window?: Window }).window;
  const pageHref = typeof page?.location?.href === 'string' ? page.location.href : undefined;
  if (!page || !pageHref) {
    throw new ActionError(
      'no-token',
      'connect() without options works in a page that the GUI server served. In Node, pass { baseUrl } (and token unless the server runs with --no-auth)',
      'refused',
    );
  }
  return { baseUrl: new URL('/', pageHref).href, token: safeTakeToken(page) };
}

function connectInternal(
  optionsOrUrl: unknown,
  extraOptions: unknown,
  allowTransport: boolean,
  ...rest: unknown[]
): Promise<Front> {
  if (rest.some((arg) => arg !== undefined)) {
    return Promise.reject(
      new ActionError('invalid-argument', 'connect() takes at most two arguments', 'refused'),
    );
  }
  if (typeof optionsOrUrl === 'string') {
    try {
      const merged = Object.create(null) as Record<string, unknown>;
      if (extraOptions !== undefined) {
        if (
          typeof extraOptions !== 'object' ||
          extraOptions === null ||
          Array.isArray(extraOptions)
        ) {
          throw new ActionError('invalid-argument', 'options must be an object', 'refused');
        }
        const extraRecord = extraOptions as Record<string, unknown>;
        if ('baseUrl' in extraRecord) {
          throw new ActionError(
            'invalid-argument',
            'options must not contain baseUrl when a server URL string is passed',
            'refused',
          );
        }
        if (!allowTransport) {
          rejectTransportFields(extraRecord, 'connect');
        }
        rejectHrefOption(extraRecord);
        const ownExtra = copyOwnOptions(extraRecord);
        if ('baseUrl' in ownExtra) {
          throw new ActionError(
            'invalid-argument',
            'options must not contain baseUrl when a server URL string is passed',
            'refused',
          );
        }
        if (!allowTransport) {
          rejectTransportFields(ownExtra, 'connect');
        }
        rejectHrefOption(ownExtra);
        Object.assign(merged, ownExtra);
      }
      merged['baseUrl'] = optionsOrUrl;
      return openSplit(splitConnectOptions(merged, allowTransport), () => undefined);
    } catch (error) {
      return Promise.reject(error);
    }
  }
  if (optionsOrUrl !== undefined) {
    if (extraOptions !== undefined) {
      return Promise.reject(
        new ActionError('invalid-argument', 'connect(options) takes only one argument', 'refused'),
      );
    }
    try {
      const split = splitConnectOptions(optionsOrUrl, allowTransport);
      const clientRecord = split.clientOptions as unknown as Record<string, unknown>;
      if (clientRecord['baseUrl'] === undefined) {
        const probe = Object.assign(Object.create(null) as Record<string, unknown>, clientRecord, {
          baseUrl: 'http://vehicle-sil.invalid/',
        });
        validateClientOptions(probe);
        const defaults = pageOptions();
        clientRecord['baseUrl'] = defaults.baseUrl;
        if (clientRecord['token'] === undefined) {
          clientRecord['token'] = defaults.token;
        }
      }
      return openSplit(split, () => undefined);
    } catch (error) {
      return Promise.reject(error);
    }
  }
  if (extraOptions !== undefined) {
    return Promise.reject(
      new ActionError(
        'invalid-argument',
        'connect() with options requires a server URL string or an options object with baseUrl',
        'refused',
      ),
    );
  }
  if (shared) return shared;
  let promise: Promise<Front>;
  try {
    promise = open(
      pageOptions(),
      () => {
        if (shared === promise) shared = null;
      },
      false,
    );
  } catch (error) {
    return Promise.reject(error);
  }
  shared = promise;
  promise.catch(() => {
    if (shared === promise) shared = null;
  });
  return promise;
}

/** @internal Implementation entry for `front-public.ts`, forwarding all runtime arguments intact for validation. */
export function connectPublic(
  optionsOrUrl: unknown,
  extraOptions: unknown,
  ...rest: unknown[]
): Promise<Front> {
  return connectInternal(optionsOrUrl, extraOptions, false, ...rest);
}

/**
 * Connects to the GUI server and returns the front door. Without options (in the browser) it connects once and returns
 * the same connection to each caller and standalone displays and writes. Use session.front for a session.
 * With options or a server URL string it makes a
 * connection of its own (close it with `close()`). A failure to connect is not remembered: the next call connects again.
 */
export function connect(): Promise<Front>;
export function connect(
  serverUrl: string,
  options?: Omit<ConnectOptions, 'baseUrl'> & { readonly baseUrl?: never },
): Promise<Front>;
export function connect(options: ConnectOptions): Promise<Front>;
export function connect(
  options: Omit<ConnectOptions, 'baseUrl'> & { baseUrl?: string | undefined },
): Promise<Front>;
export function connect(
  optionsOrUrl?: (Omit<ConnectOptions, 'baseUrl'> & { baseUrl?: string | undefined }) | string,
  extraOptions?: Omit<ConnectOptions, 'baseUrl'> & { readonly baseUrl?: never },
  ...rest: unknown[]
): Promise<Front> {
  return connectInternal(optionsOrUrl, extraOptions, false, ...rest);
}
