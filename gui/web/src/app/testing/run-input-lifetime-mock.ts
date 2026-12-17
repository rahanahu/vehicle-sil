import type { Provider } from '@angular/core';
import type { RunTarget } from '@vehicle-sil/gui-client';
import { RunInputLifetime, RunInputPin } from '../core/session/run-input-lifetime';

export function fakeRunInputLifetime(
  target: () => RunTarget | null,
  ready: () => boolean = () => true,
): Pick<RunInputLifetime, 'capture' | 'isCurrent' | 'isSameRun'> {
  const isSameRun = (pin: RunInputPin | null): pin is RunInputPin => {
    const current = target();
    return (
      pin !== null &&
      pin.target?.instance === current?.instance &&
      pin.target?.run_id === current?.run_id
    );
  };
  return {
    capture: () => ({ target: target(), ready: ready() }),
    isSameRun,
    isCurrent: (pin): pin is RunInputPin => isSameRun(pin) && pin.ready === ready(),
  };
}

export function mockRunInputLifetime(target: () => RunTarget | null = () => null): Provider {
  return { provide: RunInputLifetime, useValue: fakeRunInputLifetime(target) };
}
