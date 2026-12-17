// U1 3-state DOM gesture RunTarget pinning for `<vsil-run-controls>`, `<vsil-time-controls>`, and write parts.
// Distinguishes idle (`undefined`), no-target/invalidated (`invalidated`), and pinned (`{ instance, run_id }` + linkGen)
// so a press started on Run A (or before any run) can never fire on Run B after a switch or reconnect.
import { watch } from '../index';
import type { Front, FrontStatus, RunTarget } from '../index';
import { quietly } from './part';

/** Value-copies the current confirmed `RunTarget` from `front.status`, or `null` when none exists. */
export function snapshotRunTarget(client: Front): RunTarget | null {
  const t = client.status.get().target;
  return t ? { instance: t.instance, run_id: t.run_id } : null;
}

/** Compares two optional `RunTarget`s by both `instance` and `run_id`. */
export function sameRunTarget(a: RunTarget | null, b: RunTarget | null): boolean {
  if (a === null || b === null) return a === b;
  return a.instance === b.instance && a.run_id === b.run_id;
}

/** Tracks `client.status` link transitions (connection generation) and notifies pinned controls on status updates. */
export interface StatusPinTracker {
  readonly linkGen: () => number;
  readonly onChange: (listener: () => void) => () => void;
  readonly stop: () => void;
}

export function createStatusPinTracker(client: Front): StatusPinTracker {
  let gen = 0;
  let prevLink = client.status.get().link;
  const listeners = new Set<() => void>();
  const stopWatch = watch(client.status, (status) => {
    if (status.link !== prevLink) {
      gen++;
      prevLink = status.link;
    }
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  });
  return {
    linkGen: () => gen,
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop(): void {
      listeners.clear();
      stopWatch();
    },
  };
}

const isActivationKey = (key: string): boolean => key === 'Enter' || key === ' ';
const SELECT_PASSING_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta']);
const IDLE_RUNS = new Set<FrontStatus['run']>(['none', 'ended', 'crashed']);

const pointerIdOf = (ev: PointerEvent): number =>
  typeof ev.pointerId === 'number' && Number.isFinite(ev.pointerId) ? ev.pointerId : 0;

const firesTouchEvents = (ev: MouseEvent): boolean | undefined =>
  (ev as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } | null })
    .sourceCapabilities?.firesTouchEvents;

// The browser decides whether to forward the *click*. A press on a link can end on
// adjacent label text, so only the association and the direct button path matter here.
function findAssociatedLabel(ev: Event, control: HTMLButtonElement): HTMLLabelElement | null {
  const controlRoot = control.getRootNode();
  for (const node of ev.composedPath()) {
    if (node === control) return null;
    if (node instanceof HTMLLabelElement) {
      if (node.control === control) return node;
      if (node.getRootNode() === controlRoot) return null;
    }
  }
  return null;
}

// The binding owns the only RunTarget pin. For mouse gestures, the label also
// remembers which binding started the press across button replacement.
interface LabelPress {
  phase: 'held' | 'released' | 'clicked';
  readonly dispose: () => void;
}

const activeLabelPresses = new WeakMap<HTMLLabelElement, LabelPress>();

function trackLabelPress(label: HTMLLabelElement, pointerId: number | null): LabelPress {
  activeLabelPresses.get(label)?.dispose();
  const win = label.ownerDocument.defaultView;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onClick = (ev: MouseEvent) => {
    if (ev instanceof PointerEvent && ev.pointerId === pointerId) press.phase = 'clicked';
  };
  const removeListeners = () => {
    win?.removeEventListener('pointerup', onPointerEnd, true);
    win?.removeEventListener('pointercancel', onPointerEnd, true);
    win?.removeEventListener('mouseup', onMouseUp, true);
  };
  const dispose = () => {
    removeListeners();
    label.removeEventListener('click', onClick, true);
    clearTimeout(timer);
    if (activeLabelPresses.get(label) === press) activeLabelPresses.delete(label);
  };
  const release = () => {
    removeListeners();
    press.phase = 'released';
    label.addEventListener('click', onClick, true);
    timer = setTimeout(dispose, 0);
  };
  const onPointerEnd = (ev: PointerEvent) => {
    if (pointerIdOf(ev) === pointerId) release();
  };
  const onMouseUp = (ev: MouseEvent) => {
    if (ev.button === 0 && !firesTouchEvents(ev)) release();
  };
  const press: LabelPress = { phase: 'held', dispose };
  activeLabelPresses.set(label, press);
  if (pointerId === null) {
    win?.addEventListener('mouseup', onMouseUp, true);
  } else {
    win?.addEventListener('pointerup', onPointerEnd, true);
    win?.addEventListener('pointercancel', onPointerEnd, true);
  }
  return press;
}

