// U1 3-state DOM gesture RunTarget pinning for `<vsil-run-controls>` and `<vsil-time-controls>`.
// Distinguishes idle (`undefined`), no-target/invalidated (`invalidated`), and pinned (`{ instance, run_id }` + linkGen)
// so a press started on Run A (or before any run) can never fire on Run B after a switch or reconnect.
import { watch } from '../index';
import type { Front, RunTarget } from '../index';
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
const SELECT_PASSING_KEYS = new Set(['Tab', 'Shift', 'Escape', 'Control', 'Alt', 'Meta']);

type RunButtonPin =
  | undefined
  | { readonly kind: 'invalidated' }
  | { readonly kind: 'pinned'; readonly target: RunTarget; readonly linkGen: number };

/**
 * Pins a run-targeted control button (`stop`, `forceStop`, `pause`, `resume`, `step`, `runUntil`) to the `RunTarget`
 * observed when the user begins pressing it.
 */
export function bindPinnedRunButton(options: {
  readonly client: Front;
  readonly button: HTMLButtonElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly requireSameLink: boolean;
  readonly action: (target: RunTarget | null) => Promise<unknown>;
}): () => void {
  const { client, button, tracker, alive, requireSameLink, action } = options;
  const win = button.ownerDocument.defaultView;

  let pin: RunButtonPin = undefined;
  let pointerHeld = false;
  let keyHeld = false;
  let expireTimer: ReturnType<typeof setTimeout> | undefined;

  const clearExpire = () => {
    clearTimeout(expireTimer);
    expireTimer = undefined;
  };

  const scheduleExpire = () => {
    clearExpire();
    expireTimer = setTimeout(() => {
      expireTimer = undefined;
      if (!pointerHeld && !keyHeld) pin = undefined;
    }, 0);
  };

  const capturePress = () => {
    clearExpire();
    if (button.getAttribute('aria-disabled') === 'true') {
      pin = { kind: 'invalidated' };
      return;
    }
    const target = snapshotRunTarget(client);
    pin =
      target !== null
        ? { kind: 'pinned', target, linkGen: tracker.linkGen() }
        : { kind: 'invalidated' };
  };

  const unsubStatus = tracker.onChange(() => {
    if (pin?.kind !== 'pinned') return;
    const nowTarget = snapshotRunTarget(client);
    if (
      !sameRunTarget(pin.target, nowTarget) ||
      (requireSameLink && tracker.linkGen() !== pin.linkGen)
    ) {
      pin = { kind: 'invalidated' };
    }
  });

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    pointerHeld = true;
    capturePress();
  };

  const onPointerUp = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    scheduleExpire();
  };

  const onPointerCancel = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    clearExpire();
    if (!keyHeld) pin = undefined;
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.repeat || !isActivationKey(ev.key)) return;
    keyHeld = true;
    if (pin === undefined) capturePress();
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (!isActivationKey(ev.key)) return;
    if (!keyHeld) return;
    keyHeld = false;
    scheduleExpire();
  };

  const onBlur = () => {
    if (keyHeld) {
      keyHeld = false;
      if (!pointerHeld && pin !== undefined) {
        pin = { kind: 'invalidated' };
        scheduleExpire();
      }
    } else if (!pointerHeld && pin !== undefined) {
      scheduleExpire();
    }
  };

  const onClick = () => {
    clearExpire();
    pointerHeld = false;
    keyHeld = false;
    const currentPin = pin;
    pin = undefined;
    if (!alive() || button.getAttribute('aria-disabled') === 'true') return;
    if (currentPin?.kind === 'invalidated') return;
    if (currentPin?.kind === 'pinned') {
      const nowTarget = snapshotRunTarget(client);
      if (
        !sameRunTarget(currentPin.target, nowTarget) ||
        (requireSameLink && tracker.linkGen() !== currentPin.linkGen)
      ) {
        return;
      }
      void quietly(() => action(currentPin.target));
      return;
    }
    // Idle standalone click (assistive technology or programmatic `.click()`).
    void quietly(() => action(snapshotRunTarget(client)));
  };

  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('pointercancel', onPointerCancel);
  button.addEventListener('keydown', onKeyDown);
  button.addEventListener('keyup', onKeyUp);
  button.addEventListener('blur', onBlur);
  button.addEventListener('click', onClick);
  win?.addEventListener('pointerup', onPointerUp);
  win?.addEventListener('pointercancel', onPointerCancel);

  return () => {
    clearExpire();
    pin = undefined;
    pointerHeld = false;
    keyHeld = false;
    unsubStatus();
    button.removeEventListener('pointerdown', onPointerDown);
    button.removeEventListener('pointercancel', onPointerCancel);
    button.removeEventListener('keydown', onKeyDown);
    button.removeEventListener('keyup', onKeyUp);
    button.removeEventListener('blur', onBlur);
    button.removeEventListener('click', onClick);
    win?.removeEventListener('pointerup', onPointerUp);
    win?.removeEventListener('pointercancel', onPointerCancel);
  };
}

