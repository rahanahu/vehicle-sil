import { createRunInputLifetime } from './run-input-lifetime';
import { isRunBusy } from './front-staged';
import { getLowClient } from './front-low';
// Preferred playback speed controller outside LaunchDraft.
// Retains the last confirmed target speed for the next launch.
import { bindLaunchOwner } from './launch-owner';
import { ActionError, type Front, type Reason, type TimeActionOptions } from './front-types';
import {
  extractTimeLock,
  isSpeedWithinLimits,
  type DraftSpeed,
  type RealTimeLockInfo,
  type SpeedLimitsInfo,
} from './launch-draft-rules';
import type { Speed } from './protocol-public';
import { isRunActive } from './session-state';
import { type ErrorSink, type Readable, Writable, rethrowLater, subscribeReadable } from './values';

/** Real-time lock view surfaced by `SpeedPreference`. */
export interface SpeedPreferenceRealTimeLock extends RealTimeLockInfo {
  readonly reason: Reason | null;
}

/** Reactive snapshot of `SpeedPreference`. */
export interface SpeedPreferenceView {
  readonly preferred: DraftSpeed | null;
  readonly effective: Speed;
  readonly actual: number | null;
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
 * Keeps the last confirmed target speed across runs.
 */
export interface SpeedPreference extends Readable<SpeedPreferenceView> {
  /**
   * One-way preferred-only readable (never emits `realTimeLock` or `effective`).
   * Pass this to `createLaunchDraft(front, { preferredSpeed: speedPref.preferred })` to avoid feedback cycles.
   */
  readonly preferred: Readable<DraftSpeed | null>;
  /**
   * Sets the next launch speed while idle. During a run, sends a speed request
   * and updates the confirmed speed only when a launcher state reports it.
   */
  set(value: DraftSpeed, options?: TimeActionOptions): Promise<void>;
  /**
   * Sets the next launch speed while idle without sending a request.
   * Passing `null` selects the server default.
   */
  setPreferred(value: DraftSpeed | null): void;
  /**
   * Optional read-only link to an idle draft's `check.timeLock` for pre-run real-time lock display.
   * Returns an unbind function.
   */
  bindIdleCheck(source: IdleTimeLockSource | null): () => void;
  /** Releases all subscriptions owned by this controller (never closes `front`). */
  dispose(): void;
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
    Object.is(a.actual, b.actual) &&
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
  const low = getLowClient(front);
  const onError = options?.onError ?? rethrowLater;
  const initialPreferred = options?.initialPreferred ?? null;
  if (initialPreferred !== null && !isValidDraftSpeedType(initialPreferred)) {
    throw new ActionError(
      'invalid-argument',
      'initialPreferred must be "max", a positive finite number, or null',
      'refused',
    );
  }

  // Only a live clock sample can replace the idle setting. The view and
  // its preferred-only projection share that target across notifications.
  const lifetime = createRunInputLifetime(low);
  const validTarget = (speed: unknown) => {
    const { speed_min, speed_max } = low.limits.get();
    return isValidDraftSpeedType(speed) &&
      isSpeedWithinLimits(speed, {
        min: speed_min,
        max: speed_max,
        fastest: speed_min !== speed_max,
      })
      ? speed
      : null;
  };
  const currentSpeed = () => validTarget(front.clock.get().speed);
  // The retained value alone cannot tell whether an unknown sample is from
  // the same run or from a new one. Keep the source pin, never a second value.
  const observation = (speed: DraftSpeed | null) =>
    isRunBusy(front.status.get().run)
      ? { pin: lifetime.capture(), confirmed: speed !== null }
      : null;
  let observed = observation(currentSpeed());
  let last = lifetime.capture();
  let epoch = low.connection.epoch.get();
  const freshEnd = () =>
    last.ready &&
    epoch === low.connection.epoch.get() &&
    !lifetime.isSameRun(last) &&
    low.session.ready.get();
  const preferredWritable = new Writable<DraftSpeed | null>(
    currentSpeed() ?? initialPreferred,
    Object.is,
    onError,
  );
  let idleBindSeq = 0;
  let idleSource: IdleTimeLockSource | null = null;
  let idleUnsub: (() => void) | null = null;
  let disposed = false;

