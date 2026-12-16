// Preferred playback speed controller outside LaunchDraft.
// Separates operator preference (`preferred`) from live/effective speed (`effective`) and real-time lock (`realTimeLock`).
// Never reads `front.clock.speed` while idle, and exposes a one-way `preferred` Readable to avoid feedback cycles with LaunchDraft.
import {
  ActionError,
  type Front,
  type Reason,
  type RunState,
  type TimeActionOptions,
} from './front-types';
import {
  isSpeedWithinLimits,
  type DraftSpeed,
  type RealTimeLockInfo,
  type SpeedLimitsInfo,
} from './launch-draft-rules';
import type { Speed } from './protocol';
import { type ErrorSink, type Readable, Writable, rethrowLater } from './values';

/** Real-time lock view surfaced by `SpeedPreference`. */
export interface SpeedPreferenceRealTimeLock extends RealTimeLockInfo {
  readonly reason: Reason | null;
}

/** Reactive snapshot of `SpeedPreference`. */
export interface SpeedPreferenceView {
  readonly preferred: DraftSpeed | null;
  readonly effective: Speed;
  readonly limits: SpeedLimitsInfo;
  readonly realTimeLock: SpeedPreferenceRealTimeLock | null;
  readonly disposed: boolean;
}

/** Options for `createSpeedPreference()`. */
export interface SpeedPreferenceOptions {
  /** Initial preferred speed (`null` when unset). */
  readonly initialPreferred?: DraftSpeed | null | undefined;
  /** Receives errors thrown by subscribers. */
  readonly onError?: ErrorSink | undefined;
}

/** Source accepted by `SpeedPreference.bindIdleCheck()` (either a raw `RealTimeLockInfo` readable or a `LaunchDraft`). */
export type IdleTimeLockSource =
  | Readable<RealTimeLockInfo | null>
  | Readable<{ readonly check: { readonly timeLock: RealTimeLockInfo | null } }>;

/**
 * Operator speed preference controller (`Readable<SpeedPreferenceView>`).
 * Keeps `preferred` independent of draft edits, starts, reruns, and other screens' run speeds.
 */
export interface SpeedPreference extends Readable<SpeedPreferenceView> {
  /**
   * One-way preferred-only readable (never emits `realTimeLock` or `effective`).
   * Pass this to `createLaunchDraft(front, { preferredSpeed: speedPref.preferred })` to avoid feedback cycles.
   */
  readonly preferred: Readable<DraftSpeed | null>;
  /**
   * Validates `value` against current speed limits and updates `preferred`.
   * When a run is active, also calls `front.time.setSpeed(value, options)`.
   */
  set(value: DraftSpeed, options?: TimeActionOptions): Promise<void>;
  /** Explicit clear only (never invoked by draft edits, start, or rerun). */
  clear(): void;
  /**
   * Optional read-only link to an idle draft's `check.timeLock` for pre-run real-time lock display.
   * Returns an unbind function.
   */
  bindIdleCheck(source: IdleTimeLockSource | null): () => void;
  /** Releases all subscriptions owned by this controller (never closes `front`). */
  dispose(): void;
}

function isRunActiveForSpeed(run: RunState): boolean {
  return (
    run === 'starting' ||
    run === 'waiting' ||
    run === 'running' ||
    run === 'paused' ||
    run === 'stopping'
  );
}

function isValidDraftSpeedType(value: unknown): value is DraftSpeed {
  return value === 'max' || (typeof value === 'number' && Number.isFinite(value) && value > 0);
}

function readIdleLock(source: IdleTimeLockSource | null): RealTimeLockInfo | null {
  if (source === null) return null;
  const val = source.get();
  if (val === null || typeof val !== 'object') return null;
  if ('check' in val) {
    return val.check.timeLock;
  }
  return val;
}

