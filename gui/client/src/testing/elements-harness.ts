// Shared DOM test helpers for `elements/*.spec.ts` browser tests. Do not import from production code.

/**
 * Yields one browser macrotask tick without `setTimeout(0)`'s 4 ms HTML5 timer clamping.
 * Uses `MessageChannel` so queued microtasks, Promise continuations, and DOM callbacks settle immediately.
 */
export function settle(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(null);
  });
}

/** Creates a manually controlled Promise with exposed resolve/reject handles. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
