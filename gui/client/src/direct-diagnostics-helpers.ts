/**
 * Shared types and pure validation/helper utilities for `createDirectDiagnostics`
 * (`gui/client/src/direct-diagnostics.ts`).
 */

import type { AbortSignalLike } from './abort-signal';
import { ActionError, type FrontStatus } from './front-types';
import type {
  DirectCandidate,
  DirectChannel,
  DirectRequestOptions,
  DirectStarted,
  DirectStopResponse,
  DirectTarget,
} from './protocol-public';
import type { RunTarget } from './run-target';
import type { Readable, SubscribeOptions } from './values';

/** Captured pin of the currently displayed stop targets (direct targets + optional active SIL Run). */
export interface DirectStopPlan {
  readonly key: string;
  readonly instance: string;
  readonly targets: readonly string[];
  readonly run: Readonly<RunTarget> | null;
}

/** One-shot channel selection returned by `prepare()`, pinned to the server instance that issued it. */
export interface DirectPreparedChoice {
  readonly instance: string;
  readonly candidate: Readonly<DirectCandidate>;
  readonly preparation: {
    readonly version: string;
    readonly peer: string;
    readonly channels: readonly Readonly<DirectChannel>[];
  };
}

/** Options accepted by `DirectDiagnosticsController.start()`. */
export interface DirectStartOptions extends DirectRequestOptions {
  /** Optional expected preparation version to guard against stale UI bindings. */
  readonly version?: string | undefined;
}

/** Options accepted by `DirectDiagnosticsController.stopAll()`. */
export interface DirectStopAllOptions extends DirectRequestOptions {
  /** Also stop the pinned active SIL Run in parallel (default: false). */
  readonly includeRun?: boolean | undefined;
  /** Pin captured from `snapshot.stopPlan` to ensure the user stops exactly what was shown. */
  readonly plan?: DirectStopPlan | undefined;
}

/** Per-call outcome returned by `DirectDiagnosticsController.stopAll()`. */
export interface DirectStopOutcome {
  readonly instance: string;
  readonly requestedTargets: readonly string[];
  readonly runTarget: Readonly<RunTarget> | null;
  readonly runIncluded: boolean;
  /** True only when `front.run.stop` resolved cleanly for the pinned Run. */
  readonly runStopped: boolean;
  readonly runError: ActionError | null;
  /** Confirmed per-target response from `POST api/direct/stop-all`, or `null` if the call failed. */
  readonly direct: DirectStopResponse | null;
  readonly directError: ActionError | null;
  /**
   * True only when `POST api/direct/stop-all` succeeded AND every requested target reported
   * `release === 'released'`. Never treats stop-request acceptance (`request === 'sent'`) as release.
   */
  readonly allDirectReleased: boolean;
}

/** Why the controller most recently refreshed direct diagnostic state. */
export type DirectRefreshTrigger = 'open' | 'manual' | 'action' | 'reconnect';

/** Immutable snapshot published by `createDirectDiagnostics()`. */
export interface DirectDiagnosticsSnapshot {
  readonly open: boolean;
  readonly closed: boolean;
  /** True when the underlying `Front` WebSocket link is synced (`link === 'online'`). */
  readonly ready: boolean;
  /**
   * True when mutating operations (`prepare`, `start`, `stopAll`) may be issued against the shown view:
   * link is online, status is fresh and un-stale, no stop is in progress, and `candidates.instance`,
   * `status.instance`, and the live session instance (when known) all match.
   */
  readonly current: boolean;
  /** Server instance reported by the latest `candidates()` response, or `null` if unloaded. */
  readonly instance: string | null;
  readonly candidates: readonly DirectCandidate[];
  readonly status: {
    readonly instance: string;
    readonly targets: readonly Readonly<DirectTarget>[];
  } | null;
  readonly targets: readonly DirectTarget[];
  readonly prepared: DirectPreparedChoice | null;
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly awaitingStatus: boolean;
  readonly preparing: boolean;
  readonly starting: boolean;
  readonly stopping: boolean;
  readonly stale: boolean;
  /** Epoch ms of the most recent successful `status()` response, or `null` if none yet. */
  readonly lastUpdatedAt: number | null;
  readonly lastRefreshTrigger: DirectRefreshTrigger | null;
  readonly lastError: ActionError | null;
  readonly lastStop: DirectStopOutcome | null;
  /** Current exact displayed stop target set, or `null` when nothing is displayed to stop. */
  readonly stopPlan: DirectStopPlan | null;
}

/** Options for `createDirectDiagnostics()`. */
export interface DirectDiagnosticsOptions {
  /** Start opened and trigger an initial on-demand `load()` (default: false). */
  readonly open?: boolean | undefined;
  /** Automatically close the controller when aborted. */
  readonly signal?: AbortSignalLike | undefined;
}