function labelPresses(button: HTMLButtonElement): LabelPress[] {
  const presses: LabelPress[] = [];
  for (const label of button.labels ?? []) {
    const press = activeLabelPresses.get(label);
    if (press) presses.push(press);
  }
  return presses;
}

/**
 * Captures press starts on any `<label>` associated with `button` (wrapping `<label>` or `<label for="...">`)
 * so browser-forwarded clicks after a run swap, reconnect, or mid-press button recreation stay pinned to the
 * press-start target.
 */
function bindAssociatedLabelPress(
  button: HTMLButtonElement,
  hostRoot: Node | undefined,
  handlers: {
    readonly onPointerDown: (ev: PointerEvent, label: HTMLLabelElement) => void;
    readonly onMouseDown: (ev: MouseEvent, label: HTMLLabelElement) => void;
  },
): () => void {
  const doc = button.ownerDocument;
  const root = (hostRoot ?? button).getRootNode();
  const labelRoot: EventTarget | null = root instanceof ShadowRoot ? root : doc;
  if (!labelRoot) return () => undefined;

  const handlePointerDown = (ev: Event) => {
    const label = findAssociatedLabel(ev, button);
    if (!label) return;
    handlers.onPointerDown(ev as PointerEvent, label);
  };
  const handleMouseDown = (ev: Event) => {
    const label = findAssociatedLabel(ev, button);
    // Compatibility mousedown can see a *new* binding after pointerdown.
    // The first event on the label owns the gesture, even across a rebind.
    if (!label || activeLabelPresses.has(label)) return;
    handlers.onMouseDown(ev as MouseEvent, label);
  };

  labelRoot.addEventListener('pointerdown', handlePointerDown, true);
  labelRoot.addEventListener('mousedown', handleMouseDown, true);
  return () => {
    labelRoot.removeEventListener('pointerdown', handlePointerDown, true);
    labelRoot.removeEventListener('mousedown', handleMouseDown, true);
  };
}

interface InvalidatedPin {
  readonly kind: 'invalidated';
}

/**
 * Shared 3-state button gesture pinner (`undefined` / `invalidated` / active `TPin`) across direct press,
 * associated `<label>` press (surviving mid-press button replacement), keyboard `Enter`/`Space`, auto-repeat,
 * pointercancel, and standalone AT click.
 */
