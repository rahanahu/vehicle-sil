// What the choosing parts of a page or `<vsil-session>` selected for the next run.
// Not in the client: a draft is not the truth, and each `<vsil-session>` (or tab) has its own isolated store.
import type { Front, Intent, SubscribeOptions } from '../index';

type Listener = (intent: Intent) => void;

/** Patch accepted by `IntentStore.update()`. */
export type IntentPatch = Intent | { readonly [K in keyof Intent]?: Intent[K] | '' | undefined };

/** Session-scoped draft `Intent` + selected `file` shared by `<vsil-*>` selection and run controls. */
export interface IntentStore {
  readonly get: () => Intent;
  readonly getFile: () => string | null;
  readonly setFile: (file: string | null) => void;
  readonly subscribe: (
    listener: (intent: Intent) => void,
    options?: SubscribeOptions,
  ) => () => void;
  update(patch: IntentPatch): void;
  reset(next?: Intent): void;
}

interface ListenerEntry {
  readonly fn: Listener;
  active: boolean;
}

function sanitize(raw: IntentPatch): Intent {
  const next: Record<string, unknown> = { ...raw };
  for (const key of Object.keys(next))
    if (next[key] === undefined || next[key] === '') delete next[key];
  return next as Intent;
}

function normalizeFile(raw: string | null | undefined): string | null {
  return raw === null || raw === undefined || raw === '' ? null : raw;
}

function createIntentStore(): IntentStore {
  let intent: Intent = {};
  let file: string | null = null;
  let version = 0;
  const entries = new Set<ListenerEntry>();

  const notify = (): void => {
    const currentVersion = ++version;
    const snapshot = intent;
    for (const entry of [...entries]) {
      if (version !== currentVersion) return;
      if (!entry.active) continue;
      entry.fn(snapshot);
    }
  };

  return {
    get: (): Intent => intent,
    getFile: (): string | null => file,
    setFile(nextFile: string | null): void {
      const normalized = normalizeFile(nextFile);
      if (normalized === file) return;
      file = normalized;
      notify();
    },
    subscribe(listener: Listener, options?: SubscribeOptions): () => void {
      const signal = options?.signal;
      if (signal?.aborted) return () => undefined;
      const entry: ListenerEntry = { fn: listener, active: true };
      const onAbort = () => unsub();
      const unsub = (): void => {
        if (!entry.active) return;
        entry.active = false;
        entries.delete(entry);
        if (signal) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
      };
      entries.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (options?.immediate) {
        try {
          if (entry.active) listener(intent);
        } catch (error) {
          unsub();
          throw error;
        }
      }
      return unsub;
    },
    update(patch: IntentPatch): void {
      intent = sanitize({ ...intent, ...patch });
      notify();
    },
    reset(next: Intent = {}): void {
      intent = sanitize(next);
      file = null;
      notify();
    },
  };
}

/** Default page-level `IntentStore` used by `<vsil-*>` elements outside any `<vsil-session>`. */
export const pageIntent: IntentStore = createIntentStore();

const storesByFront = new WeakMap<Front, IntentStore>();

/** Returns the isolated `IntentStore` scoped to `front` (`WeakMap<Front, IntentStore>`), or `pageIntent` when omitted. */
export function intentFor(front?: Front | null): IntentStore {
  if (!front) return pageIntent;
  let store = storesByFront.get(front);
  if (!store) {
    store = createIntentStore();
    storesByFront.set(front, store);
  }
  return store;
}
