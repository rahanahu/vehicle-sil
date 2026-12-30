// Shared numeric input binder powering both `<vsil-number>` and `@vehicle-sil/gui-client/ui` (`bindNumberInput`).
import type { AbortSignalLike } from './abort-signal';
import {
  bindPinnedButtonGesture,
  createStatusPinTracker,
  sameOptionalPeerTarget,
  sameRunTarget,
  snapshotPeerTarget,
  snapshotRunTarget,
  type StatusPinTracker,
} from './action-button';
import { clientErrorSink } from './client';
import { tryGetLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type FrontWriteOptions,
  type RunInputPin,
  type RunState,
  type VariableView,
} from './front-types';
import { copyWriteTargetRef, refOf, writeFailure } from './front-variable';
import { watch } from './front-public';
import type { ManualInputs } from './manual-inputs';
import type { RunTarget } from './run-target';
import { rethrowLater } from './values';
import {
  normalizeNumberText,
  parseVariableNumber,
  type NumberValidationProblem,
  type WriteValue,
} from './variable-state';
import {
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  isAbortSignalLike,
  type VariableRef,
  type WriteTargetRef,
} from './variables';
import { WRITE_INITIATOR_SYMBOL, readVariableViewMeta } from './variable-binding-types';

/** Internal symbol allowing `VsilNumberElement` to share the exact numeric-input state machine. */
export const BIND_NUMBER_INPUT_INTERNAL_SYMBOL = Symbol.for(
  'vehicle-sil.gui-client.bind-number-input-internal',
);

/** Local numeric parsing / range failure reported to `bindNumberInput`'s `onInvalid` callback. */
export interface NumberInputInvalidDetail {
  readonly problem: NumberValidationProblem;
  readonly message: string;
  readonly raw: string;
  readonly parsed: number | null;
}

export interface BindNumberInputOptions {
  /**
   * The `<input>` element edited by the user. Prefer `type="text" inputmode="decimal"` for
   * full-width digit normalization and safe-integer validation without browser number-input quirks.
   */
  readonly input: HTMLInputElement;
  /**
   * Optional enclosing `<form>` element. When provided, commits occur exclusively on form `submit`
   * (with `preventDefault()`), preventing Enter -> blur -> change double submits while allowing
   * intentional same-value re-submits. When omitted, non-repeat Enter on `input` commits directly.
   */
  readonly form?: HTMLFormElement | null;
  /**
   * Optional submit `<button>` element. Clicks and keyboard activations are gesture-pinned to the
   * Run, link, pause stop point (with `manual`), and peer generation, and routed through one commit path.
   */
  readonly submit?: HTMLButtonElement | null;
  /** Optional screen-scoped `ManualInputs` for paused edit buffering (preserves `pendingTarget` and `discardPending`). */
  readonly manual?: ManualInputs;
  /** Optional lower-bound override (falls back to `view.min`). */
  readonly min?: number | null;
  /** Optional upper-bound override (falls back to `view.max`). */
  readonly max?: number | null;
  /** Optional step override (`number > 0` or `'any'`; falls back to `view.step`, `'1'`, or `'any'`). */
  readonly step?: number | 'any' | null;
  /** Optional variable watch polling interval (`20..60_000` ms). */
  readonly periodMs?: number;
  /** Sync `input.disabled` and `submit.disabled` from writability, `write_phase === 'sending'`, and `manual.busy` (default: `true`). */
  readonly syncDisabled?: boolean;
  /** Sync `input.min`, `input.max`, and `input.step` from effective limits (default: `true`). */
  readonly syncBounds?: boolean;
  /** Optional `AbortSignal` that unbinds all DOM listeners, timers, and subscriptions when aborted. */
  readonly signal?: AbortSignalLike;
  /** Called when local number parsing or range validation fails (zero writes sent). */
  readonly onInvalid?: (detail: NumberInputInvalidDetail) => void;
  /**
   * Called when an immediate `variable.enqueue()` write fails while bound on the same Run
   * (both with and without `manual`, e.g., `409 write-refused` while running).
   */
  readonly onError?: (error: ActionError) => void;
  /** Called after a valid value is staged into `manual` or handed to `variable.enqueue()`. */
  readonly onCommit?: (value: number, mode: 'staged' | 'enqueued') => void;
}

