/**
 * On-demand Direct Vector XL diagnostics controller (`@vehicle-sil/gui-client/ui`).
 *
 * Reuses `Front.direct` (backed by `DirectXlOwner` + `DirectCatalog` HTTP endpoints) without adding
 * periodic polling timers, WebSocket protocol extensions, or shadow backend state.
 *
 * Refresh triggers (on-demand only):
 * 1. Panel open (`setOpen(true)` or `{ open: true }`)
 * 2. User action completion (`start()` or `stopAll()`, whether succeeded or failed)
 * 3. Manual refresh (`load()` or `refresh()`)
 * 4. Reconnect or server-instance change while `open === true`
 */

import type { AbortSignalLike } from './abort-signal';
import { clientErrorSink } from './client';
import { isFrontClosed, tryGetLowClient } from './front-low';
import { ActionError, type Front, type FrontStatus } from './front-types';
import type {
  DirectCandidate,
  DirectChannel,
  DirectRequestOptions,
  DirectStarted,
  DirectStopResponse,
  DirectTarget,
} from './protocol-public';
import type { RunTarget } from './run-target';
import { sessionHelloResyncSeq } from './session';
import type { Readable, SubscribeOptions } from './values';
import { Writable, validateSubscribeOptions } from './values';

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

function toActionError(error: unknown, fallbackCode = 'unknown'): ActionError {
  if (error instanceof ActionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ActionError(fallbackCode, message || fallbackCode, 'unknown');
}

function abortedActionError(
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

function linkAbortSignals(callerSignal: AbortSignalLike | undefined): {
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

function activeRunTarget(status: FrontStatus): Readonly<RunTarget> | null {
  if (!status.target) return null;
  if (status.run === 'none' || status.run === 'ended' || status.run === 'crashed') return null;
  return Object.freeze({ instance: status.target.instance, run_id: status.target.run_id });
}

function buildStopPlan(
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

function isSameDirectCandidate(a: DirectCandidate, b: DirectCandidate): boolean {
  return a.id === b.id && a.version === b.version && a.label === b.label;
}

/**
 * Creates an on-demand Direct Vector XL diagnostics controller bound to an existing `Front`.
 *
 * Fetches state only on panel open, user action completion (`start`/`stopAll`), manual refresh
 * (`load`/`refresh`), and reconnect while open. Adds no polling timers and no WebSocket traffic.
 */
export function createDirectDiagnostics(
  front: Front,
  options?: DirectDiagnosticsOptions,
): DirectDiagnosticsController {
  if (typeof front !== 'object' || front === null || typeof front.direct !== 'object') {
    throw new ActionError(
      'invalid-argument',
      'createDirectDiagnostics requires a Front instance',
      'refused',
    );
  }
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new ActionError(
      'invalid-argument',
      'createDirectDiagnostics options must be an object',
      'refused',
    );
  }
  if (options?.open !== undefined && typeof options.open !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.open must be a boolean', 'refused');
  }

  const low = tryGetLowClient(front);
  const readSessionInstance = (): string | null =>
    low?.session.currentInstance() ?? front.status.get().target?.instance ?? null;
  const readHelloSeq = (): number | null => (low ? sessionHelloResyncSeq(low.session) : null);

  let open = false;
  let closed = false;
  let instance: string | null = null;
  let candidates: readonly DirectCandidate[] = Object.freeze([]);
  let status: DirectDiagnosticsSnapshot['status'] = null;
  let prepared: DirectPreparedChoice | null = null;
  let loading = false;
  let refreshing = false;
  let awaitingStatus = true;
  let preparing = false;
  let starting = false;
  let stopping = false;
  let stale = false;
  let lastUpdatedAt: number | null = null;
  let lastRefreshTrigger: DirectRefreshTrigger | null = null;
  let lastError: ActionError | null = null;
  let lastStop: DirectStopOutcome | null = null;

  let candidatesSeq = 0;
  let statusSeq = 0;
  let prepareGen = 0;
  let candidatesAc: AbortController | null = null;
  let statusAc: AbortController | null = null;
  let prepareAc: AbortController | null = null;

  let prevOnline = front.status.get().link === 'online';
  let hasBeenOnline = prevOnline;
  let lastOnlineHelloSeq: number | null = prevOnline ? readHelloSeq() : null;
  let lastOnlineInstance: string | null = prevOnline ? readSessionInstance() : null;
  let loadedAtHelloSeq: number | null = null;

  const computeSnapshot = (): DirectDiagnosticsSnapshot => {
    const frontStatus = front.status.get();
    const ready = !closed && frontStatus.link === 'online';
    const sessionInstance = readSessionInstance();
    const instanceMatchesSession = sessionInstance === null || sessionInstance === instance;
    const current =
      ready &&
      !stale &&
      !stopping &&
      !awaitingStatus &&
      instance !== null &&
      instance.length > 0 &&
      status !== null &&
      status.instance === instance &&
      instanceMatchesSession;
    const run = activeRunTarget(frontStatus);
    const stopPlan = buildStopPlan(status, run);
    const targets = status
      ? Object.freeze(status.targets.map((t) => Object.freeze({ ...t })))
      : Object.freeze([]);
    return Object.freeze({
      open,
      closed,
      ready,
      current,
      instance,
      candidates,
      status,
      targets,
      prepared,
      loading,
      refreshing,
      awaitingStatus,
      preparing,
      starting,
      stopping,
      stale,
      lastUpdatedAt,
      lastRefreshTrigger,
      lastError,
      lastStop,
      stopPlan,
    });
  };

  const state = new Writable<DirectDiagnosticsSnapshot>(
    computeSnapshot(),
    Object.is,
    low ? clientErrorSink(low) : undefined,
  );
  const emit = (): DirectDiagnosticsSnapshot => {
    const next = computeSnapshot();
    state.set(next);
    return next;
  };

  const cancelPreparationInternal = (reason: ActionError): void => {
    prepareGen++;
    const ac = prepareAc;
    prepareAc = null;
    ac?.abort(reason);
    preparing = false;
    prepared = null;
  };

  const abortReads = (reason: ActionError): void => {
    candidatesSeq++;
    statusSeq++;
    const cAc = candidatesAc;
    const sAc = statusAc;
    candidatesAc = null;
    statusAc = null;
    cAc?.abort(reason);
    sAc?.abort(reason);
    loading = false;
    refreshing = false;
  };

  const refreshInternal = async (
    trigger: DirectRefreshTrigger,
    reqOptions?: DirectRequestOptions,
  ): Promise<DirectDiagnosticsSnapshot> => {
    if (closed) {
      throw new ActionError('closed', 'the direct diagnostics controller was closed', 'refused');
    }
    if (reqOptions?.signal?.aborted) {
      throw abortedActionError(reqOptions.signal, 'direct status refresh was aborted');
    }
    const seq = ++statusSeq;
    const prevAc = statusAc;
    const { controller, cleanup } = linkAbortSignals(reqOptions?.signal);
    statusAc = controller;
    prevAc?.abort(new ActionError('aborted', 'direct status refresh was superseded', 'refused'));
    refreshing = true;
    emit();

    try {
      const nextStatus = await front.direct.status({
        ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        signal: controller.signal,
      });
      if (closed || seq !== statusSeq) {
        return state.get();
      }
      status = Object.freeze({
        instance: nextStatus.instance,
        targets: Object.freeze(nextStatus.targets.map((t) => Object.freeze({ ...t }))),
      });
      stale = false;
      awaitingStatus = false;
      refreshing = false;
      lastUpdatedAt = Date.now();
      lastRefreshTrigger = trigger;
      lastError = null;
      return emit();
    } catch (error) {
      const err = toActionError(error);
      if (!closed && seq === statusSeq) {
        stale = true;
        refreshing = false;
        lastError = err;
        emit();
      }
      throw err;
    } finally {
      cleanup();
      if (statusAc === controller) statusAc = null;
    }
  };

  const loadInternal = async (
    trigger: DirectRefreshTrigger,
    reqOptions?: DirectRequestOptions,
  ): Promise<DirectDiagnosticsSnapshot> => {
    if (closed) {
      throw new ActionError('closed', 'the direct diagnostics controller was closed', 'refused');
    }
    if (reqOptions?.signal?.aborted) {
      throw abortedActionError(reqOptions.signal, 'direct diagnostics load was aborted');
    }
    cancelPreparationInternal(
      new ActionError('aborted', 'preparation cancelled by reload', 'refused'),
    );
    const seq = ++candidatesSeq;
    const prevAc = candidatesAc;
    const { controller, cleanup } = linkAbortSignals(reqOptions?.signal);
    candidatesAc = controller;
    prevAc?.abort(new ActionError('aborted', 'candidate load was superseded', 'refused'));

    instance = null;
    candidates = Object.freeze([]);
    awaitingStatus = true;
    loading = true;
    loadedAtHelloSeq = readHelloSeq();
    emit();

    const statusPromise = refreshInternal(trigger, reqOptions).then(
      () => null as ActionError | null,
      (err) => toActionError(err),
    );

    let candError: ActionError | null = null;
    try {
      const list = await front.direct.candidates({
        ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
        signal: controller.signal,
      });
      if (!closed && seq === candidatesSeq) {
        instance = list.instance;
        candidates = Object.freeze(list.candidates.map((c) => Object.freeze({ ...c })));
        loading = false;
        emit();
      }
    } catch (error) {
      candError = toActionError(error);
      if (!closed && seq === candidatesSeq) {
        loading = false;
        lastError = candError;
        emit();
      }
    } finally {
      cleanup();
      if (candidatesAc === controller) candidatesAc = null;
    }

    const statusError = await statusPromise;
    if (closed || seq !== candidatesSeq) {
      return state.get();
    }
    const firstError = candError ?? statusError;
    if (firstError) {
      lastError = firstError;
      emit();
      throw firstError;
    }
    lastError = null;
    return emit();
  };

  const handleLinkOrSessionChange = (): void => {
    if (closed) return;
    const frontStatus = front.status.get();
    const isOnline = frontStatus.link === 'online';
    const helloSeq = readHelloSeq();
    const sessionInstance = readSessionInstance();

    if (prepared && sessionInstance !== null && prepared.instance !== sessionInstance) {
      cancelPreparationInternal(
        new ActionError('instance-changed', 'server instance changed', 'refused'),
      );
    }

    const transitionedToOnline = !prevOnline && isOnline;
    const helloChangedWhileOnline =
      isOnline &&
      helloSeq !== null &&
      lastOnlineHelloSeq !== null &&
      helloSeq !== lastOnlineHelloSeq;
    const instanceChangedWhileOnline =
      isOnline &&
      sessionInstance !== null &&
      lastOnlineInstance !== null &&
      sessionInstance !== lastOnlineInstance;

    const isInitialSyncAlreadyCurrent =
      transitionedToOnline &&
      !hasBeenOnline &&
      !stale &&
      !awaitingStatus &&
      instance !== null &&
      status !== null &&
      status.instance === instance &&
      (sessionInstance === null || sessionInstance === instance) &&
      (helloSeq === null || loadedAtHelloSeq === null || helloSeq === loadedAtHelloSeq);

    prevOnline = isOnline;
    if (isOnline) {
      hasBeenOnline = true;
      lastOnlineHelloSeq = helloSeq;
      lastOnlineInstance = sessionInstance;
    }

    emit();

    if (
      open &&
      isOnline &&
      !isInitialSyncAlreadyCurrent &&
      (transitionedToOnline || helloChangedWhileOnline || instanceChangedWhileOnline)
    ) {
      void loadInternal('reconnect').catch(() => undefined);
    }
  };

  const unsubs: (() => void)[] = [];
  const dispose = (): void => {
    if (closed) return;
    closed = true;
    open = false;
    const reason = new ActionError(
      'closed',
      'the direct diagnostics controller was closed',
      'refused',
    );
    cancelPreparationInternal(reason);
    abortReads(reason);
    for (const off of unsubs.splice(0)) {
      off();
    }
    emit();
  };

  if (options?.signal?.aborted || isFrontClosed(front)) {
    closed = true;
    emit();
  } else {
    unsubs.push(front.status.subscribe(() => handleLinkOrSessionChange()));
    if (low) {
      unsubs.push(low.session.ready.subscribe(() => handleLinkOrSessionChange()));
    }
    if (options?.signal) {
      const onAbort = () => dispose();
      options.signal.addEventListener('abort', onAbort, { once: true });
      unsubs.push(() => options.signal?.removeEventListener('abort', onAbort));
    }
    if (options?.open) {
      open = true;
      emit();
      void loadInternal('open').catch(() => undefined);
    }
  }

  return {
    get: () => state.get(),
    subscribe: (listener, subOptions) => {
      validateSubscribeOptions(subOptions);
      return state.subscribe(listener, subOptions);
    },

    setOpen: async (nextOpen: boolean): Promise<DirectDiagnosticsSnapshot> => {
      if (typeof nextOpen !== 'boolean') {
        throw new ActionError('invalid-argument', 'setOpen requires a boolean', 'refused');
      }
      if (closed) {
        throw new ActionError('closed', 'the direct diagnostics controller was closed', 'refused');
      }
      if (open === nextOpen) return state.get();
      open = nextOpen;
      if (!open) {
        const reason = new ActionError('aborted', 'direct diagnostics view was closed', 'refused');
        cancelPreparationInternal(reason);
        abortReads(reason);
        return emit();
      }
      emit();
      try {
        return await loadInternal('open');
      } catch {
        return state.get();
      }
    },

    load: (reqOptions?: DirectRequestOptions) => loadInternal('manual', reqOptions),

    refresh: (reqOptions?: DirectRequestOptions) => refreshInternal('manual', reqOptions),

    prepare: async (
      candidate: DirectCandidate,
      reqOptions?: DirectRequestOptions,
    ): Promise<DirectPreparedChoice> => {
      if (closed) {
        throw new ActionError('closed', 'the direct diagnostics controller was closed', 'refused');
      }
      if (
        typeof candidate !== 'object' ||
        candidate === null ||
        typeof candidate.id !== 'string' ||
        typeof candidate.version !== 'string' ||
        typeof candidate.label !== 'string'
      ) {
        throw new ActionError('invalid-argument', 'prepare requires a valid candidate', 'refused');
      }
      if (reqOptions?.signal?.aborted) {
        throw abortedActionError(reqOptions.signal, 'direct preparation was aborted before send');
      }
      const snap = state.get();
      if (starting || stopping) {
        throw new ActionError('busy', 'another direct operation is in progress', 'refused');
      }
      if (!snap.current || !snap.instance) {
        throw new ActionError(
          'not-ready',
          'direct diagnostics view is not current; refresh before preparing',
          'refused',
        );
      }
      if (!snap.candidates.some((c: DirectCandidate) => isSameDirectCandidate(c, candidate))) {
        throw new ActionError(
          'selection-stale',
          'candidate is not in the currently loaded approved list',
          'refused',
        );
      }

      const capturedInstance = snap.instance;
      cancelPreparationInternal(
        new ActionError('aborted', 'previous preparation was superseded', 'refused'),
      );
      const gen = ++prepareGen;
      const { controller, cleanup } = linkAbortSignals(reqOptions?.signal);
      prepareAc = controller;
      preparing = true;
      lastError = null;
      emit();

      try {
        const preparation = await front.direct.prepare(
          { instance: capturedInstance, id: candidate.id, version: candidate.version },
          {
            ...(reqOptions?.timeoutMs !== undefined ? { timeoutMs: reqOptions.timeoutMs } : {}),
            signal: controller.signal,
          },
        );
        const sessionInstance = readSessionInstance();
        if (
          closed ||
          gen !== prepareGen ||
          instance !== capturedInstance ||
          (sessionInstance !== null && sessionInstance !== capturedInstance)
        ) {
          throw new ActionError(
            'aborted',
            'direct preparation was superseded or invalidated before completion',
            'refused',
          );
        }
        const choice: DirectPreparedChoice = Object.freeze({
          instance: capturedInstance,
          candidate: Object.freeze({ ...candidate }),
          preparation: Object.freeze({
            version: preparation.version,
            peer: preparation.peer,
            channels: Object.freeze(preparation.channels.map((ch) => Object.freeze({ ...ch }))),
          }),
        });
        prepared = choice;
        preparing = false;
        lastError = null;
        emit();
        return choice;
      } catch (error) {
        const err = toActionError(error);
        if (!closed && gen === prepareGen) {
          preparing = false;
          lastError = err;
          emit();
        }
        throw err;
      } finally {
        cleanup();
        if (prepareAc === controller) prepareAc = null;
      }
    },

    cancel: (): void => {
      if (closed) return;
      cancelPreparationInternal(
        new ActionError('aborted', 'direct preparation was cancelled', 'refused'),
      );
      emit();
    },

    start: async (channelId: string, reqOptions?: DirectStartOptions): Promise<DirectStarted> => {
      if (closed) {
        throw new ActionError('closed', 'the direct diagnostics controller was closed', 'refused');
      }
      if (typeof channelId !== 'string' || channelId.trim().length === 0) {
        throw new ActionError(
          'invalid-argument',
          'start requires a non-empty channel id',
          'refused',
        );
      }
      if (reqOptions?.signal?.aborted) {
        throw abortedActionError(reqOptions.signal, 'direct start was aborted before send');
      }
      const snap = state.get();
      if (starting || stopping) {
        throw new ActionError('busy', 'another direct operation is in progress', 'refused');
      }
      if (!snap.current || !snap.instance) {
        throw new ActionError(
          'not-ready',
          'direct diagnostics view is not current; refresh before starting',
          'refused',
        );
      }
      const activePrepared = prepared;
      if (!activePrepared || activePrepared.instance !== snap.instance) {
        throw new ActionError(
          'selection-stale',
          'no current one-shot channel preparation is available',
          'refused',
        );
      }
      if (
        reqOptions?.version !== undefined &&
        activePrepared.preparation.version !== reqOptions.version
      ) {
        throw new ActionError(
          'selection-stale',
          'prepared channel version does not match the current preparation',
          'refused',
        );
      }
      const channel = activePrepared.preparation.channels.find((ch) => ch.id === channelId);
      if (!channel) {
        throw new ActionError(
          'invalid-argument',
          `channel ${JSON.stringify(channelId)} is not in the prepared channel list`,
          'refused',
        );
      }
      if (channel.busy) {
        throw new ActionError(
          'channel-busy',
          `channel ${JSON.stringify(channelId)} is marked busy`,
          'refused',
        );
      }

      // Consume the one-shot preparation synchronously before awaiting HTTP so concurrent/double clicks cannot re-use it.
      cancelPreparationInternal(
        new ActionError('aborted', 'preparation consumed by start', 'refused'),
      );
      starting = true;
      lastError = null;
      emit();

      try {
        const started = await front.direct.start(
          {
            instance: activePrepared.instance,
            version: activePrepared.preparation.version,
            id: channelId,
          },
          reqOptions,
        );
        return started;
      } catch (error) {
        const err = toActionError(error);
        if (!closed) {
          lastError = err;
        }
        throw err;
      } finally {
        if (!closed) {
          awaitingStatus = true;
          emit();
          if (open) {
            await refreshInternal('action').catch(() => undefined);
          }
          if (!closed) {
            starting = false;
            emit();
          }
        }
      }
    },

    stopAll: async (reqOptions?: DirectStopAllOptions): Promise<DirectStopOutcome> => {
      if (closed) {
        throw new ActionError('closed', 'the direct diagnostics controller was closed', 'refused');
      }
      if (reqOptions?.signal?.aborted) {
        throw abortedActionError(reqOptions.signal, 'direct stopAll was aborted before send');
      }
      const snap = state.get();
      if (stopping) {
        throw new ActionError('busy', 'direct stop is already in progress', 'refused');
      }
      if (!snap.current || !snap.instance) {
        throw new ActionError(
          'not-ready',
          'direct diagnostics view is not current; refresh before stopping',
          'refused',
        );
      }
      const currentPlan = snap.stopPlan;
      if (!currentPlan) {
        throw new ActionError(
          'nothing-to-stop',
          'no displayed direct targets or active Run to stop',
          'refused',
        );
      }
      if (reqOptions?.plan !== undefined) {
        if (
          reqOptions.plan.key !== currentPlan.key ||
          reqOptions.plan.instance !== currentPlan.instance
        ) {
          throw new ActionError(
            'selection-stale',
            'displayed stop targets changed before stopAll was sent',
            'refused',
          );
        }
      }
      const includeRun = reqOptions?.includeRun === true;
      const runTarget = includeRun ? currentPlan.run : null;
      if (!runTarget && currentPlan.targets.length === 0) {
        throw new ActionError('nothing-to-stop', 'no displayed direct targets to stop', 'refused');
      }

      stopping = true;
      cancelPreparationInternal(
        new ActionError('aborted', 'preparation cancelled by stopAll', 'refused'),
      );
      lastError = null;
      emit();

      let runStopped = false;
      let runError: ActionError | null = null;
      let directReply: DirectStopResponse | null = null;
      let directError: ActionError | null = null;

      try {
        const runPromise = runTarget
          ? front.run.stop({ target: runTarget }).then(
              () => {
                runStopped = true;
              },
              (err) => {
                runError = toActionError(err);
              },
            )
          : Promise.resolve();

        const directPromise = front.direct
          .stopAll(
            {
              instance: currentPlan.instance,
              targets: [...currentPlan.targets],
            },
            reqOptions,
          )
          .then(
            (reply) => {
              directReply = reply;
            },
            (err) => {
              directError = toActionError(err);
            },
          );

        await Promise.all([runPromise, directPromise]);

        const allDirectReleased =
          directError === null &&
          directReply !== null &&
          (directReply as DirectStopResponse).results.every((r) => r.release === 'released');

        const outcome: DirectStopOutcome = Object.freeze({
          instance: currentPlan.instance,
          requestedTargets: currentPlan.targets,
          runTarget,
          runIncluded: includeRun,
          runStopped,
          runError,
          direct: directReply,
          directError,
          allDirectReleased,
        });

        if (!closed) {
          lastStop = outcome;
          lastError = directError ?? runError;
        }
        return outcome;
      } finally {
        if (!closed) {
          awaitingStatus = true;
          emit();
          if (open) {
            await refreshInternal('action').catch(() => undefined);
          }
          if (!closed) {
            stopping = false;
            emit();
          }
        }
      }
    },

    close: dispose,
  };
}
