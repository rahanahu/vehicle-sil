// Shared gesture-pinned button engine for standard Web Components (`src/elements/target-pin.ts`)
// and `@vehicle-sil/gui-client/ui` (`bindActionButton`).
import { clientErrorSink } from './client';
import { isFrontClosed, tryGetLowClient } from './front-low';
import { ActionError, type Front, type RunInputLifetime, type RunInputPin } from './front-types';
import { capturePeerTarget, copyWriteTargetRef } from './front-variable';
import { watch } from './front-public';
import type { AbortSignalLike } from './abort-signal';
import type { RunTarget } from './run-target';
import { rethrowLater } from './values';
import { isAbortSignalLike, type WriteTargetRef } from './variables';

/** Internal symbol allowing `src/elements/target-pin.ts` to share `bindPinnedButtonGesture` directly. */
export const BIND_ACTION_BUTTON_INTERNAL_SYMBOL = Symbol.for(
  'vehicle-sil.gui-client.bind-action-button-internal',
);

/**
 * Pin validity scope checked across a button gesture from press start (`pointerdown` / `keydown`)
 * through activation (`click`):
 * - `'same-run'`: remains valid while the same `(instance, run_id)` is active, even across WebSocket
 *   disconnect/reconnect (for Stop / Force Stop).
 * - `'run'`: requires the same Run, `ready` state, and WebSocket connection epoch (for Pause / Reset / Peer ops).
 * - `'point'`: additionally requires the same confirmed pause stop point (for paused Step / Resume).
 */
export type ActionButtonScope = 'same-run' | 'run' | 'point';

/** Pinned `RunInputPin` with a guaranteed non-null `target`, safe to forward to `ManualInputs` or `Front` actions. */
export type ActionButtonPin = RunInputPin & { readonly target: RunTarget };

/** Resolved run and optional peer target metadata passed alongside `ActionButtonPin` on commit. */
export interface ActionButtonCommitInfo {
  readonly target: RunTarget;
  /** Pinned `{ incarnation, connection_id }` captured at press start when `options.peer` is set, else `null`. */
  readonly peerTarget: WriteTargetRef | null;
}

export interface BindActionButtonOptions {
  /**
   * Validity scope checked from press start to activation (default: `'run'`).
   * Use `'same-run'` for Stop / Force Stop so disconnect/reconnect to the same Run still commits.
   * Use `'point'` for paused Step / Resume actions.
   */
  readonly scope?: ActionButtonScope;
  /**
   * Optional ECU participant name whose `{ incarnation, connection_id }` is pinned at press start.
   * Any peer restart, reconnect, or disappearance before activation invalidates the gesture (0 commits).
   */
  readonly peer?: string;
  /**
   * Optional extra validity check run at press start, on state changes, and at activation.
   * Return `false` to invalidate the gesture.
   */
  readonly isValid?: (pin: ActionButtonPin, info: ActionButtonCommitInfo) => boolean;
  /** Optional `AbortSignal` that removes all listeners, timers, and subscriptions when aborted. */
  readonly signal?: AbortSignalLike;
  /**
   * Invoked once per valid activation with the captured `ActionButtonPin` (`pin.target !== null`).
   * `bindActionButton` is strictly for Run-targeted operations (`pin.target !== null`), not idle Start Run buttons.
   * Inside a `<form>`, set `type="button"` on the button so native form submission does not also fire.
   */
  readonly onCommit: (
    pin: ActionButtonPin,
    info: ActionButtonCommitInfo,
  ) => void | Promise<unknown>;
  /** Optional callback invoked if `onCommit` throws synchronously or returns a rejected Promise while still bound. */
  readonly onError?: (error: unknown) => void;
}

export interface InvalidatedPin {
  readonly kind: 'invalidated';
}

export interface StatusPinTracker extends RunInputLifetime {
  readonly client: Front;
  readonly onChange: (listener: () => void) => () => void;
  /** Revalidates active pins against non-status sources (e.g. controls, scenario, session, or per-peer op state). */
  readonly notify: () => void;
  readonly stop: () => void;
}

