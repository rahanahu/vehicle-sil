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

const INTERACTIVE_LABEL_STOP_SELECTOR =
  'a[href],button,input,select,textarea,details>summary,[contenteditable]:not([contenteditable="false"])';

const eventOriginTarget = (ev: Event): EventTarget | null => {
  if (typeof ev.composedPath === 'function') {
    const path = ev.composedPath();
    if (path.length > 0) return path[0] ?? ev.target;
  }
  return ev.target;
};

const isAssociatedLabelTarget = (
  target: EventTarget | null,
  control: HTMLButtonElement,
): boolean => {
  if (!(target instanceof Node) || control.contains(target)) return false;
  const el = target instanceof Element ? target : target.parentElement;
  const label = el?.closest('label');
  if (!label || label.control !== control) return false;
  const interactive = el?.closest(INTERACTIVE_LABEL_STOP_SELECTOR);
  if (interactive && label.contains(interactive) && interactive !== control) return false;
  return true;
};

/**
 * Captures press starts on any `<label>` associated with `button` (wrapping `<label>` or `<label for="...">`)
 * so browser-forwarded clicks after a run swap or reconnect stay pinned to the press-start target.
 */
function bindAssociatedLabelPress(
  button: HTMLButtonElement,
  hostRoot: Node | undefined,
  handlers: {
    readonly onPointerDown: (ev: PointerEvent) => void;
    readonly onMouseDown: (ev: MouseEvent) => void;
  },
): () => void {
  const doc = button.ownerDocument;
  const root = (hostRoot ?? button).getRootNode();
  const labelRoot: EventTarget | null = root instanceof ShadowRoot ? root : doc;
  if (!labelRoot) return () => undefined;

  const handlePointerDown = (ev: Event) => {
    if (!isAssociatedLabelTarget(eventOriginTarget(ev), button)) return;
    handlers.onPointerDown(ev as PointerEvent);
  };
  const handleMouseDown = (ev: Event) => {
    if (!isAssociatedLabelTarget(eventOriginTarget(ev), button)) return;
    handlers.onMouseDown(ev as MouseEvent);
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
 * associated `<label>` press, keyboard `Enter`/`Space`, auto-repeat, pointercancel, and standalone AT click.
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
  let activePointerId: number | null = null;
  let mousePressed = false;
  const heldKeys = new Set<string>();
  let expireTimer: ReturnType<typeof setTimeout> | undefined;

  const clearExpire = () => {
    clearTimeout(expireTimer);
    expireTimer = undefined;
  };

  const scheduleExpire = () => {
    clearExpire();
    expireTimer = setTimeout(() => {
      expireTimer = undefined;
      if (activePointerId === null && !mousePressed && heldKeys.size === 0) pin = undefined;
    }, 0);
  };

  const capturePress = () => {
    clearExpire();
    pin = capture();
  };

  const unsubStatus = tracker.onChange(() => {
    if (pin?.kind !== 'pinned') return;
    if (!isValid(pin)) {
      pin = { kind: 'invalidated' };
    }
  });

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (activePointerId !== null) return;
    const wasIdle = !mousePressed && heldKeys.size === 0;
    activePointerId = pointerIdOf(ev);
    if (wasIdle) capturePress();
  };

  const onMouseDown = (ev: MouseEvent) => {
    if (ev.button !== 0) return;
    // Ignore browser compatibility `mousedown` after `pointerdown`/`pointerup`; only pin synthetic mouse-only flows.
    if (activePointerId !== null || mousePressed || pin !== undefined) return;
    const wasIdle = heldKeys.size === 0;
    mousePressed = true;
    if (wasIdle) capturePress();
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (activePointerId === null || pointerIdOf(ev) !== activePointerId) return;
    activePointerId = null;
    if (!mousePressed && heldKeys.size === 0) scheduleExpire();
  };

  const onMouseUp = (ev: MouseEvent) => {
    if (ev.button !== 0 || !mousePressed) return;
    mousePressed = false;
    if (activePointerId === null && heldKeys.size === 0) scheduleExpire();
  };

  const onPointerCancel = (ev: PointerEvent) => {
    if (activePointerId === null || pointerIdOf(ev) !== activePointerId) return;
    activePointerId = null;
    pin = { kind: 'invalidated' };
    if (!mousePressed && heldKeys.size === 0) scheduleExpire();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (!isActivationKey(ev.key)) return;
    if (ev.repeat) {
      heldKeys.add(ev.key);
      if (pin === undefined) {
        clearExpire();
        pin = { kind: 'invalidated' };
      }
      return;
    }
    const wasIdle = activePointerId === null && !mousePressed && heldKeys.size === 0;
    heldKeys.add(ev.key);
    if (wasIdle) capturePress();
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (!isActivationKey(ev.key)) return;
    if (!heldKeys.delete(ev.key)) return;
    if (activePointerId === null && !mousePressed && heldKeys.size === 0) scheduleExpire();
  };

  const onBlur = () => {
    if (heldKeys.size > 0) {
      heldKeys.clear();
      if (activePointerId === null && !mousePressed && pin !== undefined) {
        pin = { kind: 'invalidated' };
        scheduleExpire();
      }
    } else if (activePointerId === null && !mousePressed && pin !== undefined) {
      scheduleExpire();
    }
  };

  const onClick = () => {
    clearExpire();
    const currentPin = pin;
    pin =
      activePointerId === null && !mousePressed && heldKeys.size === 0
        ? undefined
        : { kind: 'invalidated' };
    if (!alive() || isDisabled()) return;
    if (currentPin?.kind === 'invalidated') return;
    if (currentPin?.kind === 'pinned') {
      if (!isValid(currentPin)) return;
      onCommit(currentPin);
      return;
    }
    // Idle standalone click (assistive technology or programmatic `.click()`).
    onCommit(undefined);
  };

  const unbindLabel = bindAssociatedLabelPress(button, root, { onPointerDown, onMouseDown });
  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('mousedown', onMouseDown);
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
    activePointerId = null;
    mousePressed = false;
    heldKeys.clear();
    unsubStatus();
    unbindLabel();
    button.removeEventListener('pointerdown', onPointerDown);
    button.removeEventListener('mousedown', onMouseDown);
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
  const isDisabled = () => button.getAttribute('aria-disabled') === 'true';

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
  const isDisabled = () => button.getAttribute('aria-disabled') === 'true';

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
      if (isIdle()) {
        return { kind: 'idle', target: snapshotRunTarget(client), linkGen: tracker.linkGen() };
      }
      if (select.getAttribute('aria-disabled') === 'true') return { kind: 'invalidated' };
      const target = snapshotRunTarget(client);
      return target !== null
        ? { kind: 'run', target, linkGen: tracker.linkGen() }
        : { kind: 'invalidated' };
    },
    isValid: isPinValid,
    onChange: (currentPin) => {
      if (currentPin?.kind === 'invalidated') {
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
        if (!isPinValid(currentPin) || select.getAttribute('aria-disabled') === 'true') {
          onRestore();
          return;
        }
        onRunChoice(currentPin.target);
        return;
      }
      // Idle standalone `change` (assistive technology or programmatic dispatch).
      if (isIdle()) {
        onIdleChoice();
      } else if (select.getAttribute('aria-disabled') === 'true') {
        onRestore();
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
      select.disabled
        ? { kind: 'invalidated' }
        : { kind: 'pinned', target: snapshotRunTarget(client), linkGen: tracker.linkGen() },
    isValid: isPinValid,
    onChange: (currentPin) => {
      if (currentPin?.kind === 'invalidated') {
        onRestore();
        return;
      }
      if (currentPin?.kind === 'pinned') {
        if (select.disabled || !isPinValid(currentPin)) {
          onRestore();
          return;
        }
        onSelect(currentPin.target);
        return;
      }
      // Idle standalone `change` (assistive technology or programmatic dispatch).
      if (select.disabled) {
        onRestore();
        return;
      }
      onSelect(snapshotRunTarget(client));
    },
  });
}
