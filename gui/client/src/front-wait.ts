// Waiting and observation primitives (`watch`, `until`, `waitUntil`, `withAbortSignal`) used by front.ts,
// front-staged.ts, and front-sweep.ts. Internal module; public exports are re-exported from front.ts.
import {
  type AbortSignalLike,
  ActionError,
  Reason,
  UntilOptions,
  type WatchCallOptions,
} from './front-types';
import { type BatchCoordinator, observableBatchOf } from './client';
import { isAbortSignalLike } from './variables';
import { Readable } from './values';

export const UNTIL_OPTION_FIELDS = new Set(['timeoutMs', 'signal', 'failIf']);
const WATCH_OPTION_FIELDS = new Set(['signal']);
export const TIMER_MAX_MS = 2_147_483_647;

export interface CloseWaitHook {
  isClosed(): boolean;
  register(cancel: () => void): () => void;
  error(): ActionError;
}

export function withAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignalLike,
  closeHook?: CloseWaitHook,
): Promise<T> {
  if (!signal && !closeHook) return promise;
  if (closeHook?.isClosed()) {
    promise.catch(() => undefined);
    return Promise.reject(closeHook.error());
  }
  if (signal?.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new ActionError('aborted', 'the operation was aborted', 'unknown'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let unregisterClose: (() => void) | undefined;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      unregisterClose?.();
      unregisterClose = undefined;
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ActionError('aborted', 'the operation was aborted', 'unknown'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (closeHook) {
      unregisterClose = closeHook.register(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(closeHook.error());
      });
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function validateWatchOptions(options: unknown): { readonly signal?: AbortSignalLike } {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError('invalid-argument', 'the options of watch must be an object', 'refused');
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !WATCH_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of watch have ${unknown.join(', ')}, which watch does not know: the fields are ${[...WATCH_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  return signal !== undefined ? { signal } : {};
}

/** Calls `fn` now and each time the value changes. Returns the function that stops it. */
export function watch<T>(
  source: Readable<T>,
  fn: (value: T) => void,
  options?: WatchCallOptions,
): () => void;
export function watch<const T extends readonly [unknown, ...unknown[]]>(
  sources: { readonly [K in keyof T]: Readable<T[K]> },
  fn: (...values: T) => void,
  options?: WatchCallOptions,
): () => void;
export function watch<T>(
  sources: readonly Readable<T>[],
  fn: (...values: T[]) => void,
  options?: WatchCallOptions,
): () => void;
export function watch(
  source: Readable<unknown> | readonly Readable<unknown>[],
  fn: (...values: never[]) => void,
  options?: WatchCallOptions,
): () => void {
  const { signal } = validateWatchOptions(options);
  if (signal?.aborted) {
    return () => undefined;
  }
  const list = Array.isArray(source)
    ? (source as readonly Readable<unknown>[])
    : [source as Readable<unknown>];
  const call = fn as (...values: unknown[]) => void;
  let stopped = false;
  const stops: (() => void)[] = [];
  const onAbort = () => stopAll();
  const stopAll = (): void => {
    if (stopped) return;
    stopped = true;
    if (signal) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
    }
    const listToStop = stops.splice(0, stops.length);
    for (const stop of listToStop) stop();
  };
  const batches = new Set<BatchCoordinator>();
  if (list.length > 1) {
    for (const s of list) {
      const b = observableBatchOf(s);
      if (b) batches.add(b);
    }
  }
  const invoke = () => {
    if (stopped) return;
    call(...list.map((s) => s.get()));
  };
  const onSourceChange = () => {
    if (stopped) return;
    if (batches.size > 0) {
      let deferred = false;
      for (const b of batches) {
        if (b.isDeferring() || b.isPublishing()) {
          b.scheduleCompound(invoke);
          deferred = true;
        }
      }
      if (deferred) return;
    }
    invoke();
  };
  try {
    for (const b of batches) {
      stops.push(b.trackSubscriber());
    }
    const handler = batches.size > 0 ? onSourceChange : invoke;
    for (const s of list) {
      stops.push(s.subscribe(handler));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    invoke();
  } catch (error) {
    stopAll();
    throw error;
  }
  return stopAll;
}

/**
 * Formats the most recently observed `until()` value concisely for timeout error messages.
 */
export function describeObservedValue(value: unknown): string {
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

export function validateUntilOptions<T>(
  options: unknown,
  label: string,
): UntilOptions<T> | ActionError {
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

export function toFailIfError(value: unknown): ActionError | null {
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

export function waitUntil<T>(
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
