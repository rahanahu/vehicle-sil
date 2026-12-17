import { pauseStopPointOf, type PauseStopPoint } from './variable-state';
import type { GuiClient } from './client';
import { sameOptionalRunTarget, type ClientSession, type RunTarget } from './session';

/** Snapshot taken when a user begins an input. Keep it through confirmation or release. */
export interface RunInputPin {
  readonly target: Readonly<RunTarget> | null;
  readonly ready: boolean;
}

export interface RunInputLifetime {
  capture(): RunInputPin;
  /** Checks the original run or idle baseline and connection. Use 'point' for edits tied to a pause. */
  isCurrent(pin: RunInputPin | null, scope?: 'run' | 'point'): pin is RunInputPin;
  /** Checks run identity across reconnects, for operations whose contract permits it. */
  isSameRun(pin: RunInputPin | null): pin is RunInputPin;
}

interface Origin {
  readonly session: ClientSession;
  readonly instance: string | null;
  readonly runSequence: number;
  readonly connectionEpoch: number;
  readonly point: PauseStopPoint | null;
}

const originKey = Symbol.for('vehicle-sil.input-origin');
const originOf = (pin: RunInputPin): Origin | undefined =>
  Object.getOwnPropertyDescriptor(pin, originKey)?.value;

export function sameInputPoint(pin: RunInputPin): boolean {
  const origin = originOf(pin);
  if (!origin) return false;
  const a = origin.point;
  const b = pauseStopPointOf(origin.session.session.get());
  return (
    a?.paused === b?.paused &&
    a?.timeEpoch === b?.timeEpoch &&
    a?.pausedAtNs === b?.pausedAtNs &&
    a?.holding === b?.holding
  );
}

/** Creates a DOM-independent input lifetime on the same client as the eventual operation. */
export function createRunInputLifetime({
  session,
  connection,
}: Pick<GuiClient, 'session' | 'connection'>): RunInputLifetime {
  const capture = (): RunInputPin => {
    const target = session.currentTarget();
    const pin = {
      target: target && Object.freeze({ ...target }),
      ready: session.ready.get(),
    };
    Object.defineProperty(pin, originKey, {
      value: Object.freeze({
        point: pauseStopPointOf(session.session.get()),
        session,
        instance: session.currentInstance(),
        runSequence: session.runSwitchSeq(),
        connectionEpoch: connection.epoch.get(),
      }),
    });
    return Object.freeze(pin);
  };

  const isSameRun = (pin: RunInputPin | null): pin is RunInputPin => {
    if (!pin) return false;
    const origin = originOf(pin);
    return (
      !!origin &&
      origin.session === session &&
      origin.instance === session.currentInstance() &&
      origin.runSequence === session.runSwitchSeq() &&
      sameOptionalRunTarget(pin.target, session.currentTarget())
    );
  };

  return {
    capture,
    isSameRun,
    isCurrent: (pin, scope = 'run'): pin is RunInputPin =>
      isSameRun(pin) &&
      pin.ready === session.ready.get() &&
      originOf(pin)?.connectionEpoch === connection.epoch.get() &&
      (scope !== 'point' || sameInputPoint(pin)),
  };
}
