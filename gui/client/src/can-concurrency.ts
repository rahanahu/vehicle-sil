import type { AbortSignalLike } from './abort-signal';
import { HttpError } from './http';

/** Maximum concurrent CAN REST queries allowed per client/page instance (§5.5). */
export const MAX_CONCURRENT_CAN_QUERIES = 2;

/** Distinct abort reason used when an older CAN REST query is superseded by a newer one. */
export const CAN_SUPERSEDED_ABORT = 'can-query-superseded';

/** Error thrown when an in-flight CAN REST query is aborted because a newer query superseded it. */
export class CanSupersededAbortError extends Error {
  readonly code = 'superseded';
  override readonly cause = CAN_SUPERSEDED_ABORT;

  constructor(message = 'CAN query superseded by newer request') {
    super(message);
    this.name = 'CanSupersededAbortError';
  }
}

/** Returns true when `error` represents an internal supersession abort (distinct from caller abort). */
export function isCanSupersededAbort(error: unknown): boolean {
  if (error instanceof CanSupersededAbortError || error === CAN_SUPERSEDED_ABORT) {
    return true;
  }
  if (typeof error === 'object' && error !== null) {
    const rec = error as { cause?: unknown; reason?: unknown };
    if (rec.cause === CAN_SUPERSEDED_ABORT || rec.reason === CAN_SUPERSEDED_ABORT) {
      return true;
    }
  }
  return false;
}

function isAbortLikeError(error: unknown): boolean {
  if (isCanSupersededAbort(error)) return true;
  if (error instanceof HttpError) {
    return error.status === 0 && error.statusText === 'aborted';
  }
  if (typeof error === 'object' && error !== null) {
    return (error as { name?: unknown }).name === 'AbortError';
  }
  return false;
}

function createCallerAbortError(signal: AbortSignalLike): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

interface GateEntry {
  readonly internalAc: AbortController;
  readonly combinedAc: AbortController;
  superseded: boolean;
  callerAborted: boolean;
}

/** Per-client FIFO concurrency gate bounding concurrent in-flight CAN REST queries. */
export interface CanConcurrencyGate {
  readonly maxConcurrent: number;
  readonly activeCount: number;
  run<T>(fn: (signal: AbortSignalLike) => Promise<T>, signal?: AbortSignalLike): Promise<T>;
  abortAll(reason?: unknown): void;
}

/**
 * Creates a per-client FIFO concurrency gate (default max 2 in-flight CAN REST queries).
 * When a new query starts while `maxConcurrent` queries are active, the oldest active query's
 * internal `AbortController` is immediately aborted with `CAN_SUPERSEDED_ABORT`.
 */
export function createCanConcurrencyGate(
  maxConcurrent = MAX_CONCURRENT_CAN_QUERIES,
): CanConcurrencyGate {
  const limit =
    Number.isFinite(maxConcurrent) && maxConcurrent >= 1 ? Math.floor(maxConcurrent) : 1;
  const inFlight: GateEntry[] = [];

  return {
    get maxConcurrent(): number {
      return limit;
    },
    get activeCount(): number {
      return inFlight.length;
    },
    run<T>(
      fn: (signal: AbortSignalLike) => Promise<T>,
      callerSignal?: AbortSignalLike,
    ): Promise<T> {
      if (callerSignal?.aborted) {
        return Promise.reject(createCallerAbortError(callerSignal));
      }

      const internalAc = new AbortController();
      const combinedAc = new AbortController();
      const entry: GateEntry = {
        internalAc,
        combinedAc,
        superseded: false,
        callerAborted: false,
      };

      const removeEntry = () => {
        const idx = inFlight.indexOf(entry);
        if (idx !== -1) inFlight.splice(idx, 1);
      };

      return new Promise<T>((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
          removeEntry();
          try {
            callerSignal?.removeEventListener('abort', onCallerAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
          internalAc.signal.removeEventListener('abort', onInternalAbort);
        };

        const abortError = (): unknown => {
          if (entry.superseded && !entry.callerAborted) {
            return new CanSupersededAbortError();
          }
          if (entry.callerAborted && callerSignal) {
            return createCallerAbortError(callerSignal);
          }
          const reason = combinedAc.signal.reason;
          if (reason instanceof Error) return reason;
          return createCallerAbortError(combinedAc.signal);
        };

        const settleOnAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(abortError());
        };

        const onCallerAbort = () => {
          entry.callerAborted = true;
          removeEntry();
          combinedAc.abort(callerSignal?.reason);
          queueMicrotask(settleOnAbort);
        };
        const onInternalAbort = () => {
          removeEntry();
          combinedAc.abort(internalAc.signal.reason);
          queueMicrotask(settleOnAbort);
        };

        try {
          callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
        } catch (error) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(error);
          }
          return;
        }
        if (settled || entry.callerAborted || callerSignal?.aborted) {
          entry.callerAborted = true;
          combinedAc.abort(callerSignal?.reason);
          settleOnAbort();
          return;
        }

        while (inFlight.length >= limit) {
          const oldest = inFlight.shift()!;
          oldest.superseded = true;
          oldest.internalAc.abort(CAN_SUPERSEDED_ABORT);
        }

        if (settled || entry.callerAborted || callerSignal?.aborted) {
          entry.callerAborted = true;
          combinedAc.abort(callerSignal?.reason);
          settleOnAbort();
          return;
        }

        internalAc.signal.addEventListener('abort', onInternalAbort, { once: true });
        inFlight.push(entry);

        let rawPromise: Promise<T>;
        try {
          rawPromise = Promise.resolve(fn(combinedAc.signal));
        } catch (error) {
          if (settled) return;
          settled = true;
          cleanup();
          if (entry.superseded && !entry.callerAborted && isAbortLikeError(error)) {
            reject(new CanSupersededAbortError());
          } else {
            reject(error);
          }
          return;
        }

        rawPromise.then(
          (value) => {
            if (settled) return;
            if (combinedAc.signal.aborted) {
              settleOnAbort();
              return;
            }
            settled = true;
            cleanup();
            resolve(value);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (entry.superseded && !entry.callerAborted && isAbortLikeError(error)) {
              reject(new CanSupersededAbortError());
              return;
            }
            reject(error);
          },
        );
      });
    },
    abortAll(reason?: unknown): void {
      while (inFlight.length > 0) {
        const entry = inFlight.shift()!;
        entry.internalAc.abort(reason);
      }
    },
  };
}
