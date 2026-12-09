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
  FrontQueuedOperation,
  FrontResult,
  FrontScenario,
  FrontStartOptions,
  FrontStatus,
  Intent,
  Reason,
  RunState,
  StagedParameterInput,
  SweepCase,
  SweepCaseResult,
  SweepOptions,
  UntilOptions,
  VariableScalar,
} from './front-types';
import type { CheckResult, RunAck } from './protocol';
import { isHolding, isRunActive } from './session-state';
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
  standsAt,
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
import {
  currentValuesFrameGen,
  isAbortSignalLike,
  pausedSettlementFor,
  readingFrameGenFor,
  subscribeValuesSettlement,
  type VariableRef,
  type VariableValue,
} from './variables';
import { Readable, Writable, derived } from './values';

export type { UntilOptions } from './front-types';

/** Options of `connect()`: the same camelCase options as `createFront()` and `createClient()`, plus `waitForSync`. */
export interface ConnectOptions extends ClientOptions {
  /** When true, `connect()` waits for `front.synced()` after `loadApp()` before resolving (default: false). */
  waitForSync?: boolean;
}

const UNTIL_OPTION_FIELDS = new Set(['timeoutMs', 'signal', 'failIf']);
const TIMELINE_OPTION_FIELDS = new Set(['runId', 'url', 'signal']);
const DASHBOARD_OPTION_FIELDS = new Set(['file']);
const SWEEP_OPTION_FIELDS = new Set([
  'file',
  'intent',
  'parameters',
  'signal',
  'timeoutMs',
  'continueOnError',
  'onCaseDone',
]);
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

interface ParsedStagedEntry {
  readonly key: string;
  readonly ref: VariableRef;
  readonly value: VariableScalar;
}

