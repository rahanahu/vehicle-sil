import type {
  CheckResult,
  CheckScenario,
  CheckScenarioCaseDetail,
  CheckScenarioParam,
  CheckScenarioParamMeta,
  ScenarioParamType,
  ScenarioParamValue,
} from './protocol';

/** Why a `usage` check result only needs a user selection rather than showing an error count. */
export type SelectionGuidance = 'variant' | 'case' | null;

/** One selectable case option with variant-restriction (`only`) evaluation. */
export interface CaseOption {
  readonly name: string;
  readonly only: readonly string[] | null;
  readonly disabled: boolean;
}

/** Normalized provenance badge category for a scenario parameter. */
export type ParamProvenance =
  | 'override'
  | 'missing'
  | 'scenario'
  | 'configuration'
  | 'variant'
  | 'case'
  | 'default'
  | 'template'
  | 'other';

/** Input widget kind for editing a parameter. */
export type ParamControlKind = 'select' | 'boolean' | 'integer' | 'number' | 'string';

/** Why a parameter draft text or select value was rejected. */
export type ParamInvalidReason = 'unsafe-integer' | 'integer' | 'number' | 'boolean';

/** Result of parsing a raw scenario parameter text or select option. */
export type ScenarioParamParseResult =
  | { readonly ok: true; readonly value: ScenarioParamValue }
  | { readonly ok: false; readonly reason: ParamInvalidReason };

/** View model of one parameter row in the parameter confirmation/override table. */
export interface ParamRow {
  readonly name: string;
  readonly description: string | null;
  readonly type: ScenarioParamType | null;
  readonly values: readonly string[] | null;
  readonly control: ParamControlKind;
  readonly resolvedValue: ScenarioParamValue | undefined;
  readonly effectiveValue: ScenarioParamValue | undefined;
  readonly overridden: boolean;
  readonly missing: boolean;
  readonly provenance: ParamProvenance;
  readonly rawFrom: string | null;
  /** Text shown inside text/number/select controls (reflects in-progress draft when present). */
  readonly displayText: string;
  readonly invalid: boolean;
  readonly invalidReason: ParamInvalidReason | null;
}

/**
 * Returns whether a `usage` check result is simply asking the user to pick a variant or a scenario case,
 * so the UI can show calm guidance instead of a red error count.
 */
export function checkSelectionGuidance(check: CheckResult | null | undefined): SelectionGuidance {
  if (!check || check.result !== 'usage') return null;
  if ((check.variants?.length ?? 0) > 0 && !check.variant) return 'variant';
  if ((check.scenario?.cases?.length ?? 0) > 0 && !check.scenario?.case) return 'case';
  return null;
}

/** Builds case select options with variant restriction (`cases[].only`) disabled state. */
export function caseOptionsFor(
  scenario: CheckScenario | null | undefined,
  variant: string | null | undefined,
): CaseOption[] {
  if (!scenario) return [];
  const details: readonly CheckScenarioCaseDetail[] = scenario.cases ?? [];
  return details.map((detail) => {
    const only = detail.only && detail.only.length > 0 ? detail.only : null;
    const disabled = Boolean(only && variant && !only.includes(variant));
    return { name: detail.name, only, disabled };
  });
}

/** Normalizes a launcher parameter `from` string into a provenance category. */
export function normalizeProvenance(
  from: string | null | undefined,
  overridden: boolean,
  missing: boolean,
): ParamProvenance {
  if (overridden) return 'override';
  if (from === 'request_file' || from === 'command_line' || from === 'request') return 'override';
  if (missing) return 'missing';
  switch (from) {
    case 'scenario':
      return 'scenario';
    case 'configuration':
      return 'configuration';
    case 'variant':
      return 'variant';
    case 'case':
      return 'case';
    case 'template_default':
    case 'default':
      return 'default';
    case 'template_call':
      return 'template';
    default:
      return 'other';
  }
}

