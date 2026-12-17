import type { ActionError, Front, RunStartOptions } from './front-types';
import type { AppInfo } from './protocol';

// Draft and Front can come from separate bundles. Symbols also leave the public
// option names and their validation unchanged.
export const launchStartGuard = Symbol.for('vehicle-sil.launch-start-guard');

export type LaunchStartGuard = (limits: AppInfo['limits']) => ActionError | null;

export type GuardedLaunchStartOptions = RunStartOptions & {
  readonly [launchStartGuard]?: LaunchStartGuard;
};

// Spread transports the binding across bundles. Capture the original immutable
// method table, so a mutable adapter can never retarget an existing binding.
export function bindLaunchOwner<T extends object>(handle: T, front: Front): T {
  Object.defineProperty(handle, Symbol.for('vehicle-sil.launch-owner'), {
    enumerable: true,
    value: () => ({ handle, front }),
  });
  return Object.freeze(handle);
}