/** Internal hooks used by `VsilNumberElement` to connect host DOM notes and element write events. */
export interface BindNumberInputInternalOptions {
  readonly root: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly onRunBoundary: (listener: () => void) => void;
  readonly manualPending: () => WriteValue | null;
  readonly onCommitWrite: (
    value: number,
    pinnedTarget: RunTarget | null,
    pin: RunInputPin,
    pinnedPeerTarget: WriteTargetRef | null,
  ) => void;
  readonly onRejectInput: (message: string, value: WriteValue) => void;
  readonly onClearInvalid: () => void;
  readonly onSync: (view: VariableView, validationError: string | null) => void;
  readonly registerHostSync: (syncView: (view: VariableView) => void) => void;
}

const RUN_BOUNDARY_STATES = new Set<RunState>(['none', 'starting', 'ended', 'crashed']);
const RUN_BOUNDARY_CONDITIONS = new Set(['unavailable', 'missing', 'waiting', 'ended']);
const RUN_BOUNDARY_REASONS = new Set(['ended', 'not-ready', 'not-running']);

const NUMBER_INPUT_OPTION_FIELDS = new Set([
  'input',
  'form',
  'submit',
  'manual',
  'min',
  'max',
  'step',
  'periodMs',
  'syncDisabled',
  'syncBounds',
  'signal',
  'onInvalid',
  'onError',
  'onCommit',
]);