/** Internal element-only hook structure passed via `BIND_ACTION_BUTTON_INTERNAL_SYMBOL`. */
export interface BindActionButtonInternalOptions<
  TPin extends { readonly kind: 'pinned' } = { readonly kind: 'pinned' },
> {
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isDisabled?: () => boolean;
  readonly beforeCapture?: (() => void) | undefined;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (pin: TPin) => void;
}

export function sameRunTarget(left: RunTarget | null, right: RunTarget | null): boolean {
  return left?.instance === right?.instance && left?.run_id === right?.run_id;
}

export function snapshotRunTarget(client: Front): RunTarget | null {
  return tryGetLowClient(client)?.session?.currentTarget?.() ?? client.status.get().target;
}

export function snapshotPeerTarget(client: Front, peer: string): WriteTargetRef | null {
  const lowPeers = tryGetLowClient(client)?.variables?.state?.get?.().peers;
  const peers = lowPeers ?? client.peers?.get() ?? [];
  return capturePeerTarget(peers, peer);
}

export function sameOptionalPeerTarget(
  left: WriteTargetRef | null,
  right: WriteTargetRef | null,
): boolean {
  if (left === null && right === null) return true;
  if (left === null || right === null) return false;
  return left.incarnation === right.incarnation && left.connection_id === right.connection_id;
}

export function createStatusPinTracker(client: Front): StatusPinTracker {
  const lifetime = client.createRunInputLifetime();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  };
  const stopStatus = watch(client.status, notify);
  const stopPeers = client.peers ? watch(client.peers, notify) : undefined;
  const low = tryGetLowClient(client);
  const stopVars = low?.variables?.state?.subscribe?.(notify);
  const stopSession = low?.session?.session?.subscribe?.(notify);
  const stopReady = low?.session?.ready?.subscribe?.(notify);
  const stopEpoch = low?.connection?.epoch?.subscribe?.(notify);
  return {
    ...lifetime,
    client,
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify,
    stop(): void {
      listeners.clear();
      stopStatus();
      stopPeers?.();
      stopVars?.();
      stopSession?.();
      stopReady?.();
      stopEpoch?.();
    },
  };
}

const isActivationKey = (key: string): key is 'Enter' | ' ' => key === 'Enter' || key === ' ';

interface KeyboardActivationStamp {
  readonly owner: symbol;
  readonly source: 'Enter' | ' ';
  timer: ReturnType<typeof setTimeout> | undefined;
}

// Tracks an in-flight keyboard activation on a `<button>` across binding replacement so a native
// trusted Enter/Space `click` initiated on an old binding cannot fall through to a replacement.
const inFlightKeyboardActivation = new WeakMap<HTMLButtonElement, KeyboardActivationStamp>();

function clearKeyboardStamp(button: HTMLButtonElement, expected?: KeyboardActivationStamp): void {
  const current = inFlightKeyboardActivation.get(button);
  if (!current || (expected !== undefined && current !== expected)) return;
  clearTimeout(current.timer);
  current.timer = undefined;
  inFlightKeyboardActivation.delete(button);
}

function armKeyboardStampExpiry(button: HTMLButtonElement, stamp: KeyboardActivationStamp): void {
  clearTimeout(stamp.timer);
  stamp.timer = setTimeout(() => {
    clearKeyboardStamp(button, stamp);
  }, 0);
}

// The browser decides whether to forward the click. A press on a link can end
// on adjacent label text, so capture the association at the press.
function pressedLabel(
  path: EventTarget[],
  button: HTMLButtonElement,
): HTMLLabelElement | undefined {
  for (const node of path) {
    if (
      typeof HTMLLabelElement !== 'undefined' &&
      node instanceof HTMLLabelElement &&
      node.control === button
    ) {
      return node;
    }
  }
  return undefined;
}

