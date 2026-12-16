// The front door of the client: `connect()` returns it. It is built from `client.low` (the client that
// `createClient` makes; the same object is `front.low`), the launcher's `state` and the GUI server's `allowed`. It adds
// to the low client and changes nothing in it. The rules of what it shows are in front-compose.ts, the operations in
// front-actions.ts, the variable in front-variable.ts, Step-0 staging in front-staged.ts, sweeps in front-sweep.ts,
// wait helpers in front-wait.ts, and artifact/metadata fetches in front-artifacts.ts.
import { CLIENT_OPTION_FIELDS, ClientOptions, buildClient, validateClientOptions } from './client';
import { HttpError } from './http';
import { ANSWER_TIMEOUT_MS } from './time';
import { takeToken } from './token';
import {
  type AbortSignalLike,
  ActionError,
  type CreateFrontOptions,
  Front,
  FrontClock,
  FrontControls,
  FrontResult,
  FrontScenario,
  FrontStatus,
  FrontVariable,
  type FrontWriteAppliedOptions,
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
import { type StagedParameterController, createStagedParameterController } from './front-staged';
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
import { createVariableGroup } from './watch-variables';
import { sameOptionalRunTarget, type RunTarget } from './session';
import { type CloseWaitHook, waitUntil } from './front-wait';
import { Readable, derived } from './values';
import { isAbortSignalLike } from './variables';

export type { UntilOptions } from './front-types';
export { until, watch } from './front-wait';

/** Options of `connect()`: the same camelCase options as `createFront()` and `createClient()`, plus `waitForSync`. */
export interface ConnectOptions extends ClientOptions {
  /** When true, `connect()` waits for `front.synced()` after `loadApp()` before resolving (default: false). */
  waitForSync?: boolean;
}

function makeFront(options: ClientOptions, onClose: () => void): Front {
  const {
    client: low,
    http,
    onError,
    runControl,
    sessionFeed,
    connectionEpoch,
    valuesSimMs,
  } = buildClient(options);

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
  let staged: StagedParameterController | null = null;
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
    busy: actions.busyForCurrent(),
    awaitingRunSession: actions.isAwaitingRunSession(),
    startedRunId: actions.currentStartedRunId(),
    startedTarget: actions.currentStartedTarget(),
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
  const answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  actions = new FrontActions({
    low,
    http,
    startRun: (request, canSend, onSend) => runControl.start(request, { canSend, onSend }),
    captureStop: (target) => runControl.captureStop(target),
    activeTarget: () => runControl.activeTarget(),
    hasUnobservedStart: () => runControl.hasUnobservedStart(),
    runSwitchSeq: () => sessionFeed.runSwitchSeq(),
    connectionEpoch,
    snapshot,
    controls: () => controls.get(),
    run,
    initialFile,
    answerTimeoutMs,
    onError,
    stamp,
    onCheck: (result, file) => staged?.recordCheckMetadata(result, file),
  });
  // Register clock before controlsValue, writeControl, and status (and subscribe to
  // actions.startedRunId) so subscribers to status or controls reading front.clock.get() during
  // a run switch always see the updated run's clock even when FrontActions clears startedRunId first.
  const clock: Readable<FrontClock> = derived(
    [...sources, valuesSimMs, actions.startedRunId],
    () => clockOf(snapshot()),
    sameData,
    onError,
  );
  const controlsValue = derived(
    [...sources, actions.busy, actions.startedRunId, actions.stopConfirmedFor],
    () => {
      const s = snapshot();
      return controlsOf(s, runOf(s));
    },
    sameData,
    onError,
  );

  const writeControl = derived(
    [...sources, actions.busy, actions.startedRunId, actions.stopConfirmedFor],
    () => {
      const s = snapshot();
      return writeOf(s, runOf(s));
    },
    sameData,
    onError,
  );

  const status: Readable<FrontStatus> = derived(
    [...sources, actions.busy, actions.startedRunId, actions.stopConfirmedFor, actions.failure],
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

  const timelineUrl: Readable<string | null> = derived(
    [low.session.session],
    () => low.session.session.get()?.timelineUrl ?? null,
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

  const stagedController = createStagedParameterController({
    low,
    actions,
    activeTarget: () => runControl.activeTarget(),
    status,
    clock,
    snapshot,
    initialFile,
    answerTimeoutMs,
    onError,
    makeCloseHook,
    refuseWriteForLink,
  });
  staged = stagedController;

  const artifactDeps: FrontArtifactDeps = {
    low,
    http,
    baseUrl: options.baseUrl,
    timelineUrl,
    initialFile,
  };

  const front: Front = {
    low,
    status,
    clock,
    controls,
    scenario,
    timelineUrl,
    timelines: low.session.timelines,
    runtime: low.session.runtime,
    stagedParameters: stagedController.stagedParameters,
    outside: outside.value,
    can: low.can,
    stageParameters: stagedController.stageParameters,
    clearStagedParameters: stagedController.clearStagedParameters,
    sweep: (cases, sweepOptions) =>
      runFrontSweep(
        {
          front,
          low,
          status,
          timelineUrl,
          actions,
          staged: stagedController,
          answerTimeoutMs,
          makeCloseHook,
        },
        cases,
        sweepOptions,
      ),
    prepare: (prepareOptions = {}) => {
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
    configs: () =>
      low.configs().catch((error: unknown) => {
        throw actionError(error);
      }),
    recording: () =>
      low.recording().catch((error: unknown) => {
        throw actionError(error);
      }),
    canMonitor: () =>
      low.canMonitor().catch((error: unknown) => {
        throw actionError(error);
      }),
    startCanMonitor: (request, startOptions) =>
      low.startCanMonitor(request, startOptions).catch((error: unknown) => {
        throw actionError(error);
      }),
    waitCanMonitorReady: (readyOptions) =>
      low.waitCanMonitorReady(readyOptions).catch((error: unknown) => {
        throw actionError(error);
      }),
    stopCanMonitor: () =>
      low.stopCanMonitor().catch((error: unknown) => {
        throw actionError(error);
      }),
    saveScenario: (request) =>
      low.saveScenario(request).catch((error: unknown) => {
        throw actionError(error);
      }),
    exportCan: (runId, request, reqOptions) => {
      if (reqOptions?.signal?.aborted) {
        return Promise.reject(
          new ActionError('aborted', 'the CAN export request was aborted', 'unknown'),
        );
      }
      return low.createCanExport(runId, request, reqOptions).catch((error: unknown) => {
        if (
          error instanceof HttpError &&
          error.status === 0 &&
          !error.timedOut &&
          reqOptions?.signal?.aborted
        ) {
          throw new ActionError('aborted', 'the CAN export request was aborted', 'unknown');
        }
        throw actionError(error);
      });
    },
    decodeCanBatch: (request, reqOptions) => {
      if (reqOptions?.signal?.aborted) {
        return Promise.reject(
          new ActionError('aborted', 'the CAN batch decode request was aborted', 'unknown'),
        );
      }
      return low.decodeCanBatch(request, reqOptions).catch((error: unknown) => {
        if (
          error instanceof HttpError &&
          error.status === 0 &&
          !error.timedOut &&
          reqOptions?.signal?.aborted
        ) {
          throw new ActionError('aborted', 'the CAN batch decode request was aborted', 'unknown');
        }
        throw actionError(error);
      });
    },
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
    run: {
      start: (intent, startOptions) =>
        stagedController.startWithStagedParameters(intent, startOptions).then(() => undefined),
      ready: (waitOptions) =>
        waitUntil(
          status,
          (s) => s.link === 'online' && (s.run === 'running' || s.run === 'paused'),
          waitOptions,
          'run.ready',
          makeCloseHook('the client was closed while waiting for the run to be ready', 'refused'),
          undefined,
          (s) => {
            const linkErr = linkFailureOf(s);
            if (linkErr) return linkErr;
            if (s.run === 'crashed') {
              return new ActionError(
                'launcher-crashed',
                s.result?.message ?? s.problem?.message ?? 'launcher crashed',
                'refused',
              );
            }
            if (s.run === 'ended') {
              return new ActionError(
                s.result?.ok ? 'ended' : 'run-failed',
                s.result?.message ?? 'the run has ended',
                'refused',
              );
            }
            if (s.run === 'none' && s.link === 'online') {
              return new ActionError('not-running', 'no run is starting or running', 'refused');
            }
            if (s.run === 'stopping') {
              return new ActionError('stopping', 'the run is stopping', 'refused');
            }
            return null;
          },
          offlineFailureOf,
        ),
      done: (waitOptions) =>
        waitUntil(
          status,
          (s) =>
            s.link === 'online' && (s.run === 'ended' || s.run === 'crashed') && s.result !== null,
          waitOptions,
          'run.done',
          makeCloseHook('the client was closed while waiting for the run to finish', 'unknown'),
          undefined,
          (s) => {
            const linkErr = linkFailureOf(s);
            if (linkErr) return linkErr;
            if (s.run === 'none' && s.link === 'online') {
              return new ActionError('not-running', 'no run is going', 'refused');
            }
            return null;
          },
          offlineFailureOf,
        ).then((s) => s.result as FrontResult),
      stop: (target) => actions.stop(target),
      forceStop: (target) => actions.forceStop(target),
    },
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
        const base = makeVariable(low, named, refuseWriteForLink, writeControl);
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
          retain();
          const send = (pinnedTarget: RunTarget | null) =>
            enqueueFrontSingleVariable(
              low,
              named,
              value,
              refuseForWrite,
              writeOptions,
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
            if (validated.signal?.aborted) {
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
            base.writeLatest(value, { ...validated, target });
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
            bindRangeControl(
              wrapped,
              () => low.session.currentTarget(),
              input,
              bindOptions,
              onError,
            ),
        };
        variable = wrapped;
        variableRefs.set(key, new WeakRef(variable));
        variableFinalizer?.register(variable, key);
      }
      return variable;
    },
    variables: (refs, varOptions) => createVariableGroup(front, refs, varOptions),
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
      const linkErr = refuseWriteForLink();
      if (linkErr) return Promise.reject(linkErr);
      const explicitTarget = copyWriteTarget(writeOptions);
      const entryTarget = explicitTarget ?? snapshotWriteTarget();
      const send = (pin: WaitSyncResult) => {
        const gate = checkPostSyncWriteGate(pin, writeOptions?.signal);
        if ('error' in gate) return Promise.reject(gate.error);
        return enqueueFrontVariables(low, grouped, refuseWriteForLink, writeOptions, gate.target);
      };
      if (linkOf(snapshot()) !== 'connecting') return send({ pinned: true, target: entryTarget });
      return waitWriteSync(entryTarget, writeOptions?.signal).then((sync) => send(sync));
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
          writeOptions,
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
      stopVariablePrune();
      for (const cancel of [...waitCancelers]) cancel();
      waitCancelers.clear();
      outside.stop();
      actions.dispose();
      low.close();
      activeVariables.clear();
      variableRefs.clear();
      stamps.clear();
      onClose();
    },
  };
  return front;
}

/** The connection that `connect()` without options shares (a promise, so that two callers at once get one connection). */
let shared: Promise<Front> | null = null;

function splitConnectOptions(options: unknown): {
  clientOptions: ClientOptions;
  waitForSync: boolean;
} {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError('invalid-argument', 'options must be an object with baseUrl', 'refused');
  }
  const record = options as Record<string, unknown>;
  const waitForSync = record['waitForSync'];
  if (waitForSync !== undefined && typeof waitForSync !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.waitForSync must be a boolean', 'refused');
  }
  const clientOptions: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key !== 'waitForSync') clientOptions[key] = record[key];
  }
  return {
    clientOptions: clientOptions as unknown as ClientOptions,
    waitForSync: waitForSync === true,
  };
}

