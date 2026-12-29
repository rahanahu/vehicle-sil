// 3-state DOM gesture Run-pinning machine for `FrontVariable.bindRange(input, options)` (`RC-03`).
// Keeps public types completely DOM-free via `RangeInputLike` and delegates all writes through
// `FrontVariable.writeLatest(value, { target })` so admission/exclusion stays single-authority.
import {
  ActionError,
  type BindRangeOptions,
  type FrontVariable,
  type RangeInputLike,
  type VariableView,
} from './front-types';
import { createRunInputLifetime, type RunInputPin } from './run-input-lifetime';
import type { GuiClient } from './client';
import type { VariableRef } from './variables-types';
import type { RunTarget } from './session';
import { rethrowLater, type ErrorSink } from './values';
import { BIND_RANGE_INTERNAL_SYMBOL, WRITE_INITIATOR_SYMBOL } from './variable-binding-types';
import { appliedRangeValue, hasRange } from './variable-state';
import {
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  type WriteTargetRef,
  capturePeerTarget,
  isAbortSignalLike,
} from './variables';

interface BindRangeInternalOptions {
  readonly initiator?: symbol | null | undefined;
  readonly alive?: (() => boolean) | undefined;
  readonly attrMin?: number | null | undefined;
  readonly attrMax?: number | null | undefined;
  readonly attrStep?: string | null | undefined;
  readonly requireRange?: boolean | undefined;
  readonly onStaleInput?: (() => void) | undefined;
  readonly onSync?: ((view: VariableView, locked: boolean, ranged: boolean) => void) | undefined;
}

function readBindRangeInternal(options: unknown): BindRangeInternalOptions | null {
  if (typeof options !== 'object' || options === null) return null;
  const raw = (options as Record<symbol, unknown>)[BIND_RANGE_INTERNAL_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as BindRangeInternalOptions) : null;
}

const BIND_RANGE_OPTION_FIELDS = new Set(['signal', 'periodMs', 'commitOn', 'onInput', 'manual']);

const SLIDER_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