function bindPinnedButtonGesture<TPin extends { readonly kind: 'pinned' }>(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isDisabled: () => boolean;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (pin: TPin | undefined) => void;
}): () => void {
  const { button, root, tracker, alive, isDisabled, capture, isValid, onCommit } = options;
  const win = button.ownerDocument.defaultView;

  let pin: undefined | InvalidatedPin | TPin = undefined;
  // A released touch remains tied to this binding until its click or a fresh
  // press. Compatibility mouse events can arrive in a later task.
  let pointer: { readonly id: number; readonly touch: boolean; released: boolean } | undefined;
  const pointerHeld = () => pointer !== undefined && !pointer.released;
  let mousePressed = false;
  const heldKeys = new Set<string>();
  let expireTimer: ReturnType<typeof setTimeout> | undefined;
  let source: LabelPress | undefined;

  const clearExpire = () => {
    clearTimeout(expireTimer);
    expireTimer = undefined;
  };

  const scheduleExpire = () => {
    clearExpire();
    expireTimer = setTimeout(() => {
      expireTimer = undefined;
      if (pointer === undefined && !mousePressed && heldKeys.size === 0) {
        pin = undefined;
        source = undefined;
      }
    }, 0);
  };

  const clearReleasedLabels = () => {
    for (const press of labelPresses(button)) {
      if (press.phase !== 'held') press.dispose();
    }
    if (source?.phase !== 'held') source = undefined;
  };

  const capturePress = () => {
    clearExpire();
    clearReleasedLabels();
    pointer = undefined;
    pin = capture();
  };

  const unsubStatus = tracker.onChange(() => {
    if (pin?.kind !== 'pinned') return;
    if (!isValid(pin)) {
      pin = { kind: 'invalidated' };
    }
  });

  const onPointerDown = (ev: PointerEvent, label?: HTMLLabelElement) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (pointerHeld()) return;
    const wasIdle = !mousePressed && heldKeys.size === 0;
    const pid = pointerIdOf(ev);
    if (wasIdle) capturePress();
    pointer = { id: pid, touch: ev.pointerType === 'touch', released: false };
    // A forwarded touch click carries the same touch ID. The receiving
    // binding must have seen that press, even if the label's button changed.
    if (label && !pointer.touch) source = trackLabelPress(label, pid);
  };

  const onMouseDown = (ev: MouseEvent, label?: HTMLLabelElement) => {
    if (ev.button !== 0) return;
    const fromTouch = firesTouchEvents(ev);
    // When the browser omits device capabilities, a genuine mouse press has
    // its own pointerdown. Synthetic mouse-only flows can still start a press.
    if (fromTouch || (fromTouch === undefined && ev.isTrusted && pointer?.released)) return;
    if (pointerHeld() || mousePressed || (pin !== undefined && !pointer?.released)) return;
    const wasIdle = heldKeys.size === 0;
    mousePressed = true;
    if (wasIdle) capturePress();
    if (label) source = trackLabelPress(label, null);
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (!pointer || pointer.released || pointerIdOf(ev) !== pointer.id) return;
    if (pointer.touch) {
      pointer.released = true;
      return;
    }
    pointer = undefined;
    if (!mousePressed && heldKeys.size === 0) scheduleExpire();
  };

  const onMouseUp = (ev: MouseEvent) => {
    if (ev.button !== 0 || !mousePressed || firesTouchEvents(ev)) return;
    mousePressed = false;
    if (!pointerHeld() && heldKeys.size === 0) scheduleExpire();
  };

  const onPointerCancel = (ev: PointerEvent) => {
    if (!pointer || pointer.released || pointerIdOf(ev) !== pointer.id) return;
    const idleTouch = pointer.touch && !mousePressed && heldKeys.size === 0;
    pointer = undefined;
    if (idleTouch) {
      pin = undefined;
      return;
    }
    pin = { kind: 'invalidated' };
    if (!mousePressed && heldKeys.size === 0) scheduleExpire();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (!isActivationKey(ev.key)) return;
    if (ev.repeat) {
      const orphanedRepeat = pointer?.released && heldKeys.size === 0;
      heldKeys.add(ev.key);
      if (pin === undefined || orphanedRepeat) {
        clearExpire();
        pin = { kind: 'invalidated' };
      }
      return;
    }
    const wasIdle = !pointerHeld() && !mousePressed && heldKeys.size === 0;
    heldKeys.add(ev.key);
    if (wasIdle) capturePress();
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (!isActivationKey(ev.key)) return;
    if (!heldKeys.delete(ev.key)) return;
    // Space can activate on keyup. A completed label click during the hold
    // must not turn this key's click into an independent activation.
    clearReleasedLabels();
    if (!pointerHeld() && !mousePressed && heldKeys.size === 0) scheduleExpire();
  };

  const onBlur = () => {
    if (heldKeys.size > 0) {
      heldKeys.clear();
      if (!pointerHeld() && !mousePressed && pin !== undefined) {
        pin = { kind: 'invalidated' };
        scheduleExpire();
      }
    } else if (pointer === undefined && !mousePressed && pin !== undefined) {
      scheduleExpire();
    }
  };

  const onClick = (ev: MouseEvent) => {
    const pointerClick = ev instanceof PointerEvent ? ev : undefined;
    const fromTouch = pointerClick?.pointerType === 'touch' || firesTouchEvents(ev);
    if (fromTouch) {
      if (!pointer?.released || (pointerClick && pointerIdOf(pointerClick) !== pointer.id)) return;
      pointer = undefined;
    }
    const presses = fromTouch ? [] : labelPresses(button);
    // A standalone activation can arrive while a released tap is still pending
    // or after a link-only click. A released key is still waiting for its click.
    const standalone =
      !fromTouch &&
      heldKeys.size === 0 &&
      (pointerClick ? pointerClick.pointerId === -1 : ev.detail === 0 || !ev.isTrusted);
    if (
      standalone &&
      ((pointer?.released && expireTimer === undefined) ||
        source?.phase === 'clicked' ||
        presses.some((p) => p.phase === 'clicked'))
    ) {
      if (alive() && !isDisabled()) onCommit(undefined);
      return;
    }
    clearExpire();
    const currentPin = pin;
    pin =
      pointer === undefined && !mousePressed && heldKeys.size === 0
        ? undefined
        : { kind: 'invalidated' };
    const labelInvalidated = presses.some((press) => press !== source);
    if (pin === undefined) source = undefined;
    for (const press of presses) {
      if (press.phase !== 'held') press.dispose();
    }
    if (!alive() || isDisabled()) return;
    if (labelInvalidated || currentPin?.kind === 'invalidated') return;
    if (currentPin?.kind === 'pinned') {
      if (!isValid(currentPin)) return;
      onCommit(currentPin);
      return;
    }
    // Idle standalone click (assistive technology or programmatic `.click()`).
    onCommit(undefined);
  };

  const onDirectPointerDown = (ev: PointerEvent) => onPointerDown(ev);
  const onDirectMouseDown = (ev: MouseEvent) => onMouseDown(ev);

  const unbindLabel = bindAssociatedLabelPress(button, root, {
    onPointerDown: (ev, label) => onPointerDown(ev, label),
    onMouseDown: (ev, label) => onMouseDown(ev, label),
  });
  button.addEventListener('pointerdown', onDirectPointerDown);
  button.addEventListener('mousedown', onDirectMouseDown);
  button.addEventListener('pointercancel', onPointerCancel);
  button.addEventListener('keydown', onKeyDown);
  button.addEventListener('keyup', onKeyUp);
  button.addEventListener('blur', onBlur);
  button.addEventListener('click', onClick);
  win?.addEventListener('pointerup', onPointerUp, true);
  win?.addEventListener('pointercancel', onPointerCancel, true);
  win?.addEventListener('mouseup', onMouseUp, true);

  return () => {
    clearExpire();
    pin = undefined;
    pointer = undefined;
    mousePressed = false;
    heldKeys.clear();
    unsubStatus();
    unbindLabel();
    button.removeEventListener('pointerdown', onDirectPointerDown);
    button.removeEventListener('mousedown', onDirectMouseDown);
    button.removeEventListener('pointercancel', onPointerCancel);
    button.removeEventListener('keydown', onKeyDown);
    button.removeEventListener('keyup', onKeyUp);
    button.removeEventListener('blur', onBlur);
    button.removeEventListener('click', onClick);
    win?.removeEventListener('pointerup', onPointerUp, true);
    win?.removeEventListener('pointercancel', onPointerCancel, true);
    win?.removeEventListener('mouseup', onMouseUp, true);
  };
}

