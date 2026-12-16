// Sequential multi-run parameter sweep engine (`front.sweep()`). Internal module.
import type { GuiClient } from './client';
import { FrontActions, actionError } from './front-actions';
import { type StagedParameterController, isActiveRunState } from './front-staged';
import {
  ActionError,
  type Front,
  type FrontResult,
  type FrontStatus,
  type Intent,
  type SweepCase,
  type SweepCaseResult,
  type SweepOptions,
} from './front-types';
import { refOf } from './front-variable';
import { type CloseWaitHook, TIMER_MAX_MS, withAbortSignal } from './front-wait';
import type { RunAck } from './protocol';
import type { Readable } from './values';
import {
  currentValuesFrameGen,
  isAbortSignalLike,
  pausedSettlementFor,
  readingFrameGenFor,
  subscribeValuesSettlement,
  type VariableRef,
  type VariableValue,
} from './variables';

export const SWEEP_OPTION_FIELDS = new Set([
  'file',
  'intent',
  'parameters',
  'signal',
  'timeoutMs',
  'continueOnError',
  'onCaseDone',
]);

export interface FrontSweepContext {
  readonly front: Front;
  readonly low: GuiClient;
  readonly status: Readable<FrontStatus>;
  readonly timelineUrl: Readable<string | null>;
  readonly actions: Pick<FrontActions, 'stop'>;
  readonly staged: StagedParameterController;
  readonly answerTimeoutMs: number;
  readonly makeCloseHook: (message: string, outcome: 'refused' | 'unknown') => CloseWaitHook;
}

interface CollectedSweepEntry {
  readonly key: string;
  readonly ref: VariableRef;
  readonly handle: ReturnType<Front['variable']>;
}

function waitCollectedSettled(
  ctx: FrontSweepContext,
  entries: readonly CollectedSweepEntry[],
  targetMs: number,
  minFrameGen: number,
  expectedRunId: string | null,
  waitOptions?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  if (entries.length === 0) return Promise.resolve();
  const { low, status, answerTimeoutMs, makeCloseHook } = ctx;
  return new Promise<void>((resolve, reject) => {
    const closeHook = makeCloseHook(
      'the client was closed while waiting for collected values to settle',
      'unknown',
    );
    if (closeHook.isClosed()) {
      reject(closeHook.error());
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
    const isEntrySettled = (entry: CollectedSweepEntry): boolean => {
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
    unregisterClose = closeHook.register(() => finish(() => reject(closeHook.error())));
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
}

function waitSessionFinalized(
  ctx: FrontSweepContext,
  expectedRunId: string | null,
  waitOptions?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  const { low, status, answerTimeoutMs, makeCloseHook } = ctx;
  return new Promise<void>((resolve, reject) => {
    const closeHook = makeCloseHook(
      'the client was closed while waiting for the run session to finalize',
      'unknown',
    );
    if (closeHook.isClosed()) {
      reject(closeHook.error());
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
    unregisterClose = closeHook.register(() => finish(() => reject(closeHook.error())));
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
}

export async function runFrontSweep<T = unknown>(
  ctx: FrontSweepContext,
  cases: readonly SweepCase<T>[],
  sweepOptions?: SweepOptions,
): Promise<SweepCaseResult<T>[]> {
  if (!Array.isArray(cases)) {
    throw new ActionError('invalid-argument', 'cases must be an array', 'refused');
  }
  if (sweepOptions !== undefined) {
    if (typeof sweepOptions !== 'object' || sweepOptions === null || Array.isArray(sweepOptions)) {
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
      throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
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

  const { front, low, status, timelineUrl, actions, staged, makeCloseHook } = ctx;
  const measureCloseHook = makeCloseHook('the client was closed during sweep', 'unknown');
  const savedStaged = staged.snapshotEntries();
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
      const collectedVars: CollectedSweepEntry[] = [];

      const readCollected = (): Record<string, VariableValue> => {
        const out: Record<string, VariableValue> = {};
        for (const entry of collectedVars) {
          out[entry.key] = entry.handle.get().value;
        }
        return out;
      };

      try {
        staged.clearStagedParameters();
        if (sweepOptions?.parameters !== undefined) {
          staged.stageParameters(sweepOptions.parameters);
        }
        if (item.parameters !== undefined) {
          staged.stageParameters(item.parameters);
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
          ...(sweepOptions?.timeoutMs !== undefined ? { timeoutMs: sweepOptions.timeoutMs } : {}),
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
          const pendingStagedOp = await staged.startWithStagedParameters(startIntent, {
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
            ? pendingStagedOp.applied({ ...waitOpts, allowPausedWait: true })
            : null;
          stagedAppliedPromise?.catch(() => undefined);
          await front.run.ready(waitOpts);
          const minFrameGen = currentValuesFrameGen(low.variables);
          const runUntilPromise = front.time.runUntil(item.runUntilMs, {
            ...(ownedRun ? { target: ownedRun } : {}),
            ...(signal !== undefined ? { signal } : {}),
            ...(sweepOptions?.timeoutMs !== undefined ? { timeoutMs: sweepOptions.timeoutMs } : {}),
          });
          let stepWindow: Awaited<typeof runUntilPromise>;
          if (stagedAppliedPromise) {
            [stepWindow] = await Promise.all([runUntilPromise, stagedAppliedPromise]);
          } else {
            stepWindow = await runUntilPromise;
          }
          const targetMs = stepWindow.to_ms;
          if (collectedVars.length > 0) {
            await waitCollectedSettled(
              ctx,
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
              measureCloseHook,
            );
          }
          if (ownedRun !== null && !staged.ownsRun(ownedRun, null)) {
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
          await waitSessionFinalized(ctx, caseRunId, waitOpts);
        } else {
          const pendingStagedOp = await staged.startWithStagedParameters(mergedIntent, {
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
            ? pendingStagedOp.applied({ ...waitOpts, allowPausedWait: true })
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
          await waitSessionFinalized(ctx, caseRunId, waitOpts);
          values = readCollected();
          if (item.measure) {
            output = await withAbortSignal(
              Promise.resolve(item.measure(front, { index, name, runId: caseRunId })),
              signal,
              measureCloseHook,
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
          if (staged.ownsActiveRun(ownedRun, err)) {
            if (signal?.aborted) {
              void actions.stop().catch(() => undefined);
            } else {
              await actions.stop().catch(() => undefined);
            }
          }
          if (
            !signal?.aborted &&
            sweepOptions?.continueOnError &&
            staged.ownsRun(ownedRun, err) &&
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
                        s.run_id !== null && s.run_id !== expectedRunId ? 'session-changed' : null,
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
    staged.restoreEntries(savedStaged);
  }
}
