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
import { bindActionButton } from '../ui';
import type { BindActionButtonOptions } from '../ui';
import type { BindActionButtonInternalOptions, InvalidatedPin } from '../action-button';
import { quietly } from './part';

const BIND_ACTION_BUTTON_INTERNAL_SYMBOL = Symbol.for(
  'vehicle-sil.gui-client.bind-action-button-internal',
);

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

const SELECT_PASSING_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta']);
const IDLE_RUNS = new Set<FrontStatus['run']>(['none', 'ended', 'crashed']);

/** Delegates pinned button gestures to the shared `bindActionButton` core in `../action-button`. */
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
  const internal: BindActionButtonInternalOptions<TPin> = {
    ...(options.root !== undefined ? { root: options.root } : {}),
    tracker: options.tracker,
    alive: options.alive,
    isDisabled: options.isDisabled,
    beforeCapture: options.beforeCapture,
    capture: options.capture,
    isValid: options.isValid,
    onCommit: options.onCommit,
  };
  const bridgeOptions = {} as BindActionButtonOptions;
  Object.defineProperty(bridgeOptions, BIND_ACTION_BUTTON_INTERNAL_SYMBOL, {
    value: internal,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return bindActionButton(options.tracker.client, options.button, bridgeOptions);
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

interface WritePin<TExtra = undefined> {
  readonly kind: 'pinned';
  readonly pin: RunInputPin;
  readonly peerTarget: WriteTargetRef | null;
  readonly extra: TExtra;
}

/** Pins a variable or bus-gate write from the start of a button gesture (including peer generation when `peer` is given). */
export function bindPinnedWriteButton<TExtra = undefined>(options: {
  readonly button: HTMLButtonElement;
  readonly root?: Node;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly peer?: string;
  readonly captureExtra?: () => TExtra | null;
  readonly isExtraValid?: (extra: TExtra) => boolean;
  readonly onInvoke: (
    target: RunTarget | null,
    pin: RunInputPin,
    peerTarget: WriteTargetRef | null,
    extra: TExtra,
  ) => void;
}): () => void {
  const { button, root, tracker, alive, peer, captureExtra, isExtraValid, onInvoke } = options;
  const isDisabled = () => button.disabled || button.getAttribute('aria-disabled') === 'true';
  const currentPeer = (): WriteTargetRef | null =>
    peer !== undefined ? snapshotPeerTarget(tracker.client, peer) : null;

  return bindPinnedButtonGesture<WritePin<TExtra>>({
    button,
    root,
    tracker,
    alive,
    isDisabled,
    capture: () => {
      if (isDisabled()) return { kind: 'invalidated' };
      const extra = captureExtra ? captureExtra() : (undefined as TExtra);
      if (captureExtra && extra === null) return { kind: 'invalidated' };
      return {
        kind: 'pinned',
        pin: tracker.capture(),
        peerTarget: currentPeer(),
        extra: extra as TExtra,
      };
    },
    isValid: ({ pin, peerTarget, extra }) =>
      tracker.isCurrent(pin) &&
      (peer === undefined || sameOptionalPeerTarget(peerTarget, currentPeer())) &&
      (!isExtraValid || isExtraValid(extra)),
    onCommit: ({ pin, peerTarget, extra }) =>
      onInvoke(pin.target, pin, peerTarget ? copyWriteTargetRef(peerTarget) : null, extra),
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
        : { kind: 'pinned', pin: tracker.capture(), peerTarget: currentPeer(), extra: undefined },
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
