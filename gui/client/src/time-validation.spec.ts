import {
  DEFAULT_RUN_UNTIL_MS_MAX,
  parseRunUntilMsText,
  validateRunUntilMs,
} from './time-validation';

describe('time-validation (U03)', () => {
  describe('validateRunUntilMs', () => {
    it('accepts 0, positive integers, and upper limit, and rejects negatives, decimals, non-finite, non-number, and above limit', () => {
      expect(validateRunUntilMs(0)).toEqual({ ok: true, value: 0 });
      expect(validateRunUntilMs(10)).toEqual({ ok: true, value: 10 });
      expect(validateRunUntilMs(DEFAULT_RUN_UNTIL_MS_MAX)).toEqual({
        ok: true,
        value: DEFAULT_RUN_UNTIL_MS_MAX,
      });

      for (const bad of [
        -1,
        -0.5,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        DEFAULT_RUN_UNTIL_MS_MAX + 1,
        Number.MAX_SAFE_INTEGER,
        '',
        '0',
        null,
        undefined,
        true,
      ]) {
        expect(validateRunUntilMs(bad).ok).toBe(false);
      }

      // Normalizes -0 to +0
      const negZero = validateRunUntilMs(-0);
      expect(negZero.ok).toBe(true);
      if (negZero.ok) expect(Object.is(negZero.value, 0)).toBe(true);

      // Respects custom server step_ms_max
      expect(validateRunUntilMs(500, 500)).toEqual({ ok: true, value: 500 });
      expect(validateRunUntilMs(501, 500).ok).toBe(false);
    });
  });

  describe('parseRunUntilMsText', () => {
    it('validates raw text before Number() conversion and rejects empty, whitespace, badInput, negative, fractional, and out-of-range', () => {
      expect(parseRunUntilMsText('0')).toEqual({ ok: true, value: 0 });
      expect(parseRunUntilMsText(' 0 ')).toEqual({ ok: true, value: 0 });
      expect(parseRunUntilMsText('10')).toEqual({ ok: true, value: 10 });
      expect(parseRunUntilMsText('1000000000000')).toEqual({
        ok: true,
        value: 1_000_000_000_000,
      });

      for (const bad of [
        '',
        '   ',
        '-1',
        '-0',
        '+10',
        '1.5',
        '1.0',
        '1e3',
        '0x10',
        'abc',
        '1000000000001',
        '9007199254740993',
        '99999999999999999999',
      ]) {
        expect(parseRunUntilMsText(bad).ok).toBe(false);
      }

      // Browser <input type="number"> badInput rejects even if raw string is empty or partial
      expect(parseRunUntilMsText('', DEFAULT_RUN_UNTIL_MS_MAX, true).ok).toBe(false);
      expect(parseRunUntilMsText('10', DEFAULT_RUN_UNTIL_MS_MAX, true).ok).toBe(false);
    });
  });
});
