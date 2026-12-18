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
      expect(parseScenarioParamText('3.5', 'integer', 'integer', 10)).toEqual({ ok: false });
      expect(parseScenarioParamText('', 'integer', 'integer', 10)).toEqual({ ok: false });

      expect(parseScenarioParamText('3.5', 'number', 'number', 1)).toEqual({
        ok: true,
        value: 3.5,
      });
      expect(parseScenarioParamText('abc', 'number', 'number', 1)).toEqual({ ok: false });

      expect(parseScenarioParamText('true', 'boolean', 'boolean', false)).toEqual({
        ok: true,
        value: true,
      });
      expect(parseScenarioParamText('false', 'boolean', 'boolean', true)).toEqual({
        ok: true,
        value: false,
      });
      expect(parseScenarioParamText('yes', 'boolean', 'boolean', true)).toEqual({ ok: false });

      expect(coerceSelectParamValue('100', 'integer', 50)).toBe(100);
      expect(coerceSelectParamValue('true', 'boolean', false)).toBe(true);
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