/**
 * Shared 3-state `<select>` gesture pinner across native popup open (`pointerdown`, `Space`, `F4`,
 * `Alt+ArrowDown/Up`, trusted `Enter` on closed select) -> `change`, `Escape`/`Enter` dismiss,
 * held auto-repeat arrow keys, and standalone AT/programmatic `change`.
 */
function bindPinnedSelectGesture<TPin extends { readonly kind: string }>(options: {
  readonly select: HTMLSelectElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onChange: (pin: undefined | InvalidatedPin | TPin) => void;
}): () => void {
  const { select, tracker, alive, capture, isValid, onChange } = options;

  let pin: undefined | InvalidatedPin | TPin = undefined;
  const heldKeys = new Set<string>();
  let popupOpen = false;

  const captureOpen = () => {
    pin = capture();
  };

  const unsubStatus = tracker.onChange(() => {
    if (!pin || pin.kind === 'invalidated') return;
    if (!isValid(pin as TPin)) {
      pin = { kind: 'invalidated' };
    }
  });

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    heldKeys.clear();
    popupOpen = true;
    captureOpen();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      pin = undefined;
      popupOpen = false;
      heldKeys.clear();
      return;
    }
    if (SELECT_PASSING_KEYS.has(ev.key)) return;
    // Space / F4 / Alt+Arrow / Enter (on a closed select) open Chromium's native `<select>` popup and their `keyup`
    // is swallowed by the popup widget; track `popupOpen` instead of keeping them in `heldKeys` so closing the popup
    // never leaves a stuck key.
    const isPopupOpenKey =
      ev.key === ' ' ||
      ev.key === 'F4' ||
      ev.key === 'Enter' ||
      (ev.altKey && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp'));
    if (ev.repeat) {
      if (!isPopupOpenKey) heldKeys.add(ev.key);
      if (pin === undefined) {
        pin = { kind: 'invalidated' };
        popupOpen = isPopupOpenKey;
      }
      return;
    }
    // Synthetic tests may dispatch `keydown('Enter')` directly while `popupOpen` is true to commit an open popup;
    // keep the popup's pin intact until `change` / `keyup('Enter')` clears it. In real browsers, native `<select>`
    // popups swallow `keydown` while open, so any trusted `keydown('Enter')` opens a fresh popup and must pin.
    if (ev.key === 'Enter' && popupOpen && !ev.isTrusted) return;
    // Native `<select>` popups swallow `keydown` while open. Receiving a fresh non-repeat `keydown` with no held
    // keys therefore proves any prior popup was already dismissed without `change`/`blur`/`Escape`/`Enter`
    // (e.g. same-option click, double-click close, `Space`+click, `F4` toggle, or `Alt+ArrowUp`).
    if (popupOpen && heldKeys.size === 0) {
      popupOpen = false;
      pin = undefined;
    }
    if (isPopupOpenKey) popupOpen = true;
    else heldKeys.add(ev.key);
    if (pin === undefined) {
      captureOpen();
    }
  };

  // Native `<select>` popups in Chromium consume `keydown('Escape')`/`keydown('Enter')` while closing
  // and only dispatch `keyup` (after any `change` event). Reset `pin` on `Escape`/`Enter` release, and
  // release direct (non-popup) keyboard navigation pins as soon as all held keys are lifted (including
  // no-op keys at the option list boundaries where no `change` event fires).
  const onKeyUp = (ev: KeyboardEvent) => {
    heldKeys.delete(ev.key);
    if (ev.key === 'Escape' || ev.key === 'Enter') {
      pin = undefined;
      popupOpen = false;
      heldKeys.clear();
      return;
    }
    if (!popupOpen && heldKeys.size === 0) {
      pin = undefined;
    }
  };

  const onBlur = () => {
    pin = undefined;
    popupOpen = false;
    heldKeys.clear();
  };

  const handleChange = () => {
    const currentPin = pin;
    if (heldKeys.size === 0) {
      pin = undefined;
      popupOpen = false;
    } else {
      // Direct keyboard navigation (`change` while a key is held) cannot occur inside a native popup.
      popupOpen = false;
    }
    if (!alive()) return;
    onChange(currentPin);
  };

  select.addEventListener('pointerdown', onPointerDown);
  select.addEventListener('keydown', onKeyDown);
  select.addEventListener('keyup', onKeyUp);
  select.addEventListener('blur', onBlur);
  select.addEventListener('change', handleChange);

  return () => {
    pin = undefined;
    popupOpen = false;
    heldKeys.clear();
    unsubStatus();
    select.removeEventListener('pointerdown', onPointerDown);
    select.removeEventListener('keydown', onKeyDown);
    select.removeEventListener('keyup', onKeyUp);
    select.removeEventListener('blur', onBlur);
    select.removeEventListener('change', handleChange);
  };
}

