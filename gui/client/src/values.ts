/**
 * Readable value: the current value (get) and change notifications (subscribe). All of the library's state comes in
 * this form.
 *
 * - Plain JavaScript can use it directly (no framework needed). A framework wrapper (an Angular signal and so on) takes
 *   the first value with get() and mirrors later values received through subscribe().
 * - subscribe(listener, options?) calls listener whenever the value changes (or immediately when `options.immediate` is
 *   `true`). Calling the returned function unsubscribes, and aborting `options.signal` unsubscribes automatically.
 * - Subscribing the same function reference twice creates two independent subscriptions; unsubscribing one leaves the
 *   other active.
 * - Notifications are synchronous: they arrive inside the code that changed the value. A listener unsubscribed during
 *   a round of notifications is skipped in that round.
 * - If a listener changes the same value, the new value reaches every listener and the rest of the notifications for
 *   the old value are dropped (an old value never arrives later).
 * - A listener that throws stops neither the notification of the other listeners nor the library's state updates.
 *   What it threw goes to the client's `onError` (an option of createClient).
 */
import { ActionError, type AbortSignalLike } from './front-types';

const SUBSCRIBE_OPTION_FIELDS = new Set(['signal', 'immediate']);

/** Options accepted by `Readable.subscribe()`. */
export interface SubscribeOptions {
  /** Automatically unsubscribes when aborted (if already aborted, listener is not registered). */
  readonly signal?: AbortSignalLike | undefined;
  /** When `true`, invokes `listener(get())` synchronously upon subscription (default: `false`). */
  readonly immediate?: boolean | undefined;
}

/**
 * Framework-agnostic reactive value with bound `get` and `subscribe` methods.
 * Directly compatible with React `useSyncExternalStore(r.subscribe, r.get)`,
 * Angular signals, Vue composables, Svelte 5 `$effect`, and Vanilla TypeScript.
 */
export interface Readable<T> {
  readonly get: () => T;
  readonly subscribe: (listener: (value: T) => void, options?: SubscribeOptions) => () => void;
}

/** Receives what a subscriber threw. */
export type ErrorSink = (error: unknown) => void;

/** Default ErrorSink: rethrows later (never in the middle of notifying). */
export const rethrowLater: ErrorSink = (error) =>
  queueMicrotask(() => {
    throw error;
  });

function isAbortSignalLikeValue(value: unknown): value is AbortSignalLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignalLike).aborted === 'boolean' &&
    typeof (value as AbortSignalLike).addEventListener === 'function' &&
    typeof (value as AbortSignalLike).removeEventListener === 'function'
  );
}

