// Momentary (press-and-hold) variable controller and optional DOM binder.
//
// `createMomentary` is DOM-independent (runs in Node 22+ and browsers) and owns multi-source reference counting,
// VariableBinder-integrated target-pinned ON/OFF ordering (`pendingOff` recorded once, refusing re-press until OFF
// is accepted), pause/end/run-switch cleanup, target/compound-gated pagehide `keepalive: true` release, and explicit
// `release_unconfirmed` reporting (zero automatic compensating OFF writes on reconnect or unknown ON).
//
// `bindMomentary` is a thin optional DOM adapter wiring Pointer, Keyboard, and page-exit events to a MomentaryControl.
import { clientErrorSink, clientVariableBinder } from './client';
import { sameData } from './front-compose';
import { tryGetLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type FrontStatus,
  type Link,
  type Reason,
  type RunState,
  type VariableView,
} from './front-types';
import { refOf, writeFailure } from './front-variable';
import { sameRunTarget, type RunTarget } from './session';
import { Writable, rethrowLater, type Readable } from './values';
import type { WriteValue } from './variable-state';
import {
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  type VariableRef,
  type WriteTargetRef,
  capturePeerTarget,
  copyWriteTargetRef,
} from './variables';

const DEFAULT_SOURCE = 'default';

const MOMENTARY_OPTION_FIELDS = new Set(['on', 'off', 'allowWhilePaused', 'periodMs', 'onError']);

const RELEASE_OPTION_FIELDS = new Set(['keepalive']);

const BIND_OPTION_FIELDS = new Set([
  'activeClass',
  'syncDisabled',
  'releaseOnPageExit',
  'pointerCapture',
  'keys',
  'keyTarget',
  'shouldHandleKey',
]);

export interface MomentaryOptions {
  /** Value written while held (default: `true`). */
  on?: WriteValue;
  /** Value written on release (default: `false`). */
  off?: WriteValue;
  /** Allow holding while `status.run === 'paused'` (enqueues writes without awaiting `applied()`, default: `false`). */
  allowWhilePaused?: boolean;
  /** Polling interval for the underlying variable subscription (`20..60_000` ms). */
  periodMs?: number;
  /** Called when an `enqueue` write fails (converted to `ActionError`). */
  onError?: (error: ActionError) => void;
}

export interface MomentaryReleaseOptions {
  /** Forward `keepalive: true` to `fetch()` and bypass single-slot serialization (intended for `pagehide`). */
  keepalive?: boolean;
}

export interface MomentaryState {
  readonly pressed: boolean;
  readonly writing: boolean;
  readonly enabled: boolean;
  /** True when a release could not be confirmed on the ECU (e.g. disconnect, permission loss, or uncertain write); cleared on run switch/end or next confirmed OFF. */
  readonly release_unconfirmed: boolean;
  readonly reason: Reason | null;
  readonly problem: Reason | null;
  readonly view: VariableView;
}

export interface MomentaryControl {
  readonly state: Readable<MomentaryState>;
  press(source?: string | symbol): void;
  release(source?: string | symbol, options?: MomentaryReleaseOptions): void;
  releaseAll(options?: MomentaryReleaseOptions): void;
  close(): void;
}

export interface BindMomentaryOptions {
  /** CSS class toggled while `state.pressed` is true (default: `'active'`; pass `null` to disable). */
  activeClass?: string | null;
  /** Sync `element.disabled = !state.enabled` when `'disabled' in element` (default: `true`). */
  syncDisabled?: boolean;
  /** Release on `window` `blur`, `document` `visibilitychange` (`hidden`), and `window` `pagehide` (`keepalive: true`) (default: `true`). */
  releaseOnPageExit?: boolean;
  /** Call `element.setPointerCapture(pointerId)` on `pointerdown` (default: `true`). */
  pointerCapture?: boolean;
  /** `KeyboardEvent.code` values bound to this control (e.g. `['KeyA', 'ArrowLeft']`). */
  keys?: readonly string[];
  /** `EventTarget` to listen for keyboard events on (default: resolved `window`). */
  keyTarget?: EventTarget | null;
  /** Predicate called before handling a matching `keydown` event. */
  shouldHandleKey?: (event: KeyboardEvent) => boolean;
}

