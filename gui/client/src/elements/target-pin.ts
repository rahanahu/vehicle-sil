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

/** Notifies pinned controls on status updates and exposes current run and link generations. */
export interface StatusPinTracker {
  readonly linkGen: () => number;
  readonly runSeq: () => number;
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
    // Both counters advance monotonically, including epochs hidden by a coalesced status update.
    linkGen: () => gen + client.low.connection.epoch.get(),
    runSeq: () => client.low.session.runSwitchSeq(),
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

const isActivationKey = (key: string): key is 'Enter' | ' ' => key === 'Enter' || key === ' ';
const SELECT_PASSING_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta']);
const IDLE_RUNS = new Set<FrontStatus['run']>(['none', 'ended', 'crashed']);

// The browser decides whether to forward the click. A press on a link can end
// on adjacent label text, so capture the association at the press.
function pressedLabel(
  path: EventTarget[],
  button: HTMLButtonElement,
): HTMLLabelElement | undefined {
  for (const node of path) {
    if (node instanceof HTMLLabelElement && node.control === button) return node;
  }
  return undefined;
}

interface InvalidatedPin {
  readonly kind: 'invalidated';
}

/**
 * A physical click must match a press on the button or its then-associated
 * label. Keyboard activation and independent zero-detail clicks have their own
 * start points.
 */
function bindPinnedButtonGesture<TPin extends { readonly kind: 'pinned' }>(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isDisabled: () => boolean;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (pin: TPin) => void;
}): () => void {
  const { button, root, tracker, alive, isDisabled, capture, isValid, onCommit } = options;
  const win = button.ownerDocument.defaultView;
  const tree = (root ?? button).getRootNode();
  const scope = tree instanceof ShadowRoot ? tree : button.ownerDocument;
  // Observe keys before host shortcuts stop propagation, at the outermost
  // scope whose composedPath still exposes this button.
  let visibleRoot = tree;
  while (visibleRoot instanceof ShadowRoot && visibleRoot.mode === 'open') {
    visibleRoot = visibleRoot.host.getRootNode();
  }
  const keyScope = visibleRoot instanceof ShadowRoot ? visibleRoot : (win ?? scope);
  const invalid: InvalidatedPin = { kind: 'invalidated' };
  interface Press {
    readonly pin: TPin;
    readonly runSeq: number;
  }
  type Pin = Press | InvalidatedPin;
  const pinCurrent = (): Pin => {
    const runSeq = tracker.runSeq();
    const target = capture();
    return target.kind === 'invalidated' ? invalid : { pin: target, runSeq };
  };
  const stillValid = (pin: Pin | undefined): pin is Press =>
    !!pin && !('kind' in pin) && pin.runSeq === tracker.runSeq() && isValid(pin.pin);
  let pointer:
    { pin: Pin; id: number | undefined; label: HTMLLabelElement | undefined } | undefined;
  let key: { readonly source: 'Enter' | ' '; pin: Pin } | undefined;
  let spaceHeld = false;
  let keyExpiry: ReturnType<typeof setTimeout> | undefined;

  const clearKeyExpiry = () => {
    clearTimeout(keyExpiry);
    keyExpiry = undefined;
  };
  const unsubscribe = tracker.onChange(() => {
    if (pointer && !stillValid(pointer.pin)) pointer.pin = invalid;
    if (key && !stillValid(key.pin)) key.pin = invalid;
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
    pointer =
      direct || label
        ? { pin: pinCurrent(), id: e instanceof PointerEvent ? e.pointerId : undefined, label }
        : undefined;
  };
  const cancel = (e: PointerEvent) => {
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
    key = { source: e.key, pin: pinCurrent() };
    if (e.key === ' ') spaceHeld = true;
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
  };
  const click = (e: MouseEvent) => {
    const id = e instanceof PointerEvent ? e.pointerId : -1;
    const physical = e.detail > 0 || id >= 0;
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
      pin = key?.pin ?? pinCurrent();
      clearKeyExpiry();
      key = consumedSpace();
    }
    if (!alive() || isDisabled() || !stillValid(pin)) return;
    // Mouse and Space held on one control form a single activation.
    if (physical && spaceHeld && key?.source === ' ') key.pin = invalid;
    if (!physical) pointer = undefined;
    onCommit(pin.pin);
  };

  scope.addEventListener('pointerdown', begin, true);
  scope.addEventListener('mousedown', begin, true);
  win?.addEventListener('pointercancel', cancel, true);
  keyScope.addEventListener('keydown', down, true);
  keyScope.addEventListener('keyup', up, true);
  button.addEventListener('blur', blur);
  button.addEventListener('click', click);
  return () => {
    clearKeyExpiry();
    unsubscribe();
    scope.removeEventListener('pointerdown', begin, true);
    scope.removeEventListener('mousedown', begin, true);
    win?.removeEventListener('pointercancel', cancel, true);
    keyScope.removeEventListener('keydown', down, true);
    keyScope.removeEventListener('keyup', up, true);
    button.removeEventListener('blur', blur);
    button.removeEventListener('click', click);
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
    if (ev.button !== 0) return;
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
  readonly action: (target: RunTarget) => Promise<unknown>;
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
      void quietly(() => action(pin.target));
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
  readonly launchRevision: () => number;
  readonly action: () => Promise<unknown>;
}): () => void {
  const { client, button, root, tracker, alive, launchRevision, action } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';

  return bindPinnedButtonGesture<{
    readonly kind: 'pinned';
    readonly run: FrontStatus['run'];
    readonly launchRev: number;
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
        launchRev: launchRevision(),
        target: snapshotRunTarget(client),
        linkGen: tracker.linkGen(),
      };
    },
    isValid: (pin) => {
      const nowRun = client.status.get().run;
      return (
        nowRun === pin.run &&
        launchRevision() === pin.launchRev &&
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
  | {
      readonly kind: 'idle';
      readonly target: RunTarget | null;
      readonly linkGen: number;
      readonly runSeq: number;
    }
  | {
      readonly kind: 'run';
      readonly target: RunTarget;
      readonly linkGen: number;
      readonly runSeq: number;
    };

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
        tracker.linkGen() === pin.linkGen &&
        tracker.runSeq() === pin.runSeq
      );
    }
    return (
      isIdle() &&
      sameRunTarget(pin.target, snapshotRunTarget(client)) &&
      tracker.linkGen() === pin.linkGen &&
      tracker.runSeq() === pin.runSeq
    );
  };

  return bindPinnedSelectGesture<SpeedSelectActivePin>({
    select,
    tracker,
    alive,
    capture: () => {
      if (isDisabled()) return { kind: 'invalidated' };
      if (isIdle()) {
        return {
          kind: 'idle',
          target: snapshotRunTarget(client),
          linkGen: tracker.linkGen(),
          runSeq: tracker.runSeq(),
        };
      }
      const target = snapshotRunTarget(client);
      return target !== null
        ? { kind: 'run', target, linkGen: tracker.linkGen(), runSeq: tracker.runSeq() }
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
      onInvoke(pin.target);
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
    readonly runSeq: number;
  }): boolean =>
    sameRunTarget(pin.target, snapshotRunTarget(client)) &&
    tracker.linkGen() === pin.linkGen &&
    tracker.runSeq() === pin.runSeq;

  return bindPinnedSelectGesture<{
    readonly kind: 'pinned';
    readonly target: RunTarget | null;
    readonly linkGen: number;
    readonly runSeq: number;
  }>({
    select,
    tracker,
    alive,
    capture: () =>
      isDisabled()
        ? { kind: 'invalidated' }
        : {
            kind: 'pinned',
            target: snapshotRunTarget(client),
            linkGen: tracker.linkGen(),
            runSeq: tracker.runSeq(),
          },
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
