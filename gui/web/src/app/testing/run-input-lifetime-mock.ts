import type { Provider } from '@angular/core';
import type { RunTarget } from '@vehicle-sil/gui-client';
import { RunInputLifetime, RunInputPin } from '../core/session/run-input-lifetime';

export function fakeRunInputLifetime(
  target: () => RunTarget | null,
  ready: () => boolean = () => true,
): Pick<RunInputLifetime, 'capture' | 'isCurrent'> {
  return {
    capture: (): RunInputPin => {
      const current = target();
      return {
        target: current,
        ready: ready(),
        instance: current?.instance ?? null,
        runSequence: 0,
        connectionEpoch: 0,
      };
    },
    isCurrent: (pin: RunInputPin | null): pin is RunInputPin => {
      const current = target();
      return (
        pin !== null &&
        pin.ready === ready() &&
        pin.target?.instance === current?.instance &&
        pin.target?.run_id === current?.run_id
      );
    },
  };
}

export function mockRunInputLifetime(target: () => RunTarget | null = () => null): Provider {
  return { provide: RunInputLifetime, useValue: fakeRunInputLifetime(target) };
}