/** On-demand Direct Vector XL diagnostics UI controller bound to an existing `Front`. */
export interface DirectDiagnosticsController extends Readable<DirectDiagnosticsSnapshot> {
  get(): DirectDiagnosticsSnapshot;
  subscribe(
    listener: (snapshot: DirectDiagnosticsSnapshot) => void,
    options?: SubscribeOptions,
  ): () => void;
  /** Opens or collapses the diagnostics view. Opening loads candidates + status; collapsing cancels preparation and suppresses reconnect fetches. */
  setOpen(open: boolean): Promise<DirectDiagnosticsSnapshot>;
  /** Reloads approved candidates and active direct targets (manual refresh). */
  load(options?: DirectRequestOptions): Promise<DirectDiagnosticsSnapshot>;
  /** Refreshes active direct targets without reloading candidates (manual refresh). */
  refresh(options?: DirectRequestOptions): Promise<DirectDiagnosticsSnapshot>;
  /** Runs live discovery for one approved candidate (`POST api/direct/prepare`). */
  prepare(
    candidate: DirectCandidate,
    options?: DirectRequestOptions,
  ): Promise<DirectPreparedChoice>;
  /** Cancels any in-flight or displayed one-shot preparation without sending HTTP requests. */
  cancel(): void;
  /** Consumes the current one-shot preparation once, starts the chosen channel, and refreshes status. */
  start(channelId: string, options?: DirectStartOptions): Promise<DirectStarted>;
  /** Stops the exact displayed direct targets (and optionally the pinned SIL Run in parallel), then refreshes status. */
  stopAll(options?: DirectStopAllOptions): Promise<DirectStopOutcome>;
  /** Permanently unsubscribes from `Front` and aborts in-flight read/prepare requests. */
  close(): void;
}

export function toActionError(error: unknown, fallbackCode = 'unknown'): ActionError {
  if (error instanceof ActionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ActionError(fallbackCode, message || fallbackCode, 'unknown');
}

export function abortedActionError(
  signal: AbortSignalLike | undefined,
  fallbackMessage: string,
): ActionError {
  const reason = signal?.reason;
  if (reason instanceof ActionError) return reason;
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : typeof reason === 'string' && reason
        ? reason
        : fallbackMessage;
  return new ActionError('aborted', message, 'refused');
}

export function linkAbortSignals(callerSignal: AbortSignalLike | undefined): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  if (!callerSignal) {
    return { controller, cleanup: () => undefined };
  }
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
    return { controller, cleanup: () => undefined };
  }
  const onAbort = () => controller.abort(callerSignal.reason);
  callerSignal.addEventListener('abort', onAbort, { once: true });
  return {
    controller,
    cleanup: () => callerSignal.removeEventListener('abort', onAbort),
  };
}

export function activeRunTarget(status: FrontStatus): Readonly<RunTarget> | null {
  if (!status.target) return null;
  if (status.run === 'none' || status.run === 'ended' || status.run === 'crashed') return null;
  return Object.freeze({ instance: status.target.instance, run_id: status.target.run_id });
}

export function buildStopPlan(
  status: DirectDiagnosticsSnapshot['status'],
  run: Readonly<RunTarget> | null,
): DirectStopPlan | null {
  if (!status) return null;
  const targets = status.targets.map((t) => t.target);
  if (!run && targets.length === 0) return null;
  const instance = status.instance;
  return Object.freeze({
    key: JSON.stringify([instance, run, targets]),
    instance,
    targets: Object.freeze(targets),
    run,
  });
}

export function isSameDirectCandidate(a: DirectCandidate, b: DirectCandidate): boolean {
  return a.id === b.id && a.version === b.version && a.label === b.label;
}

export function validateDirectOptions(
  rawOptions: unknown,
  label: string,
): DirectRequestOptions | ActionError {
  if (rawOptions === undefined) return {};
  if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
    return new ActionError('invalid-argument', `${label} options must be an object`, 'refused');
  }
  const opts = rawOptions as Record<string, unknown>;
  const { timeoutMs, signal } = opts;
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return new ActionError(
        'invalid-argument',
        'timeoutMs must be a positive finite number',
        'refused',
      );
    }
  }
  if (signal !== undefined) {
    if (
      typeof signal !== 'object' ||
      signal === null ||
      typeof (signal as AbortSignalLike).addEventListener !== 'function' ||
      typeof (signal as AbortSignalLike).removeEventListener !== 'function'
    ) {
      return new ActionError('invalid-argument', 'signal must be an AbortSignal', 'refused');
    }
    if ((signal as AbortSignalLike).aborted) {
      return abortedActionError(signal as AbortSignalLike, `${label} was aborted before send`);
    }
  }
  return {
    ...(timeoutMs !== undefined ? { timeoutMs: timeoutMs as number } : {}),
    ...(signal !== undefined ? { signal: signal as AbortSignalLike } : {}),
  };
}