type StartButtonPin =
  | undefined
  | { readonly kind: 'invalidated' }
  | { readonly kind: 'pinned'; readonly target: RunTarget | null; readonly linkGen: number };

/**
 * Pins `<vsil-run-controls>`'s Start button to the idle baseline (`target` + `linkGen`) observed at press start,
 * allowing legitimate starts from `none`/`ended`/`crashed` while preventing accidental restarts after another run
 * started/finished or a reconnect occurred mid-press.
 */
export function bindPinnedStartButton(options: {
  readonly client: Front;
  readonly button: HTMLButtonElement;
  readonly tracker: StatusPinTracker;
  readonly alive: () => boolean;
  readonly action: () => Promise<unknown>;
}): () => void {
  const { client, button, tracker, alive, action } = options;
  const win = button.ownerDocument.defaultView;

  let pin: StartButtonPin = undefined;
  let pointerHeld = false;
  let keyHeld = false;
  let expireTimer: ReturnType<typeof setTimeout> | undefined;

  const clearExpire = () => {
    clearTimeout(expireTimer);
    expireTimer = undefined;
  };

  const scheduleExpire = () => {
    clearExpire();
    expireTimer = setTimeout(() => {
      expireTimer = undefined;
      if (!pointerHeld && !keyHeld) pin = undefined;
    }, 0);
  };

  const capturePress = () => {
    clearExpire();
    if (button.getAttribute('aria-disabled') === 'true') {
      pin = { kind: 'invalidated' };
      return;
    }
    pin = { kind: 'pinned', target: snapshotRunTarget(client), linkGen: tracker.linkGen() };
  };

  const unsubStatus = tracker.onChange(() => {
    if (pin?.kind !== 'pinned') return;
    if (
      !sameRunTarget(pin.target, snapshotRunTarget(client)) ||
      tracker.linkGen() !== pin.linkGen ||
      button.getAttribute('aria-disabled') === 'true'
    ) {
      pin = { kind: 'invalidated' };
    }
  });

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    pointerHeld = true;
    capturePress();
  };

  const onPointerUp = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    scheduleExpire();
  };

  const onPointerCancel = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    clearExpire();
    if (!keyHeld) pin = undefined;
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.repeat || !isActivationKey(ev.key)) return;
    keyHeld = true;
    if (pin === undefined) capturePress();
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (!isActivationKey(ev.key)) return;
    if (!keyHeld) return;
    keyHeld = false;
    scheduleExpire();
  };

  const onBlur = () => {
    if (keyHeld) {
      keyHeld = false;
      if (!pointerHeld && pin !== undefined) {
        pin = { kind: 'invalidated' };
        scheduleExpire();
      }
    } else if (!pointerHeld && pin !== undefined) {
      scheduleExpire();
    }
  };

  const onClick = () => {
    clearExpire();
    pointerHeld = false;
    keyHeld = false;
    const currentPin = pin;
    pin = undefined;
    if (!alive() || button.getAttribute('aria-disabled') === 'true') return;
    if (currentPin?.kind === 'invalidated') return;
    if (currentPin?.kind === 'pinned') {
      if (
        !sameRunTarget(currentPin.target, snapshotRunTarget(client)) ||
        tracker.linkGen() !== currentPin.linkGen
      ) {
        return;
      }
      void quietly(action);
      return;
    }
    void quietly(action);
  };

  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('pointercancel', onPointerCancel);
  button.addEventListener('keydown', onKeyDown);
  button.addEventListener('keyup', onKeyUp);
  button.addEventListener('blur', onBlur);
  button.addEventListener('click', onClick);
  win?.addEventListener('pointerup', onPointerUp);
  win?.addEventListener('pointercancel', onPointerCancel);

  return () => {
    clearExpire();
    pin = undefined;
    pointerHeld = false;
    keyHeld = false;
    unsubStatus();
    button.removeEventListener('pointerdown', onPointerDown);
    button.removeEventListener('pointercancel', onPointerCancel);
    button.removeEventListener('keydown', onKeyDown);
    button.removeEventListener('keyup', onKeyUp);
    button.removeEventListener('blur', onBlur);
    button.removeEventListener('click', onClick);
    win?.removeEventListener('pointerup', onPointerUp);
    win?.removeEventListener('pointercancel', onPointerCancel);
  };
}

