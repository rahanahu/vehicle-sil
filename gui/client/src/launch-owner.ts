import type { Front } from './front-types';

// The elements and the client ship as separate bundles. Keep the check on the
// handle itself so object spread preserves it without publishing a Front field.
const owner = Symbol.for('vehicle-sil.launch-owner');

export function bindLaunchOwner(handle: object, front: Front): void {
  Object.defineProperty(handle, owner, {
    enumerable: true,
    value: (candidate: object) =>
      candidate === handle ||
      Object.keys(handle).every((key) => Reflect.get(candidate, key) === Reflect.get(handle, key))
        ? front
        : null,
  });
}
