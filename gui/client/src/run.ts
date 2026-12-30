import type { AbortSignalLike } from './front-types';
import { HttpError, HttpTransport, attachRequestHooks, errorMessage, preSendErrorOf } from './http';
import {
  ProtocolError,
  RunAck,
  RunRequest,
  readRunResponse,
  readSessionInstance,
} from './protocol';
import { RunTarget, SessionFeed, sameOptionalRunTarget } from './session';
import { isRunActive } from './session-state';
import { ErrorSink, Readable, Writable, derived, rethrowLater } from './values';

/** Stop action: stop in order, or stop without waiting. */
export type StopAction = 'stop' | 'force';

/**
 * Text for an action that got no answer (timed out). It was not refused, so the server may have carried it out: for
 * a start, the WebSocket state (the session copy) tells whether the run started. null unless no answer came.
 */
function answerMissing(path: string, error: HttpError): string | null {
  if (!error.timedOut) return null;
  return path === 'api/run'
    ? `${error.message}: the server may still start the run (it checks the file again when it has changed); ` +
        'whether it did shows in the session over the WebSocket'
    : `${error.message}: the server may have done it; the session over the WebSocket shows what happened`;
}

/** Why an action was refused, and the run at that time (once the run changes, the old reason is no longer shown). */
interface ActionFailure {
  message: string;
  session: string | null;
  running: boolean;
}

export interface StopCapture {
  readonly key: object | string;
  readonly target: RunTarget | null;
  readonly send: (
    force: boolean,
    canSend?: () => boolean,
    onSend?: () => void,
    options?: { readonly signal?: AbortSignalLike; readonly timeoutMs?: number },
  ) => Promise<RunAck>;
}

function stopTargetKey(target: RunTarget | null): string {
  return JSON.stringify(target ? [target.instance, target.run_id] : null);
}

/** Run control and its state (GuiClient.run). */
export interface ClientRun {
  /** A start was sent and its answer is pending. */
  readonly starting: Readable<boolean>;
  /** A stop was sent and its answer is pending (which kind of stop). */
  readonly stopping: Readable<StopAction | null>;
  /** A pending stop of the current session or current start, if any. */
  readonly currentStopping: Readable<StopAction | null>;
  /** A stop was asked for while the answer to a start was pending. */
  readonly stopWhileStarting: Readable<boolean>;
  /** Why the last action was refused (the server's text, unchanged). null once a run starts or ends. */
  readonly error: Readable<string | null>;
  /**
   * Starts a run (`POST api/run`). Resolves with the `{instance, run_id}` acknowledgement; rejects with an HttpError
   * if refused. The server may check the configuration file again as part of the start, so this waits up to twice the
   * check limit (waiting its turn, then checking) plus a margin. If there is still no answer, it rejects with an
   * HttpError with `timedOut` and error says that no answer came (the WebSocket state tells whether the run started).
   */
  start(request: RunRequest): Promise<RunAck>;
  /**
   * Stops the session currently seen by this client (`POST api/stop-session`). During its own pending start, waits for
   * the answer and targets that session. If the ID or server instance is unknown, or the start answer is lost, rejects
   * without sending an unscoped stop.
   */
  stop(): Promise<RunAck>;
  /** Stops without waiting for participants. A stop during this client's pending start is targeted the same way. */
  forceStop(): Promise<RunAck>;
}

/**
 * Run control: start (`POST api/run`), stop in order or without waiting (`POST api/stop-session`), and their state.
 *
 * - HTTP commands return `{instance, run_id}` acknowledgements; state transitions arrive over the single WebSocket
 *   stream.
 * - A stop requested while a start is pending waits for its answer, then names that `run_id` and `instance` in the
 *   stop request. The server checks the ID atomically, so a later run cannot be stopped by the delayed request.
 * - error holds the reason for a refusal (the server's English text). It is cleared once a run starts or ends.
 */
