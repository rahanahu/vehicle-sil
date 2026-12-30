import { Injectable, inject } from '@angular/core';
import type { RunInputPin } from '@vehicle-sil/gui-client';
import { GUI_CLIENT, GUI_FRONT, readableSignal } from './gui-client';

export type { RunInputPin } from '@vehicle-sil/gui-client';

/** Lifetime of the run or idle server observed at the start of a desktop input. */
@Injectable({ providedIn: 'root' })
export class RunInputLifetime {
  private readonly front = inject(GUI_FRONT);
  private readonly client = inject(GUI_CLIENT);
  private readonly lifetime = this.front.createRunInputLifetime();
  private readonly session = readableSignal(this.client.session.session);
  private readonly ready = readableSignal(this.client.session.ready);
  private readonly epoch = readableSignal(this.client.connection.epoch);

  capture(): RunInputPin {
    this.trackInputs();
    return this.lifetime.capture();
  }

  isCurrent(pin: RunInputPin | null, scope: 'run' | 'point' = 'run'): pin is RunInputPin {
    this.trackInputs();
    return this.lifetime.isCurrent(pin, scope);
  }

  isSameRun(pin: RunInputPin | null): pin is RunInputPin {
    this.trackInputs();
    return this.lifetime.isSameRun(pin);
  }

  private trackInputs(): void {
    // Track Angular dependencies. Validation uses the committed client state.
    this.session();
    this.ready();
    this.epoch();
  }
}