/**
 * Pins a run-targeted control button (`stop`, `forceStop`, `pause`, `resume`, `step`, `runUntil`) to the `RunTarget`
 * observed when the user begins pressing it.
 */
export function bindPinnedRunButton(options: {
  readonly client: Front;
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly requireSameLink: boolean;
  readonly action: (target: RunTarget | null) => Promise<unknown>;
}): () => void {
  const { client, button, root, tracker, alive, requireSameLink, action } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';

  return bindPinnedButtonGesture<{
    readonly kind: 'pinned';
    readonly target: RunTarget;
    readonly linkGen: number;
  }>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () => {
      if (isDisabled()) return { kind: 'invalidated' };
      const target = snapshotRunTarget(client);
      return target !== null
        ? { kind: 'pinned', target, linkGen: tracker.linkGen() }
        : { kind: 'invalidated' };
    },
    isValid: (pin) =>
      sameRunTarget(pin.target, snapshotRunTarget(client)) &&
      (!requireSameLink || tracker.linkGen() === pin.linkGen),
    onCommit: (pin) => {
      void quietly(() => action(pin ? pin.target : snapshotRunTarget(client)));
    },
  });
}

/**
 * Pins `<vsil-run-controls>`'s Start button to the idle baseline (`run` + `target` + `linkGen`) observed at press
 * start, allowing legitimate starts from `none`/`ended`/`crashed` while preventing accidental restarts after another
 * run started/finished or a reconnect occurred mid-press.
 */