  const computeLimits = (active: boolean): SpeedLimitsInfo => {
    const lowLimits = low.limits.get();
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
    const active = isRunBusy(front.status.get().run);
    const limits = computeLimits(active);
    const session = low.session.session.get();
    const liveSession = session !== null && isRunActive(session) ? session : null;

    let realTimeLock: SpeedPreferenceRealTimeLock | null = null;
    if (active) {
      const controls = front.controls.get();
      const sessionLock =
        liveSession !== null && liveSession.result === null
          ? extractTimeLock(liveSession.check)
          : null;
      const lockReasons = [
        controls.pause.reason,
        controls.pause.caution,
        controls.step.reason,
        controls.step.caution,
        controls.run_until.reason,
        controls.run_until.caution,
        controls.speed.reason,
        controls.speed.caution,
      ].filter((r): r is Reason => r?.code === 'outside-real-time');

      if (lockReasons.length > 0 || sessionLock?.locked === true) {
        const because = sessionLock?.because ?? Object.freeze([]);
        const fallbackMessage =
          because.length > 0
            ? `Pause and step unavailable with external connections (${because.join(', ')})`
            : 'Pause and step unavailable with external connections';
        realTimeLock = Object.freeze({
          locked: true,
          because,
          reason:
            lockReasons[0] ??
            Object.freeze({ code: 'outside-real-time', message: fallbackMessage }),
        });
      } else if (sessionLock && sessionLock.because.length > 0) {
        realTimeLock = Object.freeze({
          locked: false,
          because: sessionLock.because,
          reason: null,
        });
      }
    } else {
      const idleLock = readIdleLock(idleSource);
      if (idleLock?.locked) {
        const message =
          idleLock.because.length > 0
            ? `Pause and step unavailable with external connections (${idleLock.because.join(', ')})`
            : 'Pause and step unavailable with external connections';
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

    const preferredValue = preferredWritable.get();
    const effective: Speed = active
      ? (currentSpeed() ??
        (observed?.confirmed && lifetime.isCurrent(observed.pin) ? preferredValue : null))
      : (preferredValue ?? (realTimeLock?.locked ? 1 : limits.defaultSpeed));

    return Object.freeze({
      preferred: preferredValue,
      effective,
      actual: active && effective !== null ? front.clock.get().actual_speed : null,
      limits,
      realTimeLock,
      disposed,
    });
  };

  const viewWritable = new Writable<SpeedPreferenceView>(computeView(), sameView, onError);

  const commitTarget = (preferredValue: DraftSpeed | null): void => {
    const notifyPreferred = preferredWritable.setDeferred(preferredValue);
    const notifyView = viewWritable.setDeferred(computeView());
    notifyPreferred();
    notifyView();
  };

  const recompute = (): void => {
    if (!disposed) viewWritable.set(computeView());
  };
  const onClockOrSessionChange = (): void => {
    if (disposed) return;
    const fresh = freshEnd();
    last = lifetime.capture();
    epoch = low.connection.epoch.get();
    const sample = currentSpeed();
    const same = observed && lifetime.isCurrent(observed.pin);
    if (isRunBusy(front.status.get().run)) {
      if (!same) observed = observation(sample);
      else if (sample !== null && observed) observed.confirmed = true;
      commitTarget(sample ?? preferredWritable.get());
      return;
    }
    // A WS batch can contain the first target report and the end of this
    // run. Only consume the final state once, never from a replay.
    const final =
      (same || fresh) && front.status.get().link === 'online'
        ? validTarget(low.session.session.get()?.launcherState?.speed)
        : null;
    observed = null;
    commitTarget(final ?? preferredWritable.get());
  };

  const unsubs: (() => void)[] = [
    front.status.subscribe(recompute),
    front.controls.subscribe(recompute),
    low.limits.subscribe(recompute),
    low.session.session.subscribe(onClockOrSessionChange),
    front.clock.subscribe(onClockOrSessionChange),
  ];

  const readonlyView = viewWritable.readonly();
  const preferredNow = () => {
    if (disposed || front.status.get().link !== 'online') return preferredWritable.get();
    if (isRunBusy(front.status.get().run)) return currentSpeed() ?? preferredWritable.get();
    return freshEnd() || (observed && lifetime.isCurrent(observed.pin))
      ? (validTarget(low.session.session.get()?.launcherState?.speed) ?? preferredWritable.get())
      : preferredWritable.get();
  };
  const readonlyPreferred: Readable<DraftSpeed | null> = Object.freeze({
    get: preferredNow,
    subscribe: (
      listener: (value: DraftSpeed | null) => void,
      options?: import('./values').SubscribeOptions,
    ) =>
      subscribeReadable(
        { get: preferredNow, subscribeRaw: preferredWritable.readonly().subscribe },
        listener,
        options,
      ),
  });

  const pref: SpeedPreference = {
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
      const active = isRunBusy(front.status.get().run);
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
      if (active) return front.time.setSpeed(value, timeOptions);
      // A gesture pinned to a run must never turn into an idle edit when that
      // run ends before the handler calls set().
      if (timeOptions?.target !== undefined) return front.time.setSpeed(value, timeOptions);
      pref.setPreferred(value);
      return Promise.resolve();
    },

    setPreferred: (value: DraftSpeed | null): void => {
      if (disposed || isRunBusy(front.status.get().run)) return;
      if (value !== null && !isValidDraftSpeedType(value)) {
        throw new ActionError(
          'invalid-argument',
          'speed must be "max", a positive finite number, or null',
          'refused',
        );
      }
      // An explicit idle edit wins even inside the notification ending this run.
      observed = null;
      last = lifetime.capture();
      epoch = low.connection.epoch.get();
      if (!Object.is(preferredWritable.get(), value)) commitTarget(value);
    },

    bindIdleCheck: (source: IdleTimeLockSource | null): (() => void) => {
      const token = ++idleBindSeq;
      const stopPrev = idleUnsub;
      idleUnsub = null;
      idleSource = null;
      stopPrev?.();

      if (disposed || source === null || idleBindSeq !== token) {
        if (!disposed && idleBindSeq === token) recompute();
        return () => undefined;
      }

      idleSource = source;
      const stop = source.subscribe(() => {
        if (disposed || idleBindSeq !== token) return;
        if (isRunBusy(front.status.get().run)) return;
        viewWritable.set(computeView());
      });
      if (disposed || idleBindSeq !== token) {
        stop();
        return () => undefined;
      }
      idleUnsub = stop;
      recompute();

      return () => {
        if (idleBindSeq !== token) return;
        idleBindSeq += 1;
        idleSource = null;
        const currentStop = idleUnsub;
        idleUnsub = null;
        currentStop?.();
        if (!disposed) recompute();
      };
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      idleBindSeq += 1;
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
  return bindLaunchOwner(pref, front);
}