function isVariableScalar(value: unknown): value is VariableScalar {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function parseStagedParameters(writes: StagedParameterInput): ParsedStagedEntry[] {
  const entries: ParsedStagedEntry[] = [];
  if (Array.isArray(writes)) {
    for (const item of writes) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new ActionError(
          'invalid-argument',
          'each staged parameter entry must be an object with { peer, name, value } or { variable, value }',
          'refused',
        );
      }
      const record = item as Record<string, unknown>;
      const rawValue = record['value'];
      if (!isVariableScalar(rawValue)) {
        throw new ActionError(
          'invalid-argument',
          'staged parameter value must be a finite number, boolean, or string',
          'refused',
        );
      }
      let ref: VariableRef;
      if ('variable' in record && record['variable'] !== undefined) {
        if (typeof record['variable'] !== 'string') {
          throw new ActionError(
            'invalid-argument',
            'staged parameter variable must be a "ECU.variable" string',
            'refused',
          );
        }
        ref = refOf(record['variable']);
      } else {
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
            'staged parameter entry requires non-empty peer and name strings (or variable)',
            'refused',
          );
        }
        ref = { peer, name };
      }
      entries.push({ key: `${ref.peer}.${ref.name}`, ref, value: rawValue });
    }
    return entries;
  }
  if (typeof writes !== 'object' || writes === null) {
    throw new ActionError(
      'invalid-argument',
      'stageParameters expects a Record<string, VariableScalar> or readonly VariableWrite[]',
      'refused',
    );
  }
  for (const [rawKey, rawValue] of Object.entries(writes as Record<string, unknown>)) {
    const ref = refOf(rawKey);
    if (!isVariableScalar(rawValue)) {
      throw new ActionError(
        'invalid-argument',
        `value for '${rawKey}' must be a finite number, boolean, or string`,
        'refused',
      );
    }
    entries.push({ key: `${ref.peer}.${ref.name}`, ref, value: rawValue });
  }
  return entries;
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new ActionError('aborted', 'the operation was aborted', 'unknown'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new ActionError('aborted', 'the operation was aborted', 'unknown'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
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
    onCheck: (result, file) => recordCheckMetadata(result, file),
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

  const variables = new Map<string, ReturnType<typeof makeVariable>>();
  const waitCancelers = new Set<() => void>();
  let closed = false;

  const stagedEntries = new Map<string, ParsedStagedEntry>();
  const stagedParametersValue = new Writable<ReadonlyMap<string, VariableScalar>>(
    new Map(),
    Object.is,
    onError,
  );
  const stagedParameters = stagedParametersValue.readonly();
  const checkMetadataByFile = new Map<string, Map<string, { role: string; writable: boolean }>>();

  const publishStagedParameters = (): void => {
    const next = new Map<string, VariableScalar>();
    for (const [key, entry] of stagedEntries) next.set(key, entry.value);
    stagedParametersValue.set(next);
  };

  const recordCheckMetadata = (result: CheckResult, fallbackFile?: string | null): void => {
    const fileKey = result.file ?? fallbackFile ?? null;
    if (!fileKey) return;
    const map = new Map<string, { role: string; writable: boolean }>();
    let hasAny = false;
    for (const participant of result.participants) {
      if (!participant.name || !participant.variables) continue;
      for (const v of participant.variables) {
        hasAny = true;
        map.set(`${participant.name}\u0000${v.name}`, {
          role: v.causality,
          writable: v.causality === 'input' || v.causality === 'parameter',
        });
      }
    }
    if (hasAny) checkMetadataByFile.set(fileKey, map);
  };

  const lookupKnownMeta = (
    ref: VariableRef,
    targetFile?: string | null,
  ): { role: string; writable: boolean } | null => {
    const activeFile = status.get().file;
    const runtimeState = low.variables.state.get();
    if (
      runtimeState.peers.length > 0 &&
      (targetFile === undefined || targetFile === null || targetFile === activeFile)
    ) {
      const peer = runtimeState.peers.find((p) => p.name === ref.peer);
      const info = peer?.variables.find((v) => v.name === ref.name);
      if (info) return { role: info.role, writable: info.writable };
    }
    const sessionCheck = low.session.session.get()?.check ?? null;
    if (
      sessionCheck &&
      (targetFile === undefined || targetFile === null || sessionCheck.file === targetFile)
    ) {
      const participant = sessionCheck.participants.find((p) => p.name === ref.peer);
      const v = participant?.variables?.find((item) => item.name === ref.name);
      if (v) {
        return {
          role: v.causality,
          writable: v.causality === 'input' || v.causality === 'parameter',
        };
      }
    }
    const lookupFile = targetFile ?? activeFile ?? '';
    if (lookupFile) {
      const fromCheck = checkMetadataByFile.get(lookupFile)?.get(`${ref.peer}\u0000${ref.name}`);
      if (fromCheck) return fromCheck;
    }
    return null;
  };

  const assertParameterMeta = (
    key: string,
    meta: { role: string; writable: boolean },
  ): ActionError | null => {
    if (!meta.writable || meta.role !== 'parameter') {
      return new ActionError(
        'not-parameter',
        `'${key}' has role '${meta.role}' and cannot be staged for t=0 (only writable role: parameter variables can be staged)`,
        'refused',
      );
    }
    return null;
  };

  const stageParameters = (writes: StagedParameterInput): void => {
    const parsed = parseStagedParameters(writes);
    for (const entry of parsed) {
      const meta = lookupKnownMeta(entry.ref);
      if (meta) {
        const problem = assertParameterMeta(entry.key, meta);
        if (problem) throw problem;
      }
    }
    if (parsed.length === 0) return;
    for (const entry of parsed) stagedEntries.set(entry.key, entry);
    publishStagedParameters();
  };

  const clearStagedParameters = (keys?: readonly string[]): void => {
    if (keys === undefined) {
      if (stagedEntries.size === 0) return;
      stagedEntries.clear();
      publishStagedParameters();
      return;
    }
    let changed = false;
    for (const key of keys) {
      if (stagedEntries.delete(key)) changed = true;
    }
    if (changed) publishStagedParameters();
  };

  const waitPausedAtT0ForStaged = (
    expectedRunId: string | null,
    waitOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(
          new ActionError(
            'closed',
            'the client was closed while waiting for t=0 to apply staged parameters',
            'refused',
          ),
        );
        return;
      }
      const signal = waitOptions?.signal;
      if (signal?.aborted) {
        reject(
          new ActionError(
            'aborted',
            'aborted while waiting for t=0 to apply staged parameters',
            'unknown',
          ),
        );
        return;
      }
      const timeoutMs = waitOptions?.timeoutMs ?? Math.max(answerTimeoutMs, 30_000);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanups: (() => void)[] = [];
      let unregisterClose: (() => void) | undefined;
      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        signal?.removeEventListener('abort', onAbort);
        done();
      };
      const onAbort = () =>
        finish(() =>
          reject(
            new ActionError(
              'aborted',
              'aborted while waiting for t=0 to apply staged parameters',
              'unknown',
            ),
          ),
        );
      const evaluate = () => {
        if (settled) return;
        const s = status.get();
        if (s.link === 'rejected' || s.link === 'incompatible') {
          finish(() => reject(new ActionError(s.link, s.problem?.message ?? s.link, 'refused')));
          return;
        }
        if (s.link === 'offline') {
          finish(() =>
            reject(
              new ActionError(
                'offline',
                s.problem?.message ?? 'the connection to the GUI server dropped before t=0',
                'unknown',
              ),
            ),
          );
          return;
        }
        const session = low.session.session.get();
        if (
          expectedRunId !== null &&
          session !== null &&
          session.id !== expectedRunId &&
          isRunActive(session)
        ) {
          finish(() =>
            reject(
              new ActionError(
                'session-changed',
                'another run replaced the run before staged parameters were applied',
                'unknown',
              ),
            ),
          );
          return;
        }
        const matchesRun = expectedRunId === null || session?.id === expectedRunId;
        if (matchesRun) {
          if (s.run === 'crashed') {
            finish(() =>
              reject(
                new ActionError(
                  'launcher-crashed',
                  s.result?.message ?? s.problem?.message ?? 'launcher crashed before t=0',
                  'refused',
                ),
              ),
            );
            return;
          }
          if (s.run === 'ended') {
            finish(() =>
              reject(
                new ActionError(
                  s.result?.ok ? 'ended' : 'run-failed',
                  s.result?.message ?? 'the run ended before staged parameters could be applied',
                  'refused',
                ),
              ),
            );
            return;
          }
          if (s.run === 'stopping') {
            finish(() =>
              reject(
                new ActionError(
                  'stopping',
                  'the run is stopping before staged parameters could be applied',
                  'refused',
                ),
              ),
            );
            return;
          }
          if (s.run === 'none' && s.link === 'online' && !actions.isAwaitingRunSession()) {
            finish(() =>
              reject(
                new ActionError(
                  'not-running',
                  'no run is active to apply staged parameters',
                  'refused',
                ),
              ),
            );
            return;
          }
          const simMs = clockOf(snapshot()).sim_ms;
          if (s.run === 'running' || (simMs !== null && simMs > 0)) {
            finish(() =>
              reject(
                new ActionError(
                  'parameter',
                  'the run advanced past t=0 before staged parameters could be applied',
                  'refused',
                ),
              ),
            );
            return;
          }
          const vars = low.variables.state.get();
          const varsMatchRun =
            expectedRunId === null ? vars.session !== null : vars.session === expectedRunId;
          if (
            varsMatchRun &&
            (vars.status === 'off' || vars.status === 'failed' || vars.status === 'ended')
          ) {
            finish(() =>
              reject(
                new ActionError(
                  'not-ready',
                  vars.reason ??
                    'cannot apply staged parameters: the run has no Control Server or variables failed to initialize',
                  'refused',
                ),
              ),
            );
            return;
          }
          const atT0 = isHolding(session) || simMs === 0;
          const varsReady =
            vars.status === 'ready' && (expectedRunId === null || vars.session === expectedRunId);
          if (s.link === 'online' && s.run === 'paused' && atT0 && varsReady) {
            finish(() => resolve());
          }
        }
      };

      for (const src of [status, clock, low.session.session, low.variables.state]) {
        cleanups.push(src.subscribe(evaluate));
      }
      unregisterClose = () => undefined;
      const cancelOnClose = () =>
        finish(() =>
          reject(
            new ActionError(
              'closed',
              'the client was closed while waiting for t=0 to apply staged parameters',
              'unknown',
            ),
          ),
        );
      waitCancelers.add(cancelOnClose);
      unregisterClose = () => waitCancelers.delete(cancelOnClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      evaluate();
      if (!settled) {
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new ActionError(
                  'timeout',
                  `timed out waiting for paused t=0 to apply staged parameters (${timeoutMs / 1000} s)`,
                  'unknown',
                ),
              ),
            ),
          Math.min(timeoutMs, TIMER_MAX_MS),
        );
      }
    });

  const waitCollectedSettled = (
    entries: readonly {
      key: string;
      ref: VariableRef;
      handle: ReturnType<Front['variable']>;
    }[],
    targetMs: number,
    minFrameGen: number,
    expectedRunId: string | null,
    waitOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> => {
    if (entries.length === 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(
          new ActionError(
            'closed',
            'the client was closed while waiting for collected values to settle',
            'unknown',
          ),
        );
        return;
      }
      const signal = waitOptions?.signal;
      if (signal?.aborted) {
        reject(
          new ActionError(
            'aborted',
            'aborted while waiting for collected values to settle',
            'unknown',
          ),
        );
        return;
      }
      const timeoutMs = waitOptions?.timeoutMs ?? Math.max(answerTimeoutMs, 30_000);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanups: (() => void)[] = [];
      let unregisterClose: (() => void) | undefined;
      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        signal?.removeEventListener('abort', onAbort);
        done();
      };
      const onAbort = () =>
        finish(() =>
          reject(
            new ActionError(
              'aborted',
              'aborted while waiting for collected values to settle',
              'unknown',
            ),
          ),
        );
      const isEntrySettled = (entry: (typeof entries)[number]): boolean => {
        const cond = entry.handle.get().condition;
        if (cond.kind === 'paused') {
          const reading = cond.reading;
          const frameGen = readingFrameGenFor(low.variables, entry.ref);
          if (
            reading.simMs !== null &&
            reading.simMs >= targetMs &&
            (targetMs > 0 || (frameGen !== null && frameGen > minFrameGen))
          ) {
            return true;
          }
        }
        const bucketPaused = pausedSettlementFor(low.variables, entry.ref);
        if (
          bucketPaused !== null &&
          bucketPaused.simMs >= targetMs &&
          bucketPaused.frameGen > minFrameGen
        ) {
          return true;
        }
        if (cond.kind === 'missing' || cond.kind === 'ended') {
          return true;
        }
        if (
          cond.kind === 'unavailable' &&
          (cond.status === 'off' || cond.status === 'failed' || cond.status === 'ended')
        ) {
          return true;
        }
        if (cond.kind === 'stale' && cond.why === 'peer') {
          return true;
        }
        return false;
      };
      const evaluate = () => {
        if (settled) return;
        const s = status.get();
        if (s.link === 'rejected' || s.link === 'incompatible') {
          finish(() => reject(new ActionError(s.link, s.problem?.message ?? s.link, 'refused')));
          return;
        }
        if (s.link === 'offline') {
          finish(() =>
            reject(
              new ActionError(
                'offline',
                s.problem?.message ??
                  'the connection to the GUI server dropped while waiting for collected values to settle',
                'unknown',
              ),
            ),
          );
          return;
        }
        const session = low.session.session.get();
        if (
          expectedRunId !== null &&
          ((session !== null && session.id !== expectedRunId) ||
            (s.run_id !== null && s.run_id !== expectedRunId))
        ) {
          finish(() =>
            reject(
              new ActionError(
                'session-changed',
                'another run replaced the sweep case run while waiting for collected values to settle',
                'unknown',
              ),
            ),
          );
          return;
        }
        if (s.run === 'none' && s.link === 'online') {
          finish(() =>
            reject(
              new ActionError(
                'not-running',
                'no run is active while waiting for collected values to settle',
                'unknown',
              ),
            ),
          );
          return;
        }
        if (s.run === 'running') {
          finish(() =>
            reject(
              new ActionError(
                'not-paused',
                'the simulation resumed before collected values settled at the paused time',
                'unknown',
              ),
            ),
          );
          return;
        }
        if (s.run === 'crashed' || (s.run === 'ended' && session?.state === 'ended')) {
          finish(() => resolve());
          return;
        }
        if (entries.every(isEntrySettled)) {
          finish(() => resolve());
        }
      };

      for (const src of [status, low.session.session, low.variables.state]) {
        cleanups.push(src.subscribe(evaluate));
      }
      cleanups.push(subscribeValuesSettlement(low.variables, evaluate));
      for (const entry of entries) {
        cleanups.push(entry.handle.subscribe(evaluate));
      }
      const cancelOnClose = () =>
        finish(() =>
          reject(
            new ActionError(
              'closed',
              'the client was closed while waiting for collected values to settle',
              'unknown',
            ),
          ),
        );
      waitCancelers.add(cancelOnClose);
      unregisterClose = () => waitCancelers.delete(cancelOnClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      evaluate();
      if (!settled) {
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new ActionError(
                  'timeout',
                  `timed out waiting for collected values to settle at ${targetMs} ms (${timeoutMs / 1000} s)`,
                  'unknown',
                ),
              ),
            ),
          Math.min(timeoutMs, TIMER_MAX_MS),
        );
      }
    });
  };

  const waitSessionFinalized = (
    expectedRunId: string | null,
    waitOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(
          new ActionError(
            'closed',
            'the client was closed while waiting for the run session to finalize',
            'unknown',
          ),
        );
        return;
      }
      const signal = waitOptions?.signal;
      if (signal?.aborted) {
        reject(
          new ActionError(
            'aborted',
            'aborted while waiting for the run session to finalize',
            'unknown',
          ),
        );
        return;
      }
      const timeoutMs = waitOptions?.timeoutMs ?? Math.max(answerTimeoutMs, 30_000);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanups: (() => void)[] = [];
      let unregisterClose: (() => void) | undefined;
      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        signal?.removeEventListener('abort', onAbort);
        done();
      };
      const onAbort = () =>
        finish(() =>
          reject(
            new ActionError(
              'aborted',
              'aborted while waiting for the run session to finalize',
              'unknown',
            ),
          ),
        );
      const evaluate = () => {
        if (settled) return;
        const s = status.get();
        if (s.link === 'rejected' || s.link === 'incompatible') {
          finish(() => reject(new ActionError(s.link, s.problem?.message ?? s.link, 'refused')));
          return;
        }
        if (s.link === 'offline') {
          finish(() =>
            reject(
              new ActionError(
                'offline',
                s.problem?.message ??
                  'the connection to the GUI server dropped before the run session finalized',
                'unknown',
              ),
            ),
          );
          return;
        }
        const session = low.session.session.get();
        if (expectedRunId !== null && session !== null && session.id !== expectedRunId) {
          finish(() =>
            reject(
              new ActionError(
                'session-changed',
                'another run replaced the sweep case run before finalization completed',
                'unknown',
              ),
            ),
          );
          return;
        }
        if (s.link === 'online' && (session?.state === 'ended' || s.run === 'crashed')) {
          finish(() => resolve());
        }
      };

      for (const src of [status, low.session.session]) {
        cleanups.push(src.subscribe(evaluate));
      }
      const cancelOnClose = () =>
        finish(() =>
          reject(
            new ActionError(
              'closed',
              'the client was closed while waiting for the run session to finalize',
              'unknown',
            ),
          ),
        );
      waitCancelers.add(cancelOnClose);
      unregisterClose = () => waitCancelers.delete(cancelOnClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      evaluate();
      if (!settled) {
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new ActionError(
                  'timeout',
                  `timed out waiting for the run session to finalize (${timeoutMs / 1000} s)`,
                  'unknown',
                ),
              ),
            ),
          Math.min(timeoutMs, TIMER_MAX_MS),
        );
      }
    });

  const isActiveRunState = (run: RunState): boolean =>
    run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';

  const ownsRun = (expected: RunAck | null, err: unknown): boolean => {
    if (err instanceof ActionError && err.code === 'session-changed') return false;
    const expectedRunId = expected?.run_id ?? null;
    if (expectedRunId === null) return true;
    if (status.get().run_id !== expectedRunId) return false;
    const currentInstance = low.session.currentInstance();
    if (expected !== null && currentInstance !== null && currentInstance !== expected.instance) {
      return false;
    }
    const session = low.session.session.get();
    const awaitingOwnSession = actions.currentStartedRunId() === expectedRunId;
    if (session !== null && session.id !== expectedRunId) {
      if (!awaitingOwnSession || isRunActive(session)) return false;
    }
    const activeTarget = runControl.activeTarget();
    if (
      activeTarget !== null &&
      (activeTarget.run_id !== expectedRunId ||
        (expected !== null && activeTarget.instance !== expected.instance))
    ) {
      return false;
    }
    if (!awaitingOwnSession) {
      const target = low.session.currentTarget();
      if (
        target !== null &&
        (target.run_id !== expectedRunId ||
          (expected !== null && target.instance !== expected.instance))
      ) {
        return false;
      }
    }
    return true;
  };

  const ownsActiveRun = (expected: RunAck | null, err: unknown): boolean =>
    ownsRun(expected, err) && isActiveRunState(status.get().run);

  const startWithStagedParameters = async (
    intent: Intent = {},
    startOptions?: FrontStartOptions,
  ): Promise<FrontQueuedOperation | null> => {
    const signal = startOptions?.signal;
    if (signal?.aborted) {
      throw new ActionError('aborted', 'the start was aborted before it was sent', 'refused');
    }
    const stagedSnapshot = [...stagedEntries.values()];
    if (stagedSnapshot.length === 0) {
      await actions.start(intent, startOptions);
      return null;
    }
    const targetFile = startOptions?.file ?? initialFile();
    if (targetFile !== null) {
      const checkMap = checkMetadataByFile.get(targetFile);
      if (checkMap) {
        for (const entry of stagedSnapshot) {
          const meta = checkMap.get(`${entry.ref.peer}\u0000${entry.ref.name}`);
          if (meta) {
            const problem = assertParameterMeta(entry.key, meta);
            if (problem) throw actions.record(problem);
          }
        }
      }
    }

    const keepPaused = intent.start_paused === true;
    let startedAck: RunAck | null = null;
    await actions.start(
      { ...intent, start_paused: true },
      {
        ...(startOptions?.file !== undefined ? { file: startOptions.file } : {}),
        onStarted: (ack) => {
          startedAck = ack;
          startOptions?.onStarted?.(ack);
        },
      },
    );

    const started = startedAck as RunAck | null;
    const startedRunId = started?.run_id ?? null;
    try {
      await waitPausedAtT0ForStaged(startedRunId, {
        ...(signal !== undefined ? { signal } : {}),
        ...(startOptions?.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
      });

      const peers = low.variables.state.get().peers;
      const grouped: Record<string, Record<string, VariableScalar>> = {};
      for (const entry of stagedSnapshot) {
        const peer = peers.find((p) => p.name === entry.ref.peer);
        const info = peer?.variables.find((v) => v.name === entry.ref.name);
        if (!info) {
          throw new ActionError(
            'unknown-variable',
            `staged parameter '${entry.key}' is not in this run: check the ECU and variable name`,
            'refused',
          );
        }
        const problem = assertParameterMeta(entry.key, info);
        if (problem) throw problem;
        const peerWrites = (grouped[entry.ref.peer] ??= {});
        peerWrites[entry.ref.name] = entry.value;
      }

      const queued = await enqueueFrontVariables(
        low,
        grouped,
        refuseWriteForLink,
        (peer, name) => variables.get(`${peer}\u0000${name}`),
        {
          ...(signal !== undefined ? { signal } : {}),
          ...(startOptions?.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
        },
      );

      const holding = isHolding(low.session.session.get());
      const waitOpts = {
        ...(signal !== undefined ? { signal } : {}),
        ...(startOptions?.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
      };
      if (keepPaused) {
        if (!holding) {
          await queued.applied(waitOpts);
          return null;
        }
        return queued;
      }

      const appliedPromise = queued.applied(waitOpts);
      appliedPromise.catch(() => undefined);
      const target = started ?? low.session.currentTarget();
      await withAbortSignal(actions.resume(target), signal);
      await appliedPromise;
      return null;
    } catch (error: unknown) {
      const err = actionError(error);
      if (ownsActiveRun(started, err)) {
        if (err.code === 'aborted' || signal?.aborted) {
          void actions.stop().catch(() => undefined);
        } else {
          await actions.stop().catch(() => undefined);
        }
      }
      if (err.code !== 'aborted') actions.record(err);
      throw err;
    }
  };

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

  const front: Front = {
    low,
    status,
    clock,
    controls,
    scenario,
    timelineUrl,
    runtime: low.session.runtime,
    stagedParameters,
    outside: outside.value,
    can: low.can,
    stageParameters,
    clearStagedParameters,
    sweep: async <T = unknown>(
      cases: readonly SweepCase<T>[],
      sweepOptions?: SweepOptions,
    ): Promise<SweepCaseResult<T>[]> => {
      if (!Array.isArray(cases)) {
        throw new ActionError('invalid-argument', 'cases must be an array', 'refused');
      }
      if (sweepOptions !== undefined) {
        if (
          typeof sweepOptions !== 'object' ||
          sweepOptions === null ||
          Array.isArray(sweepOptions)
        ) {
          throw new ActionError(
            'invalid-argument',
            'the options of sweep must be an object',
            'refused',
          );
        }
        const unknown = Object.keys(sweepOptions).filter((k) => !SWEEP_OPTION_FIELDS.has(k));
        if (unknown.length > 0) {
          throw new ActionError(
            'unknown-field',
            `the options of sweep have ${unknown.join(', ')}, which sweep does not know: the fields are ${[...SWEEP_OPTION_FIELDS].join(', ')}`,
            'refused',
          );
        }
        if (sweepOptions.signal !== undefined && !isAbortSignalLike(sweepOptions.signal)) {
          throw new ActionError(
            'invalid-argument',
            'options.signal must be an AbortSignal',
            'refused',
          );
        }
        if (
          sweepOptions.timeoutMs !== undefined &&
          (typeof sweepOptions.timeoutMs !== 'number' ||
            !Number.isFinite(sweepOptions.timeoutMs) ||
            sweepOptions.timeoutMs <= 0)
        ) {
          throw new ActionError(
            'invalid-argument',
            'options.timeoutMs must be a finite number of milliseconds greater than 0',
            'refused',
          );
        }
      }
      const signal = sweepOptions?.signal;
      if (signal?.aborted) {
        throw new ActionError('aborted', 'the sweep was aborted before it started', 'unknown');
      }
      const savedStaged = [...stagedEntries.entries()];
      const results: SweepCaseResult<T>[] = [];
      try {
        for (let index = 0; index < cases.length; index++) {
          if (signal?.aborted) {
            throw new ActionError('aborted', 'the sweep was aborted', 'unknown');
          }
          const item = cases[index]!;
          const name = item.name ?? `case-${index}`;
          const caseFile = item.file ?? sweepOptions?.file;
          let caseRunId: string | null = null;
          let caseRunAck: RunAck | null = null;
          let startedThisCase = false;
          const caseUnsubs: (() => void)[] = [];
          const collectedVars: {
            key: string;
            ref: VariableRef;
            handle: ReturnType<Front['variable']>;
          }[] = [];

          const readCollected = (): Record<string, VariableValue> => {
            const out: Record<string, VariableValue> = {};
            for (const entry of collectedVars) {
              out[entry.key] = entry.handle.get().value;
            }
            return out;
          };

          try {
            clearStagedParameters();
            if (sweepOptions?.parameters !== undefined) {
              stageParameters(sweepOptions.parameters);
            }
            if (item.parameters !== undefined) {
              stageParameters(item.parameters);
            }
            if (item.collect && item.collect.length > 0) {
              for (const rawRef of item.collect) {
                const ref = refOf(rawRef);
                const key = `${ref.peer}.${ref.name}`;
                const handle = front.variable(ref);
                caseUnsubs.push(handle.subscribe(() => undefined));
                collectedVars.push({ key, ref, handle });
              }
            }
            const mergedIntent: Intent = {
              ...(sweepOptions?.intent ?? {}),
              ...(item.intent ?? {}),
            };
            const waitOpts = {
              ...(signal !== undefined ? { signal } : {}),
              ...(sweepOptions?.timeoutMs !== undefined
                ? { timeoutMs: sweepOptions.timeoutMs }
                : {}),
            };

            let runResult: FrontResult;
            let output: T | undefined;
            let values: Record<string, VariableValue>;

            if (item.runUntilMs !== undefined) {
              if (!Number.isFinite(item.runUntilMs) || item.runUntilMs < 0) {
                throw new ActionError(
                  'invalid-argument',
                  `case '${name}': runUntilMs must be a finite number >= 0`,
                  'refused',
                );
              }
              const startIntent: Intent =
                mergedIntent.start_paused === undefined
                  ? { ...mergedIntent, start_paused: true }
                  : mergedIntent;
              const pendingStagedOp = await startWithStagedParameters(startIntent, {
                ...(caseFile !== undefined ? { file: caseFile } : {}),
                ...waitOpts,
                onStarted: (ack) => {
                  caseRunAck = ack;
                  caseRunId = ack.run_id;
                  startedThisCase = true;
                },
              });
              startedThisCase = true;
              const ownedRun = caseRunAck as RunAck | null;
              const stagedAppliedPromise = pendingStagedOp
                ? pendingStagedOp.applied(waitOpts)
                : null;
              stagedAppliedPromise?.catch(() => undefined);
              await front.run.ready(waitOpts);
              let minFrameGen = currentValuesFrameGen(low.variables);
              const startedWhileHolding = isHolding(low.session.session.get());
              let holdingGenUnsub: (() => void) | undefined;
              if (startedWhileHolding && item.runUntilMs === 0) {
                holdingGenUnsub = subscribeValuesSettlement(low.variables, () => {
                  const sess = low.session.session.get();
                  if (isHolding(sess) && sess?.lastCommand?.name !== 'run_until') {
                    minFrameGen = Math.max(minFrameGen, currentValuesFrameGen(low.variables));
                  }
                });
              }
              try {
                const runUntilPromise = withAbortSignal(
                  front.time.runUntil(item.runUntilMs, ownedRun ?? undefined),
                  signal,
                );
                if (stagedAppliedPromise) {
                  await Promise.all([runUntilPromise, stagedAppliedPromise]);
                } else {
                  await runUntilPromise;
                }
              } finally {
                holdingGenUnsub?.();
              }
              const targetMs = standsAt(low.session.session.get()) ?? item.runUntilMs;
              if (collectedVars.length > 0) {
                await waitCollectedSettled(
                  collectedVars,
                  targetMs,
                  minFrameGen,
                  caseRunId,
                  waitOpts,
                );
              }
              values = readCollected();
              if (item.measure) {
                output = await withAbortSignal(
                  Promise.resolve(item.measure(front, { index, name, runId: caseRunId })),
                  signal,
                );
              }
              if (ownedRun !== null && !ownsRun(ownedRun, null)) {
                throw new ActionError(
                  'session-changed',
                  'another run replaced the sweep case run before it could be stopped',
                  'unknown',
                );
              }
              if (status.get().run !== 'ended' && status.get().run !== 'crashed') {
                await withAbortSignal(front.run.stop(), signal);
              }
              runResult = await front.run.done(waitOpts);
              await waitSessionFinalized(caseRunId, waitOpts);
            } else {
              const pendingStagedOp = await startWithStagedParameters(mergedIntent, {
                ...(caseFile !== undefined ? { file: caseFile } : {}),
                ...waitOpts,
                onStarted: (ack) => {
                  caseRunAck = ack;
                  caseRunId = ack.run_id;
                  startedThisCase = true;
                },
              });
              startedThisCase = true;
              const stagedAppliedPromise = pendingStagedOp
                ? pendingStagedOp.applied(waitOpts)
                : null;
              stagedAppliedPromise?.catch(() => undefined);
              if (stagedAppliedPromise) {
                const [doneResult] = await Promise.all([
                  front.run.done(waitOpts),
                  stagedAppliedPromise,
                ]);
                runResult = doneResult;
              } else {
                runResult = await front.run.done(waitOpts);
              }
              await waitSessionFinalized(caseRunId, waitOpts);
              values = readCollected();
              if (item.measure) {
                output = await withAbortSignal(
                  Promise.resolve(item.measure(front, { index, name, runId: caseRunId })),
                  signal,
                );
              }
            }

            const caseResult: SweepCaseResult<T> = {
              index,
              name,
              runId: caseRunId ?? status.get().run_id,
              ok: runResult.ok,
              result: runResult,
              timelineUrl: timelineUrl.get(),
              values,
              output,
              error: null,
            };
            results.push(caseResult);
            sweepOptions?.onCaseDone?.(caseResult);
          } catch (error: unknown) {
            const err = signal?.aborted
              ? new ActionError('aborted', 'the sweep was aborted', 'unknown')
              : actionError(error);
            if (startedThisCase) {
              const ownedRun = caseRunAck as RunAck | null;
              if (ownsActiveRun(ownedRun, err)) {
                if (signal?.aborted) {
                  void actions.stop().catch(() => undefined);
                } else {
                  await actions.stop().catch(() => undefined);
                }
              }
              if (
                !signal?.aborted &&
                sweepOptions?.continueOnError &&
                ownsRun(ownedRun, err) &&
                (isActiveRunState(status.get().run) || status.get().run === 'stopping')
              ) {
                const expectedRunId = ownedRun?.run_id ?? null;
                await front.run
                  .done({
                    ...(sweepOptions?.timeoutMs !== undefined
                      ? { timeoutMs: sweepOptions.timeoutMs }
                      : {}),
                    ...(expectedRunId !== null
                      ? {
                          failIf: (s) =>
                            s.run_id !== null && s.run_id !== expectedRunId
                              ? 'session-changed'
                              : null,
                        }
                      : {}),
                  })
                  .catch(() => undefined);
              }
            }
            if (signal?.aborted || !sweepOptions?.continueOnError) {
              throw err;
            }
            const failedResult: SweepCaseResult<T> = {
              index,
              name,
              runId: caseRunId,
              ok: false,
              result: null,
              timelineUrl: timelineUrl.get(),
              values: readCollected(),
              output: undefined,
              error: err,
            };
            results.push(failedResult);
            sweepOptions.onCaseDone?.(failedResult);
          } finally {
            for (const off of caseUnsubs) off();
            caseUnsubs.length = 0;
          }
        }
        return results;
      } finally {
        stagedEntries.clear();
        for (const [k, v] of savedStaged) stagedEntries.set(k, v);
        publishStagedParameters();
      }
    },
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
      start: (intent, startOptions) =>
        startWithStagedParameters(intent, startOptions).then(() => undefined),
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
