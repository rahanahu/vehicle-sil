import { Injectable, inject } from '@angular/core';
import type { RunTarget } from '@vehicle-sil/gui-client';
import { GUI_CLIENT, readableSignal } from './gui-client';

export interface RunInputPin {
  readonly target: RunTarget | null;
  readonly ready: boolean;
  readonly instance: string | null;
  readonly runSequence: number;
  readonly connectionEpoch: number;
}

/** Lifetime of the run or idle server observed at the start of a desktop input. */
@Injectable({ providedIn: 'root' })
export class RunInputLifetime {
  private readonly client = inject(GUI_CLIENT);
  private readonly session = readableSignal(this.client.session.session);
  private readonly ready = readableSignal(this.client.session.ready);
  private readonly epoch = readableSignal(this.client.connection.epoch);

  capture(): RunInputPin {
    // Track changes for UI effects, then read the committed client state even during notification.
    this.session();
    this.ready();
    this.epoch();
    const { session, connection } = this.client;
    return {
      ready: session.ready.get(),
      target: session.currentTarget(),
      instance: session.currentInstance(),
      runSequence: session.runSwitchSeq(),
      connectionEpoch: connection.epoch.get(),
    };
  }

  isCurrent(pin: RunInputPin | null): pin is RunInputPin {
    const current = this.capture();
    return (
      pin !== null &&
      pin.ready === current.ready &&
      pin.instance === current.instance &&
      pin.runSequence === current.runSequence &&
      pin.connectionEpoch === current.connectionEpoch
    );
  }
}
