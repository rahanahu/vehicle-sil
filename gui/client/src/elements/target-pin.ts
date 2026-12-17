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

// HTML interactive content descendants that suppress `<label>` click forwarding (excludes `contenteditable`,
// from which Chromium still forwards label activation clicks to `label.control`).
const INTERACTIVE_LABEL_STOP_SELECTOR =
  'a[href],audio[controls],button,details,embed,iframe,img[usemap],input:not([type="hidden"]),select,textarea,video[controls]';

/**
 * Walks the event's composed path to locate the enclosing `HTMLLabelElement` associated with `control`
 * (`label.control === control`). Traverses across open Shadow DOM boundaries (e.g. icons inside `<label>`),
 * stops at `control` itself or any interactive descendant in `control`'s tree, and handles `contenteditable`.
 */
function findAssociatedLabel(ev: Event, control: HTMLButtonElement): HTMLLabelElement | null {
  const controlRoot = control.getRootNode();
  let path: readonly EventTarget[];
  if (typeof ev.composedPath === 'function') {
    path = ev.composedPath();
  } else {
    path = [];
  }

  if (path.length === 0) {
    const fallback: EventTarget[] = [];
    let node: Node | null = ev.target instanceof Node ? ev.target : null;
    while (node) {
      fallback.push(node);
      node = node instanceof ShadowRoot ? node.host : node.parentNode;
    }
    path = fallback;
  }

  for (const node of path) {
    if (node === control) return null;
    if (node instanceof HTMLLabelElement) {
      if (node.control === control) return node;
      if (node.getRootNode() === controlRoot) return null;
      continue;
    }
    if (
      node instanceof Element &&
      node.getRootNode() === controlRoot &&
      node.matches(INTERACTIVE_LABEL_STOP_SELECTOR)
    ) {
      return null;
    }
  }
  return null;
}

interface ActiveLabelPress {
  readonly button: HTMLButtonElement;
  pointerId: number | null;
  mousePressed: boolean;
  invalidated: boolean;
  expireTimer: ReturnType<typeof setTimeout> | undefined;
  readonly invalidate: () => void;
  readonly dispose: () => void;
}

/**
 * Tracks in-progress presses started on `<label>` elements so browser-forwarded clicks remain pinned/invalidated
 * even when the associated `<button>` is destroyed and recreated mid-press (attribute rebind or re-insertion).
 */
const activeLabelPresses = new WeakMap<HTMLLabelElement, ActiveLabelPress>();

function trackLabelPress(
  label: HTMLLabelElement,
  options: {
    readonly client: Front;
    readonly button: HTMLButtonElement;
    readonly pointerId: number | null;
    readonly mousePressed: boolean;
    readonly initialInvalidated: boolean;
    readonly isValid: () => boolean;
  },
): ActiveLabelPress {
  const { client, button, pointerId, mousePressed, initialInvalidated, isValid } = options;
  const existing = activeLabelPresses.get(label);
  if (existing) {
    // Ignore browser compatibility `mousedown` right after `pointerdown` on the same label/button press.
    if (
      existing.button === button &&
      existing.pointerId !== null &&
      mousePressed &&
      pointerId === null
    ) {
      return existing;
    }
    existing.dispose();
  }

  const win = label.ownerDocument.defaultView;
  let disposed = false;
  let stopWatch: (() => void) | null = null;

  const clearExpire = () => {
    clearTimeout(entry.expireTimer);
    entry.expireTimer = undefined;
  };

  const scheduleExpire = () => {
    clearExpire();
    entry.expireTimer = setTimeout(() => {
      entry.expireTimer = undefined;
      if (entry.pointerId === null && !entry.mousePressed) {
        entry.dispose();
      }
    }, 0);
  };

  const invalidate = () => {
    entry.invalidated = true;
    const stop = stopWatch;
    stopWatch = null;
    stop?.();
  };

  const onWinPointerUp = (ev: PointerEvent) => {
    if (entry.pointerId === null || pointerIdOf(ev) !== entry.pointerId) return;
    entry.pointerId = null;
    if (!entry.mousePressed) scheduleExpire();
  };

  const onWinPointerCancel = (ev: PointerEvent) => {
    if (entry.pointerId === null || pointerIdOf(ev) !== entry.pointerId) return;
    entry.pointerId = null;
    invalidate();
    if (!entry.mousePressed) scheduleExpire();
  };

  const onWinMouseUp = (ev: MouseEvent) => {
    if (ev.button !== 0 || !entry.mousePressed) return;
    entry.mousePressed = false;
    if (entry.pointerId === null) scheduleExpire();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearExpire();
    const stop = stopWatch;
    stopWatch = null;
    stop?.();
    win?.removeEventListener('pointerup', onWinPointerUp, true);
    win?.removeEventListener('pointercancel', onWinPointerCancel, true);
    win?.removeEventListener('mouseup', onWinMouseUp, true);
    if (activeLabelPresses.get(label) === entry) {
      activeLabelPresses.delete(label);
    }
  };

  const entry: ActiveLabelPress = {
    button,
    pointerId,
    mousePressed,
    invalidated: initialInvalidated,
    expireTimer: undefined,
    invalidate,
    dispose,
  };

  if (!entry.invalidated) {
    stopWatch = watch(client.status, () => {
      if (disposed || entry.invalidated) return;
      if (!isValid()) invalidate();
    });
  }

  win?.addEventListener('pointerup', onWinPointerUp, true);
  win?.addEventListener('pointercancel', onWinPointerCancel, true);
  win?.addEventListener('mouseup', onWinMouseUp, true);
  activeLabelPresses.set(label, entry);
  return entry;
}

