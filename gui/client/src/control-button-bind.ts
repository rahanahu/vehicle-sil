// Internal shared controller-button binder (`PeerControlView.bindButton` & `BusGatesController.bindButton`).
// Reuses `action-button.ts`'s `bindPinnedButtonGesture` with a ref-counted `StatusPinTracker` per `Front`
// and a ref-counted per-`(Front, state)` scoped tracker facade (1 `state.subscribe` + 1 `pinTracker.onChange`
// per active controller), enforces single active binding per `<button>` via auto-replacement, registers active
// bindings in the owning controller's `Set` so `controller.close()` unbinds all buttons, and isolates callback
// exceptions.
import type { AbortSignalLike } from './abort-signal';
import {
  bindPinnedButtonGesture,
  createStatusPinTracker,
  type StatusPinTracker,
} from './action-button';
import { clientErrorSink } from './client';
import { isFrontClosed, tryGetLowClient } from './front-low';
import { ActionError, type Front } from './front-types';
import { callEach, rethrowLater, type Readable } from './values';
import { isAbortSignalLike } from './variables';

interface ScopedTrackerEntry {
  readonly tracker: StatusPinTracker;
  refs: number;
  readonly stop: () => void;
}

interface SharedTrackerEntry {
  readonly tracker: StatusPinTracker;
  readonly states: WeakMap<Readable<unknown>, ScopedTrackerEntry>;
  refs: number;
}

const sharedPinTrackers = new WeakMap<Front, SharedTrackerEntry>();
const activeButtonBindings = new WeakMap<HTMLButtonElement, () => void>();
const capturingEnterButtons = new WeakSet<HTMLButtonElement>();

function acquireSharedPinTracker(front: Front): {
  readonly entry: SharedTrackerEntry;
  readonly release: () => void;
} {
  let entry = sharedPinTrackers.get(front);
  if (!entry) {
    entry = {
      tracker: createStatusPinTracker(front),
      states: new WeakMap<Readable<unknown>, ScopedTrackerEntry>(),
      refs: 0,
    };
    sharedPinTrackers.set(front, entry);
  }
  entry.refs += 1;
  let released = false;
  return {
    entry,
    release: () => {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.refs <= 0) {
        if (sharedPinTrackers.get(front) === entry) sharedPinTrackers.delete(front);
        entry.tracker.stop();
      }
    },
  };
}