/** Validates `SubscribeOptions` (`signal`, `immediate` only), throwing `ActionError` on invalid input. */
export function validateSubscribeOptions(
  options: unknown,
  label = 'subscribe',
): { readonly signal?: AbortSignalLike; readonly immediate: boolean } {
  if (options === undefined) return { immediate: false };
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      `the options of ${label} must be an object`,
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !SUBSCRIBE_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of ${label} have ${unknown.join(', ')}, which ${label} does not know: the fields are ${[...SUBSCRIBE_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLikeValue(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const immediate = candidate['immediate'];
  if (immediate !== undefined && typeof immediate !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.immediate must be a boolean', 'refused');
  }
  return {
    ...(signal !== undefined ? { signal } : {}),
    immediate: immediate ?? false,
  };
}

/**
 * Shared `SubscribeOptions` wrapper for `Writable` and manual `Readable` implementations:
 * validates options, honors pre-aborted signals without registering or notifying, attaches abort
 * cleanup, registers before `immediate: true` delivery, and cleans up if an `immediate` listener throws.
 */
export function subscribeReadable<T>(
  source: {
    get(): T;
    subscribeRaw(fn: (value: T) => void): () => void;
  },
  listener: (value: T) => void,
  options?: SubscribeOptions,
  label = 'subscribe',
): () => void {
  const { signal, immediate } = validateSubscribeOptions(options, label);
  if (signal?.aborted) {
    return () => undefined;
  }
  let active = true;
  let rawUnsub: (() => void) | undefined;
  const onAbort = () => unsub();
  const unsub = (): void => {
    if (!active) return;
    active = false;
    if (signal) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
    }
    const stop = rawUnsub;
    rawUnsub = undefined;
    stop?.();
  };
  rawUnsub = source.subscribeRaw((value) => {
    if (!active) return;
    listener(value);
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  if (immediate) {
    try {
      if (active) listener(source.get());
    } catch (error) {
      unsub();
      throw error;
    }
  }
  return unsub;
}

/** Calls each listener. If one throws, passes it to onError and moves on. */
export function callEach<A extends unknown[]>(
  listeners: Iterable<(...args: A) => void>,
  args: A,
  onError: ErrorSink,
  stillCurrent: () => boolean = () => true,
): void {
  const set = listeners instanceof Set ? listeners : null;
  for (const listener of [...listeners]) {
    if (!stillCurrent()) return;
    if (set && !set.has(listener)) continue;
    try {
      listener(...args);
    } catch (error) {
      try {
        onError(error);
      } catch (sinkError) {
        // Even if onError itself throws, the remaining listeners still get notified
        rethrowLater(sinkError);
      }
    }
  }
}

interface ListenerEntry<T> {
  readonly fn: (value: T) => void;
  active: boolean;
}

/** Writable value. The library keeps its state in these and exposes them read-only through readonly(). */
export class Writable<T> implements Readable<T> {
  private value: T;
  private version = 0;
  private readonly listeners = new Set<ListenerEntry<T>>();

  constructor(
    initial: T,
    /** Equality test. Equal values are not notified. */
    private readonly equal: (a: T, b: T) => boolean = Object.is,
    /** Receives what a subscriber threw. */
    private readonly onError: ErrorSink = rethrowLater,
  ) {
    this.value = initial;
  }

  get(): T {
    return this.value;
  }

  set(value: T): void {
    this.setDeferred(value)();
  }

  /** Changes the value immediately and returns its notification, for an atomic multi-value update. */
  setDeferred(value: T): () => void {
    if (this.equal(this.value, value)) return () => undefined;
    this.value = value;
    const version = ++this.version;
    return () => {
      for (const entry of [...this.listeners]) {
        if (this.version !== version) return;
        if (!entry.active) continue;
        try {
          entry.fn(value);
        } catch (error) {
          try {
            this.onError(error);
          } catch (sinkError) {
            // Even if onError itself throws, the remaining listeners still get notified
            rethrowLater(sinkError);
          }
        }
      }
    };
  }

  update(change: (value: T) => T): void {
    this.set(change(this.value));
  }

  subscribe(listener: (value: T) => void, options?: SubscribeOptions): () => void {
    return subscribeReadable(
      {
        get: () => this.value,
        subscribeRaw: (fn) => {
          const entry: ListenerEntry<T> = { fn, active: true };
          this.listeners.add(entry);
          return () => {
            if (!entry.active) return;
            entry.active = false;
            this.listeners.delete(entry);
          };
        },
      },
      listener,
      options,
    );
  }

  /** Read-only view (get and subscribe only). */
  readonly(): Readable<T> {
    return {
      get: () => this.get(),
      subscribe: (listener, options) => this.subscribe(listener, options),
    };
  }
}

/**
 * Value derived from other readable values. Recomputed with compute whenever a source changes, and notified only when
 * equal says it differs. Stays subscribed to the sources for good (use it for values that live as long as the
 * derived value, for example inside the client).
 */
export function derived<T>(
  sources: readonly Readable<unknown>[],
  compute: () => T,
  equal: (a: T, b: T) => boolean = Object.is,
  onError: ErrorSink = rethrowLater,
): Readable<T> {
  const value = new Writable(compute(), equal, onError);
  for (const source of sources) source.subscribe(() => value.set(compute()));
  return value.readonly();
}

/** Shallow equality (every field of the objects is the same by Object.is). Used for state snapshots. */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}