/** Picks the input widget kind from template metadata and the resolved value's JS type. */
export function controlKindFor(
  type: ScenarioParamType | null,
  values: readonly string[] | null,
  value: ScenarioParamValue | undefined,
): ParamControlKind {
  if (values && values.length > 0) return 'select';
  if (type === 'boolean') return 'boolean';
  if (type === 'integer') return 'integer';
  if (type === 'number') return 'number';
  if (type === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  return 'string';
}

/**
 * Coerces a dropdown (`values`) option string into the JSON type expected by the launcher.
 * Returns `undefined` when the option cannot be validly represented (never silently rounds
 * unsafe integers and never silently falls back to string for typed/numeric selects).
 * Never coerces when `type === 'string'`.
 */
export function coerceSelectParamValue(
  raw: string,
  type: ScenarioParamType | null,
  resolvedValue: ScenarioParamValue | undefined,
): ScenarioParamValue | undefined {
  const parsed = parseScenarioParamText(raw, 'select', type, resolvedValue);
  return parsed.ok ? parsed.value : undefined;
}

const DECIMAL_INT = /^-?\d+$/;
const SIGNED_DECIMAL_INT = /^[+-]?\d+$/;
const HEX_INT = /^0[xX][0-9a-fA-F]+$/;
const OCT_INT = /^0[oO][0-7]+$/;
const BIN_INT = /^0[bB][01]+$/;
const UNTYPED_INT = /^-?(?:0|[1-9]\d*)$/;
const UNTYPED_DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/;

const MAX_SAFE_DEC_DIGITS = '9007199254740991'; // 2^53 - 1
const MAX_SAFE_HEX_DIGITS = '1fffffffffffff'; // 0x1fffffffffffff
const MAX_SAFE_OCT_DIGITS = '377777777777777777'; // 0o377777777777777777
const MAX_SAFE_BIN_DIGITS = '1'.repeat(53); // 53 ones

/** Compares unsigned magnitude digits against an inclusive safe-integer maximum before calling `Number(...)`. */
function isSafeUnsignedDigits(rawDigits: string, maxDigits: string): boolean {
  const stripped = rawDigits.replace(/^0+/, '');
  if (stripped.length === 0) return true;
  if (stripped.length !== maxDigits.length) return stripped.length < maxDigits.length;
  return stripped <= maxDigits;
}

function stripSign(trimmed: string): string {
  return trimmed.startsWith('-') || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
}

function semanticControlForSelect(
  type: ScenarioParamType | null,
  resolvedValue: ScenarioParamValue | undefined,
): Exclude<ParamControlKind, 'select'> {
  if (type === 'string' || typeof resolvedValue === 'string') return 'string';
  if (type === 'boolean' || typeof resolvedValue === 'boolean') return 'boolean';
  if (type === 'integer') return 'integer';
  if (type === 'number' || typeof resolvedValue === 'number') return 'number';
  return 'string';
}

/**
 * Parses text typed into a parameter input (or selected from `values`) according to its control kind and declared type.
 * - `type: 'string'` always preserves the exact string (e.g. `"0123"`, `"50"`, `"9007199254740993"`, `"true"`).
 * - `integer` requires a safe integer in `[-9007199254740991, 9007199254740991]` (decimal or `0x...` hex).
 * - `number` accepts finite decimals/scientific notation and safe integers; rejects integer literals outside safe integer range.
 * - `select` validates against the underlying declared or resolved type (never rounds or silently falls back to string).
 * - Untyped missing parameters (`type === null && resolvedValue === undefined`) parse bare non-leading-zero
 *   safe integers, decimals, and `true`/`false` booleans, reject unsafe bare integers as invalid, and keep
 *   leading-zero strings like `"0123"` as string.
 */
export function parseScenarioParamText(
  raw: string,
  control: ParamControlKind,
  type: ScenarioParamType | null,
  resolvedValue: ScenarioParamValue | undefined,
): ScenarioParamParseResult {
  if (control === 'select') {
    return parseScenarioParamText(
      raw,
      semanticControlForSelect(type, resolvedValue),
      type,
      resolvedValue,
    );
  }
  if (control === 'integer') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, reason: 'integer' };
    if (DECIMAL_INT.test(trimmed)) {
      if (!isSafeUnsignedDigits(stripSign(trimmed), MAX_SAFE_DEC_DIGITS)) {
        return { ok: false, reason: 'unsafe-integer' };
      }
      const n = Number(trimmed);
      return Number.isSafeInteger(n)
        ? { ok: true, value: n }
        : { ok: false, reason: 'unsafe-integer' };
    }
    if (HEX_INT.test(trimmed)) {
      if (!isSafeUnsignedDigits(trimmed.slice(2).toLowerCase(), MAX_SAFE_HEX_DIGITS)) {
        return { ok: false, reason: 'unsafe-integer' };
      }
      const n = Number.parseInt(trimmed.slice(2), 16);
      return Number.isSafeInteger(n)
        ? { ok: true, value: n }
        : { ok: false, reason: 'unsafe-integer' };
    }
    return { ok: false, reason: 'integer' };
  }
  if (control === 'number') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, reason: 'number' };
    if (SIGNED_DECIMAL_INT.test(trimmed)) {
      if (!isSafeUnsignedDigits(stripSign(trimmed), MAX_SAFE_DEC_DIGITS)) {
        return { ok: false, reason: 'unsafe-integer' };
      }
      const n = Number(trimmed);
      return Number.isSafeInteger(n)
        ? { ok: true, value: n }
        : { ok: false, reason: 'unsafe-integer' };
    }
    if (HEX_INT.test(trimmed)) {
      if (!isSafeUnsignedDigits(trimmed.slice(2).toLowerCase(), MAX_SAFE_HEX_DIGITS)) {
        return { ok: false, reason: 'unsafe-integer' };
      }
      const n = Number(trimmed);
      return Number.isSafeInteger(n)
        ? { ok: true, value: n }
        : { ok: false, reason: 'unsafe-integer' };
    }
    if (OCT_INT.test(trimmed)) {
      if (!isSafeUnsignedDigits(trimmed.slice(2), MAX_SAFE_OCT_DIGITS)) {
        return { ok: false, reason: 'unsafe-integer' };
      }
      const n = Number(trimmed);
      return Number.isSafeInteger(n)
        ? { ok: true, value: n }
        : { ok: false, reason: 'unsafe-integer' };
    }
    if (BIN_INT.test(trimmed)) {
      if (!isSafeUnsignedDigits(trimmed.slice(2), MAX_SAFE_BIN_DIGITS)) {
        return { ok: false, reason: 'unsafe-integer' };
      }
      const n = Number(trimmed);
      return Number.isSafeInteger(n)
        ? { ok: true, value: n }
        : { ok: false, reason: 'unsafe-integer' };
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, reason: 'number' };
  }
  if (control === 'boolean') {
    if (raw === 'true') return { ok: true, value: true };
    if (raw === 'false') return { ok: true, value: false };
    return { ok: false, reason: 'boolean' };
  }
  // String control: declared string or resolved string NEVER coerces.
  if (type === 'string' || typeof resolvedValue === 'string') {
    return { ok: true, value: raw };
  }
  // Untyped missing parameter: allow convenient numeric/boolean entry while keeping leading-zero codes as strings
  // and rejecting unsafe bare integers rather than silently rounding or falling back to string.
  const trimmed = raw.trim();
  if (trimmed === 'true') return { ok: true, value: true };
  if (trimmed === 'false') return { ok: true, value: false };
  if (UNTYPED_INT.test(trimmed)) {
    if (!isSafeUnsignedDigits(stripSign(trimmed), MAX_SAFE_DEC_DIGITS)) {
      return { ok: false, reason: 'unsafe-integer' };
    }
    const n = Number(trimmed);
    return Number.isSafeInteger(n)
      ? { ok: true, value: n }
      : { ok: false, reason: 'unsafe-integer' };
  }
  if (UNTYPED_DECIMAL.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, reason: 'number' };
  }
  return { ok: true, value: raw };
}