export function validateBindRangeOptions(options: unknown): BindRangeOptions {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of bindRange must be an object',
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !BIND_RANGE_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of bindRange have ${unknown.join(', ')}, which bindRange does not know: the fields are ${[...BIND_RANGE_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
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
  const commitOn = candidate['commitOn'];
  if (commitOn !== undefined && commitOn !== 'input' && commitOn !== 'change') {
    throw new ActionError(
      'invalid-argument',
      "options.commitOn must be 'input' or 'change'",
      'refused',
    );
  }
  const onInput = candidate['onInput'];
  if (onInput !== undefined && typeof onInput !== 'function') {
    throw new ActionError('invalid-argument', 'options.onInput must be a function', 'refused');
  }
  return candidate as BindRangeOptions;
}

/**
 * Binds an `<input type="range">` (`RangeInputLike`) to `variable` with the 3-state DOM gesture
 * Run-pinning machine (`04-unified-design.md` §1.3D / `RC-03`).
 */
export function bindRangeControl(
  variable: Pick<FrontVariable, 'get' | 'subscribe' | 'writeLatest'>,
  low: GuiClient,
  ref: VariableRef,
  input: RangeInputLike,
  rawOptions?: BindRangeOptions,
  onError: ErrorSink = rethrowLater,
  handleActive?: () => boolean,
): () => void {
  if (
    typeof input !== 'object' ||
    input === null ||
    typeof input.addEventListener !== 'function' ||
    typeof input.removeEventListener !== 'function'
  ) {
    throw new ActionError(
      'invalid-argument',
      'bindRange requires an HTMLInputElement-like object with addEventListener/removeEventListener',
      'refused',
    );
  }
  const options = validateBindRangeOptions(rawOptions);
  const internal = readBindRangeInternal(rawOptions);
  const lifetime = createRunInputLifetime(low);
  const manual = options.manual;
  if (
    manual !== undefined &&
    (typeof manual?.capture !== 'function' || !lifetime.isCurrent(manual.capture()))
  ) {
    throw new ActionError(
      'invalid-argument',
      'manual inputs must belong to this client',
      'refused',
    );
  }
  const signal = options.signal;
  if (signal?.aborted) {
    return () => undefined;
  }

  const commitOn = options.commitOn ?? 'input';
  const onInputCb = options.onInput;
  const win = input.ownerDocument?.defaultView ?? null;

  let unbound = false;
  interface RangeGesturePin {
    readonly run: RunInputPin;
    readonly peerTarget: WriteTargetRef | null;
  }
  const currentPeerTarget = (): WriteTargetRef | null =>
    capturePeerTarget(low.variables.state.get().peers, ref.peer);
  const samePeerTarget = (a: WriteTargetRef | null, b: WriteTargetRef | null): boolean =>
    a === null && b === null
      ? true
      : a !== null &&
        b !== null &&
        a.incarnation === b.incarnation &&
        a.connection_id === b.connection_id;
  // undefined permits standalone input, null consumes an invalid physical gesture.
  let gesturePin: RangeGesturePin | null | undefined;
  // The thumb can outlive a cancelled gesture, even before the first measurement.
  let inputPin: RangeGesturePin | undefined;
  let activePointerId: number | null = null;
  const heldSliderKeys = new Set<string>();
  // change can follow release in a microtask. Only the last input can owe a commit.
  let pending: { pin: RangeGesturePin | null; value: number } | undefined;
  let pendingCommitTimer: ReturnType<typeof setTimeout> | undefined;

  const snapshotPin = (): RangeGesturePin | null =>
    handleActive && !handleActive()
      ? null
      : { run: lifetime.capture(), peerTarget: currentPeerTarget() };
  const valid = (
    pin: RangeGesturePin | null,
  ): pin is RangeGesturePin & { run: RunInputPin & { target: RunTarget } } =>
    !unbound &&
    !!pin?.run.target &&
    lifetime.isCurrent(pin.run) &&
    samePeerTarget(pin.peerTarget, currentPeerTarget()) &&
    (!handleActive || handleActive());

  const clearPendingCommit = (): void => {
    clearTimeout(pendingCommitTimer);
    pendingCommitTimer = undefined;
    pending = undefined;
  };

  const isDomValueLocked = (): boolean => gesturePin !== undefined || pending !== undefined;

  const effectiveRangeOf = (
    view: VariableView,
  ): { min: number | null; max: number | null; ranged: boolean } => {
    const min =
      internal?.attrMin !== undefined && internal.attrMin !== null ? internal.attrMin : view.min;
    const max =
      internal?.attrMax !== undefined && internal.attrMax !== null ? internal.attrMax : view.max;
    return { min, max, ranged: hasRange({ min, max }) };
  };

  const commitValue = (val: number, pin: RangeGesturePin | null): void => {
    if ((internal?.alive && !internal.alive()) || !valid(pin)) return;
    if (manual && manual.stage(ref, val, pin.run) !== 'running') return;
    const writeOpts = { target: pin.run.target, signal: manual?.signal };
    if (internal?.initiator) {
      Object.defineProperty(writeOpts, WRITE_INITIATOR_SYMBOL, {
        value: internal.initiator,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
    variable.writeLatest(val, writeOpts);
  };

  const notifySync = (view: VariableView, ranged: boolean): void => {
    if (!internal?.onSync || unbound) return;
    try {
      internal.onSync(view, isDomValueLocked(), ranged);
    } catch (error) {
      try {
        onError(error);
      } catch (sinkError) {
        rethrowLater(sinkError);
      }
    }
  };

  const syncDomFromView = (view: VariableView): void => {
    if (unbound) return;
    const { min, max, ranged } = effectiveRangeOf(view);
    input.disabled =
      !view.can_write ||
      (manual?.busy === true && view.info?.role !== 'parameter') ||
      (internal?.requireRange === true && !ranged);
    // Never overwrite input.min/max/step/value while a pointer/key gesture or pending trailing
    // `change` window is active: mutating min/max/step runs HTML <input type="range"> value
    // sanitization (§4.10.5.1.13) and clamps input.value mid-drag. Once unlocked, write
    // min/max/step before value so values outside [0, 100] or fractional steps restore intact.
    if (!isDomValueLocked()) {
      if (internal) {
        if (ranged) {
          input.min = String(min);
          input.max = String(max);
          input.step =
            internal.attrStep !== undefined && internal.attrStep !== null
              ? internal.attrStep
              : view.step === null
                ? 'any'
                : String(view.step);
        }
      } else {
        input.min = view.min !== null ? String(view.min) : '';
        input.max = view.max !== null ? String(view.max) : '';
        input.step = view.step !== null ? String(view.step) : '';
      }
      const displayed =
        manual?.pending(ref) ??
        (view.pending_value === null
          ? appliedRangeValue(view.condition, view.write_status)
          : null) ??
        view.display_value;
      if (typeof displayed === 'number' && Number.isFinite(displayed)) {
        inputPin = undefined;
        input.value = String(displayed);
      }
    }
    notifySync(view, ranged);
  };

  const schedulePendingCommitExpiry = (): void => {
    clearTimeout(pendingCommitTimer);
    pendingCommitTimer = setTimeout(() => {
      clearPendingCommit();
      if (!unbound && !isDomValueLocked()) {
        syncDomFromView(variable.get());
      }
    }, 0);
    (pendingCommitTimer as { unref?: () => void }).unref?.();
  };

  const endGesture = (): void => {
    gesturePin = undefined;
    if (pending !== undefined) {
      schedulePendingCommitExpiry();
    } else {
      syncDomFromView(variable.get());
    }
  };

  const pointerIdOf = (e: unknown): number => {
    const id = (e as { pointerId?: unknown } | null | undefined)?.pointerId;
    return typeof id === 'number' && Number.isFinite(id) ? id : 0;
  };

  const onPointerDown = (e: unknown): void => {
    if (unbound || activePointerId !== null) return;
    const pid = pointerIdOf(e);
    activePointerId = pid;
    clearPendingCommit();
    gesturePin = snapshotPin();

    try {
      input.setPointerCapture?.(pid);
    } catch {
      // Ignore setPointerCapture failures (e.g. synthetic events or non-pointer inputs).
    }
  };

  const onPointerEnd = (e: unknown): void => {
    if (unbound || activePointerId === null) return;
    if (pointerIdOf(e) !== activePointerId) return;
    activePointerId = null;
    if (heldSliderKeys.size === 0) {
      endGesture();
    }
  };

  const onPointerCancel = (e: unknown): void => {
    if (unbound || activePointerId === null) return;
    if (pointerIdOf(e) !== activePointerId) return;
    activePointerId = null;
    clearPendingCommit();
    if (heldSliderKeys.size === 0) {
      endGesture();
    }
  };

  const onKeyDown = (e: unknown): void => {
    if (unbound) return;
    const ev = e as { repeat?: unknown; key?: unknown } | null | undefined;
    if (typeof ev?.key !== 'string' || !SLIDER_KEYS.has(ev.key)) return;
    if (ev.repeat) {
      heldSliderKeys.add(ev.key);

      if (gesturePin === undefined) {
        clearPendingCommit();
        gesturePin = null;
      }
      return;
    }
    if (gesturePin === undefined) {
      clearPendingCommit();
      gesturePin = snapshotPin();
    }
    heldSliderKeys.add(ev.key);
  };

  const onKeyUp = (e: unknown): void => {
    if (unbound) return;
    const key = (e as { key?: unknown } | null | undefined)?.key;
    if (typeof key !== 'string' || !heldSliderKeys.delete(key)) return;
    if (activePointerId === null && heldSliderKeys.size === 0) {
      endGesture();
    }
  };

  const onBlur = (): void => {
    if (unbound || heldSliderKeys.size === 0) return;
    heldSliderKeys.clear();
    if (activePointerId === null) {
      endGesture();
    }
  };

  const onInput = (): void => {
    if (unbound) return;
    const val = input.valueAsNumber;
    if (!Number.isFinite(val)) return;
    const view = variable.get();
    const { ranged } = effectiveRangeOf(view);
    if (internal?.requireRange && !ranged) return;
    const pin = gesturePin !== undefined ? gesturePin : snapshotPin();
    clearTimeout(pendingCommitTimer);
    pendingCommitTimer = undefined;
    const edit = { pin, value: val };
    pending = edit;
    if (gesturePin === undefined) {
      schedulePendingCommitExpiry();
    }
    if (internal?.onStaleInput) {
      inputPin = pin ?? undefined;
      // A stray key repeat also lacks a valid pin. If the current value can
      // be restored on release, hiding the slider here would steal focus.
      if (!valid(pin) && view.condition.kind === 'waiting') internal.onStaleInput();
    }
    notifySync(view, ranged);
    if (!valid(pin)) return;
    if (onInputCb) {
      try {
        onInputCb(val);
      } catch (error) {
        try {
          onError(error);
        } catch (sinkError) {
          rethrowLater(sinkError);
        }
      }
      if (unbound) return;
    }
    if (commitOn === 'input' && pending === edit) commitValue(val, pin);
  };

  const onChange = (): void => {
    if (unbound) return;
    const val = input.valueAsNumber;
    if (!Number.isFinite(val)) {
      clearPendingCommit();
      if (!unbound && !isDomValueLocked()) {
        syncDomFromView(variable.get());
      }
      return;
    }
    const currentView = variable.get();
    const { ranged } = effectiveRangeOf(currentView);
    if (internal?.requireRange && !ranged) {
      clearPendingCommit();
      if (!unbound && !isDomValueLocked()) {
        syncDomFromView(currentView);
      }
      return;
    }
    const last = pending;
    clearPendingCommit();
    if (!last || commitOn === 'change' || !Object.is(last.value, val)) {
      const pin = last ? last.pin : gesturePin !== undefined ? gesturePin : snapshotPin();
      commitValue(val, pin);
    }
    if (!unbound && !isDomValueLocked()) {
      syncDomFromView(variable.get());
    }
  };

  input.addEventListener('pointerdown', onPointerDown);
  input.addEventListener('pointerup', onPointerEnd);
  input.addEventListener('pointercancel', onPointerCancel);
  input.addEventListener('lostpointercapture', onPointerEnd);
  input.addEventListener('keydown', onKeyDown);
  input.addEventListener('keyup', onKeyUp);
  input.addEventListener('blur', onBlur);
  input.addEventListener('input', onInput);
  input.addEventListener('change', onChange);
  win?.addEventListener?.('pointerup', onPointerEnd);
  win?.addEventListener?.('pointercancel', onPointerCancel);
  win?.addEventListener?.('keyup', onKeyUp);

  let unsubVar: (() => void) | null = null;
  const stopVarsPeerCheck = low.variables.state.subscribe(() => {
    if (gesturePin && !valid(gesturePin)) gesturePin = null;
    if (inputPin && !valid(inputPin)) {
      inputPin = undefined;
      internal?.onStaleInput?.();
    }
    if (pending?.pin && !valid(pending.pin)) pending = { ...pending, pin: null };
  });
  const stopPending = manual?.changes.subscribe(() => syncDomFromView(variable.get()));
  const detachDom = (): void => {
    input.removeEventListener('pointerdown', onPointerDown);
    input.removeEventListener('pointerup', onPointerEnd);
    input.removeEventListener('pointercancel', onPointerCancel);
    input.removeEventListener('lostpointercapture', onPointerEnd);
    input.removeEventListener('keydown', onKeyDown);
    input.removeEventListener('keyup', onKeyUp);
    input.removeEventListener('blur', onBlur);
    input.removeEventListener('input', onInput);
    input.removeEventListener('change', onChange);
    win?.removeEventListener?.('pointerup', onPointerEnd);
    win?.removeEventListener?.('pointercancel', onPointerCancel);
    win?.removeEventListener?.('keyup', onKeyUp);
  };

  const onAbort = () => unbind();
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    clearPendingCommit();
    activePointerId = null;
    heldSliderKeys.clear();

    gesturePin = undefined;
    detachDom();
    stopVarsPeerCheck();
    stopPending?.();
    if (signal) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
    }
    const stop = unsubVar;
    unsubVar = null;
    stop?.();
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    unsubVar = variable.subscribe(syncDomFromView, {
      ...(options.periodMs !== undefined ? { periodMs: options.periodMs } : {}),
      immediate: true,
    });
  } catch (error) {
    unbind();
    throw error;
  }

  return unbind;
}