export function bindPinnedStartButton(options: {
  readonly client: Front;
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly action: () => Promise<unknown>;
}): () => void {
  const { client, button, root, tracker, alive, action } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';

  return bindPinnedButtonGesture<{
    readonly kind: 'pinned';
    readonly run: FrontStatus['run'];
    readonly target: RunTarget | null;
    readonly linkGen: number;
  }>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () => {
      const status = client.status.get();
      if (isDisabled() || !IDLE_RUNS.has(status.run)) return { kind: 'invalidated' };
      return {
        kind: 'pinned',
        run: status.run,
        target: snapshotRunTarget(client),
        linkGen: tracker.linkGen(),
      };
    },
    isValid: (pin) => {
      const nowRun = client.status.get().run;
      return (
        nowRun === pin.run &&
        IDLE_RUNS.has(nowRun) &&
        sameRunTarget(pin.target, snapshotRunTarget(client)) &&
        tracker.linkGen() === pin.linkGen
      );
    },
    onCommit: () => {
      void quietly(action);
    },
  });
}

type SpeedSelectActivePin =
  | { readonly kind: 'idle'; readonly target: RunTarget | null; readonly linkGen: number }
  | { readonly kind: 'run'; readonly target: RunTarget; readonly linkGen: number };

/**
 * Pins `<vsil-time-controls>`'s speed `<select>` across native popup open → `change`, discarding mismatched
 * run/idle/reconnect choices with 0 HTTP requests and restoring the displayed speed.
 */
export function bindPinnedSpeedSelect(options: {
  readonly client: Front;
  readonly select: HTMLSelectElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isIdle: () => boolean;
  readonly onIdleChoice: () => void;
  readonly onRunChoice: (target: RunTarget | null) => void;
  readonly onRestore: () => void;
}): () => void {
  const { client, select, tracker, alive, isIdle, onIdleChoice, onRunChoice, onRestore } = options;
  const isDisabled = () => select.disabled || select.getAttribute('aria-disabled') === 'true';

  const isPinValid = (pin: SpeedSelectActivePin): boolean => {
    if (pin.kind === 'run') {
      return (
        !isIdle() &&
        sameRunTarget(pin.target, snapshotRunTarget(client)) &&
        tracker.linkGen() === pin.linkGen
      );
    }
    return (
      isIdle() &&
      sameRunTarget(pin.target, snapshotRunTarget(client)) &&
      tracker.linkGen() === pin.linkGen
    );
  };

  return bindPinnedSelectGesture<SpeedSelectActivePin>({
    select,
    tracker,
    alive,
    capture: () => {
      if (isDisabled()) return { kind: 'invalidated' };
      if (isIdle()) {
        return { kind: 'idle', target: snapshotRunTarget(client), linkGen: tracker.linkGen() };
      }
      const target = snapshotRunTarget(client);
      return target !== null
        ? { kind: 'run', target, linkGen: tracker.linkGen() }
        : { kind: 'invalidated' };
    },
    isValid: isPinValid,
    onChange: (currentPin) => {
      if (currentPin?.kind === 'invalidated' || isDisabled()) {
        onRestore();
        return;
      }
      if (currentPin?.kind === 'idle') {
        if (!isPinValid(currentPin)) {
          onRestore();
          return;
        }
        onIdleChoice();
        return;
      }
      if (currentPin?.kind === 'run') {
        if (!isPinValid(currentPin)) {
          onRestore();
          return;
        }
        onRunChoice(currentPin.target);
        return;
      }
      // Idle standalone `change` (assistive technology or programmatic dispatch).
      if (isIdle()) {
        onIdleChoice();
      } else {
        onRunChoice(snapshotRunTarget(client));
      }
    },
  });
}

