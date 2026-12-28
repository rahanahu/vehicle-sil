// The core owns the run and link lifetime. These bindings preserve each DOM gesture's start point.
import { tryGetLowClient } from '../front-low';
import { capturePeerTarget, copyWriteTargetRef } from '../front-variable';
import type {
  Front,
  FrontStatus,
  RunInputLifetime,
  RunInputPin,
  RunTarget,
  WriteTargetRef,
} from '../index';
import { watch } from '../index';
import { quietly } from './part';

export function sameRunTarget(left: RunTarget | null, right: RunTarget | null): boolean {
  return left?.instance === right?.instance && left?.run_id === right?.run_id;
}

export function snapshotRunTarget(client: Front): RunTarget | null {
  return tryGetLowClient(client)?.session.currentTarget() ?? client.status.get().target;
}

export function snapshotPeerTarget(client: Front, peer: string): WriteTargetRef | null {
  const lowPeers = tryGetLowClient(client)?.variables.state.get().peers;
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

export interface StatusPinTracker extends RunInputLifetime {
  readonly client: Front;
  readonly onChange: (listener: () => void) => () => void;
  /** Revalidates active pins against non-status sources (e.g. controls, scenario, session, or per-peer op state). */
  readonly notify: () => void;
  readonly stop: () => void;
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
  const lowVars = tryGetLowClient(client)?.variables.state;
  const stopVars = lowVars ? lowVars.subscribe(notify) : undefined;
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
  readonly beforeCapture?: (() => void) | undefined;
  readonly capture: () => TPin | InvalidatedPin;
  readonly isValid: (pin: TPin) => boolean;
  readonly onCommit: (pin: TPin) => void;
}): () => void {
  const { button, root, tracker, alive, isDisabled, beforeCapture, capture, isValid, onCommit } =
    options;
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
  type Pin = TPin | InvalidatedPin;
  const stillValid = (pin: Pin | undefined): pin is TPin =>
    !!pin && pin.kind === 'pinned' && isValid(pin);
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
    pointer = undefined;
    if (direct || label) {
      if (alive()) beforeCapture?.();
      pointer = { pin: capture(), id: e instanceof PointerEvent ? e.pointerId : undefined, label };
    }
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
    key = undefined;
    if (alive()) beforeCapture?.();
    key = { source: e.key, pin: capture() };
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
    if (alive()) beforeCapture?.();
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
      pin = key?.pin ?? capture();
      clearKeyExpiry();
      key = consumedSpace();
    }
    if (!alive() || isDisabled() || !stillValid(pin)) return;
    // Mouse and Space held on one control form a single activation.
    if (physical && spaceHeld && key?.source === ' ') key.pin = invalid;
    if (!physical) pointer = undefined;
    onCommit(pin);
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

interface BaseRunPin {
  readonly kind: 'pinned';
  readonly pin: RunInputPin;
}

/**
 * Pins a run-targeted control button (`stop`, `forceStop`, `pause`, `resume`, `step`, `runUntil`) to the `RunTarget`
 * observed when the user begins pressing it.
 */
export function bindPinnedRunButton(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly requireSameLink: boolean;
  readonly beforeCapture?: (() => void) | undefined;
  readonly action: (target: RunTarget, pin: RunInputPin) => Promise<unknown>;
}): () => void {
  const { button, root, tracker, alive, requireSameLink, beforeCapture, action } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';

  return bindPinnedButtonGesture<BaseRunPin & { readonly target: RunTarget }>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    beforeCapture,
    capture: () => {
      if (isDisabled()) return { kind: 'invalidated' };
      const pin = tracker.capture();
      return pin.target ? { kind: 'pinned', pin, target: pin.target } : { kind: 'invalidated' };
    },
    isValid: ({ pin }) => (requireSameLink ? tracker.isCurrent(pin) : tracker.isSameRun(pin)),
    onCommit: ({ target, pin }) => {
      void quietly(() => action(target, pin));
    },
  });
}

/** Pins Start to the idle baseline and launch revision observed when the press begins. */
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

  return bindPinnedButtonGesture<
    BaseRunPin & {
      readonly run: FrontStatus['run'];
      readonly launchRev: number;
    }
  >({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () => {
      const run = client.status.get().run;
      if (isDisabled() || !IDLE_RUNS.has(run)) return { kind: 'invalidated' };
      return { kind: 'pinned', run, launchRev: launchRevision(), pin: tracker.capture() };
    },
    isValid: ({ pin, run, launchRev }) =>
      client.status.get().run === run && launchRevision() === launchRev && tracker.isCurrent(pin),
    onCommit: () => {
      void quietly(action);
    },
  });
}

interface SpeedSelectPin {
  readonly kind: 'pinned';
  readonly idle: boolean;
  readonly pin: RunInputPin;
}

