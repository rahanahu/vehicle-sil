/**
 * Internal value helpers for `CanPage` async request cancellation and throttled live refresh loops.
 *
 * Strictly scoped to `app/can/` — owns no application or session state.
 */

/** Per-attempt cancellation handle issued by {@link CancellableSlot.begin}. */
export interface CancellableToken {
  readonly signal: AbortSignal;
  /** True only while this attempt is still the latest active one and has not been aborted. */
  isCurrent(): boolean;
  /** Releases the slot's reference to this attempt's `AbortController` once settled. */
  release(): void;
}

/**
 * Tracks a single latest-wins cancellable async operation via `(AbortController, generation)`.
 * Calling `begin()` or `abort()` invalidates every previously issued token.
 */
export class CancellableSlot {
  private controller: AbortController | null = null;
  private gen = 0;

  begin(): CancellableToken {
    this.abort();
    const gen = this.gen;
    const controller = new AbortController();
    this.controller = controller;
    return {
      signal: controller.signal,
      isCurrent: () => this.gen === gen && !controller.signal.aborted,
      release: () => {
        if (this.controller === controller) {
          this.controller = null;
        }
      },
    };
  }

  abort(): void {
    this.gen += 1;
    if (this.controller !== null) {
      this.controller.abort();
      this.controller = null;
    }
  }
}

/**
 * Coalesces repeated live-refresh triggers to at most once per `intervalMs`, tracking the last
 * executed/attempted keys and a single pending timer.
 */
export class ThrottledRefreshSlot {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = Number.NEGATIVE_INFINITY;
  lastKey: string | null = null;
  lastAttemptKey: string | null = null;

  constructor(private readonly intervalMs: number) {}

  /** Records an immediate execution (or initial query) so subsequent triggers respect the cooldown. */
  markExecuted(key: string | null): void {
    this.clearTimer();
    this.lastFlushAt = Date.now();
    if (key !== null) {
      this.lastKey = key;
      this.lastAttemptKey = key;
    }
  }

  /**
   * Executes `runImmediate` now when `immediate` is true or at least `intervalMs` have elapsed
   * since the last execution; otherwise schedules `runDeferred` once for the remaining cooldown.
   */
  schedule(immediate: boolean, runImmediate: () => void, runDeferred: () => void): void {
    if (immediate) {
      this.clearTimer();
      runImmediate();
      return;
    }
    const elapsed = Date.now() - this.lastFlushAt;
    if (elapsed >= this.intervalMs) {
      this.clearTimer();
      runImmediate();
      return;
    }
    if (this.timer === null) {
      const delay = Math.max(1, this.intervalMs - elapsed);
      this.timer = setTimeout(() => {
        this.timer = null;
        runDeferred();
      }, delay);
    }
  }

  clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Clears any pending timer and tracked keys (used on run/source transitions). */
  reset(): void {
    this.clearTimer();
    this.lastFlushAt = Number.NEGATIVE_INFINITY;
    this.lastKey = null;
    this.lastAttemptKey = null;
  }
}