function assertPlainObject(
  value: unknown,
  fnName: string,
  allowedFields: ReadonlySet<string>,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ActionError(
      'invalid-argument',
      `the options of ${fnName} must be an object`,
      'refused',
    );
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ActionError(
      'invalid-argument',
      `the options of ${fnName} must be a plain object`,
      'refused',
    );
  }
  const candidate = value as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !allowedFields.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of ${fnName} have ${unknown.join(', ')}, which ${fnName} does not know: the fields are ${[...allowedFields].join(', ')}`,
      'refused',
    );
  }
  return candidate;
}

function isWriteValue(value: unknown): value is WriteValue {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function isEventTargetLike(value: unknown): value is EventTarget {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as EventTarget).addEventListener === 'function' &&
    typeof (value as EventTarget).removeEventListener === 'function'
  );
}

function validateRef(ref: unknown): VariableRef {
  if (typeof ref === 'string') return refOf(ref);
  if (typeof ref !== 'object' || ref === null || Array.isArray(ref)) {
    throw new ActionError(
      'invalid-argument',
      'ref must be a "ECU.variable" string or a { peer, name } object',
      'refused',
    );
  }
  const candidate = ref as Record<string, unknown>;
  const peer = candidate['peer'];
  const name = candidate['name'];
  if (
    typeof peer !== 'string' ||
    peer.length === 0 ||
    typeof name !== 'string' ||
    name.length === 0
  ) {
    throw new ActionError(
      'invalid-argument',
      'ref must have non-empty string peer and name fields',
      'refused',
    );
  }
  return refOf({ peer, name });
}

interface NormalizedMomentaryOptions {
  readonly on: WriteValue;
  readonly off: WriteValue;
  readonly allowWhilePaused: boolean;
  readonly periodMs?: number;
  readonly onError?: (error: ActionError) => void;
}

function validateMomentaryOptions(options: unknown): NormalizedMomentaryOptions {
  if (options === undefined) {
    return {
      on: true,
      off: false,
      allowWhilePaused: false,
    };
  }
  const candidate = assertPlainObject(options, 'createMomentary', MOMENTARY_OPTION_FIELDS);

  const on = candidate['on'];
  if (on !== undefined && !isWriteValue(on)) {
    throw new ActionError(
      'invalid-argument',
      'options.on must be a boolean, string, or finite number',
      'refused',
    );
  }
  const off = candidate['off'];
  if (off !== undefined && !isWriteValue(off)) {
    throw new ActionError(
      'invalid-argument',
      'options.off must be a boolean, string, or finite number',
      'refused',
    );
  }
  const allowWhilePaused = candidate['allowWhilePaused'];
  if (allowWhilePaused !== undefined && typeof allowWhilePaused !== 'boolean') {
    throw new ActionError(
      'invalid-argument',
      'options.allowWhilePaused must be a boolean',
      'refused',
    );
  }
  const periodMs = candidate['periodMs'];
  if (
    periodMs !== undefined &&
    (typeof periodMs !== 'number' ||
      !Number.isFinite(periodMs) ||
      periodMs < WATCH_PERIOD_MS_MIN ||
      periodMs > WATCH_PERIOD_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `options.periodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
      'refused',
    );
  }
  const onError = candidate['onError'];
  if (onError !== undefined && typeof onError !== 'function') {
    throw new ActionError('invalid-argument', 'options.onError must be a function', 'refused');
  }

  return {
    on: on ?? true,
    off: off ?? false,
    allowWhilePaused: allowWhilePaused ?? false,
    ...(periodMs !== undefined ? { periodMs } : {}),
    ...(onError !== undefined ? { onError: onError as (error: ActionError) => void } : {}),
  };
}

function validateReleaseOptions(options: unknown, fnName: string): { keepalive: boolean } {
  if (options === undefined) return { keepalive: false };
  const candidate = assertPlainObject(options, fnName, RELEASE_OPTION_FIELDS);
  const keepalive = candidate['keepalive'];
  if (keepalive !== undefined && typeof keepalive !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.keepalive must be a boolean', 'refused');
  }
  return { keepalive: keepalive ?? false };
}

function validateSource(source: unknown): string | symbol {
  if (source === undefined) return DEFAULT_SOURCE;
  if (typeof source !== 'string' && typeof source !== 'symbol') {
    throw new ActionError('invalid-argument', 'source must be a string or symbol', 'refused');
  }
  return source;
}

interface NormalizedBindOptions {
  readonly activeClass: string | null;
  readonly syncDisabled: boolean;
  readonly releaseOnPageExit: boolean;
  readonly pointerCapture: boolean;
  readonly keys: readonly string[];
  readonly keyTarget: EventTarget | null | undefined;
  readonly shouldHandleKey: (event: KeyboardEvent) => boolean;
}

function defaultShouldHandleKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  const target = event.target as {
    tagName?: unknown;
    isContentEditable?: unknown;
  } | null;
  if (target && typeof target === 'object') {
    if (target.isContentEditable === true) return false;
    const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  }
  return true;
}

