import type { GuiClient } from './client';
import { ActionError, type Front } from './front-types';

export { reconcileConnectChoice, selectConnectChoice, stepConnectLink } from './front-outside';
export { copyConnectMap, hasConnectTarget } from './protocol/connect';
export { readStartPaused } from './front-types';

interface FrontLowBinding {
  readonly low: GuiClient;
  readonly isClosed: () => boolean;
}

const frontLowBindings = new WeakMap<object, FrontLowBinding>();

/**
 * Internal registration associating a `Front` with its underlying `GuiClient` and close predicate
 * within the same module graph.
 */
export function registerFrontLow(
  front: Front,
  low: GuiClient,
  isClosed: () => boolean = () => false,
): void {
  frontLowBindings.set(front, { low, isClosed });
}

/** Internal lookup returning the underlying `GuiClient` if `value` is a same-graph `Front`. */
export function tryGetLowClient(value: unknown): GuiClient | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return frontLowBindings.get(value)?.low;
}

/** Internal check for whether a registered same-graph `Front` has already been closed. */
export function isFrontClosed(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return frontLowBindings.get(value)?.isClosed() ?? false;
}

/**
 * Synchronously returns the underlying `GuiClient` owned by `front` within the same module graph.
 * Rejects unrelated objects with `ActionError('invalid-argument', ..., 'refused')` and never
 * triggers a reconnect on a closed `Front`.
 */
export function getLowClient(front: Front): GuiClient {
  if (typeof front === 'object' && front !== null) {
    const binding = frontLowBindings.get(front);
    if (binding) return binding.low;
  }
  throw new ActionError(
    'invalid-argument',
    'getLowClient requires a Front returned by connect(), createFront(), or createFrontWithTransport()',
    'refused',
  );
}
