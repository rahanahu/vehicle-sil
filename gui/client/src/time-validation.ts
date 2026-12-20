/**
 * Shared validation for `run_until` / `at_ms` virtual-time targets (`0..limits.step_ms_max`,
 * matching server `AtMs` contract in `gui/server/src/vehicle_sil_gui/contracts/base.py`).
 */

/** Default maximum virtual time (ms) when server limits have not yet arrived (`10^12 ms`). */
export const DEFAULT_RUN_UNTIL_MS_MAX = 1_000_000_000_000;

const UNSIGNED_DEC_INT = /^\d+$/;
const MAX_SAFE_DEC_DIGITS = '9007199254740991';

function isSafeUnsignedDecDigits(digits: string): boolean {
  const stripped = digits.replace(/^0+/, '');
  if (stripped.length === 0) return true;
  if (stripped.length !== MAX_SAFE_DEC_DIGITS.length) {
    return stripped.length < MAX_SAFE_DEC_DIGITS.length;
  }
  return stripped <= MAX_SAFE_DEC_DIGITS;
}

export type RunUntilValidationResult =
  { readonly ok: true; readonly value: number } | { readonly ok: false; readonly message: string };

/**
 * Validates a numeric `atMs` argument for `runUntil()` / `stepAndRead({ runUntilMs })` / `sweep({ runUntilMs })`
 * against the server `AtMs` contract: a safe integer in `[0, maxMs]`.
 */
export function validateRunUntilMs(
  atMs: unknown,
  maxMs: number = DEFAULT_RUN_UNTIL_MS_MAX,
  label = 'run_until',
): RunUntilValidationResult {
  const effectiveMax = Number.isSafeInteger(maxMs) && maxMs >= 0 ? maxMs : DEFAULT_RUN_UNTIL_MS_MAX;
  if (typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0 || atMs > effectiveMax) {
    return {
      ok: false,
      message: `${label} needs an integer time in milliseconds from 0 to ${effectiveMax}`,
    };
  }
  return { ok: true, value: atMs === 0 ? 0 : atMs };
}

/**
 * Parses and validates raw text from a Run until input BEFORE calling `Number(...)`.
 * Rejects empty/whitespace strings, browser `validity.badInput` in-progress edits, negatives,
 * decimals/scientific notation, and integers outside `[0, maxMs]`. Allows explicit `"0"`.
 */
export function parseRunUntilMsText(
  raw: string,
  maxMs: number = DEFAULT_RUN_UNTIL_MS_MAX,
  badInput = false,
): RunUntilValidationResult {
  const effectiveMax = Number.isSafeInteger(maxMs) && maxMs >= 0 ? maxMs : DEFAULT_RUN_UNTIL_MS_MAX;
  const invalidMessage = `Enter an integer from 0 to ${effectiveMax} ms.`;
  if (badInput) {
    return { ok: false, message: invalidMessage };
  }
  const trimmed = raw.trim();
  if (trimmed === '' || !UNSIGNED_DEC_INT.test(trimmed) || !isSafeUnsignedDecDigits(trimmed)) {
    return { ok: false, message: invalidMessage };
  }
  const parsed = validateRunUntilMs(Number(trimmed), effectiveMax);
  if (!parsed.ok) {
    return { ok: false, message: invalidMessage };
  }
  return parsed;
}