function sameLimits(a: SpeedLimitsInfo, b: SpeedLimitsInfo): boolean {
  return (
    Object.is(a.min, b.min) &&
    Object.is(a.max, b.max) &&
    Object.is(a.defaultSpeed, b.defaultSpeed) &&
    a.fastest === b.fastest
  );
}

function sameReason(a: Reason | null, b: Reason | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.code === b.code && a.message === b.message;
}

function sameLock(
  a: SpeedPreferenceRealTimeLock | null,
  b: SpeedPreferenceRealTimeLock | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.locked === b.locked &&
    a.because.length === b.because.length &&
    a.because.every((entry, i) => entry === b.because[i]) &&
    sameReason(a.reason, b.reason)
  );
}

function sameView(a: SpeedPreferenceView, b: SpeedPreferenceView): boolean {
  return (
    Object.is(a.preferred, b.preferred) &&
    Object.is(a.effective, b.effective) &&
    a.disposed === b.disposed &&
    sameLimits(a.limits, b.limits) &&
    sameLock(a.realTimeLock, b.realTimeLock)
  );
}

/** Creates a `SpeedPreference` controller bound to `front` (never closes `front` on `dispose()`). */
export function createSpeedPreference(
  front: Front,
  options?: SpeedPreferenceOptions,
): SpeedPreference {
  const onError = options?.onError ?? rethrowLater;
  const initialPreferred = options?.initialPreferred ?? null;
  if (initialPreferred !== null && !isValidDraftSpeedType(initialPreferred)) {
    throw new ActionError(
      'invalid-argument',
      'initialPreferred must be "max", a positive finite number, or null',
      'refused',
    );
  }

  let preferredValue: DraftSpeed | null = initialPreferred;
  let setSeq = 0;
  let idleSource: IdleTimeLockSource | null = null;
  let idleUnsub: (() => void) | null = null;
  let disposed = false;

  const computeLimits = (active: boolean): SpeedLimitsInfo => {
    const lowLimits = front.low.limits.get();
    if (active) {
      const speedCtrl = front.controls.get().speed;
      return Object.freeze({
        min: speedCtrl.min,
        max: speedCtrl.max,
        defaultSpeed: lowLimits.speed_default,
        fastest: speedCtrl.fastest,
      });
    }
    return Object.freeze({
      min: lowLimits.speed_min,
      max: lowLimits.speed_max,
      defaultSpeed: lowLimits.speed_default,
      fastest: lowLimits.speed_min !== lowLimits.speed_max,
    });
  };

  const computeView = (): SpeedPreferenceView => {
    const active = isRunActiveForSpeed(front.status.get().run);
    const limits = computeLimits(active);

    let realTimeLock: SpeedPreferenceRealTimeLock | null = null;
    if (active) {
      const speedCtrl = front.controls.get().speed;
      if (!speedCtrl.ok && speedCtrl.reason?.code === 'outside-real-time') {
        realTimeLock = Object.freeze({
          locked: true,
          because: Object.freeze([]),
          reason: speedCtrl.reason,
        });
      } else if (speedCtrl.caution?.code === 'outside-real-time') {
        realTimeLock = Object.freeze({
          locked: true,
          because: Object.freeze([]),
          reason: speedCtrl.caution,
        });
      }
    } else {
      const idleLock = readIdleLock(idleSource);
      if (idleLock?.locked) {
        const message =
          idleLock.because.length > 0
            ? `real-time lock active (${idleLock.because.join(', ')})`
            : 'real-time lock active';
        realTimeLock = Object.freeze({
          locked: true,
          because: idleLock.because,
          reason: Object.freeze({ code: 'outside-real-time', message }),
        });
      } else if (idleLock && idleLock.because.length > 0) {
        realTimeLock = Object.freeze({
          locked: false,
          because: idleLock.because,
          reason: null,
        });
      }
    }

    // Active: authoritative live clock speed. Idle: NEVER read front.clock.speed.
    const effective: Speed = active
      ? front.clock.get().speed
      : realTimeLock?.locked
        ? 1
        : (preferredValue ?? limits.defaultSpeed);

    return Object.freeze({
      preferred: preferredValue,
      effective,
      limits,
      realTimeLock,
      disposed,
    });
  };

  const preferredWritable = new Writable<DraftSpeed | null>(preferredValue, Object.is, onError);
  const viewWritable = new Writable<SpeedPreferenceView>(computeView(), sameView, onError);

  const commitAll = (): void => {
    const notifyPreferred = preferredWritable.setDeferred(preferredValue);
    const notifyView = viewWritable.setDeferred(computeView());
    notifyPreferred();
    notifyView();
  };

  const recompute = (): void => {
    if (disposed) return;
    viewWritable.set(computeView());
  };

  const unsubs: (() => void)[] = [
    front.status.subscribe(recompute),
    front.controls.subscribe(recompute),
    front.low.limits.subscribe(recompute),
    front.clock.subscribe(() => {
      if (disposed) return;
      // Never read or react to clock speed while idle.
      if (!isRunActiveForSpeed(front.status.get().run)) return;
      viewWritable.set(computeView());
    }),
  ];

  const readonlyView = viewWritable.readonly();
  const readonlyPreferred = preferredWritable.readonly();

  return {
    get: readonlyView.get,
    subscribe: readonlyView.subscribe,
    preferred: readonlyPreferred,

    set: (value: DraftSpeed, timeOptions?: TimeActionOptions): Promise<void> => {
      if (disposed) {
        return Promise.reject(
          new ActionError('closed', 'the speed preference was disposed', 'refused'),
        );
      }
      if (!isValidDraftSpeedType(value)) {
        return Promise.reject(
          new ActionError(
            'invalid-argument',
            'speed must be "max" or a positive finite number',
            'refused',
          ),
        );
      }
      const active = isRunActiveForSpeed(front.status.get().run);
      const limits = computeLimits(active);
      if (!isSpeedWithinLimits(value, limits)) {
        return Promise.reject(
          new ActionError(
            'invalid-speed',
            value === 'max'
              ? 'fastest speed ("max") is not permitted by current speed limits'
              : `speed ${value} is outside [${limits.min}, ${limits.max}]`,
            'refused',
          ),
        );
      }
      const seq = ++setSeq;
      preferredValue = value;
      commitAll();
      // Re-check after synchronous subscriber notifications in commitAll().
      if (disposed) {
        return Promise.reject(
          new ActionError('closed', 'the speed preference was disposed', 'refused'),
        );
      }
      if (seq !== setSeq) {
        return Promise.reject(
          new ActionError('aborted', 'speed change was superseded before it was sent', 'refused'),
        );
      }
      if (isRunActiveForSpeed(front.status.get().run)) {
        return front.time.setSpeed(value, timeOptions);
      }
      return Promise.resolve();
    },

    clear: (): void => {
      if (disposed || preferredValue === null) return;
      setSeq += 1;
      preferredValue = null;
      commitAll();
    },

    bindIdleCheck: (source: IdleTimeLockSource | null): (() => void) => {
      const stopPrev = idleUnsub;
      idleUnsub = null;
      idleSource = null;
      stopPrev?.();

      if (disposed || source === null) {
        if (!disposed) recompute();
        return () => undefined;
      }

      idleSource = source;
      const stop = source.subscribe(() => {
        if (disposed) return;
        if (isRunActiveForSpeed(front.status.get().run)) return;
        viewWritable.set(computeView());
      });
      idleUnsub = stop;
      recompute();

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (idleSource === source) {
          idleSource = null;
          idleUnsub = null;
          stop();
          if (!disposed) recompute();
        }
      };
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      const stopIdle = idleUnsub;
      idleUnsub = null;
      idleSource = null;
      stopIdle?.();
      for (const unsub of unsubs.splice(0, unsubs.length)) {
        unsub();
      }
      viewWritable.set(computeView());
    },
  };
}