/**
 * A physical click must match a press on the button or its then-associated
 * label. Keyboard activation and independent zero-detail clicks have their own
 * start points.
 */
export function bindPinnedButtonGesture<TPin extends { readonly kind: 'pinned' }>(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isDisabled: () => boolean;
  readonly beforeCapture?: (() => void) | undefined;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (pin: TPin) => void;
}): () => void {
  const { button, root, tracker, alive, isDisabled, beforeCapture, capture, isValid, onCommit } =
    options;
  const win = button.ownerDocument?.defaultView ?? null;
  const tree = (root ?? button).getRootNode();
  const isShadow = (node: Node): node is ShadowRoot =>
    typeof ShadowRoot !== 'undefined' && node instanceof ShadowRoot;
  const scope: EventTarget = isShadow(tree) ? tree : button.ownerDocument;
  // Observe keys before host shortcuts stop propagation, at the outermost
  // scope whose composedPath still exposes this button.
  let visibleRoot: Node = tree;
  while (isShadow(visibleRoot) && visibleRoot.mode === 'open') {
    visibleRoot = visibleRoot.host.getRootNode();
  }
  const keyScope: EventTarget = isShadow(visibleRoot) ? visibleRoot : (win ?? scope);
  const invalid: InvalidatedPin = { kind: 'invalidated' };
  type Pin = TPin | InvalidatedPin;
  const stillValid = (pin: Pin | undefined): pin is TPin =>
    !!pin && pin.kind === 'pinned' && isValid(pin);
  let pointer:
    { pin: Pin; id: number | undefined; label: HTMLLabelElement | undefined } | undefined;
  let key: { readonly source: 'Enter' | ' '; pin: Pin } | undefined;
  let spaceHeld = false;
  let keyExpiry: ReturnType<typeof setTimeout> | undefined;
  let unbound = false;
  const owner = Symbol('button-gesture');
  let activeKeyStamp: KeyboardActivationStamp | undefined;

  const clearKeyExpiry = () => {
    clearTimeout(keyExpiry);
    keyExpiry = undefined;
  };
  const unsubscribe = tracker.onChange(() => {
    const activePointer = pointer;
    if (activePointer && !stillValid(activePointer.pin) && pointer === activePointer) {
      activePointer.pin = invalid;
    }
    const activeKey = key;
    if (activeKey && !stillValid(activeKey.pin) && key === activeKey) {
      activeKey.pin = invalid;
    }
  });

  const begin = (event: Event) => {
    const e = event as MouseEvent;
    if (e.button !== 0) return;
    // A primary press normally arrives as pointerdown before mousedown.
    // When a secondary button is already held, only mousedown arrives.
    if (e.type === 'mousedown' && e.isTrusted && !(e.buttons & ~1)) return;
    const path = e.composedPath();
    const direct = path.includes(button);
    const label = direct ? undefined : pressedLabel(path, button);
    pointer = undefined;
    if (direct || label) {
      if (alive()) beforeCapture?.();
      const pointerId =
        typeof PointerEvent !== 'undefined' && e instanceof PointerEvent ? e.pointerId : undefined;
      pointer = { pin: capture(), id: pointerId, label };
    }
  };
  const cancel = (event: Event) => {
    const e = event as PointerEvent;
    if (pointer && (pointer.id === undefined || pointer.id === e.pointerId)) pointer = undefined;
  };
  const consumedSpace = () => (spaceHeld ? { source: ' ' as const, pin: invalid } : undefined);
  const down = (event: Event) => {
    const e = event as KeyboardEvent;
    if (!isActivationKey(e.key) || !e.composedPath().includes(button)) return;
    if (e.repeat) {
      if (e.key === 'Enter') e.preventDefault();
      else spaceHeld = true;
      key ??= { source: e.key, pin: invalid };
      return;
    }
    clearKeyExpiry();
    key = undefined;
    clearKeyboardStamp(button);
    const stamp: KeyboardActivationStamp = { owner, source: e.key, timer: undefined };
    inFlightKeyboardActivation.set(button, stamp);
    activeKeyStamp = stamp;
    if (e.key === 'Enter') armKeyboardStampExpiry(button, stamp);
    try {
      if (alive()) beforeCapture?.();
      const captured = capture();
      if (unbound || !alive()) {
        e.preventDefault();
        armKeyboardStampExpiry(button, stamp);
        return;
      }
      key = { source: e.key, pin: captured };
      if (e.key === ' ') spaceHeld = true;
    } catch (error) {
      e.preventDefault();
      armKeyboardStampExpiry(button, stamp);
      if (!unbound) {
        key = { source: e.key, pin: invalid };
        if (e.key === ' ') spaceHeld = true;
      }
      throw error;
    }
  };
  const up = (event: Event) => {
    const e = event as KeyboardEvent;
    if (!isActivationKey(e.key) || !e.composedPath().includes(button)) return;
    if (e.key === ' ') {
      if (!spaceHeld || key?.source !== ' ') e.preventDefault();
      spaceHeld = false;
      if (key?.source !== ' ') return;
      // Space activates after keyup. A canceled default has no click.
      clearKeyExpiry();
      if (activeKeyStamp) armKeyboardStampExpiry(button, activeKeyStamp);
      keyExpiry = setTimeout(() => {
        keyExpiry = undefined;
        key = undefined;
      }, 0);
    } else if (key?.source === 'Enter') {
      key = consumedSpace();
    }
  };
  const blur = () => {
    clearKeyExpiry();
    spaceHeld = false;
    key = undefined;
    if (activeKeyStamp) {
      clearKeyboardStamp(button, activeKeyStamp);
      activeKeyStamp = undefined;
    }
  };
  const click = (event: Event) => {
    const e = event as MouseEvent;
    const id = typeof PointerEvent !== 'undefined' && e instanceof PointerEvent ? e.pointerId : -1;
    const physical = e.detail > 0 || id >= 0;
    if (!physical) {
      const stamp = inFlightKeyboardActivation.get(button);
      if (stamp && stamp.owner !== owner) {
        if (e.isTrusted) {
          clearKeyboardStamp(button, stamp);
          return;
        }
      } else if (stamp && stamp.owner === owner) {
        clearKeyboardStamp(button, stamp);
        if (activeKeyStamp === stamp) activeKeyStamp = undefined;
      }
    }
    if (alive()) beforeCapture?.();
    let pin: Pin | undefined;
    if (physical) {
      const press = pointer;
      pointer = undefined;
      if (
        press &&
        (id < 0 || press.id === undefined || press.id === id) &&
        (!press.label || press.label.control === button)
      ) {
        pin = press.pin;
      }
    } else {
      pin = key?.pin ?? capture();
      clearKeyExpiry();
      key = consumedSpace();
    }
    if (!alive() || isDisabled() || !stillValid(pin) || !alive() || isDisabled()) return;
    // Mouse and Space held on one control form a single activation.
    if (physical && spaceHeld && key?.source === ' ') key.pin = invalid;
    if (!physical) pointer = undefined;
    onCommit(pin);
  };

  const cleanups: (() => void)[] = [];
  const listen = (
    target: EventTarget,
    type: string,
    handler: EventListener,
    captureOpt?: boolean,
  ): void => {
    cleanups.push(() => {
      target.removeEventListener(type, handler, captureOpt);
    });
    target.addEventListener(type, handler, captureOpt);
  };
  const cleanup = (): void => {
    if (unbound) return;
    unbound = true;
    clearKeyExpiry();
    if (activeKeyStamp) {
      armKeyboardStampExpiry(button, activeKeyStamp);
      activeKeyStamp = undefined;
    }
    pointer = undefined;
    key = undefined;
    spaceHeld = false;
    try {
      unsubscribe();
    } finally {
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          cleanups[i]!();
        } catch {
          // Continue unwinding remaining listeners if a target rejects removal.
        }
      }
      cleanups.length = 0;
    }
  };

  try {
    listen(scope, 'pointerdown', begin, true);
    listen(scope, 'mousedown', begin, true);
    if (win) listen(win, 'pointercancel', cancel, true);
    listen(keyScope, 'keydown', down, true);
    listen(keyScope, 'keyup', up, true);
    listen(button, 'blur', blur);
    listen(button, 'click', click);
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}

