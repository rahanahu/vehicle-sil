// The front door of the client: `connect()` returns it. It is built from `client.low` (the client that
// `createClient` makes; the same object is `front.low`), the launcher's `state` and the GUI server's `allowed`. It adds
// to the low client and changes nothing in it. The rules of what it shows are in front-compose.ts, the operations in
// front-actions.ts and the variable in front-variable.ts.
import { CLIENT_OPTION_FIELDS, ClientOptions, buildClient, validateClientOptions } from './client';
import { HttpError } from './http';
import { ANSWER_TIMEOUT_MS } from './time';
import { takeToken } from './token';
import {
  ActionError,
  Front,
  FrontClock,
  FrontControls,
  FrontResult,
  FrontScenario,
  FrontStatus,
  Reason,
  UntilOptions,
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
import { FrontActions, actionError, noFileError } from './front-actions';
import { entriesOf, outsideRows } from './front-outside';
import {
  enqueueFrontVariables,
  externalWriteTrackerOf,
  makeVariable,
  normalizeFrontVariableWrites,
  refOf,
  registerExternalWriteTracker,
  registerVariableEditorBridge,
  validateFrontWriteOptions,
  variableEditorBridge,
} from './front-variable';
import { isAbortSignalLike } from './variables';
import { Readable, derived } from './values';

export type { UntilOptions } from './front-types';

/** Options of `connect()`: the same camelCase options as `createFront()` and `createClient()`, plus `waitForSync`. */
export interface ConnectOptions extends ClientOptions {
  /** When true, `connect()` waits for `front.synced()` after `loadApp()` before resolving (default: false). */
  waitForSync?: boolean;
}

const UNTIL_OPTION_FIELDS = new Set(['timeoutMs', 'signal', 'failIf']);
const TIMELINE_OPTION_FIELDS = new Set(['runId', 'url', 'signal']);
const DASHBOARD_OPTION_FIELDS = new Set(['file']);
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BACKSLASH_RE = /[\u0000-\u001f\u007f\\]/;
const TIMELINE_SENTINEL_ORIGINS = ['http://vehicle-sil.invalid/', 'https://vehicle-sil.invalid/'];
const TIMER_MAX_MS = 2_147_483_647;

function normalizeSameOriginTimelinePath(rawUrl: string, baseUrl: string): string {
  if (CONTROL_OR_BACKSLASH_RE.test(rawUrl)) {
    throw new ActionError(
      'invalid-argument',
      'options.url must be a non-empty relative path without control characters, backslashes, a URL scheme, or leading //',
      'refused',
    );
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || URL_SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) {
    throw new ActionError(
      'invalid-argument',
      'options.url must be a non-empty relative path without a URL scheme or leading //',
      'refused',
    );
  }
  const path = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  if (
    path.length === 0 ||
    path !== path.trimStart() ||
    URL_SCHEME_RE.test(path) ||
    path.startsWith('/')
  ) {
    throw new ActionError(
      'invalid-argument',
      'options.url must be a non-empty relative path without a URL scheme or leading //',
      'refused',
    );
  }
  for (const base of [...TIMELINE_SENTINEL_ORIGINS, baseUrl]) {
    let origin: string;
    let resolvedTrimmed: URL;
    let resolvedPath: URL;
    try {
      origin = new URL(base).origin;
      resolvedTrimmed = new URL(trimmed, base);
      resolvedPath = new URL(path, base);
    } catch {
      throw new ActionError(
        'invalid-argument',
        'options.url must be a non-empty relative path without a URL scheme or leading //',
        'refused',
      );
    }
    if (resolvedTrimmed.origin !== origin || resolvedPath.origin !== origin) {
      throw new ActionError(
        'invalid-argument',
        'options.url must be a non-empty relative path without a URL scheme or leading //',
        'refused',
      );
    }
  }
  return path;
}

function makeFront(options: ClientOptions, onClose: () => void): Front {
  const { client: low, http, onError, runControl, valuesSimMs } = buildClient(options);

  let counter = 0;
  const stamp = () => ++counter;
  const stamps = new Map<string, number>();
  const stampFor = (key: string) => {
    let value = stamps.get(key);
    if (value === undefined) stamps.set(key, (value = stamp()));
    return value;
  };

  const initialFile = () => low.app.get()?.initial_file ?? null;
  // Late: the operations are made first, and the values below read them
  // eslint-disable-next-line prefer-const
  let actions: FrontActions;
  const snapshot = (): Snapshot => ({
    connection: low.connection.state.get(),
    failures: low.connection.failures.get(),
    closedBefore: low.connection.lastClose.get() !== null,
    rejected: low.session.rejected.get(),
    incompatible: low.session.incompatible.get(),
    ready: low.session.ready.get(),
    session: low.session.session.get(),
    allowed: low.session.allowed.get(),
    limits: low.limits.get(),
    busy: actions.busyForCurrent(),
    awaitingRunSession: actions.isAwaitingRunSession(),
    startedRunId: actions.currentStartedRunId(),
    stopConfirmed: actions.isStopConfirmed(),
    valuesSimMs: valuesSimMs.get(),
    valuesSession: low.variables.state.get().session,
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
    subscribe: (listener) => controlsValue.subscribe(listener),
  };
  const run = () => runOf(snapshot());
  const answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  actions = new FrontActions({
    low,
    http,
    captureStop: () => runControl.captureStop(),
    activeTarget: () => runControl.activeTarget(),
    snapshot,
    controls: () => controls.get(),
    run,
    initialFile,
    answerTimeoutMs,
    onError,
    stamp,
  });
  // Register clock before controlsValue, writeControl, and status so subscribers to status or
  // controls reading front.clock.get() during a run switch always see the updated run's clock.
  const clock: Readable<FrontClock> = derived(
    [...sources, valuesSimMs],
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

  const variables = new Map<string, ReturnType<typeof makeVariable>>();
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
    const s = snapshot();
    const link = linkOf(s);
    if (link === 'rejected' || link === 'incompatible') {
      return new ActionError(link, writeControl.get().reason?.message ?? link, 'refused');
    }
    if (link === 'offline' && low.session.currentInstance() === null) {
      const why = linkProblem(s);
      return new ActionError('offline', why?.message ?? 'offline', 'refused');
    }
    return null;
  };

  const waitWriteSync = (signal?: AbortSignal): Promise<void> => {
    if (linkOf(snapshot()) !== 'connecting') return Promise.resolve();
    if (!signal) return actions.waitForSync('write', false);
    return new Promise<void>((resolve, reject) => {
      const onAbort = () =>
        reject(new ActionError('aborted', 'the write was aborted before it was sent', 'refused'));
      signal.addEventListener('abort', onAbort, { once: true });
      actions.waitForSync('write', false).then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };

  return {
    low,
    status,
    clock,
    controls,
    scenario,
    timelineUrl,
    runtime: low.session.runtime,
    outside: outside.value,
    can: low.can,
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
    startCanMonitor: (request) =>
      low.startCanMonitor(request).catch((error: unknown) => {
        throw actionError(error);
      }),
    stopCanMonitor: () =>
      low.stopCanMonitor().catch((error: unknown) => {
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
    timeline: (timelineOptions) => {
      if (timelineOptions !== undefined) {
        if (
          typeof timelineOptions !== 'object' ||
          timelineOptions === null ||
          Array.isArray(timelineOptions)
        ) {
          return Promise.reject(
            new ActionError(
              'invalid-argument',
              'the options of timeline must be an object',
              'refused',
            ),
          );
        }
        const unknown = Object.keys(timelineOptions).filter((k) => !TIMELINE_OPTION_FIELDS.has(k));
        if (unknown.length > 0) {
          return Promise.reject(
            new ActionError(
              'unknown-field',
              `the options of timeline have ${unknown.join(', ')}, which timeline does not know: the fields are ${[...TIMELINE_OPTION_FIELDS].join(', ')}`,
              'refused',
            ),
          );
        }
        if (timelineOptions.runId !== undefined && timelineOptions.url !== undefined) {
          return Promise.reject(
            new ActionError(
              'invalid-argument',
              'options.runId and options.url cannot both be provided',
              'refused',
            ),
          );
        }
        if (timelineOptions.signal !== undefined && !isAbortSignalLike(timelineOptions.signal)) {
          return Promise.reject(
            new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused'),
          );
        }
      }

      let path: string;
      try {
        if (timelineOptions?.url !== undefined) {
          const rawUrl = timelineOptions.url;
          if (typeof rawUrl !== 'string') {
            throw new ActionError(
              'invalid-argument',
              'options.url must be a non-empty relative path without a URL scheme or leading //',
              'refused',
            );
          }
          path = normalizeSameOriginTimelinePath(rawUrl, options.baseUrl);
        } else if (timelineOptions?.runId !== undefined) {
          const runId = timelineOptions.runId;
          if (typeof runId !== 'string' || runId.length === 0) {
            throw new ActionError(
              'invalid-argument',
              'options.runId must be a non-empty string',
              'refused',
            );
          }
          path = `api/timeline/${encodeURIComponent(runId)}`;
        } else {
          const currentUrl = timelineUrl.get();
          if (currentUrl === null) {
            throw new ActionError(
              'no-timeline',
              'no timeline is available yet for the current run',
              'refused',
            );
          }
          path = normalizeSameOriginTimelinePath(currentUrl, options.baseUrl);
        }
      } catch (error) {
        return Promise.reject(actionError(error));
      }

      const signal = timelineOptions?.signal;
      if (signal?.aborted) {
        return Promise.reject(
          new ActionError('aborted', 'the timeline request was aborted', 'unknown'),
        );
      }
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(new ActionError('aborted', 'the timeline request was aborted', 'unknown'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        http({ method: 'GET', path, ...(signal ? { signal } : {}) }, (outcome) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          if (!outcome.ok) {
            if (outcome.error.status === 0 && !outcome.error.timedOut && signal?.aborted) {
              reject(new ActionError('aborted', 'the timeline request was aborted', 'unknown'));
              return;
            }
            reject(actionError(outcome.error));
            return;
          }
          resolve(outcome.body);
        });
      });
    },
    dashboard: (dashboardOptions) => {
      if (dashboardOptions !== undefined) {
        if (
          typeof dashboardOptions !== 'object' ||
          dashboardOptions === null ||
          Array.isArray(dashboardOptions)
        ) {
          return Promise.reject(
            new ActionError(
              'invalid-argument',
              'the options of dashboard must be an object',
              'refused',
            ),
          );
        }
        const unknown = Object.keys(dashboardOptions).filter(
          (k) => !DASHBOARD_OPTION_FIELDS.has(k),
        );
        if (unknown.length > 0) {
          return Promise.reject(
            new ActionError(
              'unknown-field',
              `the options of dashboard have ${unknown.join(', ')}, which dashboard does not know: the fields are ${[...DASHBOARD_OPTION_FIELDS].join(', ')}`,
              'refused',
            ),
          );
        }
        if (
          dashboardOptions.file !== undefined &&
          (typeof dashboardOptions.file !== 'string' || dashboardOptions.file.length === 0)
        ) {
          return Promise.reject(
            new ActionError(
              'invalid-argument',
              'options.file must be a non-empty string',
              'refused',
            ),
          );
        }
      }
      const file = dashboardOptions?.file ?? initialFile();
      if (file === null) {
        return Promise.reject(noFileError());
      }
      return low.dashboard(file).catch((error: unknown) => {
        throw actionError(error);
      });
    },
    connections: ({ network }, listOptions = {}) => {
      const file = listOptions.file ?? initialFile();
      if (file === null) {
        return Promise.reject(noFileError());
      }
      return low.connections({ file, network }).then(entriesOf, (error: unknown) => {
        throw actionError(error);
      });
    },
    scenarios: (listOptions = {}) => {
      const file = listOptions.file ?? initialFile();
      if (file === null) {
        return Promise.reject(
          new ActionError(
            'no-file',
            'no configuration file was given and the server has none to start with: pass { file } (a path from client.low.configs())',
            'refused',
          ),
        );
      }
      return low.scenarios(file).then(
        (list) => list.scenarios,
        (error: unknown) => {
          throw actionError(error);
        },
      );
    },
    check: (intent, checkOptions) => actions.check(intent, checkOptions),
    readConfig: (readOptions) => actions.readConfig(readOptions),
    describeAgain: (describeOptions) => actions.describeAgain(describeOptions),
    saveConfig: (saveOptions) => actions.saveConfig(saveOptions),
    run: {
      start: (intent, startOptions) => actions.start(intent, startOptions),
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
      stop: () => actions.stop(),
      forceStop: (target) => actions.forceStop(target),
    },
    time: {
      pause: (target) => actions.pause(target),
      resume: (target) => actions.resume(target),
      step: (ms, target) => actions.step(ms, target),
      setSpeed: (value, target) => actions.setSpeed(value, target),
      runUntil: (ms, target) => actions.runUntil(ms, target),
    },
    variable: (ref) => {
      const named = refOf(ref);
      const key = `${named.peer}\u0000${named.name}`;
      let variable = variables.get(key);
      if (!variable) {
        const base = makeVariable(low, named, refuseWriteForLink, writeControl);
        const enqueueWithSync = (
          value: number | boolean | string,
          writeOptions?: Parameters<typeof base.enqueue>[1],
        ) => {
          const bad = validateFrontWriteOptions(writeOptions);
          if (bad) return Promise.reject(bad);
          if (writeOptions?.signal?.aborted) {
            return Promise.reject(
              new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
            );
          }
          if (linkOf(snapshot()) !== 'connecting') {
            return base.enqueue(value, writeOptions);
          }
          return waitWriteSync(writeOptions?.signal).then(() => base.enqueue(value, writeOptions));
        };
        variable = {
          get: base.get,
          subscribe: base.subscribe,
          enqueue: enqueueWithSync,
          write: (value, writeOptions) =>
            enqueueWithSync(value, writeOptions).then((queued) =>
              queued.applied({
                ...(writeOptions?.timeoutMs !== undefined
                  ? { timeoutMs: writeOptions.timeoutMs }
                  : {}),
                ...(writeOptions?.signal !== undefined ? { signal: writeOptions.signal } : {}),
              }),
            ),
        };
        const bridge = variableEditorBridge(base);
        if (bridge) registerVariableEditorBridge(variable, bridge);
        const extTracker = externalWriteTrackerOf(base);
        if (extTracker) registerExternalWriteTracker(variable, extTracker);
        variables.set(key, variable);
      }
      return variable;
    },
    enqueueVariables: (writes, writeOptions) => {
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
      const send = () =>
        enqueueFrontVariables(
          low,
          grouped,
          refuseWriteForLink,
          (peer, name) => variables.get(`${peer}\u0000${name}`),
          writeOptions,
        );
      if (linkOf(snapshot()) !== 'connecting') return send();
      return waitWriteSync(writeOptions?.signal).then(send);
    },
    writeVariables: (writes, writeOptions) => {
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
      const send = () =>
        enqueueFrontVariables(
          low,
          grouped,
          refuseWriteForLink,
          (peer, name) => variables.get(`${peer}\u0000${name}`),
          writeOptions,
        );
      const queuedPromise =
        linkOf(snapshot()) !== 'connecting'
          ? send()
          : waitWriteSync(writeOptions?.signal).then(send);
      return queuedPromise.then((queued) =>
        queued.applied({
          ...(writeOptions?.timeoutMs !== undefined ? { timeoutMs: writeOptions.timeoutMs } : {}),
          ...(writeOptions?.signal !== undefined ? { signal: writeOptions.signal } : {}),
        }),
      );
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const cancel of [...waitCancelers]) cancel();
      waitCancelers.clear();
      outside.stop();
      actions.dispose();
      low.close();
      onClose();
    },
  };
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

/**
 * Makes the front door without connecting and without waiting for the server (as `createClient` does for the client
 * below it). For an app that must show its screens before the server answers, and while it cannot be reached: it calls
 * `front.low.connect()` and `front.low.loadApp()` itself, and reads `status` (the connection, `rejected`, `incompatible`)
 * meanwhile. Until `loadApp()` has answered, the front knows no start-up file, and the ranges in `controls` are the
 * defaults (`DEFAULT_LIMITS`).
 * Most code wants `connect()`.
 */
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

function resolveCreateFrontOptions(rawOptions?: Partial<ClientOptions>): ClientOptions {
  if (rawOptions !== undefined) {
    if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
      throw new ActionError(
        'invalid-argument',
        'options must be an object with baseUrl',
        'refused',
      );
    }
    const unknown = Object.keys(rawOptions).filter((k) => !CLIENT_OPTION_FIELDS.has(k));
    if (unknown.length > 0) {
      throw new ActionError(
        'unknown-field',
        `options has ${unknown.join(', ')}, which connect, createFront and createClient do not know: the fields are ${[...CLIENT_OPTION_FIELDS].join(', ')}`,
        'refused',
      );
    }
  }
  const candidate = (rawOptions ?? {}) as Partial<ClientOptions>;
  const page = (globalThis as { window?: Window }).window;
  const pageHref = typeof page?.location?.href === 'string' ? page.location.href : undefined;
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
    return { ...candidate, baseUrl, token };
  }
  if (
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
    if (sameOrigin) {
      return { ...(candidate as ClientOptions), token: safeTakeToken(page) };
    }
  }
  return candidate as ClientOptions;
}

export function createFront(options?: Partial<ClientOptions>): Front {
  return makeFront(resolveCreateFrontOptions(options), () => undefined);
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

/** Calls `fn` now and each time the value changes. Returns the function that stops it. */
export function watch<T>(source: Readable<T>, fn: (value: T) => void): () => void;
export function watch<T extends unknown[]>(
  sources: { [K in keyof T]: Readable<T[K]> },
  fn: (...values: T) => void,
): () => void;
export function watch(
  source: Readable<unknown> | readonly Readable<unknown>[],
  fn: (...values: never[]) => void,
): () => void {
  const list = Array.isArray(source)
    ? (source as readonly Readable<unknown>[])
    : [source as Readable<unknown>];
  const call = fn as (...values: unknown[]) => void;
  const run = () => call(...list.map((s) => s.get()));
  const stops = list.map((s) => s.subscribe(run));
  run();
  return () => stops.forEach((stop) => stop());
}

/**
 * Formats the most recently observed `until()` value concisely for timeout error messages.
 */
function describeObservedValue(value: unknown): string {
  try {
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'string') {
      const shown = JSON.stringify(value);
      return shown.length > 200 ? `${shown.slice(0, 197)}..."` : shown;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value);
    }
    if (value instanceof Error) {
      let msg = '';
      try {
        msg = value.message || value.name;
      } catch {
        try {
          msg = value.name;
        } catch {
          msg = 'Error';
        }
      }
      return msg.length > 200 ? `${msg.slice(0, 197)}...` : msg;
    }
    try {
      const seen = new WeakSet<object>();
      const json = JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === 'bigint') return item.toString();
        if (typeof item === 'object' && item !== null) {
          if (seen.has(item)) return '[Circular]';
          seen.add(item);
        }
        return item;
      });
      if (json !== undefined) {
        return json.length > 200 ? `${json.slice(0, 197)}...` : json;
      }
    } catch {
      // Fall through to String(value) if a custom getter/toJSON throws.
    }
    const text = String(value);
    return text.length > 200 ? `${text.slice(0, 197)}...` : text;
  } catch {
    return '[unprintable]';
  }
}

