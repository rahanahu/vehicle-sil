// Sequential multi-run parameter sweep engine (`front.sweep()`), built on `RunHandle`. Internal module.
import type { GuiClient } from './client';
import { actionError } from './front-actions';
import { validateRunUntilMs } from './time-validation';
import { mergeStagedParameters } from './front-staged';
import {
  type AbortSignalLike,
  ActionError,
  copyLaunchIntent,
  type Front,
  type FrontResult,
  type FrontStatus,
  type Intent,
  readStartPaused,
  type RunHandle,
  type RunVariable,
  type SweepCase,
  type SweepCaseResult,
  type SweepOptions,
} from './front-types';
import { refOf } from './front-variable';
import { type CloseWaitHook, TIMER_MAX_MS, withAbortSignal } from './front-wait';
import { sameRunTarget, type RunTarget } from './session';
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
  readonly answerTimeoutMs: number;
  readonly makeCloseHook: (message: string, outcome: 'refused' | 'unknown') => CloseWaitHook;
}

interface CollectedSweepEntry {
  readonly key: string;
  readonly ref: VariableRef;
  readonly handle: RunVariable;
}

function waitCollectedSettled(
  ctx: FrontSweepContext,
  entries: readonly CollectedSweepEntry[],
  targetMs: number,
  minFrameGen: number,
  expectedTarget: RunTarget,
  waitOptions?: { signal?: AbortSignalLike; timeoutMs?: number },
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
      if (cond.kind === 'unavailable' && (cond.status === 'failed' || cond.status === 'ended')) {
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
      const curTarget = low.session.currentTarget();
      if (curTarget !== null && !sameRunTarget(curTarget, expectedTarget)) {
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
      const session = low.session.session.get();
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
  expectedTarget: RunTarget,
  waitOptions?: { signal?: AbortSignalLike; timeoutMs?: number },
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
      const curTarget = low.session.currentTarget();
      if (curTarget !== null && !sameRunTarget(curTarget, expectedTarget)) {
        // Another run already replaced this finished run; its finalization is already past.
        finish(() => resolve());
        return;
      }
      const session = low.session.session.get();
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

function detailRunIdOf(error: ActionError): string | null {
  const d = error.detail;
  if (typeof d === 'object' && d !== null) {
    const rid = (d as Record<string, unknown>)['run_id'];
    if (typeof rid === 'string' && rid.length > 0) return rid;
    const t = (d as Record<string, unknown>)['target'];
    if (typeof t === 'object' && t !== null) {
      const trid = (t as Record<string, unknown>)['run_id'];
      if (typeof trid === 'string' && trid.length > 0) return trid;
    }
  }
  return null;
}

export async function runFrontSweep<T = unknown>(
  ctx: FrontSweepContext,
  cases: readonly SweepCase<T>[],
  sweepOptions?: SweepOptions,
): Promise<SweepCaseResult<T>[]> {
  if (!Array.isArray(cases)) {
    throw new ActionError('invalid-argument', 'cases must be an array', 'refused');
  }
  let baseIntent: Intent = {};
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
    if (sweepOptions.intent !== undefined) {
      if (
        typeof sweepOptions.intent !== 'object' ||
        sweepOptions.intent === null ||
        Array.isArray(sweepOptions.intent)
      ) {
        throw new ActionError('invalid-argument', 'options.intent must be an object', 'refused');
      }
      baseIntent = copyLaunchIntent(sweepOptions.intent);
      readStartPaused(baseIntent.start_paused, false);
    }
  }
  const signal = sweepOptions?.signal;
  if (signal?.aborted) {
    throw new ActionError('aborted', 'the sweep was aborted before it started', 'unknown');
  }

  type CaseIntentSnapshot =
    | { readonly ok: true; readonly intent: Intent }
    | { readonly ok: false; readonly error: unknown };
  const plannedCases = Array.from(cases, (item) => {
    let intentSnap: CaseIntentSnapshot;
    try {
      intentSnap = { ok: true, intent: copyLaunchIntent(item.intent ?? {}) };
    } catch (error: unknown) {
      intentSnap = { ok: false, error };
    }
    return { item, intentSnap };
  });

  const { front, low, makeCloseHook } = ctx;
  const measureCloseHook = makeCloseHook('the client was closed during sweep', 'unknown');
  const results: SweepCaseResult<T>[] = [];

  for (let index = 0; index < plannedCases.length; index++) {
    if (signal?.aborted) {
      throw new ActionError('aborted', 'the sweep was aborted', 'unknown');
    }
    const { item, intentSnap } = plannedCases[index]!;
    const name = item.name ?? `case-${index}`;
    const caseFile = item.file ?? sweepOptions?.file;
    let run: RunHandle | null = null;
    const preWatchUnsubs: (() => void)[] = [];
    const caseUnsubs: (() => void)[] = [];
    const collectedVars: CollectedSweepEntry[] = [];
    const collectSpecs: { key: string; ref: VariableRef }[] = [];

    const readCollected = (): Record<string, VariableValue> => {
      const out: Record<string, VariableValue> = {};
      for (const entry of collectedVars) {
        out[entry.key] = entry.handle.get().value;
      }
      return out;
    };

    const bindCollectedToRun = (activeRun: RunHandle) => {
      for (const spec of collectSpecs) {
        const handle = activeRun.variable(spec.ref);
        caseUnsubs.push(handle.subscribe(() => undefined));
        collectedVars.push({ key: spec.key, ref: spec.ref, handle });
      }
      for (const off of preWatchUnsubs) off();
      preWatchUnsubs.length = 0;
    };

    let caseResult: SweepCaseResult<T>;
    try {
      const mergedParams = mergeStagedParameters(sweepOptions?.parameters, item.parameters);
      if (item.collect && item.collect.length > 0) {
        for (const rawRef of item.collect) {
          const ref = refOf(rawRef);
          const key = `${ref.peer}.${ref.name}`;
          collectSpecs.push({ key, ref });
          // Pre-watch so values arriving before start() returns are not missed.
          preWatchUnsubs.push(front.variable(ref).subscribe(() => undefined));
        }
      }
      if (!intentSnap.ok) {
        throw intentSnap.error;
      }
      const mergedIntent: Intent = {
        ...baseIntent,
        ...intentSnap.intent,
      };
      const waitOpts = {
        ...(signal !== undefined ? { signal } : {}),
        ...(sweepOptions?.timeoutMs !== undefined ? { timeoutMs: sweepOptions.timeoutMs } : {}),
      };

      let runResult: FrontResult;
      let output: T | undefined;
      let values: Record<string, VariableValue>;

      if (item.runUntilMs !== undefined) {
        const checked = validateRunUntilMs(
          item.runUntilMs,
          low.limits.get().step_ms_max,
          `case '${name}': runUntilMs`,
        );
        if (!checked.ok) {
          throw new ActionError('invalid-argument', checked.message, 'refused');
        }
        const startIntent: Intent =
          mergedIntent.start_paused === undefined
            ? { ...mergedIntent, start_paused: true }
            : mergedIntent;
        run = await front.run.start(startIntent, {
          ...(caseFile !== undefined ? { file: caseFile } : {}),
          ...(mergedParams !== undefined ? { parameters: mergedParams } : {}),
          waitUntil: 'ready',
          ...waitOpts,
        });
        bindCollectedToRun(run);
        const stagedAppliedPromise = run.staged_operation
          ? run.staged_operation.applied({ ...waitOpts, allowPausedWait: true })
          : null;
        stagedAppliedPromise?.catch(() => undefined);
        const minFrameGen = currentValuesFrameGen(low.variables);
        const runUntilPromise = run.time.runUntil(item.runUntilMs, waitOpts);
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
            run.target,
            waitOpts,
          );
        }
        values = readCollected();
        if (item.measure) {
          output = await withAbortSignal(
            Promise.resolve(item.measure(front, { index, name, run_id: run.run_id, run })),
            signal,
            measureCloseHook,
          );
        }
        const st = run.status.get().state;
        if (st === 'replaced') {
          throw new ActionError(
            'session-changed',
            'another run replaced the sweep case run before it could be stopped',
            'unknown',
          );
        }
        if (st !== 'ended' && st !== 'crashed') {
          await withAbortSignal(run.stop(), signal);
        }
        runResult = await run.done(waitOpts);
        await waitSessionFinalized(ctx, run.target, waitOpts);
      } else {
        run = await front.run.start(mergedIntent, {
          ...(caseFile !== undefined ? { file: caseFile } : {}),
          ...(mergedParams !== undefined ? { parameters: mergedParams } : {}),
          waitUntil: 'accepted',
          ...waitOpts,
        });
        bindCollectedToRun(run);
        const stagedAppliedPromise = run.staged_operation
          ? run.staged_operation.applied({ ...waitOpts, allowPausedWait: true })
          : null;
        stagedAppliedPromise?.catch(() => undefined);
        if (stagedAppliedPromise) {
          const [doneResult] = await Promise.all([run.done(waitOpts), stagedAppliedPromise]);
          runResult = doneResult;
        } else {
          runResult = await run.done(waitOpts);
        }
        await waitSessionFinalized(ctx, run.target, waitOpts);
        values = readCollected();
        if (item.measure) {
          output = await withAbortSignal(
            Promise.resolve(item.measure(front, { index, name, run_id: run.run_id, run })),
            signal,
            measureCloseHook,
          );
        }
      }

      caseResult = {
        index,
        name,
        run_id: run.run_id,
        ok: runResult.ok,
        result: runResult,
        timeline_url: run.timeline_url,
        values,
        output,
        error: null,
      };
    } catch (error: unknown) {
      const err = signal?.aborted
        ? new ActionError('aborted', 'the sweep was aborted', 'unknown')
        : actionError(error);
      if (run !== null) {
        const st = run.status.get().state;
        if (st !== 'ended' && st !== 'crashed' && st !== 'replaced') {
          if (signal?.aborted) {
            void run.stop().catch(() => undefined);
          } else {
            await run.stop().catch(() => undefined);
          }
        }
        if (
          !signal?.aborted &&
          sweepOptions?.continueOnError &&
          run.status.get().state !== 'replaced' &&
          run.status.get().state !== 'ended' &&
          run.status.get().state !== 'crashed'
        ) {
          await run
            .done(
              sweepOptions?.timeoutMs !== undefined ? { timeoutMs: sweepOptions.timeoutMs } : {},
            )
            .catch(() => undefined);
        }
      }
      if (signal?.aborted || !sweepOptions?.continueOnError) {
        throw err;
      }
      caseResult = {
        index,
        name,
        run_id: run?.run_id ?? detailRunIdOf(err),
        ok: false,
        result: null,
        timeline_url: run?.timeline_url ?? null,
        values: readCollected(),
        output: undefined,
        error: err,
      };
    } finally {
      for (const off of preWatchUnsubs) off();
      preWatchUnsubs.length = 0;
      for (const off of caseUnsubs) off();
      caseUnsubs.length = 0;
    }
    results.push(caseResult);
    sweepOptions?.onCaseDone?.(caseResult);
  }
  return results;
}