const ACTION_BUTTON_OPTION_FIELDS = new Set([
  'scope',
  'peer',
  'isValid',
  'signal',
  'onCommit',
  'onError',
]);
const ACTION_BUTTON_SCOPES = new Set<ActionButtonScope>(['same-run', 'run', 'point']);

function readInternalOptions(options: unknown): BindActionButtonInternalOptions | null {
  if (typeof options !== 'object' || options === null) return null;
  const raw = (options as Record<symbol, unknown>)[BIND_ACTION_BUTTON_INTERNAL_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as BindActionButtonInternalOptions) : null;
}

function validateActionButtonOptions(options: unknown): BindActionButtonOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of bindActionButton must be an object',
      'refused',
    );
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw new ActionError(
      'invalid-argument',
      'the options of bindActionButton must be a plain object',
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !ACTION_BUTTON_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of bindActionButton have ${unknown.join(', ')}, which bindActionButton does not know: the fields are ${[...ACTION_BUTTON_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const scope = candidate['scope'];
  if (
    scope !== undefined &&
    (typeof scope !== 'string' || !ACTION_BUTTON_SCOPES.has(scope as ActionButtonScope))
  ) {
    throw new ActionError(
      'invalid-argument',
      "options.scope must be 'same-run', 'run', or 'point'",
      'refused',
    );
  }
  const peer = candidate['peer'];
  if (peer !== undefined && (typeof peer !== 'string' || peer.length === 0)) {
    throw new ActionError('invalid-argument', 'options.peer must be a non-empty string', 'refused');
  }
  const isValid = candidate['isValid'];
  if (isValid !== undefined && typeof isValid !== 'function') {
    throw new ActionError('invalid-argument', 'options.isValid must be a function', 'refused');
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const onCommit = candidate['onCommit'];
  if (typeof onCommit !== 'function') {
    throw new ActionError('invalid-argument', 'options.onCommit must be a function', 'refused');
  }
  const onError = candidate['onError'];
  if (onError !== undefined && typeof onError !== 'function') {
    throw new ActionError('invalid-argument', 'options.onError must be a function', 'refused');
  }
  return candidate as unknown as BindActionButtonOptions;
}

/**
 * Binds a Run-targeted `<button>` (`pin.target !== null`) using the same gesture-pinning engine as
 * `<vsil-run-controls>` and `<vsil-time-controls>`: preserves press-to-click run/link/pause-point/peer identity,
 * forwards `<label for="...">` activations, blocks held-key repeats, and cleans up all listeners on unbind or `AbortSignal`.
 *
 * Public boundaries:
 * - Only commits when `pin.target !== null` (do not use for idle Start Run buttons).
 * - Inside a `<form>`, set `type="button"` on the button so native form submission does not also fire.
 */
export function bindActionButton(
  front: Front,
  button: HTMLButtonElement,
  options: BindActionButtonOptions,
): () => void {
  const internal = readInternalOptions(options);
  if (internal) {
    const isDisabled =
      internal.isDisabled ??
      (() => button.disabled || button.getAttribute('aria-disabled') === 'true');
    return bindPinnedButtonGesture({
      button,
      ...(internal.root !== undefined ? { root: internal.root } : {}),
      tracker: internal.tracker,
      alive: internal.alive,
      isDisabled,
      beforeCapture: internal.beforeCapture,
      capture: internal.capture,
      isValid: internal.isValid,
      onCommit: internal.onCommit,
    });
  }

  if (
    typeof front !== 'object' ||
    front === null ||
    typeof front.createRunInputLifetime !== 'function' ||
    !front.status ||
    typeof front.status.get !== 'function' ||
    typeof front.status.subscribe !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'bindActionButton requires a Front instance',
      'refused',
    );
  }
  if (
    typeof button !== 'object' ||
    button === null ||
    typeof button.addEventListener !== 'function' ||
    typeof button.removeEventListener !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'bindActionButton requires an HTMLButtonElement',
      'refused',
    );
  }

  const opts = validateActionButtonOptions(options);
  const signal = opts.signal;
  if (signal?.aborted || isFrontClosed(front)) {
    return () => undefined;
  }

  const scope: ActionButtonScope = opts.scope ?? 'run';
  const peer = opts.peer;
  const extraIsValid = opts.isValid;
  const onCommit = opts.onCommit;
  const onError = opts.onError;
  const low = tryGetLowClient(front);
  const errorSink = (low ? clientErrorSink(low) : undefined) ?? rethrowLater;
  const tracker = createStatusPinTracker(front);
  let unbound = false;
  const isAlive = (): boolean => !unbound && !isFrontClosed(front) && !signal?.aborted;

  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';
  const currentPeer = (): WriteTargetRef | null =>
    peer !== undefined ? snapshotPeerTarget(front, peer) : null;

  interface CapturedActionPin {
    readonly kind: 'pinned';
    readonly pin: ActionButtonPin;
    readonly peerTarget: WriteTargetRef | null;
  }

  const infoOf = (captured: CapturedActionPin): ActionButtonCommitInfo => ({
    target: captured.pin.target,
    peerTarget: captured.peerTarget ? copyWriteTargetRef(captured.peerTarget) : null,
  });

  const isScopeValid = (pin: ActionButtonPin): boolean =>
    scope === 'same-run' ? tracker.isSameRun(pin) : tracker.isCurrent(pin, scope);

  const isCapturedValid = (captured: CapturedActionPin): boolean =>
    isAlive() &&
    isScopeValid(captured.pin) &&
    (peer === undefined || sameOptionalPeerTarget(captured.peerTarget, currentPeer())) &&
    (extraIsValid === undefined || extraIsValid(captured.pin, infoOf(captured))) &&
    isAlive();

  const reportCommitError = (error: unknown): void => {
    if (!isAlive()) return;
    if (onError) {
      try {
        onError(error);
      } catch (callbackError) {
        try {
          errorSink(callbackError);
        } catch (sinkError) {
          rethrowLater(sinkError);
        }
      }
      return;
    }
    if (error instanceof ActionError) return;
    try {
      errorSink(error);
    } catch (sinkError) {
      rethrowLater(sinkError);
    }
  };

  let unbindGesture: () => void;
  try {
    unbindGesture = bindPinnedButtonGesture<CapturedActionPin>({
      button,
      tracker,
      alive: isAlive,
      isDisabled,
      capture: () => {
        if (!isAlive() || isDisabled()) return { kind: 'invalidated' };
        const pin = tracker.capture();
        if (!pin.target) return { kind: 'invalidated' };
        const captured: CapturedActionPin = {
          kind: 'pinned',
          pin: pin as ActionButtonPin,
          peerTarget: currentPeer(),
        };
        return (extraIsValid === undefined || extraIsValid(captured.pin, infoOf(captured))) &&
          isAlive()
          ? captured
          : { kind: 'invalidated' };
      },
      isValid: isCapturedValid,
      onCommit: (captured) => {
        try {
          const result = onCommit(captured.pin, infoOf(captured));
          if (
            result !== null &&
            typeof result === 'object' &&
            typeof (result as PromiseLike<unknown>).then === 'function'
          ) {
            void Promise.resolve(result).catch(reportCommitError);
          }
        } catch (error) {
          reportCommitError(error);
        }
      },
    });
  } catch (error) {
    unbound = true;
    tracker.stop();
    throw error;
  }

  const onAbort = () => unbind();
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    try {
      unbindGesture();
    } finally {
      try {
        tracker.stop();
      } finally {
        if (signal) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
      }
    }
  };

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