interface CloseWaitHook {
  isClosed(): boolean;
  register(cancel: () => void): () => void;
  error(): ActionError;
}

function validateUntilOptions<T>(options: unknown, label: string): UntilOptions<T> | ActionError {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    return new ActionError(
      'invalid-argument',
      `the options of ${label} must be an object`,
      'refused',
    );
  }
  const unknown = Object.keys(options).filter((k) => !UNTIL_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new ActionError(
      'unknown-field',
      `the options of ${label} have ${unknown.join(', ')}, which ${label} does not know: the fields are ${[...UNTIL_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const candidate = options as UntilOptions<T>;
  if (
    candidate.timeoutMs !== undefined &&
    (typeof candidate.timeoutMs !== 'number' ||
      !Number.isFinite(candidate.timeoutMs) ||
      candidate.timeoutMs < 0)
  ) {
    return new ActionError(
      'invalid-argument',
      'options.timeoutMs must be a finite number of milliseconds, 0 or more',
      'refused',
    );
  }
  if (candidate.signal !== undefined && !isAbortSignalLike(candidate.signal)) {
    return new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  if (candidate.failIf !== undefined && typeof candidate.failIf !== 'function') {
    return new ActionError('invalid-argument', 'options.failIf must be a function', 'refused');
  }
  return candidate;
}

function toFailIfError(value: unknown): ActionError | null {
  if (value === null || value === undefined || value === false) return null;
  if (value instanceof ActionError) return value;
  if (value === true) return new ActionError('failed', 'wait failed', 'refused');
  if (typeof value === 'string') {
    return new ActionError('failed', value || 'wait failed', 'refused');
  }
  if (
    typeof value === 'object' &&
    typeof (value as Reason).code === 'string' &&
    typeof (value as Reason).message === 'string'
  ) {
    const reason = value as Reason;
    return new ActionError(reason.code, reason.message, 'refused');
  }
  return new ActionError('failed', 'wait failed', 'refused');
}

function waitUntil<T>(
  source: Readable<T>,
  test: (value: T) => boolean,
  rawOptions: unknown,
  label: string,
  closeHook?: CloseWaitHook,
  defaultTimeoutMs?: number,
  builtInFailIf?: (value: T) => ActionError | Reason | string | boolean | null | undefined,
  deferredFailIf?: (value: T) => ActionError | null,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const validated = validateUntilOptions<T>(rawOptions, label);
    if (validated instanceof ActionError) {
      reject(validated);
      return;
    }
    if (closeHook?.isClosed()) {
      reject(closeHook.error());
      return;
    }
    if (validated.signal?.aborted) {
      reject(new ActionError('aborted', 'the wait was aborted', 'unknown'));
      return;
    }
    const timeoutMs = validated.timeoutMs ?? defaultTimeoutMs;
    const callerFailIf = validated.failIf;

    let settled = false;
    let deferredQueued = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unregisterClose: (() => void) | undefined;
    const cleanups: (() => void)[] = [];
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unregisterClose?.();
      unregisterClose = undefined;
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
      validated.signal?.removeEventListener('abort', onAbort);
      done();
    };
    const onAbort = () =>
      finish(() => reject(new ActionError('aborted', 'the wait was aborted', 'unknown')));

    let last: T = source.get();
    const evaluate = (value: T, confirmDeferred: boolean) => {
      if (settled) return;
      last = value;
      try {
        if (test(value)) {
          finish(() => resolve(value));
          return;
        }
        if (builtInFailIf) {
          const own = toFailIfError(builtInFailIf(value));
          if (own) {
            finish(() => reject(own));
            return;
          }
        }
        if (deferredFailIf) {
          const deferred = deferredFailIf(value);
          if (deferred) {
            if (confirmDeferred) {
              finish(() => reject(deferred));
            } else if (!deferredQueued) {
              // SessionFeed closes the connection before setting `rejected`/`incompatible` in the same turn;
              // confirm transient `offline` on a microtask so `rejected`/`incompatible` always win.
              deferredQueued = true;
              queueMicrotask(() => {
                deferredQueued = false;
                if (!settled) evaluate(source.get(), true);
              });
            }
            return;
          }
        }
        if (callerFailIf) {
          const failed = toFailIfError(callerFailIf(value));
          if (failed) finish(() => reject(failed));
        }
      } catch (error) {
        finish(() => reject(error));
      }
    };
    const check = (value: T) => evaluate(value, false);

    const unsub = source.subscribe(check);
    if (settled) {
      unsub();
      return;
    }
    cleanups.push(unsub);
    if (closeHook) {
      unregisterClose = closeHook.register(() => finish(() => reject(closeHook.error())));
    }
    validated.signal?.addEventListener('abort', onAbort);
    check(source.get());
    if (!settled && timeoutMs !== undefined) {
      timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new ActionError(
                'timeout',
                `the condition did not hold within ${timeoutMs / 1000} s (last observed: ${describeObservedValue(last)}): look at the state before you wait again`,
                'unknown',
              ),
            ),
          ),
        Math.min(timeoutMs, TIMER_MAX_MS),
      );
    }
  });
}

/**
 * Resolves with the first value that satisfies `test` (the current one counts). Rejects immediately if `options.failIf`
 * returns a failure value, after `timeoutMs` with `ActionError('timeout', ..., 'unknown')`, or when `signal` aborts
 * with `ActionError('aborted', ..., 'unknown')`.
 */
export function until<T>(
  source: Readable<T>,
  test: (value: T) => boolean,
  options: UntilOptions<T> = {},
): Promise<T> {
  return waitUntil(source, test, options, 'until');
}