function clearReleasedLabelPresses(button: HTMLButtonElement): void {
  const labels = button.labels;
  if (!labels) return;
  for (const lbl of labels) {
    const entry = activeLabelPresses.get(lbl);
    if (entry && entry.pointerId === null && !entry.mousePressed) {
      entry.dispose();
    }
  }
}

function consumeButtonLabelPresses(button: HTMLButtonElement): boolean {
  const labels = button.labels;
  if (!labels) return false;
  let invalidated = false;
  for (const lbl of labels) {
    const entry = activeLabelPresses.get(lbl);
    if (!entry) continue;
    if (entry.invalidated || entry.button !== button) {
      invalidated = true;
    }
    if (entry.pointerId === null && !entry.mousePressed) {
      entry.dispose();
    } else {
      entry.invalidate();
    }
  }
  return invalidated;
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
    if (!label) return;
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
  readonly client: Front;
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isDisabled: () => boolean;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (pin: TPin | undefined) => void;
}): () => void {
  const { client, button, root, tracker, alive, isDisabled, capture, isValid, onCommit } = options;
  const win = button.ownerDocument.defaultView;

  let pin: undefined | InvalidatedPin | TPin = undefined;
  let activePointerId: number | null = null;
  let mousePressed = false;
  const heldKeys = new Set<string>();
  let expireTimer: ReturnType<typeof setTimeout> | undefined;
  const ownedLabelPresses = new Map<HTMLLabelElement, ActiveLabelPress>();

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

  const recordLabelPress = (
    label: HTMLLabelElement,
    pointerId: number | null,
    isMouse: boolean,
  ) => {
    const captured = pin;
    const initialInvalidated = captured === undefined || captured.kind === 'invalidated';
    const entry = trackLabelPress(label, {
      client,
      button,
      pointerId,
      mousePressed: isMouse,
      initialInvalidated,
      isValid: () => captured !== undefined && captured.kind === 'pinned' && isValid(captured),
    });
    ownedLabelPresses.set(label, entry);
  };

  const onPointerDown = (ev: PointerEvent, label?: HTMLLabelElement) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (activePointerId !== null) return;
    if (!label) clearReleasedLabelPresses(button);
    const wasIdle = !mousePressed && heldKeys.size === 0;
    const pid = pointerIdOf(ev);
    activePointerId = pid;
    if (wasIdle) capturePress();
    if (label) recordLabelPress(label, pid, false);
  };

  const onMouseDown = (ev: MouseEvent, label?: HTMLLabelElement) => {
    if (ev.button !== 0) return;
    // Ignore browser compatibility `mousedown` after `pointerdown`/`pointerup`; only pin synthetic mouse-only flows.
    if (activePointerId !== null || mousePressed || pin !== undefined) return;
    if (!label) clearReleasedLabelPresses(button);
    const wasIdle = heldKeys.size === 0;
    mousePressed = true;
    if (wasIdle) capturePress();
    if (label) recordLabelPress(label, null, true);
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
    const labelInvalidated = consumeButtonLabelPresses(button);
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
    activePointerId = null;
    mousePressed = false;
    heldKeys.clear();
    unsubStatus();
    unbindLabel();
    for (const [label, entry] of ownedLabelPresses) {
      if (activeLabelPresses.get(label) !== entry) continue;
      if (
        !label.isConnected ||
        (entry.pointerId === null && !entry.mousePressed && entry.expireTimer === undefined)
      ) {
        entry.dispose();
      } else {
        // Keep the entry alive (with 0 Front subscriptions) until release+click/expire so a recreated
        // `<button>` inside the still-connected `<label>` drops any browser-forwarded click.
        entry.invalidate();
      }
    }
    ownedLabelPresses.clear();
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
    client,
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
    client,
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
    client,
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