export class RunControl implements ClientRun {
  private startOperation: Promise<RunAck> | null = null;
  private startSwitchSeq: number | null = null;
  private startedTarget: { target: RunTarget; switchSeq: number } | null = null;
  private stopGeneration = 0;
  private disposed = false;
  private readonly activeSendCancelers = new Set<() => void>();
  private readonly pendingStopCancelers = new Set<() => void>();
  private readonly pendingStops = new Set<{
    action: StopAction;
    starting: boolean;
    key: object | string;
  }>();
  private readonly pendingRevision: Writable<number>;
  private readonly confirmedStop: Writable<RunTarget | null>;
  // Retain the last targeted Stop even if a later start is refused before registration.
  sentDuringStart: RunTarget | null = null;
  missingParameters: RunTarget | null = null;
  readonly stopConfirmedFor: Readable<RunTarget | null>;
  private readonly startSending: Writable<boolean>;
  private readonly stopSending: Writable<StopAction | null>;
  private readonly stopAskedWhileStarting: Writable<boolean>;
  private readonly failure: Writable<ActionFailure | null>;

  readonly starting: Readable<boolean>;
  readonly stopping: Readable<StopAction | null>;
  readonly currentStopping: Readable<StopAction | null>;
  readonly stopWhileStarting: Readable<boolean>;
  readonly error: Readable<string | null>;

  constructor(
    private readonly feed: SessionFeed,
    private readonly transport: HttpTransport,
    onError: ErrorSink = rethrowLater,
    /**
     * How long to wait for the answer to a start (ms). Long, because the server may check again as part of the start.
     */
    private readonly startTimeoutMs: () => number = () => 0,
    private readonly runInBatch?: <T>(fn: () => T) => T,
  ) {
    this.confirmedStop = new Writable<RunTarget | null>(null, sameOptionalRunTarget, onError);
    this.stopConfirmedFor = this.confirmedStop.readonly();
    this.startSending = new Writable<boolean>(false, Object.is, onError);
    this.stopSending = new Writable<StopAction | null>(null, Object.is, onError);
    this.pendingRevision = new Writable<number>(0, Object.is, onError);
    this.stopAskedWhileStarting = new Writable<boolean>(false, Object.is, onError);
    this.failure = new Writable<ActionFailure | null>(null, Object.is, onError);
    this.starting = this.startSending.readonly();
    this.stopping = this.stopSending.readonly();
    this.currentStopping = derived(
      [this.pendingRevision, this.startSending, feed.session],
      () => {
        const key = this.hasUnobservedStart()
          ? this.startOperation
          : stopTargetKey(this.activeTarget());
        return (
          [...this.pendingStops].filter((pending) => pending.key === key).at(-1)?.action ?? null
        );
      },
      Object.is,
      onError,
    );
    this.stopWhileStarting = this.stopAskedWhileStarting.readonly();
    feed.session.subscribe(() => {
      if (this.startedTarget && this.feed.runSwitchSeq() !== this.startedTarget.switchSeq) {
        this.startedTarget = null;
      }
    });
    feed.onMessages((batch) => {
      for (const message of batch) {
        if (!this.startedTarget) break;
        if (message.type === 'hello') {
          if (
            message.instance !== this.startedTarget.target.instance ||
            message.session?.id !== this.startedTarget.target.run_id
          ) {
            this.startedTarget = null;
          }
        } else if (message.type === 'session') {
          this.startedTarget = null;
        } else if (message.type === 'allowed' && message.allowed.start.ok) {
          this.startedTarget = null;
        }
      }
    });
    this.error = derived(
      [this.failure, feed.session],
      () => {
        const failure = this.failure.get();
        const session = feed.session.get();
        if (!failure) return null;
        const same =
          failure.session === (session?.id ?? null) && failure.running === isRunActive(session);
        return same ? failure.message : null;
      },
      Object.is,
      onError,
    );
  }

  /** Whether a local start is in flight and SessionFeed has not yet observed a subsequent run switch. */
  hasUnobservedStart(): boolean {
    return (
      this.startSending.get() &&
      this.startSwitchSeq !== null &&
      this.feed.runSwitchSeq() === this.startSwitchSeq
    );
  }

