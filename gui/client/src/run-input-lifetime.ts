import type { GuiClient } from './client';
import { sameOptionalRunTarget, type ClientSession, type RunTarget } from './session';

/** Snapshot taken when a user begins an input. Keep it through confirmation or release. */
export interface RunInputPin {
  readonly target: Readonly<RunTarget> | null;
  readonly ready: boolean;
}

export interface RunInputLifetime {
  capture(): RunInputPin;
  /** Checks the original run or idle baseline and connection before committing. */
  isCurrent(pin: RunInputPin | null): pin is RunInputPin;
  /** Checks run identity across reconnects, for operations whose contract permits it. */
  isSameRun(pin: RunInputPin | null): pin is RunInputPin;
}

interface Origin {
  readonly session: ClientSession;
  readonly instance: string | null;
  readonly runSequence: number;
  readonly connectionEpoch: number;
}

const origins = new WeakMap<RunInputPin, Origin>();

/** Creates a DOM-independent input lifetime on the same client as the eventual operation. */
export function createRunInputLifetime({
  session,
  connection,
}: Pick<GuiClient, 'session' | 'connection'>): RunInputLifetime {
  const capture = (): RunInputPin => {
    const target = session.currentTarget();
    const pin = Object.freeze({
      target: target && Object.freeze({ ...target }),
      ready: session.ready.get(),
    });
    origins.set(pin, {
      session,
      instance: session.currentInstance(),
      runSequence: session.runSwitchSeq(),
      connectionEpoch: connection.epoch.get(),
    });
    return pin;
  };

  const isSameRun = (pin: RunInputPin | null): pin is RunInputPin => {
    if (!pin) return false;
    const origin = origins.get(pin);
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
    isCurrent: (pin): pin is RunInputPin =>
      isSameRun(pin) &&
      pin.ready === session.ready.get() &&
      origins.get(pin)?.connectionEpoch === connection.epoch.get(),
  };
}