function validateBindOptions(options: unknown): NormalizedBindOptions {
  if (options === undefined) {
    return {
      activeClass: 'active',
      syncDisabled: true,
      releaseOnPageExit: true,
      pointerCapture: true,
      keys: [],
      keyTarget: undefined,
      shouldHandleKey: defaultShouldHandleKey,
    };
  }
  const candidate = assertPlainObject(options, 'bindMomentary', BIND_OPTION_FIELDS);

  const activeClass = candidate['activeClass'];
  if (
    activeClass !== undefined &&
    activeClass !== null &&
    (typeof activeClass !== 'string' || activeClass.length === 0 || /\s/.test(activeClass))
  ) {
    throw new ActionError(
      'invalid-argument',
      'options.activeClass must be a non-empty class name without whitespace, or null',
      'refused',
    );
  }
  const syncDisabled = candidate['syncDisabled'];
  if (syncDisabled !== undefined && typeof syncDisabled !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.syncDisabled must be a boolean', 'refused');
  }
  const releaseOnPageExit = candidate['releaseOnPageExit'];
  if (releaseOnPageExit !== undefined && typeof releaseOnPageExit !== 'boolean') {
    throw new ActionError(
      'invalid-argument',
      'options.releaseOnPageExit must be a boolean',
      'refused',
    );
  }
  const pointerCapture = candidate['pointerCapture'];
  if (pointerCapture !== undefined && typeof pointerCapture !== 'boolean') {
    throw new ActionError(
      'invalid-argument',
      'options.pointerCapture must be a boolean',
      'refused',
    );
  }
  const keys = candidate['keys'];
  let normalizedKeys: readonly string[] = [];
  if (keys !== undefined) {
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string' && k.length > 0)) {
      throw new ActionError(
        'invalid-argument',
        'options.keys must be an array of non-empty strings',
        'refused',
      );
    }
    normalizedKeys = [...keys];
  }
  const keyTarget = candidate['keyTarget'];
  if (keyTarget !== undefined && keyTarget !== null && !isEventTargetLike(keyTarget)) {
    throw new ActionError(
      'invalid-argument',
      'options.keyTarget must be an EventTarget or null',
      'refused',
    );
  }
  const shouldHandleKey = candidate['shouldHandleKey'];
  if (shouldHandleKey !== undefined && typeof shouldHandleKey !== 'function') {
    throw new ActionError(
      'invalid-argument',
      'options.shouldHandleKey must be a function',
      'refused',
    );
  }

  return {
    activeClass: activeClass === undefined ? 'active' : activeClass,
    syncDisabled: syncDisabled ?? true,
    releaseOnPageExit: releaseOnPageExit ?? true,
    pointerCapture: pointerCapture ?? true,
    keys: normalizedKeys,
    keyTarget: keyTarget as EventTarget | null | undefined,
    shouldHandleKey:
      (shouldHandleKey as ((event: KeyboardEvent) => boolean) | undefined) ??
      defaultShouldHandleKey,
  };
}

function linkFallbackReason(link: Link): Reason {
  switch (link) {
    case 'rejected':
      return {
        code: 'rejected',
        message:
          'the server refused the token: open the new URL printed by the server in a new tab, or paste it into the address bar and reload',
      };
    case 'incompatible':
      return {
        code: 'incompatible',
        message: 'the server speaks another version of the GUI protocol',
      };
    case 'offline':
      return {
        code: 'offline',
        message: 'the connection to the GUI server is down',
      };
    default:
      return {
        code: 'connecting',
        message: 'the client is still connecting to the GUI server',
      };
  }
}

function runFallbackReason(run: RunState): Reason {
  switch (run) {
    case 'none':
      return { code: 'not-running', message: 'no run is going: start one first' };
    case 'ended':
      return { code: 'ended', message: 'the run has ended: start a new one to write again' };
    case 'crashed':
      return { code: 'crashed', message: 'the launcher ended without a result: start again' };
    case 'stopping':
      return { code: 'stopping', message: 'the run is stopping' };
    case 'waiting':
      return { code: 'waiting', message: 'the run is waiting for participants to join' };
    default:
      return { code: 'starting', message: 'the run is starting' };
  }
}

function isRunTerminalOrAbsent(run: RunState): boolean {
  return run === 'ended' || run === 'crashed' || run === 'none';
}

