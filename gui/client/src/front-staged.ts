// Step-0 parameter staging state machine (`stageParameters`, `clearStagedParameters`, `checkMetadataByFile`,
// `waitPausedAtT0ForStaged`, `ownsRun`, `startWithStagedParameters`). Internal module.
import type { GuiClient } from './client';
import { FrontActions, actionError } from './front-actions';
import { Snapshot, clockOf } from './front-compose';
import {
  ActionError,
  type FrontClock,
  type FrontQueuedOperation,
  type FrontStartOptions,
  type FrontStatus,
  type FrontVariable,
  type Intent,
  type RunState,
  type StagedParameterInput,
  type VariableScalar,
} from './front-types';
import { enqueueFrontVariables, refOf } from './front-variable';
import { type CloseWaitHook, TIMER_MAX_MS, withAbortSignal } from './front-wait';
import type { CheckResult, RunAck } from './protocol';
import type { RunTarget } from './session';
import { isHolding, isRunActive } from './session-state';
import { type ErrorSink, type Readable, Writable } from './values';
import type { VariableRef } from './variables';

export interface ParsedStagedEntry {
  readonly key: string;
  readonly ref: VariableRef;
  readonly value: VariableScalar;
}

export function isVariableScalar(value: unknown): value is VariableScalar {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

export function parseStagedParameters(writes: StagedParameterInput): ParsedStagedEntry[] {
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

export function isActiveRunState(run: RunState): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

export interface StagedParameterControllerDeps {
  readonly low: GuiClient;
  readonly actions: FrontActions;
  readonly activeTarget: () => RunTarget | null;
  readonly status: Readable<FrontStatus>;
  readonly clock: Readable<FrontClock>;
  readonly snapshot: () => Snapshot;
  readonly initialFile: () => string | null;
  readonly answerTimeoutMs: number;
  readonly onError: ErrorSink;
  readonly makeCloseHook: (message: string, outcome: 'refused' | 'unknown') => CloseWaitHook;
  readonly refuseWriteForLink: () => ActionError | null;
  readonly getVariable: (peer: string, name: string) => FrontVariable | undefined;
}

export interface StagedParameterController {
  readonly stagedParameters: Readable<ReadonlyMap<string, VariableScalar>>;
  recordCheckMetadata(result: CheckResult, fallbackFile?: string | null): void;
  stageParameters(writes: StagedParameterInput): void;
  clearStagedParameters(keys?: readonly string[]): void;
  snapshotEntries(): readonly (readonly [string, ParsedStagedEntry])[];
  restoreEntries(entries: readonly (readonly [string, ParsedStagedEntry])[]): void;
  ownsRun(expected: RunAck | null, err: unknown): boolean;
  ownsActiveRun(expected: RunAck | null, err: unknown): boolean;
  startWithStagedParameters(
    intent?: Intent,
    startOptions?: FrontStartOptions,
  ): Promise<FrontQueuedOperation | null>;
}

export function createStagedParameterController(
  deps: StagedParameterControllerDeps,
): StagedParameterController {
  const {
    low,
    actions,
    activeTarget,
    status,
    clock,
    snapshot,
    initialFile,
    answerTimeoutMs,
    onError,
    makeCloseHook,
    refuseWriteForLink,
    getVariable,
  } = deps;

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

  const snapshotEntries = (): readonly (readonly [string, ParsedStagedEntry])[] => [
    ...stagedEntries.entries(),
  ];

  const restoreEntries = (entries: readonly (readonly [string, ParsedStagedEntry])[]): void => {
    stagedEntries.clear();
    for (const [k, v] of entries) stagedEntries.set(k, v);
    publishStagedParameters();
  };

  const waitPausedAtT0ForStaged = (
    expectedRunId: string | null,
    waitOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const preCloseHook = makeCloseHook(
        'the client was closed while waiting for t=0 to apply staged parameters',
        'refused',
      );
      if (preCloseHook.isClosed()) {
        reject(preCloseHook.error());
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
      const midCloseHook = makeCloseHook(
        'the client was closed while waiting for t=0 to apply staged parameters',
        'unknown',
      );
      unregisterClose = midCloseHook.register(() => finish(() => reject(midCloseHook.error())));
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
    const targetActive = activeTarget();
    if (
      targetActive !== null &&
      (targetActive.run_id !== expectedRunId ||
        (expected !== null && targetActive.instance !== expected.instance))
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
    if (typeof intent.scenario === 'string' && intent.scenario.trim().length > 0) {
      throw actions.record(
        new ActionError(
          'staged-parameters-with-scenario',
          'staged Step-0 parameters cannot be combined with a scenario run: pass scenario overrides via intent.params instead, or clear staged parameters / run without a scenario (using runUntilMs + measure)',
          'refused',
        ),
      );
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

      const queued = await enqueueFrontVariables(low, grouped, refuseWriteForLink, getVariable, {
        ...(signal !== undefined ? { signal } : {}),
        ...(startOptions?.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
      });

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
      await withAbortSignal(actions.resume(target !== null ? { target } : undefined), signal);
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

  return {
    stagedParameters,
    recordCheckMetadata,
    stageParameters,
    clearStagedParameters,
    snapshotEntries,
    restoreEntries,
    ownsRun,
    ownsActiveRun,
    startWithStagedParameters,
  };
}
