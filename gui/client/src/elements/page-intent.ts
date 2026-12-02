// What the choosing parts of the page selected for the next run. The start button reads it. Not in the client: a
// draft is not the truth, and each tab may have its own.
import type { Intent } from '../index';

type Listener = (intent: Intent) => void;
type IntentPatch = Intent | { [K in keyof Intent]?: Intent[K] | '' };

let intent: Intent = {};
const listeners = new Set<Listener>();

function sanitize(raw: IntentPatch): Intent {
  const next: Record<string, unknown> = { ...raw };
  for (const key of Object.keys(next))
    if (next[key] === undefined || next[key] === '') delete next[key];
  return next as Intent;
}

/** The page's selection for the next run (`<vsil-scenario-select>`, `<vsil-variant-select>`, and `<vsil-case-select>` write it, `<vsil-run-controls>` starts with it). */
export const pageIntent = {
  get: (): Intent => intent,
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Merges `patch`; a field that is undefined or an empty string is removed. */
  update(patch: IntentPatch): void {
    intent = sanitize({ ...intent, ...patch });
    for (const listener of [...listeners]) listener(intent);
  },
  /** Replaces the entire page intent with `next` (default `{}`); undefined and empty-string fields are removed. */
  reset(next: Intent = {}): void {
    intent = sanitize(next);
    for (const listener of [...listeners]) listener(intent);
  },
};