/** Creates a DOM-independent press-and-hold (momentary) controller for a single writable ECU variable. */
export function createMomentary(
  front: Front,
  ref: string | VariableRef,
  options?: MomentaryOptions,
): MomentaryControl {
  const low = tryGetLowClient(front);
  if (
    typeof front !== 'object' ||
    front === null ||
    typeof front.variable !== 'function' ||
    !front.status ||
    typeof front.status.get !== 'function' ||
    typeof front.status.subscribe !== 'function' ||
    !low?.variables ||
    typeof low.variables.enqueue !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'createMomentary requires a Front instance',
      'refused',
    );
  }

  const named = validateRef(ref);
  const opts = validateMomentaryOptions(options);
  const variable = front.variable(typeof ref === 'string' ? ref : named);
  const errorSink = clientErrorSink(low) ?? rethrowLater;

  const sources = new Set<string | symbol>();
  let closed = false;
  let inFlightTarget: 'on' | 'off' | null = null;
  let pendingOff = false;
  let heldOnConfirmed = false;
  let unknownOnActive = false;
  let releaseUnconfirmed = false;
  let runGeneration = 0;
  let operationSeq = 0;
  let problem: Reason | null = null;

  const readTarget = (): RunTarget | null => {
    const sessionApi = low.session;
    if (typeof sessionApi?.currentTarget === 'function') {
      const target = sessionApi.currentTarget();
      return target ? { instance: target.instance, run_id: target.run_id } : null;
    }
    const status = front.status.get();
    const runId = status.run_id ?? sessionApi?.session?.get?.()?.id ?? null;
    if (runId !== null) return { instance: '', run_id: runId };
    return status.run === 'running' || status.run === 'paused'
      ? { instance: '', run_id: '' }
      : null;
  };

  let activeTarget: RunTarget | null = null;
  let activePeerTarget: WriteTargetRef | null = null;
  let lastObservedTarget: RunTarget | null = readTarget();

  const readCurrentPeerTarget = (): WriteTargetRef | null => {
    const peers =
      typeof low.variables?.state?.get === 'function' ? low.variables.state.get().peers : [];
    return capturePeerTarget(peers, named.peer);
  };

  const availabilityOf = (
    status: FrontStatus,
    view: VariableView,
  ): { enabled: boolean; reason: Reason | null } => {
    if (closed) {
      return {
        enabled: false,
        reason: { code: 'closed', message: 'this momentary control is closed' },
      };
    }
    if (status.link !== 'online') {
      return {
        enabled: false,
        reason: status.problem ?? view.why ?? linkFallbackReason(status.link),
      };
    }
    if (status.run !== 'running' && status.run !== 'paused') {
      return {
        enabled: false,
        reason: view.why ?? runFallbackReason(status.run),
      };
    }
    if (!view.can_write) {
      return {
        enabled: false,
        reason: view.why ?? {
          code: 'not-writable',
          message: 'this variable cannot be written now',
        },
      };
    }
    if (status.run === 'paused' && !opts.allowWhilePaused) {
      return {
        enabled: false,
        reason: {
          code: 'paused',
          message: 'the simulation is paused: resume to hold this control',
        },
      };
    }
    return { enabled: true, reason: null };
  };

  const canSendOffNow = (
    status: FrontStatus = front.status.get(),
    view: VariableView = variable.get(),
  ): boolean =>
    status.link === 'online' &&
    (status.run === 'running' || status.run === 'paused') &&
    view.can_write;

  const read = (): MomentaryState => {
    const status = front.status.get();
    const view = variable.get();
    const { enabled, reason } = availabilityOf(status, view);
    return {
      pressed: sources.size > 0 && enabled,
      writing: inFlightTarget !== null || pendingOff,
      enabled,
      release_unconfirmed: releaseUnconfirmed,
      reason,
      problem,
      view,
    };
  };

  const state = new Writable<MomentaryState>(read(), sameData, errorSink);

  const publish = (): void => {
    state.set(read());
  };

  const reportError = (failure: ActionError): void => {
    if (!opts.onError) return;
    try {
      opts.onError(failure);
    } catch (callbackError) {
      try {
        errorSink(callbackError);
      } catch (sinkError) {
        rethrowLater(sinkError);
      }
    }
  };

  const enqueueThroughBinder = (
    value: WriteValue,
    targetCopy: RunTarget,
    peerTarget: WriteTargetRef | null,
  ): Promise<unknown> => {
    const binder = clientVariableBinder(low);
    const grouped: Record<string, Record<string, WriteValue>> = {
      [named.peer]: { [named.name]: value },
    };
    const writeOptions =
      peerTarget !== null
        ? { targets: { [named.peer]: copyWriteTargetRef(peerTarget) } }
        : undefined;
    const checkLinkGate = (): ActionError | null => {
      const s = front.status.get();
      if (s.link === 'rejected' || s.link === 'incompatible') {
        return new ActionError(s.link, s.problem?.message ?? s.link, 'refused');
      }
      if (s.link !== 'online') {
        return new ActionError('offline', s.problem?.message ?? 'offline', 'refused');
      }
      return null;
    };
    if (binder) {
      return binder.enqueueExplicit(grouped, {
        pinnedTarget: targetCopy,
        ...(writeOptions ? { writeOptions } : {}),
        checkGate: checkLinkGate,
        toActionError: writeFailure,
        silentView: true,
      });
    }
    const gate = checkLinkGate();
    if (gate) return Promise.reject(gate);
    const lowOpts = {
      ...(targetCopy.instance ? { instance: targetCopy.instance } : {}),
      ...(writeOptions ?? {}),
    };
    return Object.keys(lowOpts).length > 0
      ? low.variables.enqueue(grouped, lowOpts)
      : low.variables.enqueue(grouped);
  };

  const sendOff = (
    pinned: RunTarget | null = activeTarget,
    pinnedPeerTarget: WriteTargetRef | null = activePeerTarget,
  ): void => {
    pendingOff = false;
    const current = readTarget();
    if (!pinned || !sameRunTarget(pinned, current)) {
      heldOnConfirmed = false;
      activeTarget = null;
      activePeerTarget = null;
      releaseUnconfirmed = false;
      publish();
      return;
    }

    const status = front.status.get();
    const view = variable.get();
    if (!canSendOffNow(status, view)) {
      heldOnConfirmed = false;
      activeTarget = null;
      activePeerTarget = null;
      if (!isRunTerminalOrAbsent(status.run)) {
        releaseUnconfirmed = true;
      }
      publish();
      return;
    }

    const gen = runGeneration;
    operationSeq += 1;
    const opSeq = operationSeq;
    const targetCopy: RunTarget = { instance: pinned.instance, run_id: pinned.run_id };
    inFlightTarget = 'off';
    if (!closed) {
      problem = null;
    }

    let requestPromise: Promise<unknown>;
    try {
      requestPromise = enqueueThroughBinder(opts.off, targetCopy, pinnedPeerTarget);
    } catch (syncError) {
      requestPromise = Promise.reject(syncError);
    }

    void requestPromise.then(
      () => {
        if (gen !== runGeneration || opSeq !== operationSeq) return;
        inFlightTarget = null;
        heldOnConfirmed = false;
        unknownOnActive = false;
        activeTarget = null;
        activePeerTarget = null;
        releaseUnconfirmed = false;
        if (!closed) {
          problem = null;
        }
        publish();
      },
      (error: unknown) => {
        if (gen !== runGeneration || opSeq !== operationSeq) return;
        const settledTarget = readTarget();
        if (!sameRunTarget(targetCopy, settledTarget)) {
          inFlightTarget = null;
          heldOnConfirmed = false;
          unknownOnActive = false;
          activeTarget = null;
          activePeerTarget = null;
          releaseUnconfirmed = false;
          publish();
          return;
        }
        const failure = writeFailure(error);
        inFlightTarget = null;
        heldOnConfirmed = false;
        unknownOnActive = false;
        activeTarget = null;
        activePeerTarget = null;
        if (!isRunTerminalOrAbsent(front.status.get().run)) {
          releaseUnconfirmed = true;
        }
        if (!closed) {
          problem = { code: failure.code, message: failure.message };
          publish();
          reportError(failure);
        } else {
          publish();
        }
      },
    );
    publish();
  };

  const sendOn = (): void => {
    if (inFlightTarget !== null || heldOnConfirmed || pendingOff) return;
    const pinned = activeTarget;
    if (!pinned || !sameRunTarget(pinned, readTarget())) {
      activeTarget = null;
      publish();
      return;
    }
    const status = front.status.get();
    const view = variable.get();
    if (closed || !availabilityOf(status, view).enabled) {
      activeTarget = null;
      publish();
      return;
    }

    const gen = runGeneration;
    operationSeq += 1;
    const opSeq = operationSeq;
    const targetCopy: RunTarget = { instance: pinned.instance, run_id: pinned.run_id };
    const peerTarget = readCurrentPeerTarget();
    activePeerTarget = peerTarget;
    const hadUnknownOn = unknownOnActive;
    inFlightTarget = 'on';
    problem = null;

    let requestPromise: Promise<unknown>;
    try {
      requestPromise = enqueueThroughBinder(opts.on, targetCopy, peerTarget);
    } catch (syncError) {
      requestPromise = Promise.reject(syncError);
    }

    void requestPromise.then(
      () => {
        if (gen !== runGeneration || opSeq !== operationSeq) return;
        const settledTarget = readTarget();
        if (!sameRunTarget(targetCopy, settledTarget)) {
          inFlightTarget = null;
          pendingOff = false;
          heldOnConfirmed = false;
          activeTarget = null;
          activePeerTarget = null;
          releaseUnconfirmed = false;
          publish();
          return;
        }
        inFlightTarget = null;
        heldOnConfirmed = true;
        unknownOnActive = false;
        if (!closed) {
          problem = null;
        }
        if (pendingOff) {
          sendOff(targetCopy, peerTarget);
          return;
        }
        publish();
      },
      (error: unknown) => {
        if (gen !== runGeneration || opSeq !== operationSeq) return;
        const settledTarget = readTarget();
        if (!sameRunTarget(targetCopy, settledTarget)) {
          inFlightTarget = null;
          pendingOff = false;
          heldOnConfirmed = false;
          unknownOnActive = false;
          activeTarget = null;
          activePeerTarget = null;
          releaseUnconfirmed = false;
          publish();
          return;
        }
        const failure = writeFailure(error);
        const hadPendingOff = pendingOff;
        const wasUnknownOn = hadUnknownOn || failure.outcome === 'unknown';
        inFlightTarget = null;
        pendingOff = false;
        heldOnConfirmed = false;
        if (sources.size === 0) {
          activeTarget = null;
          activePeerTarget = null;
          unknownOnActive = false;
        }
        // Never auto-send a compensating OFF after an uncertain ON; mark release unconfirmed instead.
        if (wasUnknownOn && !isRunTerminalOrAbsent(front.status.get().run)) {
          if (hadPendingOff || sources.size === 0) {
            releaseUnconfirmed = true;
            unknownOnActive = false;
          } else {
            // Still held while ON outcome is unknown: defer release_unconfirmed to release/disable/unload.
            unknownOnActive = true;
          }
        } else {
          unknownOnActive = false;
        }
        if (!closed) {
          problem = { code: failure.code, message: failure.message };
          publish();
          reportError(failure);
        } else {
          publish();
        }
      },
    );
    publish();
  };

  const syncLifecycle = (): void => {
    if (closed) return;

    const nextTarget = readTarget();
    const targetChanged =
      (lastObservedTarget !== null && !sameRunTarget(lastObservedTarget, nextTarget)) ||
      (activeTarget !== null && !sameRunTarget(activeTarget, nextTarget));
    if (targetChanged) {
      runGeneration += 1;
      operationSeq += 1;
      inFlightTarget = null;
      pendingOff = false;
      heldOnConfirmed = false;
      unknownOnActive = false;
      sources.clear();
      activeTarget = null;
      releaseUnconfirmed = false;
      problem = null;
    }
    lastObservedTarget = nextTarget;

    const status = front.status.get();
    const view = variable.get();

    if (isRunTerminalOrAbsent(status.run)) {
      if (inFlightTarget !== null) {
        runGeneration += 1;
        inFlightTarget = null;
      }
      operationSeq += 1;
      sources.clear();
      pendingOff = false;
      heldOnConfirmed = false;
      unknownOnActive = false;
      activeTarget = null;
      releaseUnconfirmed = false;
      publish();
      return;
    }

    const { enabled } = availabilityOf(status, view);
    if (!enabled) {
      const hadActive =
        sources.size > 0 || heldOnConfirmed || inFlightTarget === 'on' || unknownOnActive;
      sources.clear();
      if (hadActive) {
        if (inFlightTarget === 'on') {
          pendingOff = true;
        } else if (inFlightTarget === null && heldOnConfirmed) {
          if (canSendOffNow(status, view)) {
            sendOff(activeTarget);
            return;
          }
          heldOnConfirmed = false;
          activeTarget = null;
          if (status.run !== 'stopping') {
            releaseUnconfirmed = true;
          }
        } else if (inFlightTarget === null && unknownOnActive) {
          unknownOnActive = false;
          activeTarget = null;
          if (status.run !== 'stopping') {
            releaseUnconfirmed = true;
          }
        }
      }
    }

    publish();
  };

  const onLifecycleEvent = (): void => {
    syncLifecycle();
  };

  const stopVariable = variable.subscribe(
    onLifecycleEvent,
    opts.periodMs !== undefined ? { periodMs: opts.periodMs } : undefined,
  );
  const stopStatus = front.status.subscribe(onLifecycleEvent);
  const stopSession = low.session?.session?.subscribe?.(onLifecycleEvent);

  // Reflect any state already established by subscribing to the variable.
  syncLifecycle();

  const fireKeepaliveOff = (): void => {
    const pinned = activeTarget;
    const hadActiveOn = heldOnConfirmed || inFlightTarget === 'on' || inFlightTarget === 'off';
    const hadUnknownOn = unknownOnActive;
    pendingOff = false;
    unknownOnActive = false;
    const status = front.status.get();
    const connState = low.connection?.state?.get?.();
    const sessionReady = low.session?.ready?.get?.();
    const varsSession = low.variables.state?.get?.()?.run_id ?? null;
    const binder = clientVariableBinder(low);
    const sameTarget = pinned !== null && sameRunTarget(pinned, readTarget());
    const linkOpenAndReady =
      status.link === 'online' &&
      (connState === undefined || connState === 'open') &&
      (sessionReady === undefined || sessionReady === true);
    const canKeepalive =
      sameTarget &&
      linkOpenAndReady &&
      (status.run === 'running' || status.run === 'paused') &&
      !binder?.isCompoundStepActive() &&
      (varsSession === null || varsSession === pinned.run_id);

    const pinnedPeerTarget = activePeerTarget;
    runGeneration += 1;
    operationSeq += 1;
    inFlightTarget = null;
    heldOnConfirmed = false;
    activeTarget = null;
    activePeerTarget = null;

    if (canKeepalive && hadActiveOn && !hadUnknownOn) {
      const keepaliveGen = runGeneration;
      const keepaliveOpSeq = operationSeq;
      // U2: keepalive fetch is best-effort and never treated as a delivery guarantee until accepted.
      releaseUnconfirmed = true;
      try {
        const keepaliveOpts = {
          ...(pinned.instance ? { instance: pinned.instance } : {}),
          ...(pinnedPeerTarget !== null
            ? { targets: { [named.peer]: copyWriteTargetRef(pinnedPeerTarget) } }
            : {}),
          keepalive: true,
        };
        void low.variables
          .enqueue({ [named.peer]: { [named.name]: opts.off } }, keepaliveOpts)
          .then(
            () => {
              if (
                !closed &&
                keepaliveGen === runGeneration &&
                keepaliveOpSeq === operationSeq &&
                inFlightTarget === null &&
                !heldOnConfirmed &&
                sources.size === 0 &&
                sameRunTarget(pinned, readTarget())
              ) {
                releaseUnconfirmed = false;
                publish();
              }
            },
            () => undefined,
          );
      } catch {
        // Suppress synchronous transport errors during page unload; releaseUnconfirmed remains true.
      }
    } else if ((hadActiveOn || hadUnknownOn) && sameTarget && !isRunTerminalOrAbsent(status.run)) {
      releaseUnconfirmed = true;
    }
    publish();
  };

  const press = (source?: string | symbol): void => {
    const key = validateSource(source);
    if (closed) return;
    syncLifecycle();
    // U2: never overwrite a pending OFF or re-press while OFF is still pending/in-flight.
    if (inFlightTarget === 'off' || pendingOff) return;
    const status = front.status.get();
    const view = variable.get();
    if (!availabilityOf(status, view).enabled) return;
    const current = readTarget();
    if (!current) return;
    if (activeTarget === null) {
      activeTarget = { instance: current.instance, run_id: current.run_id };
    }
    sources.add(key);
    problem = null;
    if (inFlightTarget === null && !heldOnConfirmed) {
      sendOn();
      return;
    }
    publish();
  };

  const release = (source?: string | symbol, releaseOptions?: MomentaryReleaseOptions): void => {
    const key = validateSource(source);
    const { keepalive } = validateReleaseOptions(releaseOptions, 'release');
    if (closed) return;
    const removed = sources.delete(key);
    if (sources.size > 0) return;
    const shouldRelease = removed || heldOnConfirmed || inFlightTarget === 'on' || unknownOnActive;
    if (!shouldRelease) return;
    if (inFlightTarget === 'off' || pendingOff) {
      if (keepalive) fireKeepaliveOff();
      return;
    }
    if (keepalive) {
      fireKeepaliveOff();
      return;
    }
    if (inFlightTarget === 'on') {
      pendingOff = true;
      publish();
      return;
    }
    if (heldOnConfirmed) {
      sendOff(activeTarget);
      return;
    }
    if (unknownOnActive) {
      const pinned = activeTarget;
      unknownOnActive = false;
      activeTarget = null;
      if (
        pinned !== null &&
        sameRunTarget(pinned, readTarget()) &&
        !isRunTerminalOrAbsent(front.status.get().run)
      ) {
        releaseUnconfirmed = true;
      }
      publish();
      return;
    }
    activeTarget = null;
    publish();
  };

  const releaseAll = (releaseOptions?: MomentaryReleaseOptions): void => {
    const { keepalive } = validateReleaseOptions(releaseOptions, 'releaseAll');
    if (closed) return;
    const hadSources = sources.size > 0;
    sources.clear();
    const shouldRelease =
      hadSources || heldOnConfirmed || inFlightTarget === 'on' || unknownOnActive;
    if (!shouldRelease) {
      publish();
      return;
    }
    if (inFlightTarget === 'off' || pendingOff) {
      if (keepalive) fireKeepaliveOff();
      return;
    }
    if (keepalive) {
      fireKeepaliveOff();
      return;
    }
    if (inFlightTarget === 'on') {
      pendingOff = true;
      publish();
      return;
    }
    if (heldOnConfirmed) {
      sendOff(activeTarget);
      return;
    }
    if (unknownOnActive) {
      const pinned = activeTarget;
      unknownOnActive = false;
      activeTarget = null;
      if (
        pinned !== null &&
        sameRunTarget(pinned, readTarget()) &&
        !isRunTerminalOrAbsent(front.status.get().run)
      ) {
        releaseUnconfirmed = true;
      }
      publish();
      return;
    }
    activeTarget = null;
    publish();
  };

  const close = (): void => {
    if (closed) return;
    const hadUnknownOn = unknownOnActive;
    const pinned = activeTarget;
    const onSameActiveRun =
      pinned !== null &&
      sameRunTarget(pinned, readTarget()) &&
      !isRunTerminalOrAbsent(front.status.get().run);
    closed = true;
    unknownOnActive = false;
    stopVariable();
    stopStatus();
    stopSession?.();
    sources.clear();
    if (inFlightTarget === 'on') {
      pendingOff = onSameActiveRun;
      publish();
      return;
    }
    if (inFlightTarget === null && heldOnConfirmed) {
      sendOff(pinned);
      return;
    }
    if (inFlightTarget === null) {
      activeTarget = null;
    }
    if (hadUnknownOn && onSameActiveRun) {
      releaseUnconfirmed = true;
    }
    pendingOff = false;
    publish();
  };

  return {
    state: state.readonly(),
    press,
    release,
    releaseAll,
    close,
  };
}