/** Pins a native speed choice to the original run or idle mode. */
export function bindPinnedSpeedSelect(options: {
  readonly select: HTMLSelectElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly isIdle: () => boolean;
  readonly onIdleChoice: () => void;
  readonly onRunChoice: (target: RunTarget | null) => void;
  readonly onRestore: () => void;
}): () => void {
  const { select, tracker, alive, isIdle, onIdleChoice, onRunChoice, onRestore } = options;
  const isDisabled = () => select.disabled || select.getAttribute('aria-disabled') === 'true';
  const isPinValid = (choice: SpeedSelectPin): boolean =>
    choice.idle === isIdle() && tracker.isCurrent(choice.pin);

  return bindPinnedSelectGesture<SpeedSelectPin>({
    select,
    tracker,
    alive,
    capture: () => {
      const idle = isIdle();
      const pin = tracker.capture();
      if (isDisabled() || (!idle && !pin.target)) return { kind: 'invalidated' };
      return { kind: 'pinned', idle, pin };
    },
    isValid: isPinValid,
    onChange: (choice) => {
      if (isDisabled() || (choice && (choice.kind === 'invalidated' || !isPinValid(choice)))) {
        onRestore();
        return;
      }
      if (isIdle()) onIdleChoice();
      else onRunChoice((choice?.pin ?? tracker.capture()).target);
    },
  });
}

interface WritePin {
  readonly kind: 'pinned';
  readonly pin: RunInputPin;
  readonly peerTarget: WriteTargetRef | null;
}

/** Pins a variable or bus-gate write from the start of a button gesture (including peer generation when `peer` is given). */
export function bindPinnedWriteButton(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly peer?: string;
  readonly onInvoke: (
    target: RunTarget | null,
    pin: RunInputPin,
    peerTarget: WriteTargetRef | null,
  ) => void;
}): () => void {
  const { button, root, tracker, alive, peer, onInvoke } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';
  const currentPeer = (): WriteTargetRef | null =>
    peer !== undefined ? snapshotPeerTarget(tracker.client, peer) : null;

  return bindPinnedButtonGesture<WritePin>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () =>
      isDisabled()
        ? { kind: 'invalidated' }
        : { kind: 'pinned', pin: tracker.capture(), peerTarget: currentPeer() },
    isValid: ({ pin, peerTarget }) =>
      tracker.isCurrent(pin) &&
      (peer === undefined || sameOptionalPeerTarget(peerTarget, currentPeer())),
    onCommit: ({ pin, peerTarget }) =>
      onInvoke(pin.target, pin, peerTarget ? copyWriteTargetRef(peerTarget) : null),
  });
}

/** Pins a native variable choice from popup opening or keyboard navigation (including peer generation when `peer` is given). */
export function bindPinnedWriteSelect(options: {
  readonly select: HTMLSelectElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly peer?: string;
  readonly onSelect: (
    target: RunTarget | null,
    pin: RunInputPin,
    peerTarget: WriteTargetRef | null,
  ) => void;
  readonly onRestore: () => void;
}): () => void {
  const { select, tracker, alive, peer, onSelect, onRestore } = options;
  const isDisabled = () => select.disabled || select.getAttribute('aria-disabled') === 'true';
  const currentPeer = (): WriteTargetRef | null =>
    peer !== undefined ? snapshotPeerTarget(tracker.client, peer) : null;
  const isPinValid = ({ pin, peerTarget }: WritePin) =>
    tracker.isCurrent(pin) &&
    (peer === undefined || sameOptionalPeerTarget(peerTarget, currentPeer()));

  return bindPinnedSelectGesture<WritePin>({
    select,
    tracker,
    alive,
    capture: () =>
      isDisabled()
        ? { kind: 'invalidated' }
        : { kind: 'pinned', pin: tracker.capture(), peerTarget: currentPeer() },
    isValid: isPinValid,
    onChange: (choice) => {
      if (isDisabled() || (choice && (choice.kind === 'invalidated' || !isPinValid(choice)))) {
        onRestore();
        return;
      }
      const pin = choice?.pin ?? tracker.capture();
      const peerTarget = choice ? choice.peerTarget : currentPeer();
      onSelect(pin.target, pin, peerTarget ? copyWriteTargetRef(peerTarget) : null);
    },
  });
}

/** Operation captured when pressing a same-slot Start/Stop peer toggle button. */
export interface PeerTogglePin {
  readonly kind: 'pinned';
  readonly pin: RunInputPin;
  readonly target: RunTarget;
  readonly op: 'start' | 'stop';
  readonly peerTarget: WriteTargetRef | null;
}

/**
 * Pins a same-slot individual peer Start/Stop button to the Run, link, operation (`start` vs `stop`),
 * and (for `stop`) the exact `{ incarnation, connection_id }` observed at press time. Any run/link change,
 * peer restart, or state flip before release invalidates the press without sending a stale command.
 */
export function bindPinnedPeerToggleButton(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly peer: string;
  readonly currentOp: () => 'start' | 'stop' | null;
  readonly onCommit: (pin: PeerTogglePin) => void;
}): () => void {
  const { button, root, tracker, alive, peer, currentOp, onCommit } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';
  const currentPeer = () => snapshotPeerTarget(tracker.client, peer);

  return bindPinnedButtonGesture<PeerTogglePin>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () => {
      if (isDisabled()) return { kind: 'invalidated' };
      const op = currentOp();
      const pin = tracker.capture();
      if (!op || !pin.target) return { kind: 'invalidated' };
      const peerTarget = currentPeer();
      if (op === 'stop' && peerTarget === null) return { kind: 'invalidated' };
      return { kind: 'pinned', pin, target: pin.target, op, peerTarget };
    },
    isValid: (captured) =>
      tracker.isCurrent(captured.pin) &&
      currentOp() === captured.op &&
      sameOptionalPeerTarget(captured.peerTarget, currentPeer()),
    onCommit: (captured) =>
      onCommit({
        ...captured,
        peerTarget: captured.peerTarget ? copyWriteTargetRef(captured.peerTarget) : null,
      }),
  });
}