type SpeedSelectPin =
  | undefined
  | { readonly kind: 'invalidated' }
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

  let pin: SpeedSelectPin = undefined;

  const captureOpen = () => {
    if (isIdle()) {
      pin = { kind: 'idle', target: snapshotRunTarget(client), linkGen: tracker.linkGen() };
      return;
    }
    if (select.getAttribute('aria-disabled') === 'true') {
      pin = { kind: 'invalidated' };
      return;
    }
    const target = snapshotRunTarget(client);
    pin =
      target !== null
        ? { kind: 'run', target, linkGen: tracker.linkGen() }
        : { kind: 'invalidated' };
  };

  const unsubStatus = tracker.onChange(() => {
    if (!pin || pin.kind === 'invalidated') return;
    if (pin.kind === 'run') {
      if (
        isIdle() ||
        !sameRunTarget(pin.target, snapshotRunTarget(client)) ||
        tracker.linkGen() !== pin.linkGen
      ) {
        pin = { kind: 'invalidated' };
      }
    } else if (pin.kind === 'idle') {
      if (
        !isIdle() ||
        !sameRunTarget(pin.target, snapshotRunTarget(client)) ||
        tracker.linkGen() !== pin.linkGen
      ) {
        pin = { kind: 'invalidated' };
      }
    }
  });

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    captureOpen();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.repeat || SELECT_PASSING_KEYS.has(ev.key)) return;
    if (pin === undefined) captureOpen();
  };

  const onBlur = () => {
    pin = undefined;
  };

  const onChange = () => {
    const currentPin = pin;
    pin = undefined;
    if (!alive()) return;
    if (currentPin?.kind === 'invalidated') {
      onRestore();
      return;
    }
    if (currentPin?.kind === 'idle') {
      if (
        !isIdle() ||
        !sameRunTarget(currentPin.target, snapshotRunTarget(client)) ||
        tracker.linkGen() !== currentPin.linkGen
      ) {
        onRestore();
        return;
      }
      onIdleChoice();
      return;
    }
    if (currentPin?.kind === 'run') {
      if (
        isIdle() ||
        !sameRunTarget(currentPin.target, snapshotRunTarget(client)) ||
        tracker.linkGen() !== currentPin.linkGen ||
        select.getAttribute('aria-disabled') === 'true'
      ) {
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
  };

  select.addEventListener('pointerdown', onPointerDown);
  select.addEventListener('keydown', onKeyDown);
  select.addEventListener('blur', onBlur);
  select.addEventListener('change', onChange);

  return () => {
    pin = undefined;
    unsubStatus();
    select.removeEventListener('pointerdown', onPointerDown);
    select.removeEventListener('keydown', onKeyDown);
    select.removeEventListener('blur', onBlur);
    select.removeEventListener('change', onChange);
  };
}