/** Wires Pointer, optional Keyboard, and page-exit events on a DOM element to a MomentaryControl. */
export function bindMomentary(
  control: MomentaryControl,
  element: HTMLElement,
  options?: BindMomentaryOptions,
): () => void {
  if (
    typeof control !== 'object' ||
    control === null ||
    !control.state ||
    typeof control.state.get !== 'function' ||
    typeof control.state.subscribe !== 'function' ||
    typeof control.press !== 'function' ||
    typeof control.release !== 'function' ||
    typeof control.releaseAll !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'bindMomentary requires a MomentaryControl instance',
      'refused',
    );
  }
  if (!isEventTargetLike(element)) {
    throw new ActionError(
      'invalid-argument',
      'bindMomentary requires an HTMLElement (EventTarget)',
      'refused',
    );
  }

  const opts = validateBindOptions(options);
  const g = globalThis as { window?: Window; document?: Document };
  const doc = element.ownerDocument ?? (typeof g.document !== 'undefined' ? g.document : null);
  const win =
    element.ownerDocument?.defaultView ?? (typeof g.window !== 'undefined' ? g.window : null);

  const pointerTokens = new Map<number, symbol>();
  const keyTokens = new Map<string, symbol>();
  const keySet = opts.keys.length > 0 ? new Set(opts.keys) : null;
  const keyboardTarget = keySet ? (opts.keyTarget !== undefined ? opts.keyTarget : win) : null;
  let unbound = false;

  const tryReleaseCapture = (pointerId: number): void => {
    if (!opts.pointerCapture) return;
    try {
      const hasCapture =
        typeof element.hasPointerCapture === 'function'
          ? element.hasPointerCapture(pointerId)
          : true;
      if (hasCapture) {
        element.releasePointerCapture?.(pointerId);
      }
    } catch {
      // Capture may already be released or unsupported on synthetic targets.
    }
  };

  const onPointerDown = (event: Event): void => {
    const pe = event as PointerEvent;
    if (pe.button !== 0) return;
    if (!control.state.get().enabled) return;
    const pointerId = pe.pointerId;
    let token = pointerTokens.get(pointerId);
    if (!token) {
      token = Symbol(`pointer:${pointerId}`);
      pointerTokens.set(pointerId, token);
    }
    if (opts.pointerCapture) {
      try {
        element.setPointerCapture?.(pointerId);
      } catch {
        // Synthetic events or detached elements may reject setPointerCapture.
      }
    }
    control.press(token);
  };

  const onPointerEnd = (event: Event): void => {
    const pe = event as PointerEvent;
    const pointerId = pe.pointerId;
    const token = pointerTokens.get(pointerId);
    if (!token) return;
    pointerTokens.delete(pointerId);
    if (event.type !== 'lostpointercapture') {
      tryReleaseCapture(pointerId);
    }
    control.release(token);
  };

  const onContextMenu = (): void => {
    if (pointerTokens.size === 0) return;
    const entries = [...pointerTokens.entries()];
    pointerTokens.clear();
    for (const [id, token] of entries) {
      tryReleaseCapture(id);
      control.release(token);
    }
  };

  const onKeyDown = (event: Event): void => {
    const ke = event as KeyboardEvent;
    if (ke.repeat) return;
    if (!keySet || !keySet.has(ke.code)) return;
    if (!opts.shouldHandleKey(ke)) return;
    if (!control.state.get().enabled) return;
    if (keyTokens.has(ke.code)) return;
    const token = Symbol(`key:${ke.code}`);
    keyTokens.set(ke.code, token);
    control.press(token);
  };

  const onKeyUp = (event: Event): void => {
    const ke = event as KeyboardEvent;
    const token = keyTokens.get(ke.code);
    if (!token) return;
    keyTokens.delete(ke.code);
    control.release(token);
  };

  const clearLocalTracking = (): void => {
    const ids = [...pointerTokens.keys()];
    pointerTokens.clear();
    keyTokens.clear();
    for (const id of ids) {
      tryReleaseCapture(id);
    }
  };

  const onWindowBlur = (): void => {
    clearLocalTracking();
    control.releaseAll();
  };

  const onVisibilityChange = (): void => {
    if (doc?.visibilityState !== 'hidden') return;
    clearLocalTracking();
    control.releaseAll();
  };

  const onPageHide = (): void => {
    clearLocalTracking();
    control.releaseAll({ keepalive: true });
  };

  const applyState = (s: MomentaryState): void => {
    if (opts.activeClass !== null) {
      element.classList?.toggle(opts.activeClass, s.pressed);
    }
    if (opts.syncDisabled && 'disabled' in element) {
      (element as HTMLElement & { disabled: boolean }).disabled = !s.enabled;
    }
    if (!s.pressed) {
      clearLocalTracking();
    }
  };

  element.addEventListener('pointerdown', onPointerDown);
  element.addEventListener('pointerup', onPointerEnd);
  element.addEventListener('pointercancel', onPointerEnd);
  element.addEventListener('lostpointercapture', onPointerEnd);
  element.addEventListener('contextmenu', onContextMenu);

  if (keyboardTarget) {
    keyboardTarget.addEventListener('keydown', onKeyDown);
    keyboardTarget.addEventListener('keyup', onKeyUp);
  }

  if (opts.releaseOnPageExit) {
    win?.addEventListener('blur', onWindowBlur);
    win?.addEventListener('pagehide', onPageHide);
    doc?.addEventListener('visibilitychange', onVisibilityChange);
  }

  const stopState = control.state.subscribe(applyState);
  applyState(control.state.get());

  return (): void => {
    if (unbound) return;
    unbound = true;

    element.removeEventListener('pointerdown', onPointerDown);
    element.removeEventListener('pointerup', onPointerEnd);
    element.removeEventListener('pointercancel', onPointerEnd);
    element.removeEventListener('lostpointercapture', onPointerEnd);
    element.removeEventListener('contextmenu', onContextMenu);

    if (keyboardTarget) {
      keyboardTarget.removeEventListener('keydown', onKeyDown);
      keyboardTarget.removeEventListener('keyup', onKeyUp);
    }

    if (opts.releaseOnPageExit) {
      win?.removeEventListener('blur', onWindowBlur);
      win?.removeEventListener('pagehide', onPageHide);
      doc?.removeEventListener('visibilitychange', onVisibilityChange);
    }

    stopState();

    if (opts.activeClass !== null) {
      element.classList?.remove(opts.activeClass);
    }

    const trackedPointers = [...pointerTokens.entries()];
    const trackedKeys = [...keyTokens.values()];
    pointerTokens.clear();
    keyTokens.clear();
    for (const [id, token] of trackedPointers) {
      tryReleaseCapture(id);
      control.release(token);
    }
    for (const token of trackedKeys) {
      control.release(token);
    }
  };
}
