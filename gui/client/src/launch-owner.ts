import type { Front } from './front-types';

// Spread transports the binding across bundles. Capture the original immutable
// method table, so a mutable adapter can never retarget an existing binding.
export function bindLaunchOwner<T extends object>(handle: T, front: Front): T {
  Object.defineProperty(handle, Symbol.for('vehicle-sil.launch-owner'), {
    enumerable: true,
    value: () => ({ handle, front }),
  });
  return Object.freeze(handle);
}