  /** Cancels pending pre-send stop waiters and settles/aborts in-flight run HTTP requests on close(). */
  dispose(): void {
    this.disposed = true;
    ++this.stopGeneration;
    this.startedTarget = null;
    for (const cancel of [...this.pendingStopCancelers]) cancel();
    this.pendingStopCancelers.clear();
    for (const cancel of [...this.activeSendCancelers]) cancel();
    this.activeSendCancelers.clear();
    // Ensure observable start/stop state is reset even if dispose() ran mid-notification before send().
    this.startOperation = null;
    this.startSwitchSeq = null;
    this.startSending.set(false);
    if (this.pendingStops.size > 0) {
      this.pendingStops.clear();
      this.pendingRevision.update((n) => n + 1);
    }
    this.stopAskedWhileStarting.set(false);
    this.stopSending.set(null);
  }

  /** Starts a run. */
  start(
    request: RunRequest,
    hooks?: {
      beforeSend?: () => void;
      canSend?: () => boolean;
      onSend?: () => void;
      signal?: AbortSignalLike;
      timeoutMs?: number;
    },
  ): Promise<RunAck> {
    if (this.disposed || hooks?.canSend?.() === false) {
      return Promise.reject(new Error('the client was closed before start was sent'));
    }
    if (hooks?.signal?.aborted) {
      return Promise.reject(new HttpError(0, 'aborted', null));
    }
    if (this.startSending.get()) return Promise.reject(new Error('a start is already pending'));
    const startSwitchSeq = this.feed.runSwitchSeq();
    const myGen = this.stopGeneration;
    let resolveStart!: (result: RunAck) => void;
    let rejectStart!: (reason: unknown) => void;
    const operation = new Promise<RunAck>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    // Publish the operation before notifying subscribers of `starting`: one of them can ask to stop immediately.
    this.startOperation = operation;
    this.startSwitchSeq = startSwitchSeq;
    this.startedTarget = null;
    this.stopAskedWhileStarting.set(false);
    this.startSending.set(true);
    const canSend = () =>
      !this.disposed &&
      myGen === this.stopGeneration &&
      !hooks?.signal?.aborted &&
      hooks?.canSend?.() !== false;
    if (canSend()) {
      hooks?.beforeSend?.();
    }
    const clearStart = (ack?: RunAck) => {
      const currentInstance = this.feed.currentInstance();
      // Never overwrite current target from a late HTTP Ack after SessionFeed has already moved on.
      if (
        ack &&
        !this.disposed &&
        myGen === this.stopGeneration &&
        this.feed.runSwitchSeq() === startSwitchSeq &&
        (currentInstance === null || currentInstance === ack.instance) &&
        this.feed.currentTarget()?.run_id !== ack.run_id
      ) {
        this.startedTarget = {
          target: { run_id: ack.run_id, instance: ack.instance },
          switchSeq: startSwitchSeq,
        };
      }
      if (this.startOperation === operation) {
        this.startOperation = null;
        this.startSwitchSeq = null;
      }
      this.startSending.set(false);
    };
    if (!canSend()) {
      clearStart();
      if (this.pendingStops.size === 0) {
        this.stopAskedWhileStarting.set(false);
      }
      rejectStart(
        hooks?.signal?.aborted
          ? new HttpError(0, 'aborted', null)
          : new Error('the client was closed before start was sent'),
      );
      return operation;
    }
    const hasCallerTimeout = hooks?.timeoutMs !== undefined;
    const timeoutMs = hasCallerTimeout ? hooks.timeoutMs : this.startTimeoutMs() || undefined;
    this.send(
      'api/run',
      request,
      timeoutMs,
      clearStart,
      canSend,
      hooks?.onSend,
      hooks?.signal,
      hasCallerTimeout,
    ).then(resolveStart, rejectStart);
    return operation;
  }

  activeTarget(): RunTarget | null {
    const currentInstance = this.feed.currentInstance();
    if (
      this.startedTarget &&
      this.feed.runSwitchSeq() === this.startedTarget.switchSeq &&
      (currentInstance === null || currentInstance === this.startedTarget.target.instance)
    ) {
      return this.startedTarget.target;
    }
    return this.feed.currentTarget();
  }