/** Formats a resolved parameter scalar for display. */
export function formatParamValue(value: ScenarioParamValue | undefined): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

/**
 * Merges `check.scenario.params`, `param_meta`, `missing_params`, user `overrides`, and in-progress `drafts`
 * into ordered parameter rows. Missing required parameters are listed first for visibility.
 */
export function buildScenarioParamRows(
  scenario: CheckScenario | null | undefined,
  overrides: Readonly<Record<string, ScenarioParamValue>>,
  drafts: Readonly<Record<string, string>>,
): ParamRow[] {
  if (!scenario) return [];
  const resolvedByName = new Map<string, CheckScenarioParam>(
    (scenario.params ?? []).map((p) => [p.name, p]),
  );
  const metaByName = new Map<string, CheckScenarioParamMeta>(
    (scenario.param_meta ?? []).map((m) => [m.name, m]),
  );
  const missingSet = new Set(scenario.missing_params ?? []);

  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };
  for (const name of scenario.missing_params ?? []) add(name);
  for (const p of scenario.params ?? []) add(p.name);
  for (const m of scenario.param_meta ?? []) add(m.name);
  for (const name of Object.keys(overrides)) add(name);

  return names.map((name) => {
    const resolved = resolvedByName.get(name);
    const meta = metaByName.get(name);
    const overridden = Object.hasOwn(overrides, name);
    const effectiveValue = overridden ? overrides[name] : resolved?.value;
    const missing = !overridden && (missingSet.has(name) || resolved === undefined);
    const type = (meta?.type ?? null) as ScenarioParamType | null;
    const rawValues = meta?.values ?? null;
    const values = rawValues && rawValues.length > 0 ? rawValues : null;
    const description = meta?.description ?? null;
    const control = controlKindFor(type, values, resolved?.value);
    const hasDraft = Object.hasOwn(drafts, name);
    let displayText: string;
    if (hasDraft) {
      displayText = drafts[name];
    } else if (control === 'select' && values && effectiveValue !== undefined) {
      const formatted = formatParamValue(effectiveValue);
      displayText = values.includes(formatted)
        ? formatted
        : (values.find((opt) => {
            const parsedOpt = parseScenarioParamText(opt, 'select', type, resolved?.value);
            return parsedOpt.ok && Object.is(parsedOpt.value, effectiveValue);
          }) ?? formatted);
    } else {
      displayText = formatParamValue(effectiveValue);
    }
    const parsedDraft = hasDraft
      ? parseScenarioParamText(drafts[name], control, type, resolved?.value)
      : null;
    const invalid = parsedDraft !== null && !parsedDraft.ok;
    const invalidReason = parsedDraft !== null && !parsedDraft.ok ? parsedDraft.reason : null;
    const provenance = normalizeProvenance(resolved?.from, overridden, missing);
    return {
      name,
      description,
      type,
      values,
      control,
      resolvedValue: resolved?.value,
      effectiveValue,
      overridden,
      missing,
      provenance,
      rawFrom: resolved?.from ?? null,
      displayText,
      invalid,
      invalidReason,
    };
  });
}

/** Validates a plain JSON object of parameter overrides carried in sessionStorage. */
export function isParamRecord(value: unknown): value is Record<string, ScenarioParamValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (entry) =>
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      (typeof entry === 'number' && Number.isFinite(entry)),
  );
}
