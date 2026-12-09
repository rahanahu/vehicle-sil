// Sequential multi-run parameter sweep engine (`front.sweep()`). Internal module.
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
import { type CloseWaitHook, withAbortSignal } from './front-wait';
import type { RunAck } from './protocol';
import type { Readable } from './values';
import { isAbortSignalLike, type VariableValue } from './variables';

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
  readonly status: Readable<FrontStatus>;
  readonly timelineUrl: Readable<string | null>;
  readonly actions: Pick<FrontActions, 'stop'>;
  readonly staged: StagedParameterController;
  readonly makeCloseHook: (message: string, outcome: 'refused' | 'unknown') => CloseWaitHook;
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

  const { front, status, timelineUrl, actions, staged, makeCloseHook } = ctx;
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
      const collectedVars: { key: string; handle: ReturnType<Front['variable']> }[] = [];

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
            collectedVars.push({ key, handle });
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
          const stagedAppliedPromise = pendingStagedOp ? pendingStagedOp.applied(waitOpts) : null;
          stagedAppliedPromise?.catch(() => undefined);
          await front.run.ready(waitOpts);
          const runUntilPromise = withAbortSignal(
            front.time.runUntil(item.runUntilMs, ownedRun ?? undefined),
            signal,
          );
          if (stagedAppliedPromise) {
            await Promise.all([runUntilPromise, stagedAppliedPromise]);
          } else {
            await runUntilPromise;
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
          await withAbortSignal(front.run.stop(), signal);
          runResult = await front.run.done(waitOpts);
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
          const stagedAppliedPromise = pendingStagedOp ? pendingStagedOp.applied(waitOpts) : null;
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