  /** Stops in order (waits for the participants to end). Asking again never turns it into a stop without waiting. */
  stop(): Promise<RunAck> {
    return this.requestStop(false);
  }

  /** Stops without waiting (kills the participants). */
  forceStop(): Promise<RunAck> {
    return this.requestStop(true);
  }

  captureStop(explicitTarget?: RunTarget | null, allowPendingStart = true): StopCapture {
    const starting =
      explicitTarget !== undefined && explicitTarget !== null
        ? null
        : allowPendingStart && this.hasUnobservedStart()
          ? this.startOperation
          : null;
    const target =
      explicitTarget !== undefined && explicitTarget !== null
        ? { instance: explicitTarget.instance, run_id: explicitTarget.run_id }
        : starting
          ? null
          : allowPendingStart
            ? this.activeTarget()
            : this.feed.currentTarget();
    return {
      key: starting ?? stopTargetKey(target),
      target,
      send: (force, canSend, onSend, options) =>
        this.requestStop(
          force,
          starting,
          target,
          canSend,
          onSend,
          options?.signal,
          options?.timeoutMs,
        ),
    };
  }

  private requestStop(
    force: boolean,
    starting = this.hasUnobservedStart() ? this.startOperation : null,
    target: RunTarget | null = starting ? null : this.activeTarget(),
    canSend?: () => boolean,
    onSend?: () => void,
    signal?: AbortSignalLike,
    timeoutMs?: number,
  ): Promise<RunAck> {
    if (this.disposed || canSend?.() === false) {
      return Promise.reject(new Error('the client was closed before stop was sent'));
    }
    if (signal?.aborted) {
      return Promise.reject(new HttpError(0, 'aborted', null));
    }
    const session = this.feed.session.get();
    const myGen = this.stopGeneration;
    const pending = {
      action: force ? ('force' as const) : ('stop' as const),
      starting: !!starting,
      key: starting ?? stopTargetKey(target),
    };
    this.pendingStops.add(pending);
    this.pendingRevision.update((n) => n + 1);
    this.stopSending.set(pending.action);
    const done = () => {
      this.pendingStops.delete(pending);
      this.pendingRevision.update((n) => n + 1);
      const remaining = [...this.pendingStops];
      this.stopAskedWhileStarting.set(remaining.some((p) => p.starting));
      this.stopSending.set(remaining.at(-1)?.action ?? null);
    };
    if (!starting) {
      if (!target) {
        const message =
          'no session and server instance are known: no stop was sent; reconnect and check the current run';
        this.failure.set({
          message,
          session: session?.id ?? null,
          running: isRunActive(session),
        });
        done();
        return Promise.reject(new Error(message));
      }
      if (myGen !== this.stopGeneration || canSend?.() === false) {
        done();
        return Promise.reject(new Error('the client was closed before stop was sent'));
      }
      return this.send(
        'api/stop-session',
        { force, ...target },
        timeoutMs,
        done,
        () => myGen === this.stopGeneration && canSend?.() !== false,
        onSend,
        signal,
        timeoutMs !== undefined,
      );
    }
    this.stopAskedWhileStarting.set(true);
    let cancelled = false;
    let stopSent = false;
    return new Promise<RunAck>((resolve, reject) => {
      let settled = false;
      const finishOk = (ack: RunAck) => {
        if (settled) return;
        settled = true;
        this.pendingStopCancelers.delete(onDispose);
        done();
        resolve(ack);
      };
      const finishErr = (err: unknown) => {
        if (settled) return;
        settled = true;
        this.pendingStopCancelers.delete(onDispose);
        done();
        reject(err);
      };
      const onDispose = () => {
        cancelled = true;
        finishErr(
          new Error(
            stopSent ? 'the client was closed' : 'the client was closed before stop was sent',
          ),
        );
      };
      this.pendingStopCancelers.add(onDispose);
      starting.then(
        (ack) => {
          if (
            cancelled ||
            settled ||
            this.disposed ||
            myGen !== this.stopGeneration ||
            canSend?.() === false
          ) {
            finishErr(new Error('the client was closed before stop was sent'));
            return;
          }
          pending.key = stopTargetKey(ack);
          this.pendingRevision.update((n) => n + 1);
          // Final synchronous pre-send re-check right before physical transport call.
          if (
            cancelled ||
            settled ||
            this.disposed ||
            myGen !== this.stopGeneration ||
            canSend?.() === false
          ) {
            finishErr(new Error('the client was closed before stop was sent'));
            return;
          }
          this.send(
            'api/stop-session',
            { force, run_id: ack.run_id, instance: ack.instance },
            undefined,
            () => undefined,
            () =>
              !cancelled &&
              !settled &&
              !this.disposed &&
              myGen === this.stopGeneration &&
              canSend?.() !== false,
            () => {
              stopSent = true;
              onSend?.();
            },
          ).then(finishOk, finishErr);
        },
        (error: unknown) => {
          if (cancelled || settled || this.disposed || myGen !== this.stopGeneration) {
            finishErr(new Error('the client was closed before stop was sent'));
            return;
          }
          const currentSession = this.feed.session.get();
          this.failure.set({
            message: `the start was not confirmed; no stop was sent: ${errorMessage(error)}`,
            session: currentSession?.id ?? null,
            running: isRunActive(currentSession),
          });
          finishErr(
            new Error(`the start was not confirmed; no stop was sent: ${errorMessage(error)}`),
          );
        },
      );
    });
  }