function readInternalOptions(options: unknown): BindNumberInputInternalOptions | null {
  if (typeof options !== 'object' || options === null) return null;
  const raw = (options as Record<symbol, unknown>)[BIND_NUMBER_INPUT_INTERNAL_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as BindNumberInputInternalOptions) : null;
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

function validateNumberInputOptions(options: unknown): BindNumberInputOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of bindNumberInput must be an object',
      'refused',
    );
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw new ActionError(
      'invalid-argument',
      'the options of bindNumberInput must be a plain object',
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !NUMBER_INPUT_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of bindNumberInput have ${unknown.join(', ')}, which bindNumberInput does not know: the fields are ${[...NUMBER_INPUT_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const input = candidate['input'];
  if (!isEventTargetLike(input)) {
    throw new ActionError(
      'invalid-argument',
      'options.input must be an HTMLInputElement',
      'refused',
    );
  }
  const form = candidate['form'];
  if (form !== undefined && form !== null && !isEventTargetLike(form)) {
    throw new ActionError(
      'invalid-argument',
      'options.form must be an HTMLFormElement or null',
      'refused',
    );
  }
  const submit = candidate['submit'];
  if (submit !== undefined && submit !== null && !isEventTargetLike(submit)) {
    throw new ActionError(
      'invalid-argument',
      'options.submit must be an HTMLButtonElement or null',
      'refused',
    );
  }
  const min = candidate['min'];
  if (min !== undefined && min !== null && (typeof min !== 'number' || !Number.isFinite(min))) {
    throw new ActionError(
      'invalid-argument',
      'options.min must be a finite number or null',
      'refused',
    );
  }
  const max = candidate['max'];
  if (max !== undefined && max !== null && (typeof max !== 'number' || !Number.isFinite(max))) {
    throw new ActionError(
      'invalid-argument',
      'options.max must be a finite number or null',
      'refused',
    );
  }
  const step = candidate['step'];
  if (
    step !== undefined &&
    step !== null &&
    step !== 'any' &&
    (typeof step !== 'number' || !Number.isFinite(step) || step <= 0)
  ) {
    throw new ActionError(
      'invalid-argument',
      "options.step must be a positive finite number, 'any', or null",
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
  const syncDisabled = candidate['syncDisabled'];
  if (syncDisabled !== undefined && typeof syncDisabled !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.syncDisabled must be a boolean', 'refused');
  }
  const syncBounds = candidate['syncBounds'];
  if (syncBounds !== undefined && typeof syncBounds !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.syncBounds must be a boolean', 'refused');
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const onInvalid = candidate['onInvalid'];
  if (onInvalid !== undefined && typeof onInvalid !== 'function') {
    throw new ActionError('invalid-argument', 'options.onInvalid must be a function', 'refused');
  }
  const onError = candidate['onError'];
  if (onError !== undefined && typeof onError !== 'function') {
    throw new ActionError('invalid-argument', 'options.onError must be a function', 'refused');
  }
  const onCommit = candidate['onCommit'];
  if (onCommit !== undefined && typeof onCommit !== 'function') {
    throw new ActionError('invalid-argument', 'options.onCommit must be a function', 'refused');
  }
  return candidate as unknown as BindNumberInputOptions;
}

function activeElementOf(input: HTMLInputElement): Element | null {
  const rootNode = input.getRootNode();
  if (typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot) {
    return rootNode.activeElement;
  }
  return input.ownerDocument?.activeElement ?? null;
}

function hasTextSelection(input: HTMLInputElement): boolean {
  try {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    return start !== null && end !== null && start !== end;
  } catch {
    return false;
  }
}

function validationMessageFor(
  problem: NumberValidationProblem,
  effectiveMin: number | null,
  effectiveMax: number | null,
): string {
  switch (problem) {
    case 'not-a-number':
      return 'enter a finite number';
    case 'not-integer':
      return 'enter a whole number';
    case 'invalid-range':
      return 'invalid range (min is greater than max)';
    case 'below':
      return `value must be at least ${effectiveMin}`;
    case 'above':
      return `value must be at most ${effectiveMax}`;
  }
}

/**
 * Binds a custom numeric `<input>` (plus optional `<form>` and submit `<button>`) to a writable
 * variable using the exact same draft-preservation, validation, gesture-pinning, run-boundary,
 * pause-epoch invalidation, and `ManualInputs` staging / `enqueue()` core as `<vsil-number>`.
 */
export function bindNumberInput(
  front: Front,
  ref: string | VariableRef,
  options: BindNumberInputOptions,
): () => void {
  const internal = readInternalOptions(options);
  if (!internal) {
    if (
      typeof front !== 'object' ||
      front === null ||
      typeof front.variable !== 'function' ||
      typeof front.createRunInputLifetime !== 'function' ||
      !front.status ||
      typeof front.status.get !== 'function' ||
      typeof front.status.subscribe !== 'function'
    ) {
      throw new ActionError(
        'invalid-argument',
        'bindNumberInput requires a Front instance',
        'refused',
      );
    }
  }

  const resolvedRef = validateRef(ref);
  const opts = internal ? options : validateNumberInputOptions(options);
  const signal = opts.signal;
  if (signal?.aborted) {
    return () => undefined;
  }

  const input = opts.input;
  const form = opts.form ?? null;
  const submit = opts.submit ?? null;
  const manual = opts.manual;
  const optMin = opts.min ?? null;
  const optMax = opts.max ?? null;
  const optStep = opts.step ?? null;
  const syncDisabled = opts.syncDisabled ?? true;
  const syncBounds = opts.syncBounds ?? true;
  const onInvalid = opts.onInvalid;
  const onError = opts.onError;
  const onCommit = opts.onCommit;

  const pinTracker = internal ? internal.tracker : createStatusPinTracker(front);
  if (
    !internal &&
    manual !== undefined &&
    (typeof manual?.capture !== 'function' ||
      typeof manual?.stage !== 'function' ||
      typeof manual?.pending !== 'function' ||
      !manual.changes ||
      !pinTracker.isCurrent(manual.capture()))
  ) {
    pinTracker.stop();
    throw new ActionError(
      'invalid-argument',
      'manual inputs must belong to this client',
      'refused',
    );
  }

  const variable = front.variable(typeof ref === 'string' ? ref : resolvedRef);
  const low = tryGetLowClient(front);
  const errorSink = (low ? clientErrorSink(low) : undefined) ?? rethrowLater;
  let unbound = false;
  const alive = () => !unbound && (internal ? internal.alive() : true);

  interface NumberPin {
    readonly kind: 'pinned';
    readonly pin: RunInputPin;
    readonly peerTarget: WriteTargetRef | null;
  }

  let editing = false;
  let composing = false;
  let validationError: string | null = null;
  let editPin: NumberPin | { readonly kind: 'invalidated' } | undefined;
  let submitPin:
    { readonly pin: RunInputPin; readonly peerTarget: WriteTargetRef | null } | undefined;
  let inputEnterHeld = false;
  let blurExpireTimer: ReturnType<typeof setTimeout> | undefined;
  let held: { code: string; pin: RunInputPin; peerTarget: WriteTargetRef | null } | undefined;
  const initiator = internal ? null : Symbol('bind-number-input');
  let lastSeenTransitionSeq = internal
    ? 0
    : (readVariableViewMeta(variable.get())?.transitionSeq ?? 0);
  const pendingFallbacks = new Set<symbol>();
  const reportedFallbacks = new Set<symbol>();

  const currentPeerTarget = (): WriteTargetRef | null =>
    snapshotPeerTarget(front, resolvedRef.peer);
  // An Apply gesture or edit can't cross a run/link change, pause stop-point/epoch advance, or peer restart.
  // While running (`paused: false`), `pauseStopPointOf` is invariant so normal live editing is unaffected.
  const currentEdit = (pin: RunInputPin, peerTarget: WriteTargetRef | null): boolean =>
    pinTracker.isCurrent(pin, 'point') && sameOptionalPeerTarget(peerTarget, currentPeerTarget());

  const readManualPending = (): WriteValue | null =>
    internal ? internal.manualPending() : (manual?.pending(resolvedRef) ?? null);

  const safeCallback = (fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      try {
        errorSink(error);
      } catch (sinkError) {
        rethrowLater(sinkError);
      }
    }
  };

  const clearBlurExpire = (): void => {
    clearTimeout(blurExpireTimer);
    blurExpireTimer = undefined;
  };

  const schedulePinExpire = (): void => {
    clearBlurExpire();
    blurExpireTimer = setTimeout(() => {
      blurExpireTimer = undefined;
      if (unbound) return;
      const active = activeElementOf(input);
      if (active === input || (submit !== null && active === submit) || inputEnterHeld) return;
      if (!editing || editPin?.kind === 'invalidated') editPin = undefined;
    }, 0);
  };

  const restoreInputValue = (v: VariableView): void => {
    const shown = readManualPending() ?? v.display_value;
    const next = typeof shown === 'number' && Number.isFinite(shown) ? String(shown) : '';
    if (input.value !== next) input.value = next;
  };

  const notifySync = (v: VariableView): void => {
    if (unbound) return;
    internal?.onSync(v, validationError);
  };

  const syncControls = (v: VariableView): void => {
    if (unbound) return;
    if (syncDisabled) {
      const sending = v.write_phase === 'sending';
      const ordinaryBusy = manual?.busy === true && v.info?.role !== 'parameter';
      const disabled = !v.can_write || sending || ordinaryBusy;
      input.disabled = disabled;
      if (submit) submit.disabled = disabled;
    }
    // Preserve an active non-empty text selection on the same valid epoch so live updates do not
    // collapse selection and concatenate the next keystroke; invalidated edits always restore.
    const preserveSelection =
      editPin?.kind !== 'invalidated' &&
      activeElementOf(input) === input &&
      hasTextSelection(input);
    if (!editing && !preserveSelection) {
      restoreInputValue(v);
    }
  };

  const invalidateActiveEdit = (): void => {
    if (unbound) return;
    clearBlurExpire();
    const hadEdit = editing || editPin !== undefined;
    editing = false;
    composing = false;
    validationError = null;
    if (hadEdit) {
      editPin = { kind: 'invalidated' };
      const current = variable.get();
      restoreInputValue(current);
      notifySync(current);
      if (!inputEnterHeld) schedulePinExpire();
    }
  };

  const checkEdit = (): void => {
    if (editPin?.kind === 'pinned' && !currentEdit(editPin.pin, editPin.peerTarget)) {
      invalidateActiveEdit();
    }
  };

  const captureEditPin = (): void => {
    clearBlurExpire();
    editPin = { kind: 'pinned', pin: pinTracker.capture(), peerTarget: currentPeerTarget() };
  };

  // Whenever `input` retains focus, keep `editPin` pinned to the current epoch so a subsequent
  // pause/run/peer transition always invalidates before the next keystroke can concatenate.
  const resetEditPin = (): void => {
    if (activeElementOf(input) === input) {
      captureEditPin();
    } else {
      editPin = undefined;
    }
  };

  const shouldReportWriteError = (actionErr: ActionError): boolean =>
    actionErr.code !== 'closed' &&
    actionErr.code !== 'session-changed' &&
    !(manual?.signal.aborted && actionErr.code === 'aborted');

  const emitCoordinatorErrors = (v: VariableView): void => {
    if (internal || !initiator) return;
    const meta = readVariableViewMeta(v);
    if (!meta || meta.transitionSeq <= lastSeenTransitionSeq) return;
    for (const t of [...meta.transitions]) {
      if (t.transitionSeq <= lastSeenTransitionSeq) continue;
      lastSeenTransitionSeq = t.transitionSeq;
      if (t.initiator !== initiator) continue;
      if (t.callId !== null) {
        pendingFallbacks.delete(t.callId);
        if (reportedFallbacks.delete(t.callId)) continue;
      }
      if (!alive()) return;
      if (t.kind === 'not-applied' || t.kind === 'unknown') {
        const err =
          t.error ??
          new ActionError(
            t.code ?? t.kind,
            t.message ?? t.kind,
            t.kind === 'unknown' ? 'unknown' : 'refused',
            [],
            undefined,
            t.operation,
          );
        if (shouldReportWriteError(err) && onError) {
          safeCallback(() => onError(err));
        }
      }
    }
  };

  const applyView = (v: VariableView): void => {
    if (unbound) return;
    if (syncBounds) {
      const effectiveMin = optMin ?? v.min;
      const effectiveMax = optMax ?? v.max;
      if (effectiveMin !== null && Number.isFinite(effectiveMin)) input.min = String(effectiveMin);
      else input.removeAttribute?.('min');
      if (effectiveMax !== null && Number.isFinite(effectiveMax)) input.max = String(effectiveMax);
      else input.removeAttribute?.('max');
      input.step =
        optStep !== null
          ? String(optStep)
          : v.step !== null
            ? String(v.step)
            : v.info?.type === 'integer'
              ? '1'
              : 'any';
    }
    if (!v.can_write || (v.problem && v.write_status.kind !== 'invalid')) {
      validationError = null;
    }
    notifySync(v);
    syncControls(v);
  };

  const commitWrite = (
    parsed: number,
    pinnedTarget: RunTarget | null,
    pin: RunInputPin,
    pinnedPeerTarget: WriteTargetRef | null,
  ): void => {
    if (internal) {
      internal.onCommitWrite(parsed, pinnedTarget, pin, pinnedPeerTarget);
      return;
    }
    if (!alive()) return;
    const currentView = variable.get();
    if (manual && currentView.info?.role !== 'parameter') {
      if (!pinnedTarget || !sameRunTarget(pinnedTarget, snapshotRunTarget(front))) return;
      const stageResult = manual.stage(resolvedRef, parsed, pin);
      if (stageResult === 'refused') {
        applyView(variable.get());
        return;
      }
      if (stageResult === 'staged') {
        if (onCommit) safeCallback(() => onCommit(parsed, 'staged'));
        return;
      }
    }
    const writeOpts: FrontWriteOptions = {
      ...(pinnedTarget !== null ? { target: pinnedTarget } : {}),
      ...(pinnedPeerTarget !== null
        ? { targets: { [resolvedRef.peer]: copyWriteTargetRef(pinnedPeerTarget) } }
        : {}),
      ...(manual && currentView.info?.role !== 'parameter' ? { signal: manual.signal } : {}),
    };
    const callId = Symbol('write-call');
    if (initiator) {
      Object.defineProperty(writeOpts, WRITE_INITIATOR_SYMBOL, {
        value: { element: initiator, callId },
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
    // A refusal can be published synchronously inside enqueue, before it returns.
    pendingFallbacks.add(callId);
    if (onCommit) safeCallback(() => onCommit(parsed, 'enqueued'));
    void variable.enqueue(parsed, writeOpts).then(
      (queued) => {
        pendingFallbacks.delete(callId);
        // Real Fronts report post-queue operation failures via VariableBinder transitions on VariableView.
        // For lightweight mocks without coordinator metadata, fall back to queued.applied().
        if (
          !alive() ||
          !onError ||
          readVariableViewMeta(variable.get()) !== null ||
          typeof queued?.applied !== 'function'
        ) {
          return;
        }
        void queued.applied({ allowPausedWait: true }).catch((error: unknown) => {
          if (!alive()) return;
          const actionErr = writeFailure(error);
          if (
            !shouldReportWriteError(actionErr) ||
            actionErr.code === 'not-running' ||
            !sameRunTarget(pinnedTarget, snapshotRunTarget(front))
          ) {
            return;
          }
          safeCallback(() => onError(actionErr));
        });
      },
      (error: unknown) => {
        if (!pendingFallbacks.delete(callId) || !alive()) return;
        const actionErr = writeFailure(error);
        if (
          !shouldReportWriteError(actionErr) ||
          actionErr.code === 'not-running' ||
          !sameRunTarget(pinnedTarget, snapshotRunTarget(front))
        ) {
          return;
        }
        if (readVariableViewMeta(variable.get()) !== null) {
          if (reportedFallbacks.size >= 64) reportedFallbacks.clear();
          reportedFallbacks.add(callId);
        }
        if (onError) safeCallback(() => onError(actionErr));
      },
    );
  };

  const commitSubmit = (): void => {
    clearBlurExpire();
    const pin = editPin;
    if (!alive() || composing || input.disabled) return;
    const current = variable.get();
    if (!current.can_write || current.write_phase === 'sending') return;

    if (
      pin?.kind === 'invalidated' ||
      (pin && !currentEdit(pin.pin, pin.peerTarget)) ||
      (submitPin && !currentEdit(submitPin.pin, submitPin.peerTarget))
    ) {
      editing = false;
      validationError = null;
      if (inputEnterHeld) editPin = { kind: 'invalidated' };
      else resetEditPin();
      restoreInputValue(current);
      notifySync(current);
      return;
    }

    const commitPin = submitPin?.pin ?? pin?.pin ?? pinTracker.capture();
    const commitPeerTarget =
      submitPin !== undefined
        ? submitPin.peerTarget
        : pin !== undefined
          ? pin.peerTarget
          : currentPeerTarget();

    const effectiveMin = optMin ?? current.min;
    const effectiveMax = optMax ?? current.max;
    const raw = input.value;
    const normalized = normalizeNumberText(raw);
    const result = parseVariableNumber(
      { type: current.info?.type ?? 'real', min: effectiveMin, max: effectiveMax },
      raw,
    );

    if ('problem' in result) {
      const message = validationMessageFor(result.problem, effectiveMin, effectiveMax);
      const parsedNum = normalized === '' ? Number.NaN : Number(normalized);
      const validNumber = Number.isFinite(parsedNum) ? parsedNum : null;
      validationError = message;
      notifySync(current);
      if (internal) {
        internal.onRejectInput(message, validNumber ?? normalized);
      } else if (onInvalid) {
        safeCallback(() =>
          onInvalid({
            problem: result.problem,
            message,
            raw,
            parsed: validNumber,
          }),
        );
      }
      return;
    }

    const parsed = result.value;
    editing = false;
    validationError = null;
    if (inputEnterHeld) editPin = { kind: 'invalidated' };
    else resetEditPin();
    commitWrite(parsed, commitPin.target, commitPin, commitPeerTarget);
  };

  // --- DOM listeners ---
  const onInputFocus = (): void => {
    clearBlurExpire();
    // Returning focus after a blur (including same-turn `other.focus(); input.focus()`) starts a fresh edit.
    if (!inputEnterHeld && editPin?.kind === 'invalidated') {
      editPin = undefined;
    }
    if (editPin === undefined) captureEditPin();
  };

  const onInputBlur = (event: FocusEvent): void => {
    inputEnterHeld = false;
    if (event.relatedTarget === submit) return;
    if (event.relatedTarget !== null) {
      clearBlurExpire();
      if (!editing || editPin?.kind === 'invalidated') editPin = undefined;
      if (!editing) restoreInputValue(variable.get());
      return;
    }
    if (!editing) restoreInputValue(variable.get());
    schedulePinExpire();
  };

  const onInputPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || inputEnterHeld) return;
    checkEdit();
    if (editPin === undefined || editPin.kind === 'invalidated') {
      captureEditPin();
    }
  };

  const onCompositionStart = (): void => {
    composing = true;
  };

  const onCompositionEnd = (): void => {
    composing = false;
    if (editPin?.kind === 'invalidated') {
      editing = false;
      const current = variable.get();
      restoreInputValue(current);
      notifySync(current);
    }
  };

  const onBeforeInput = (event: Event): void => {
    checkEdit();
    if (editPin?.kind === 'invalidated') {
      event.preventDefault();
    }
  };

  const onInputKeyDown = (event: KeyboardEvent): void => {
    checkEdit();
    // A held digit or deletion key must not start a new draft after invalidation.
    if (!event.repeat) {
      held = { code: event.code, pin: pinTracker.capture(), peerTarget: currentPeerTarget() };
    } else if (held?.code !== event.code || !currentEdit(held.pin, held.peerTarget)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Enter') {
      if (event.isComposing || composing) {
        event.preventDefault();
        return;
      }
      inputEnterHeld = true;
      if (event.repeat) {
        event.preventDefault();
        if (editPin === undefined) {
          clearBlurExpire();
          editPin = { kind: 'invalidated' };
        }
        return;
      }
      if (!form) {
        event.preventDefault();
        commitSubmit();
      }
      return;
    }
    if (event.key === 'Escape') {
      editing = false;
      validationError = null;
      internal?.onClearInvalid();
      resetEditPin();
      const current = variable.get();
      restoreInputValue(current);
      notifySync(current);
      return;
    }
    // After mid-edit target/epoch invalidation, prevent trailing keystrokes from concatenating onto
    // the restored value until the user explicitly acknowledges/resets (submit, Escape, blur, click, or Ctrl/Cmd+A).
    if (editPin?.kind === 'invalidated') {
      if (
        !inputEnterHeld &&
        !event.repeat &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'a'
      ) {
        captureEditPin();
        return;
      }
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')
      ) {
        event.preventDefault();
      }
    }
  };

  const onInputKeyUp = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || !inputEnterHeld) return;
    inputEnterHeld = false;
    if (editPin?.kind === 'invalidated') resetEditPin();
  };

  const onInput = (): void => {
    checkEdit();
    if (editPin?.kind === 'invalidated') {
      editing = false;
      const current = variable.get();
      restoreInputValue(current);
      notifySync(current);
      return;
    }
    editing = true;
    validationError = null;
    internal?.onClearInvalid();
    if (editPin === undefined) {
      captureEditPin();
    }
    notifySync(variable.get());
  };

  const onFormSubmit = (event: Event): void => {
    event.preventDefault();
    commitSubmit();
  };

  const onSubmitPreventDefault = (event: Event): void => {
    event.preventDefault();
  };

  const onSubmitConsumeInvalid = (): void => {
    // A discarded Apply consumes the stale edit, even without a submit event.
    if (!inputEnterHeld && editPin?.kind === 'invalidated') resetEditPin();
  };

  const onSubmitBlur = (): void => {
    schedulePinExpire();
  };

  input.addEventListener('focus', onInputFocus);
  input.addEventListener('blur', onInputBlur);
  input.addEventListener('pointerdown', onInputPointerDown);
  input.addEventListener('compositionstart', onCompositionStart);
  input.addEventListener('compositionend', onCompositionEnd);
  input.addEventListener('beforeinput', onBeforeInput);
  input.addEventListener('keydown', onInputKeyDown);
  input.addEventListener('keyup', onInputKeyUp);
  input.addEventListener('input', onInput);

  form?.addEventListener('submit', onFormSubmit);

  let unbindSubmitGesture: (() => void) | undefined;
  if (submit) {
    submit.addEventListener('click', onSubmitPreventDefault);
    unbindSubmitGesture = bindPinnedButtonGesture<NumberPin>({
      button: submit,
      ...(internal ? { root: internal.root } : {}),
      tracker: pinTracker,
      alive,
      isDisabled: () => submit.disabled || submit.getAttribute('aria-disabled') === 'true',
      capture: () =>
        submit.disabled || submit.getAttribute('aria-disabled') === 'true'
          ? { kind: 'invalidated' }
          : { kind: 'pinned', pin: pinTracker.capture(), peerTarget: currentPeerTarget() },
      isValid: ({ pin, peerTarget }) => currentEdit(pin, peerTarget),
      onCommit: ({ pin, peerTarget }) => {
        submitPin = {
          pin,
          peerTarget: peerTarget ? copyWriteTargetRef(peerTarget) : null,
        };
        try {
          if (
            form &&
            submit.form === form &&
            submit.type === 'submit' &&
            typeof form.requestSubmit === 'function'
          ) {
            form.requestSubmit(submit);
          } else {
            commitSubmit();
          }
        } finally {
          submitPin = undefined;
        }
      },
    });
    submit.addEventListener('click', onSubmitConsumeInvalid);
    submit.addEventListener('blur', onSubmitBlur);
  }

  // --- Lifecycle & boundary subscriptions ---
  const unsubTracker = pinTracker.onChange(checkEdit);
  // An epoch can change without a status change. Drop stale text before the next digit.
  const unsubLowSession = internal ? low?.session?.session?.subscribe?.(checkEdit) : undefined;

  let unsubStatusBoundary: (() => void) | undefined;
  let unsubManualChanges: (() => void) | undefined;
  let unsubVariable: (() => void) | undefined;

  if (internal) {
    internal.onRunBoundary(invalidateActiveEdit);
    internal.registerHostSync(applyView);
  } else {
    let prevRun: RunState | null = null;
    let prevFile: string | null | undefined;
    let prevTarget: RunTarget | null | undefined;
    unsubStatusBoundary = watch(front.status, (s) => {
      const nextTarget = s.target ? { instance: s.target.instance, run_id: s.target.run_id } : null;
      if (prevRun !== null) {
        const runChanged =
          s.run !== prevRun && (RUN_BOUNDARY_STATES.has(s.run) || RUN_BOUNDARY_STATES.has(prevRun));
        const fileChanged = s.file !== prevFile;
        const targetChanged = prevTarget !== undefined && !sameRunTarget(prevTarget, nextTarget);
        if (runChanged || fileChanged || targetChanged) {
          invalidateActiveEdit();
          applyView(variable.get());
        }
      }
      prevRun = s.run;
      prevFile = s.file;
      prevTarget = nextTarget;
    });

    let lastView: VariableView | null = null;
    let prevConditionKind: string | null = null;
    let prevWhyCode: string | null = null;
    let prevCanWrite: boolean | null = null;

    const onVariableView = (v: VariableView): void => {
      const condKind = v.condition.kind;
      const whyCode = v.why?.code ?? null;
      if (lastView !== null) {
        const enteredBoundary =
          condKind !== prevConditionKind && RUN_BOUNDARY_CONDITIONS.has(condKind);
        const leftBoundary =
          prevConditionKind !== null &&
          RUN_BOUNDARY_CONDITIONS.has(prevConditionKind) &&
          !RUN_BOUNDARY_CONDITIONS.has(condKind);
        const reopenedFromEnded =
          prevCanWrite === false &&
          v.can_write &&
          prevWhyCode !== null &&
          RUN_BOUNDARY_REASONS.has(prevWhyCode);
        if (enteredBoundary || leftBoundary || reopenedFromEnded) {
          invalidateActiveEdit();
        }
      }
      lastView = v;
      prevConditionKind = condKind;
      prevWhyCode = whyCode;
      prevCanWrite = v.can_write;
      applyView(v);
      emitCoordinatorErrors(v);
    };

    if (manual) {
      unsubManualChanges = manual.changes.subscribe(() => onVariableView(variable.get()));
    }
    unsubVariable = variable.subscribe(
      onVariableView,
      opts.periodMs !== undefined ? { periodMs: opts.periodMs } : undefined,
    );
    onVariableView(variable.get());
  }

  if (activeElementOf(input) === input && editPin === undefined) {
    captureEditPin();
  }

  const onAbort = () => unbind();
  const unbind = (): void => {
    if (unbound) return;
    unbound = true;
    clearBlurExpire();
    pendingFallbacks.clear();
    reportedFallbacks.clear();
    editing = false;
    composing = false;
    editPin = undefined;
    submitPin = undefined;
    held = undefined;
    inputEnterHeld = false;

    input.removeEventListener('focus', onInputFocus);
    input.removeEventListener('blur', onInputBlur);
    input.removeEventListener('pointerdown', onInputPointerDown);
    input.removeEventListener('compositionstart', onCompositionStart);
    input.removeEventListener('compositionend', onCompositionEnd);
    input.removeEventListener('beforeinput', onBeforeInput);
    input.removeEventListener('keydown', onInputKeyDown);
    input.removeEventListener('keyup', onInputKeyUp);
    input.removeEventListener('input', onInput);

    form?.removeEventListener('submit', onFormSubmit);

    if (submit) {
      submit.removeEventListener('click', onSubmitPreventDefault);
      unbindSubmitGesture?.();
      submit.removeEventListener('click', onSubmitConsumeInvalid);
      submit.removeEventListener('blur', onSubmitBlur);
    }

    unsubTracker();
    unsubLowSession?.();
    unsubStatusBoundary?.();
    unsubManualChanges?.();
    unsubVariable?.();
    if (!internal) pinTracker.stop();

    if (signal) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
    }
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  return unbind;
}