function acquireScopedPinTracker(
  front: Front,
  state: Readable<unknown>,
): {
  readonly tracker: StatusPinTracker;
  readonly release: () => void;
} {
  let scoped = sharedPinTrackers.get(front)?.states.get(state);
  if (!scoped) {
    const { entry: frontEntry, release: releaseFront } = acquireSharedPinTracker(front);
    const listeners = new Set<() => void>();
    const errorSink = resolveFrontErrorSink(front);
    let stopped = false;
    const notify = (): void => {
      if (stopped || listeners.size === 0) return;
      callEach(listeners, [], errorSink, () => !stopped);
    };
    let stopFront: (() => void) | undefined;
    let stopState: (() => void) | undefined;
    try {
      stopFront = frontEntry.tracker.onChange(notify);
      stopState = state.subscribe(notify);
    } catch (error) {
      stopped = true;
      try {
        stopState?.();
      } finally {
        try {
          stopFront?.();
        } finally {
          releaseFront();
        }
      }
      throw error;
    }
    const created: ScopedTrackerEntry = {
      tracker: {
        ...frontEntry.tracker,
        onChange(listener: () => void): () => void {
          if (stopped) return () => undefined;
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        notify,
        stop(): void {
          // Lifecycle is managed by `acquireScopedPinTracker`'s ref-counted release handle.
        },
      },
      refs: 0,
      stop: () => {
        if (stopped) return;
        stopped = true;
        if (frontEntry.states.get(state) === created) {
          frontEntry.states.delete(state);
        }
        listeners.clear();
        try {
          stopState?.();
        } finally {
          try {
            stopFront?.();
          } finally {
            releaseFront();
          }
        }
      },
    };
    frontEntry.states.set(state, created);
    scoped = created;
  }

  const active = scoped;
  active.refs += 1;
  let released = false;
  return {
    tracker: active.tracker,
    release: () => {
      if (released) return;
      released = true;
      active.refs -= 1;
      if (active.refs <= 0) {
        active.stop();
      }
    },
  };
}

export function resolveFrontErrorSink(front: Front): (error: unknown) => void {
  const low = tryGetLowClient(front);
  return (low ? clientErrorSink(low) : undefined) ?? rethrowLater;
}

export function reportToErrorSink(errorSink: (error: unknown) => void, error: unknown): void {
  try {
    errorSink(error);
  } catch (sinkError) {
    rethrowLater(sinkError);
  }
}

export function isPlainOptionObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertAllowedOptionKeys(
  options: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  fnName: string,
): void {
  const unknown = Object.keys(options).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of ${fnName} have ${unknown.join(', ')}, which ${fnName} does not know: the fields are ${[...allowed].join(', ')}`,
      'refused',
    );
  }
}

export function assertButtonArg(
  button: unknown,
  fnName: string,
): asserts button is HTMLButtonElement {
  if (
    typeof button !== 'object' ||
    button === null ||
    typeof (button as HTMLButtonElement).addEventListener !== 'function' ||
    typeof (button as HTMLButtonElement).removeEventListener !== 'function'
  ) {
    throw new ActionError('invalid-argument', `${fnName} requires an HTMLButtonElement`, 'refused');
  }
}

export function assertOptionalSignal(signal: unknown): AbortSignalLike | undefined {
  if (signal === undefined) return undefined;
  if (!isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  return signal;
}

export function assertOptionalFunction<T>(value: unknown, fieldName: string): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new ActionError('invalid-argument', `options.${fieldName} must be a function`, 'refused');
  }
  return value as T;
}

export function assertOptionalRoot(root: unknown): Node | undefined {
  if (root === undefined) return undefined;
  if (
    typeof root !== 'object' ||
    root === null ||
    typeof (root as Node).getRootNode !== 'function'
  ) {
    throw new ActionError('invalid-argument', 'options.root must be a DOM Node', 'refused');
  }
  return root as Node;
}

export function isButtonDisabled(button: HTMLButtonElement): boolean {
  return (
    Boolean(button.disabled) ||
    (typeof button.getAttribute === 'function' && button.getAttribute('aria-disabled') === 'true')
  );
}

export function bindControllerButton<TPin>(params: {
  readonly front: Front;
  readonly state: Readable<unknown>;
  readonly button: HTMLButtonElement;
  readonly registry: Set<() => void>;
  readonly isClosed: () => boolean;
  readonly capture: () => TPin | null;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (
    pin: TPin,
    isAlive: () => boolean,
    isCurrentValid: (pin: TPin) => boolean,
  ) => void | Promise<unknown>;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly signal?: AbortSignalLike | undefined;
  readonly root?: Node | undefined;
}): () => void {
  const {
    front,
    state,
    button,
    registry,
    isClosed,
    capture,
    isValid,
    onCommit,
    onError,
    signal,
    root,
  } = params;

  let skipNextTrustedClick = capturingEnterButtons.has(button);
  const previousUnbind = activeButtonBindings.get(button);
  if (previousUnbind) {
    previousUnbind();
  }

  if (isClosed() || isFrontClosed(front) || signal?.aborted) return () => undefined;

  let skipTimer: ReturnType<typeof setTimeout> | undefined;
  const clearSkipNextTrustedClick = (): void => {
    skipNextTrustedClick = false;
    clearTimeout(skipTimer);
    skipTimer = undefined;
  };
  if (skipNextTrustedClick) {
    skipTimer = setTimeout(clearSkipNextTrustedClick, 0);
  }

  const errorSink = resolveFrontErrorSink(front);
  const { tracker: pinTracker, release: releasePinTracker } = acquireScopedPinTracker(front, state);
  let unbound = false;
  const isAlive = (): boolean =>
    !unbound && !isClosed() && !isFrontClosed(front) && !signal?.aborted;

  const reportError = (error: unknown): void => {
    if (!isAlive()) return;
    if (onError) {
      try {
        onError(error);
      } catch (callbackError) {
        reportToErrorSink(errorSink, callbackError);
      }
      return;
    }
    if (error instanceof ActionError) return;
    reportToErrorSink(errorSink, error);
  };

  const safeIsValid = (pin: TPin): boolean => {
    if (!isAlive()) return false;
    try {
      return Boolean(isValid(pin)) && isAlive();
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const isDisabled = (): boolean => isButtonDisabled(button);

  let unbindGesture: (() => void) | undefined;
  try {
    unbindGesture = bindPinnedButtonGesture<{ readonly kind: 'pinned'; readonly pin: TPin }>({
      button,
      ...(root !== undefined ? { root } : {}),
      tracker: pinTracker,
      alive: isAlive,
      isDisabled,
      capture: (source) => {
        if (source === 'trusted-click' && skipNextTrustedClick) {
          clearSkipNextTrustedClick();
          return { kind: 'invalidated' };
        }
        if (source === 'pointer' || source === 'enter-key' || source === 'key') {
          clearSkipNextTrustedClick();
        }
        if (!isAlive() || isDisabled()) return { kind: 'invalidated' };
        const runCapture = ():
          { readonly kind: 'pinned'; readonly pin: TPin } | { readonly kind: 'invalidated' } => {
          const pin = capture();
          if (pin === null || !safeIsValid(pin)) return { kind: 'invalidated' };
          return { kind: 'pinned', pin };
        };
        if (source !== 'enter-key') return runCapture();
        capturingEnterButtons.add(button);
        try {
          return runCapture();
        } finally {
          capturingEnterButtons.delete(button);
        }
      },
      isValid: ({ pin }) => safeIsValid(pin),
      onCommit: ({ pin }) => {
        if (isDisabled() || !safeIsValid(pin) || isDisabled()) return;
        try {
          const res = onCommit(pin, isAlive, safeIsValid);
          if (
            res !== null &&
            typeof res === 'object' &&
            typeof (res as PromiseLike<unknown>).then === 'function'
          ) {
            void Promise.resolve(res).catch(reportError);
          }
        } catch (error) {
          reportError(error);
        }
      },
    });
  } catch (error) {
    unbound = true;
    clearSkipNextTrustedClick();
    try {
      unbindGesture?.();
    } finally {
      releasePinTracker();
    }
    throw error;
  }

  const unbindGestureFn = unbindGesture;
  const onAbort = () => unbind();
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    clearSkipNextTrustedClick();
    if (activeButtonBindings.get(button) === unbind) {
      activeButtonBindings.delete(button);
    }
    registry.delete(unbind);
    try {
      unbindGestureFn();
    } finally {
      try {
        releasePinTracker();
      } finally {
        if (signal) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore cleanup errors on custom AbortSignalLike implementations.
          }
        }
      }
    }
  };

  activeButtonBindings.set(button, unbind);
  registry.add(unbind);
  if (signal) {
    if (signal.aborted) {
      unbind();
      return () => undefined;
    }
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch (error) {
      unbind();
      throw error;
    }
  }
  if (signal?.aborted || !isAlive()) {
    unbind();
    return () => undefined;
  }
  return unbind;
}
