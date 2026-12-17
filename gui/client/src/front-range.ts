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
import { sameOptionalRunTarget, type RunTarget } from './session';
import { rethrowLater, type ErrorSink } from './values';
import { BIND_RANGE_INTERNAL_SYMBOL, WRITE_INITIATOR_SYMBOL } from './variable-binding-types';
import { hasRange } from './variable-state';
import { WATCH_PERIOD_MS_MAX, WATCH_PERIOD_MS_MIN, isAbortSignalLike } from './variables';

interface BindRangeInternalOptions {
  readonly initiator?: symbol | null | undefined;
  readonly alive?: (() => boolean) | undefined;
  readonly attrMin?: number | null | undefined;
  readonly attrMax?: number | null | undefined;
  readonly attrStep?: string | null | undefined;
  readonly requireRange?: boolean | undefined;
  readonly onSync?: ((view: VariableView, locked: boolean, ranged: boolean) => void) | undefined;
}

function readBindRangeInternal(options: unknown): BindRangeInternalOptions | null {
  if (typeof options !== 'object' || options === null) return null;
  const raw = (options as Record<symbol, unknown>)[BIND_RANGE_INTERNAL_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as BindRangeInternalOptions) : null;
}

const BIND_RANGE_OPTION_FIELDS = new Set(['signal', 'periodMs', 'commitOn', 'onInput']);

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
  currentTarget: () => RunTarget | null,
  input: RangeInputLike,
  rawOptions?: BindRangeOptions,
  onError: ErrorSink = rethrowLater,
  currentLinkGen?: () => number,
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
  const signal = options.signal;
  if (signal?.aborted) {
    return () => undefined;
  }

  const commitOn = options.commitOn ?? 'input';
  const onInputCb = options.onInput;
  const win = input.ownerDocument?.defaultView ?? null;

  interface RangePin {
    readonly target: RunTarget | null;
    readonly linkGen: number;
  }

  let unbound = false;
  let gesturePin: RangePin | undefined = undefined;
  let knobLocked = false;
  let activePointerId: number | null = null;
  const heldSliderKeys = new Set<string>();
  let pendingCommitPin: RangePin | undefined = undefined;
  let pendingCommitValue: number | undefined = undefined;
  let pendingCommitTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let lastInputSent: { pin: RangePin; value: number } | null = null;

  const linkGen = (): number => currentLinkGen?.() ?? 0;

  const snapshotTarget = (): RunTarget | null => {
    const t = currentTarget();
    return t ? { instance: t.instance, run_id: t.run_id } : null;
  };

  const snapshotPin = (): RangePin => ({ target: snapshotTarget(), linkGen: linkGen() });

  const samePin = (a: RangePin, b: RangePin): boolean =>
    a.linkGen === b.linkGen && sameOptionalRunTarget(a.target, b.target);

  const clearPendingCommit = (): void => {
    clearTimeout(pendingCommitTimer);
    pendingCommitTimer = undefined;
    pendingCommitPin = undefined;
    pendingCommitValue = undefined;
    lastInputSent = null;
  };

  const isDomValueLocked = (): boolean =>
    knobLocked ||
    gesturePin !== undefined ||
    activePointerId !== null ||
    heldSliderKeys.size > 0 ||
    pendingCommitPin !== undefined;

  const effectiveRangeOf = (
    view: VariableView,
  ): { min: number | null; max: number | null; ranged: boolean } => {
    const min =
      internal?.attrMin !== undefined && internal.attrMin !== null ? internal.attrMin : view.min;
    const max =
      internal?.attrMax !== undefined && internal.attrMax !== null ? internal.attrMax : view.max;
    return { min, max, ranged: hasRange({ min, max }) };
  };

  const writeLatestWithTarget = (val: number, target: RunTarget): void => {
    if (internal?.alive && !internal.alive()) return;
    const writeOpts: { target: RunTarget } = { target };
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
    input.disabled = !view.can_write || (internal?.requireRange === true && !ranged);
    if (!view.can_write) {
      knobLocked = false;
    }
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
      if (typeof view.display_value === 'number' && Number.isFinite(view.display_value)) {
        input.value = String(view.display_value);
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
    knobLocked = false;
    gesturePin = undefined;
    if (pendingCommitPin !== undefined) {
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
    knobLocked = true;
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
      knobLocked = true;
      if (gesturePin === undefined) {
        clearPendingCommit();
        gesturePin = { target: null, linkGen: linkGen() };
      }
      return;
    }
    if (gesturePin === undefined) {
      clearPendingCommit();
      gesturePin = snapshotPin();
    }
    heldSliderKeys.add(ev.key);
    knobLocked = true;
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
    pendingCommitPin = pin;
    pendingCommitValue = val;
    if (gesturePin === undefined) {
      schedulePendingCommitExpiry();
    }
    notifySync(view, ranged);
    if (pin.target === null || pin.linkGen !== linkGen()) return;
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
    if (commitOn === 'input') {
      writeLatestWithTarget(val, pin.target);
      lastInputSent = { pin, value: val };
    }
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
    if (pendingCommitPin !== undefined) {
      const pin = pendingCommitPin;
      const samePendingValue = Object.is(val, pendingCommitValue);
      const alreadySent =
        samePendingValue &&
        commitOn === 'input' &&
        lastInputSent !== null &&
        Object.is(lastInputSent.value, val) &&
        samePin(lastInputSent.pin, pin);
      clearPendingCommit();
      if (!alreadySent && pin.target !== null && pin.linkGen === linkGen()) {
        writeLatestWithTarget(val, pin.target);
      }
      if (!unbound && !isDomValueLocked()) {
        syncDomFromView(variable.get());
      }
      return;
    }
    clearPendingCommit();
    const pin = gesturePin !== undefined ? gesturePin : snapshotPin();
    if (pin.target !== null && pin.linkGen === linkGen()) {
      writeLatestWithTarget(val, pin.target);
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
    knobLocked = false;
    gesturePin = undefined;
    detachDom();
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