async function open(rawOptions: unknown, onClose: () => void): Promise<Front> {
  const { clientOptions, waitForSync } = splitConnectOptions(rawOptions);
  const front = makeFront(clientOptions, onClose);
  front.low.connect();
  try {
    await front.low.loadApp();
    if (waitForSync) {
      await front.synced();
    }
  } catch (error) {
    front.close();
    throw actionError(error);
  }
  return front;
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

const CREATE_FRONT_OPTION_FIELDS = new Set([...CLIENT_OPTION_FIELDS, 'autoConnect', 'signal']);

function resolveCreateFrontOptions(rawInput?: string | CreateFrontOptions): {
  clientOptions: ClientOptions;
  autoConnect: boolean;
  signal: CreateFrontOptions['signal'];
} {
  let rawOptions: CreateFrontOptions | undefined;
  if (typeof rawInput === 'string') {
    rawOptions = { baseUrl: rawInput };
  } else {
    rawOptions = rawInput;
  }
  let autoConnect = true;
  let signal: CreateFrontOptions['signal'] = undefined;
  const clientCandidate: Record<string, unknown> = {};
  if (rawOptions !== undefined) {
    if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
      throw new ActionError(
        'invalid-argument',
        'options must be an object with baseUrl',
        'refused',
      );
    }
    const record = rawOptions as Record<string, unknown>;
    const unknown = Object.keys(record).filter((k) => !CREATE_FRONT_OPTION_FIELDS.has(k));
    if (unknown.length > 0) {
      throw new ActionError(
        'unknown-field',
        `options has ${unknown.join(', ')}, which createFront does not know: the fields are ${[...CREATE_FRONT_OPTION_FIELDS].join(', ')}`,
        'refused',
      );
    }
    if (record['autoConnect'] !== undefined) {
      if (typeof record['autoConnect'] !== 'boolean') {
        throw new ActionError(
          'invalid-argument',
          'options.autoConnect must be true or false',
          'refused',
        );
      }
      autoConnect = record['autoConnect'];
    }
    if (record['signal'] !== undefined) {
      if (!isAbortSignalLike(record['signal'])) {
        throw new ActionError(
          'invalid-argument',
          'options.signal must be an AbortSignal',
          'refused',
        );
      }
      signal = record['signal'];
    }
    for (const key of Object.keys(record)) {
      if (key !== 'autoConnect' && key !== 'signal') {
        clientCandidate[key] = record[key];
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

/**
 * Synchronously creates a `Front` handle for apps that need to render UI before the server answers or while offline.
 * By default (`autoConnect: true`), it starts the WebSocket connection and loads `/api/app` in the background (retrying
 * `/api/app` on reconnect if still unloaded). Pass `{ autoConnect: false }` to defer `front.low.connect()` and
 * `front.low.loadApp()`, and pass `{ signal }` to close the `Front` automatically when aborted.
 * For scripts that want to await `/api/app` (or initial sync), use `await connect()`.
 */
export function createFront(urlOrOptions?: string | CreateFrontOptions): Front {
  const { clientOptions, autoConnect, signal } = resolveCreateFrontOptions(urlOrOptions);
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
  if (autoConnect) {
    const ensureAppLoaded = () => {
      if (closed || appLoading || front.low.app.get() !== null) return;
      appLoading = true;
      void front.low.loadApp().then(
        () => {
          appLoading = false;
        },
        () => {
          appLoading = false;
        },
      );
    };
    stopConnSub = front.low.connection.state.subscribe((connState) => {
      if (connState === 'open') ensureAppLoaded();
    });
    front.low.connect();
    ensureAppLoaded();
  }
  return front;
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

/**
 * Connects to the GUI server and returns the front door. Without options (in the browser) it connects once and returns
 * the same connection to every caller: the parts of a page share it. With options or a server URL string it makes a
 * connection of its own (close it with `close()`). A failure to connect is not remembered: the next call connects again.
 */
export function connect(): Promise<Front>;
export function connect(
  serverUrl: string,
  options?: Omit<ConnectOptions, 'baseUrl'>,
): Promise<Front>;
export function connect(options: ConnectOptions): Promise<Front>;
export function connect(
  options: Omit<ConnectOptions, 'baseUrl'> & { baseUrl?: string },
): Promise<Front>;
export function connect(
  optionsOrUrl?: (Omit<ConnectOptions, 'baseUrl'> & { baseUrl?: string }) | string,
  extraOptions?: Omit<ConnectOptions, 'baseUrl'>,
): Promise<Front> {
  if (typeof optionsOrUrl === 'string') {
    if (extraOptions !== undefined) {
      if (
        typeof extraOptions !== 'object' ||
        extraOptions === null ||
        Array.isArray(extraOptions)
      ) {
        return Promise.reject(
          new ActionError('invalid-argument', 'options must be an object', 'refused'),
        );
      }
      if ('baseUrl' in extraOptions) {
        return Promise.reject(
          new ActionError(
            'invalid-argument',
            'options must not contain baseUrl when a server URL string is passed',
            'refused',
          ),
        );
      }
    }
    return open({ ...(extraOptions ?? {}), baseUrl: optionsOrUrl }, () => undefined);
  }
  if (optionsOrUrl !== undefined) {
    if (extraOptions !== undefined) {
      return Promise.reject(
        new ActionError('invalid-argument', 'connect(options) takes only one argument', 'refused'),
      );
    }
    if (
      typeof optionsOrUrl === 'object' &&
      optionsOrUrl !== null &&
      !Array.isArray(optionsOrUrl) &&
      (optionsOrUrl as Record<string, unknown>)['baseUrl'] === undefined
    ) {
      let defaults: ConnectOptions;
      try {
        const { clientOptions } = splitConnectOptions(optionsOrUrl);
        validateClientOptions({ ...clientOptions, baseUrl: 'http://vehicle-sil.invalid/' });
        defaults = pageOptions();
      } catch (error) {
        return Promise.reject(error);
      }
      const record = optionsOrUrl as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...defaults };
      for (const key of Object.keys(record)) {
        if ((key === 'baseUrl' || key === 'token') && record[key] === undefined) continue;
        merged[key] = record[key];
      }
      return open(merged, () => undefined);
    }
    return open(optionsOrUrl, () => undefined);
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
    promise = open(pageOptions(), () => {
      if (shared === promise) shared = null;
    });
  } catch (error) {
    return Promise.reject(error);
  }
  shared = promise;
  promise.catch(() => {
    if (shared === promise) shared = null;
  });
  return promise;
}
