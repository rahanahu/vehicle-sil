// The one place that decides which sentence a part shows for a reason (a button that cannot be used, a problem, a
// variable that cannot be written).
import type { Reason } from '../index';

/** Returns the sentence to show for `reason`; null or undefined keeps the English sentence of the owner of the reason. */
export type ReasonText = (reason: Reason) => string | null | undefined;

let custom: ReasonText | null = null;
let reported = false;
const listeners = new Set<() => void>();

/** Internal subscription notified whenever `setReasonText` updates the active reason formatter. */
export function onReasonTextChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Replaces the sentences that the parts show for reasons (`controls.*.reason`, `caution`, `status.problem`, a
 * variable's `why`, `problem`, and `<vsil-value>` non-live notes), for example to translate them: `fn` gets the reason
 * (its `code` stays the same) and returns the sentence, or null/undefined to keep the English one. `null` removes it.
 * Mounted parts subscribe and re-render reactively when called, so this works regardless of ESM import order and
 * supports switching dictionaries dynamically at runtime.
 */
export function setReasonText(fn: ReasonText | null): void {
  custom = fn;
  reported = false;
  for (const listener of [...listeners]) listener();
}

/** The sentence for `reason`. */
export function reasonText(reason: Reason): string {
  if (!custom) return reason.message;
  try {
    return custom(reason) ?? reason.message;
  } catch (error) {
    if (!reported) {
      reported = true;
      console.error(
        'The function given to setReasonText threw, so the parts show the English sentences instead. Fix the function; this is said once.',
        error,
      );
    }
    return reason.message;
  }
}