/**
 * Pins a variable/bus-gate write button (`<vsil-switch>`, `<vsil-write>`, `<vsil-bus-gates>`) from press start
 * (`pointerdown` / `mousedown` on the button or an associated `<label>`, or non-repeat `Enter`/`Space` `keydown`)
 * through `click` to the active `(instance, run_id)` and connection generation, while permitting idle standalone
 * assistive/programmatic clicks.
 */
export function bindPinnedWriteButton(options: {
  readonly client: Front;
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly onInvoke: (target: RunTarget | null) => void;
}): () => void {
  const { client, button, root, tracker, alive, onInvoke } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';

  return bindPinnedButtonGesture<{
    readonly kind: 'pinned';
    readonly target: RunTarget | null;
    readonly linkGen: number;
  }>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () =>
      isDisabled()
        ? { kind: 'invalidated' }
        : { kind: 'pinned', target: snapshotRunTarget(client), linkGen: tracker.linkGen() },
    isValid: (pin) =>
      sameRunTarget(pin.target, snapshotRunTarget(client)) && tracker.linkGen() === pin.linkGen,
    onCommit: (pin) => {
      onInvoke(pin ? pin.target : snapshotRunTarget(client));
    },
  });
}

/**
 * Pins `<vsil-select>` across native popup open (`pointerdown` / non-repeat `keydown`) -> `change`
 * without relying on `pointerup` (native select popups do not emit `pointerup`), handles `Escape`/`Enter`
 * dismiss and held auto-repeat arrow keys, while permitting idle standalone assistive/programmatic `change`.
 */
export function bindPinnedWriteSelect(options: {
  readonly client: Front;
  readonly select: HTMLSelectElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly onSelect: (target: RunTarget | null) => void;
  readonly onRestore: () => void;
}): () => void {
  const { client, select, tracker, alive, onSelect, onRestore } = options;
  const isDisabled = () => select.disabled || select.getAttribute('aria-disabled') === 'true';

  const isPinValid = (pin: {
    readonly kind: 'pinned';
    readonly target: RunTarget | null;
    readonly linkGen: number;
  }): boolean =>
    sameRunTarget(pin.target, snapshotRunTarget(client)) && tracker.linkGen() === pin.linkGen;

  return bindPinnedSelectGesture<{
    readonly kind: 'pinned';
    readonly target: RunTarget | null;
    readonly linkGen: number;
  }>({
    select,
    tracker,
    alive,
    capture: () =>
      isDisabled()
        ? { kind: 'invalidated' }
        : { kind: 'pinned', target: snapshotRunTarget(client), linkGen: tracker.linkGen() },
    isValid: isPinValid,
    onChange: (currentPin) => {
      if (currentPin?.kind === 'invalidated' || isDisabled()) {
        onRestore();
        return;
      }
      if (currentPin?.kind === 'pinned') {
        if (!isPinValid(currentPin)) {
          onRestore();
          return;
        }
        onSelect(currentPin.target);
        return;
      }
      // Idle standalone `change` (assistive technology or programmatic dispatch).
      onSelect(snapshotRunTarget(client));
    },
  });
}