  /**
   * Sends an HTTP command and reads its `{instance, run_id}` acknowledgement. done is called after the answer
   * (failures too), before the Promise settles.
   */
  private send(
    path: string,
    body: object,
    timeoutMs: number | undefined,
    done: (ack?: RunAck) => void,
    canSend?: () => boolean,
    onSend?: () => void,
    signal?: AbortSignalLike,
    enforceLocalTimeout = false,
  ): Promise<RunAck> {
    const incompatible = this.feed.incompatible.get();
    if (incompatible) {
      done();
      return Promise.reject(new Error(incompatible));
    }
    if (signal?.aborted) {
      done();
      return Promise.reject(new HttpError(0, 'aborted', null));
    }
    if (this.disposed || (canSend && !canSend())) {
      done();
      return Promise.reject(new Error('the client was closed before the request was sent'));
    }
    this.failure.set(null);
    // Final synchronous pre-send re-check after failure notification, with ZERO re-entrancy points before transport().
    if (signal?.aborted) {
      done();
      return Promise.reject(new HttpError(0, 'aborted', null));
    }
    if (this.disposed || (canSend && !canSend())) {
      done();
      return Promise.reject(new Error('the client was closed before the request was sent'));
    }
    if (this.feed.incompatible.get()) {
      done();
      return Promise.reject(new Error(this.feed.incompatible.get()!));
    }
    const ac = new AbortController();
    return new Promise<RunAck>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const detachHooks = () => {
        clearTimeout(timer);
        timer = undefined;
        this.activeSendCancelers.delete(cancelOnDispose);
        if (signal) {
          try {
            signal.removeEventListener('abort', onCallerAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
      };
      const cancelOnDispose = () => {
        if (settled) return;
        settled = true;
        detachHooks();
        try {
          ac.abort(new Error('the client was closed'));
        } catch {
          // Ignore transport abort hook errors during dispose.
        }
        done();
        reject(new Error('the client was closed'));
      };
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        detachHooks();
        try {
          ac.abort(new Error('the request was aborted'));
        } catch {
          // Ignore transport abort hook errors.
        }
        done();
        reject(new HttpError(0, 'aborted', null));
      };
      this.activeSendCancelers.add(cancelOnDispose);
      if (signal) {
        try {
          signal.addEventListener('abort', onCallerAbort, { once: true });
        } catch (err) {
          if (!settled) {
            settled = true;
            detachHooks();
            done();
            reject(err);
          }
          return;
        }
      }
      if (settled) return;
      if (signal?.aborted) {
        onCallerAbort();
        return;
      }
      if (this.disposed || (canSend && !canSend())) {
        settled = true;
        detachHooks();
        done();
        reject(new Error('the client was closed before the request was sent'));
        return;
      }
      if (this.feed.incompatible.get()) {
        settled = true;
        detachHooks();
        done();
        reject(new Error(this.feed.incompatible.get()!));
        return;
      }
      if (
        enforceLocalTimeout &&
        timeoutMs !== undefined &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0
      ) {
        timer = setTimeout(
          () => {
            if (settled) return;
            settled = true;
            detachHooks();
            try {
              ac.abort(new Error('request timed out'));
            } catch {
              // Ignore transport abort hook errors.
            }
            done();
            reject(HttpError.noAnswer('POST', path, timeoutMs));
          },
          Math.min(Math.ceil(timeoutMs), 2_147_483_647),
        );
        (timer as { unref?: () => void }).unref?.();
      }
      if (settled || this.disposed) return;
      try {
        const req = attachRequestHooks(
          { method: 'POST', path, body, timeoutMs, signal: ac.signal },
          {
            beforeDispatch: () => {
              if (settled) return new HttpError(0, 'aborted', null);
              if (this.disposed) {
                return new Error('the client was closed before the request was sent');
              }
              const incompatible = this.feed.incompatible.get();
              if (incompatible) return new Error(incompatible);
              if (canSend && !canSend()) {
                return new Error('the client was closed before the request was sent');
              }
              return null;
            },
            onDispatch: () => {
              onSend?.();
              if (path === 'api/stop-session') {
                const { instance, run_id } = body as RunTarget;
                this.sentDuringStart = { instance, run_id };
              }
            },
          },
        );
        this.transport(req, (outcome) => {
          if (settled || this.disposed) return;
          settled = true;
          detachHooks();
          if (!outcome.ok) {
            const failure = outcome.error;
            const preSend = preSendErrorOf(failure);
            if (
              preSend === undefined ||
              (preSend.error === undefined && preSend.code !== 'aborted')
            ) {
              const session = this.feed.session.get();
              this.failure.set({
                message: answerMissing(path, failure) ?? errorMessage(failure),
                session: session?.id ?? null,
                running: isRunActive(session),
              });
            }
            done();
            reject(preSend?.error !== undefined ? preSend.error : failure);
            return;
          }
          let ack: RunAck;
          try {
            if (path === 'api/stop-session') {
              const target = body as RunTarget;
              ack = readRunResponse(outcome.body);
              if (ack.run_id !== target.run_id || ack.instance !== target.instance) {
                throw new Error('the stop answer did not identify the requested session');
              }
            } else {
              readSessionInstance(outcome.body);
              ack = readRunResponse(outcome.body);
            }
          } catch (error) {
            this.feed.report(
              error instanceof ProtocolError
                ? `unreadable answer: ${error.message}`
                : String(error),
            );
            const missingInstance =
              error instanceof ProtocolError && error.path === 'response.instance';
            const message = missingInstance
              ? `${error.message}. The run may have started. Check the current run before retrying`
              : path === 'api/stop-session'
                ? 'the stop answer was unreadable: check the session before trying again'
                : 'the start answer did not identify the run; no stop was sent';
            if (!this.disposed) {
              const session = this.feed.session.get();
              this.failure.set({
                message,
                session: session?.id ?? null,
                running: isRunActive(session),
              });
            }
            done();
            reject(new Error(message));
            return;
          }
          // Publish before clearing currentStopping. A late reply for an old run
          // must not replace the current target’s acknowledged stop.
          const commitAck = () => {
            if (path === 'api/stop-session' && sameOptionalRunTarget(this.activeTarget(), ack)) {
              this.confirmedStop.set({ instance: ack.instance, run_id: ack.run_id });
            }
            done(ack);
          };
          if (this.runInBatch) this.runInBatch(commitAck);
          else commitAck();
          resolve(ack);
        });
      } catch (error) {
        if (!settled) {
          settled = true;
          detachHooks();
          done();
          reject(error);
        }
      }
    });
  }
}
