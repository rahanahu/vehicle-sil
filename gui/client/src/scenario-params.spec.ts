import {
  buildScenarioParamRows,
  caseOptionsFor,
  checkSelectionGuidance,
  coerceSelectParamValue,
  controlKindFor,
  formatParamValue,
  isParamRecord,
  normalizeProvenance,
  parseScenarioParamText,
} from './ui';
import type { CheckResult, CheckScenario } from './index';

function checkResult(overrides: Partial<CheckResult> = {}): CheckResult {
  return {
    file: 'simulation.yaml',
    result: 'passed',
    errors: 0,
    warnings: 0,
    notes: 0,
    stop_at_ms: null,
    participants: [],
    networks: [],
    findings: [],
    scenario: null,
    ...overrides,
  };
}

describe('scenario-params', () => {
  describe('checkSelectionGuidance', () => {
    it('identifies missing variant and missing case usage checks', () => {
      expect(checkSelectionGuidance(null)).toBeNull();
      expect(checkSelectionGuidance(undefined)).toBeNull();
      expect(
        checkSelectionGuidance(
          checkResult({ result: 'usage', variant: null, variants: ['small', 'big'] }),
        ),
      ).toBe('variant');
      expect(
        checkSelectionGuidance(
          checkResult({
            result: 'usage',
            variant: 'small',
            variants: ['small', 'big'],
            scenario: {
              file: 'scenarios/a.yaml',
              name: null,
              case: null,
              cases: [{ name: 'c1', only: null }],
              steps: 0,
            },
          }),
        ),
      ).toBe('case');
      expect(
        checkSelectionGuidance(
          checkResult({ result: 'failed', variant: null, variants: ['small', 'big'] }),
        ),
      ).toBeNull();
      expect(checkSelectionGuidance(checkResult({ result: 'usage' }))).toBeNull();
    });
  });

  describe('caseOptionsFor', () => {
    it('disables cases whose only restriction excludes the selected variant', () => {
      expect(caseOptionsFor(null, 'small')).toEqual([]);
      const scenario: CheckScenario = {
        file: 'scenarios/cases.yaml',
        name: null,
        steps: 0,
        cases: [
          { name: 'all', only: null },
          { name: 'big_only', only: ['big'] },
          { name: 'small_or_quiet', only: ['small', 'quiet'] },
        ],
      };
      expect(caseOptionsFor(scenario, 'small')).toEqual([
        { name: 'all', only: null, disabled: false },
        { name: 'big_only', only: ['big'], disabled: true },
        { name: 'small_or_quiet', only: ['small', 'quiet'], disabled: false },
      ]);
      expect(caseOptionsFor(scenario, 'big')[1]?.disabled).toBe(false);
      expect(caseOptionsFor(scenario, 'big')[2]?.disabled).toBe(true);
    });
  });

  describe('parseScenarioParamText & coerceSelectParamValue', () => {
    it('keeps string-typed inputs as strings without numeric or boolean coercion', () => {
      expect(parseScenarioParamText('0123', 'string', 'string', '0000')).toEqual({
        ok: true,
        value: '0123',
      });
      expect(parseScenarioParamText('50', 'string', 'string', '10')).toEqual({
        ok: true,
        value: '50',
      });
      expect(parseScenarioParamText('true', 'string', 'string', 'false')).toEqual({
        ok: true,
        value: 'true',
      });
      expect(coerceSelectParamValue('50', 'string', '50')).toBe('50');
    });

    it('validates integer, number, and boolean inputs strictly', () => {
      expect(parseScenarioParamText('42', 'integer', 'integer', 10)).toEqual({
        ok: true,
        value: 42,
      });
      expect(parseScenarioParamText('0x1F', 'integer', 'integer', 10)).toEqual({
        ok: true,
        value: 31,
      });
      expect(parseScenarioParamText('3.5', 'integer', 'integer', 10)).toEqual({
        ok: false,
        reason: 'integer',
      });
      expect(parseScenarioParamText('', 'integer', 'integer', 10)).toEqual({
        ok: false,
        reason: 'integer',
      });

      expect(parseScenarioParamText('3.5', 'number', 'number', 1)).toEqual({
        ok: true,
        value: 3.5,
      });
      expect(parseScenarioParamText('abc', 'number', 'number', 1)).toEqual({
        ok: false,
        reason: 'number',
      });

      expect(parseScenarioParamText('true', 'boolean', 'boolean', false)).toEqual({
        ok: true,
        value: true,
      });
      expect(parseScenarioParamText('false', 'boolean', 'boolean', true)).toEqual({
        ok: true,
        value: false,
      });
      expect(parseScenarioParamText('yes', 'boolean', 'boolean', true)).toEqual({
        ok: false,
        reason: 'boolean',
      });

      expect(coerceSelectParamValue('100', 'integer', 50)).toBe(100);
      expect(coerceSelectParamValue('true', 'boolean', false)).toBe(true);
    });

    it('rejects unsafe integers across integer, number, untyped, and select paths without silent rounding or string fallback (U07)', () => {
      const safeBounds: readonly [string, number][] = [
        ['-9007199254740991', -9007199254740991],
        ['-9007199254740990', -9007199254740990],
        ['-2147483648', -2147483648],
        ['0', 0],
        ['2147483647', 2147483647],
        ['9007199254740990', 9007199254740990],
        ['9007199254740991', 9007199254740991],
      ];
      const unsafeInts = [
        '-9007199254740993',
        '-9007199254740992',
        '9007199254740992',
        '9007199254740993',
        '99999999999999999999',
      ];

      // 1. Explicit integer, explicit number, untyped with numeric default, and untyped with NO default
      for (const [text, expected] of safeBounds) {
        expect(parseScenarioParamText(text, 'integer', 'integer', 1)).toEqual({
          ok: true,
          value: expected,
        });
        expect(parseScenarioParamText(text, 'number', 'number', 1)).toEqual({
          ok: true,
          value: expected,
        });
        expect(parseScenarioParamText(text, 'number', null, 1)).toEqual({
          ok: true,
          value: expected,
        });
        expect(parseScenarioParamText(text, 'string', null, undefined)).toEqual({
          ok: true,
          value: expected,
        });
      }
      for (const raw of unsafeInts) {
        expect(parseScenarioParamText(raw, 'integer', 'integer', 1)).toEqual({
          ok: false,
          reason: 'unsafe-integer',
        });
        expect(parseScenarioParamText(raw, 'number', 'number', 1)).toEqual({
          ok: false,
          reason: 'unsafe-integer',
        });
        expect(parseScenarioParamText(raw, 'number', null, 1)).toEqual({
          ok: false,
          reason: 'unsafe-integer',
        });
        // Untyped with NO default must reject as invalid, NEVER fall back to string
        expect(parseScenarioParamText(raw, 'string', null, undefined)).toEqual({
          ok: false,
          reason: 'unsafe-integer',
        });
      }

      // Hex/octal/binary safe vs unsafe integer literals
      expect(parseScenarioParamText('0x1fffffffffffff', 'integer', 'integer', 1)).toEqual({
        ok: true,
        value: 9007199254740991,
      });
      expect(parseScenarioParamText('0x20000000000000', 'integer', 'integer', 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('0x20000000000001', 'number', 'number', 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('0o400000000000000000', 'number', 'number', 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText(`0b1${'0'.repeat(53)}`, 'number', 'number', 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('+9007199254740993', 'number', null, 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });

      // 2. Valid decimals and floating-point scientific notation remain accepted on number controls
      for (const [text, expected] of [
        ['1.5', 1.5],
        ['-0.001', -0.001],
        ['1e10', 1e10],
        ['1.5e-5', 1.5e-5],
      ] as const) {
        expect(parseScenarioParamText(text, 'number', 'number', 1)).toEqual({
          ok: true,
          value: expected,
        });
        expect(parseScenarioParamText(text, 'number', null, 1)).toEqual({
          ok: true,
          value: expected,
        });
      }
      expect(parseScenarioParamText('1.5', 'string', null, undefined)).toEqual({
        ok: true,
        value: 1.5,
      });
      expect(parseScenarioParamText('-0.001', 'string', null, undefined)).toEqual({
        ok: true,
        value: -0.001,
      });

      // 3. Explicit string preserves large numeric strings and leading zeros; untyped preserves leading zeros
      expect(parseScenarioParamText('9007199254740993', 'string', 'string', '0')).toEqual({
        ok: true,
        value: '9007199254740993',
      });
      expect(parseScenarioParamText('0123', 'string', 'string', '0')).toEqual({
        ok: true,
        value: '0123',
      });
      expect(parseScenarioParamText('0123', 'string', null, undefined)).toEqual({
        ok: true,
        value: '0123',
      });
      expect(parseScenarioParamText('9007199254740993', 'select', 'string', '0')).toEqual({
        ok: true,
        value: '9007199254740993',
      });

      // 4. Select path: rejects unsafe integers / invalid representations (never rounds or falls back to string)
      expect(parseScenarioParamText('9007199254740993', 'select', 'integer', 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('9007199254740993', 'select', 'number', 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('9007199254740993', 'select', null, 1)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('9007199254740993', 'select', null, undefined)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('not_a_num', 'select', 'number', 1)).toEqual({
        ok: false,
        reason: 'number',
      });
      expect(parseScenarioParamText('yes', 'select', 'boolean', true)).toEqual({
        ok: false,
        reason: 'boolean',
      });
      expect(coerceSelectParamValue('9007199254740993', 'integer', 1)).toBeUndefined();
      expect(coerceSelectParamValue('9007199254740993', 'number', 1)).toBeUndefined();
      expect(coerceSelectParamValue('9007199254740993', null, 1)).toBeUndefined();
      expect(coerceSelectParamValue('9007199254740993', null, undefined)).toBeUndefined();
      expect(coerceSelectParamValue('9007199254740991', 'integer', 1)).toBe(9007199254740991);
      expect(coerceSelectParamValue('1.5', 'number', 1)).toBe(1.5);

      // 5. Explicit declared type on select takes precedence over mismatched resolvedValue
      expect(parseScenarioParamText('9007199254740993', 'select', 'integer', 'oops')).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('10', 'select', 'integer', 'oops')).toEqual({
        ok: true,
        value: 10,
      });
      expect(parseScenarioParamText('9007199254740993', 'select', 'number', 'oops')).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('1.5', 'select', 'number', 'oops')).toEqual({
        ok: true,
        value: 1.5,
      });
      expect(parseScenarioParamText('9007199254740993', 'select', 'integer', true)).toEqual({
        ok: false,
        reason: 'unsafe-integer',
      });
      expect(parseScenarioParamText('true', 'select', 'boolean', 'oops')).toEqual({
        ok: true,
        value: true,
      });
      expect(parseScenarioParamText('9007199254740993', 'select', 'string', 1)).toEqual({
        ok: true,
        value: '9007199254740993',
      });
      expect(coerceSelectParamValue('9007199254740993', 'integer', 'oops')).toBeUndefined();
      expect(coerceSelectParamValue('10', 'integer', 'oops')).toBe(10);
    });

    it('handles untyped missing parameters without corrupting leading-zero codes', () => {
      expect(parseScenarioParamText('50', 'string', null, undefined)).toEqual({
        ok: true,
        value: 50,
      });
      expect(parseScenarioParamText('0123', 'string', null, undefined)).toEqual({
        ok: true,
        value: '0123',
      });
      expect(parseScenarioParamText('true', 'string', null, undefined)).toEqual({
        ok: true,
        value: true,
      });
    });
  });

  describe('buildScenarioParamRows', () => {
    it('returns an empty list when scenario is null or undefined', () => {
      expect(buildScenarioParamRows(null, {}, {})).toEqual([]);
      expect(buildScenarioParamRows(undefined, {}, {})).toEqual([]);
    });

    it('merges params, param_meta, missing_params, overrides, and drafts with missing first', () => {
      const scenario: CheckScenario = {
        file: 'scenarios/t.yaml',
        name: null,
        steps: 2,
        params: [
          { name: 'throttle', value: 50, from: 'case' },
          { name: 'mode', value: 'eco', from: 'scenario' },
          { name: 'flag', value: true, from: 'variant' },
        ],
        param_meta: [
          { name: 'req_code', type: 'string', description: 'required tag' },
          { name: 'throttle', type: 'integer' },
          { name: 'mode', type: 'string', values: ['eco', 'sport'] },
          { name: 'flag', type: 'boolean' },
        ],
        missing_params: ['req_code'],
      };
      const rows = buildScenarioParamRows(scenario, { throttle: 80 }, { throttle: 'bad' });
      expect(rows.map((r) => r.name)).toEqual(['req_code', 'throttle', 'mode', 'flag']);
      expect(rows[0]).toMatchObject({
        missing: true,
        provenance: 'missing',
        control: 'string',
        description: 'required tag',
      });
      expect(rows[1]).toMatchObject({
        overridden: true,
        provenance: 'override',
        control: 'integer',
        displayText: 'bad',
        invalid: true,
        invalidReason: 'integer',
      });
      expect(rows[2]).toMatchObject({
        provenance: 'scenario',
        control: 'select',
        values: ['eco', 'sport'],
      });
      expect(rows[3]).toMatchObject({ provenance: 'variant', control: 'boolean' });
    });

    it('matches numeric effective values to formatted float select options and preserves empty string options', () => {
      const scenario: CheckScenario = {
        file: 'scenarios/floats.yaml',
        name: null,
        steps: 1,
        params: [
          { name: 'gain', value: 1, from: 'default' },
          { name: 'tag', value: '', from: 'default' },
        ],
        param_meta: [
          { name: 'gain', type: 'number', values: ['0.0', '1.0', '2.5'] },
          { name: 'tag', type: 'string', values: ['', '0123', '50'] },
        ],
      };
      const initial = buildScenarioParamRows(scenario, {}, {});
      expect(initial[0]).toMatchObject({
        control: 'select',
        effectiveValue: 1,
        displayText: '1.0',
      });
      expect(initial[1]).toMatchObject({
        control: 'select',
        effectiveValue: '',
        displayText: '',
      });

      const overridden = buildScenarioParamRows(scenario, { gain: 0 }, {});
      expect(overridden[0]).toMatchObject({
        overridden: true,
        effectiveValue: 0,
        displayText: '0.0',
        invalid: false,
        invalidReason: null,
      });

      // Untyped param with numeric default + unsafe integer draft marks row invalid with 'unsafe-integer'
      const untypedScenario: CheckScenario = {
        file: 'scenarios/untyped.yaml',
        name: null,
        steps: 1,
        params: [{ name: 'count', value: 1, from: 'default' }],
        missing_params: ['raw_id'],
      };
      const invalidRows = buildScenarioParamRows(
        untypedScenario,
        {},
        { count: '9007199254740993', raw_id: '-9007199254740992' },
      );
      expect(invalidRows[0]).toMatchObject({
        name: 'raw_id',
        control: 'string',
        displayText: '-9007199254740992',
        invalid: true,
        invalidReason: 'unsafe-integer',
      });
      expect(invalidRows[1]).toMatchObject({
        name: 'count',
        control: 'number',
        displayText: '9007199254740993',
        invalid: true,
        invalidReason: 'unsafe-integer',
      });
    });
  });

  describe('controlKindFor, formatParamValue, normalizeProvenance & isParamRecord', () => {
    it('picks control kinds and formats scalar values', () => {
      expect(controlKindFor('string', ['a', 'b'], 'a')).toBe('select');
      expect(controlKindFor(null, null, true)).toBe('boolean');
      expect(controlKindFor(null, null, 42)).toBe('number');
      expect(controlKindFor(null, null, undefined)).toBe('string');
      expect(formatParamValue(undefined)).toBe('');
      expect(formatParamValue(false)).toBe('false');
      expect(formatParamValue(42)).toBe('42');
      expect(formatParamValue('0123')).toBe('0123');
    });

    it('normalizes launcher provenance strings and validates parameter records', () => {
      expect(normalizeProvenance('request_file', false, false)).toBe('override');
      expect(normalizeProvenance('command_line', false, false)).toBe('override');
      expect(normalizeProvenance('configuration', false, false)).toBe('configuration');
      expect(normalizeProvenance('template_default', false, false)).toBe('default');
      expect(isParamRecord({ a: 1, b: '0123', c: true })).toBe(true);
      expect(isParamRecord({ a: Number.NaN })).toBe(false);
      expect(isParamRecord({ a: null })).toBe(false);
      expect(isParamRecord([])).toBe(false);
    });
  });
});
