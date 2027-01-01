/**
 * The shapes the launcher decides: `vehicle_sil_launch check --json`, `run --json` and the events of `run --events`.
 * The GUI server passes them on unchanged (in the session summary, the `launcher` notification and api/check), so their
 * versions are the launcher's. Rules of the parsers: read.ts. Every object these parsers return keeps the launcher's
 * object in `raw` (FromLauncher), so a key that the types do not name still reaches screens and panels.
 */

import {
  Fields,
  Open,
  ProtocolError,
  Reader,
  Unreadable,
  array,
  bigIntOn,
  boolean,
  field,
  integer,
  items,
  lenient,
  nullable,
  number,
  object,
  optional,
  record,
  soft,
  string,
  uint53,
  version,
  withRaw,
} from './read';

/**
 * Speed. 'max' is as fast as possible; a number is a factor (1 is real-time speed). null means the launcher's default
 * (the value in the configuration file) when given at the start, and "not written" in a value the launcher writes.
 */
export type Speed = null | number | 'max';

export const readSpeed: Reader<Speed> = (value, path) =>
  value === null || value === 'max' ? value : number(value, path);

/**
 * A JSON object as the launcher wrote it. The library neither checks nor interprets its values: check the type of a
 * value before using it, and insert it into a page as text, never as HTML.
 */
export type LauncherFields = Readonly<Record<string, unknown>>;

/**
 * What every object read from the launcher's output has besides its typed fields. The typed fields follow the
 * launcher's format versions (`vehicle_sil_check`, `vehicle_sil_run`, `vehicle_sil_events`), not the version of this
 * library; a key that the launcher adds is in `raw` without a new version of the library.
 */
export interface FromLauncher {
  /**
   * The object the fields were read from, with every key, including those this type does not name (for the finding of
   * a finding event, the step of a scenario_step event and the link of a control_link event: the event). Set by the
   * parsers of this library, read-only and not enumerable (JSON.stringify, Object.keys, deep equality and spreading
   * `{...x}` leave it out); absent on an object built by hand.
   */
  readonly raw?: LauncherFields;
}

// --- Launcher: check (same shape as check --json) ------------------------------------------------

/** Severity of a finding. An unknown severity is treated as an error (severityRank). */
export type Severity = Open<'error' | 'warning' | 'note'>;

/** A finding of the check or the run. message and detail are shown in English, unchanged. */
export interface Finding extends FromLauncher {
  severity: Severity;
  code: string;
  file: string | null;
  line: number | null;
  participant: string | null;
  network: string | null;
  message: string;
  detail: string | null;
  /** Caller frames when originating inside templates (outermost first). */
  call_stack?: ScenarioCallFrame[] | null;
}

/** Rank for sorting by severity, most severe first (error 0, warning 1, note 2; an unknown severity ranks as error). */
export function severityRank(severity: Severity): number {
  return severity === 'note' ? 2 : severity === 'warning' ? 1 : 0;
}

/** Reads a finding. With u, part by part (if the severity and text cannot be read, the finding is unreadable). */
export const readFinding = (value: unknown, path: string, u?: Unreadable): Finding => {
  const f = object(value, path);
  return withRaw(f, {
    severity: field(f, path, 'severity', string),
    code: field(f, path, 'code', lenient(string, '', u)),
    file: field(f, path, 'file', soft(nullable(string), null, u)),
    line: field(f, path, 'line', soft(nullable(integer), null, u)),
    participant: field(f, path, 'participant', soft(nullable(string), null, u)),
    network: field(f, path, 'network', soft(nullable(string), null, u)),
    message: field(f, path, 'message', string),
    detail: field(f, path, 'detail', soft(nullable(string), null, u)),
    ...(f['call_stack'] === undefined
      ? {}
      : {
          call_stack: field(
            f,
            path,
            'call_stack',
            soft(
              nullable(
                u
                  ? items((v, p) => readScenarioCallFrame(v, p, u), u)
                  : array((v, p) => readScenarioCallFrame(v, p)),
              ),
              null,
              u,
            ),
          ),
        }),
  });
};

/** A variable the ECU declared about itself (so panels can be drawn before the run). */
export interface Variable extends FromLauncher {
  name: string;
  type: Open<'bool' | 'integer' | 'real' | 'enum'>;
  causality: Open<'input' | 'output' | 'parameter'>;
  unit: string;
  min: number | null;
  max: number | null;
  /** Suggested increment for editing (not enforced). null if not set or from an older launcher. */
  step?: number | null;
  /** Description of the variable (empty string when absent or from an older launcher). */
  description?: string | null;
  /** Enum items (`[]` for non-enums or when absent from an older launcher; null if explicitly null). */
  items?: (FromLauncher & { name: string; value: number })[] | null;
  /**
   * true for a variable vehicle-sil adds to every ECU (`ecu.connected` and so on), false for a variable the ECU
   * declared.
   */
  builtin: boolean;
}

const readVariableEnumItem: Reader<FromLauncher & { name: string; value: number }> = (
  value,
  path,
) => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    value: field(f, path, 'value', integer),
  });
};

const readVariable: Reader<Variable> = (value, path) => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    type: field(f, path, 'type', string),
    causality: field(f, path, 'causality', string),
    unit: field(f, path, 'unit', optional(string, '')),
    min: field(f, path, 'min', optional(nullable(number), null)),
    max: field(f, path, 'max', optional(nullable(number), null)),
    step: field(f, path, 'step', optional(nullable(number), null)),
    description: field(f, path, 'description', optional(nullable(string), '')),
    items: field(f, path, 'items', optional(nullable(array(readVariableEnumItem)), [])),
    builtin: field(f, path, 'builtin', boolean),
  });
};

// --- Launcher: scenarios (docs/scenario.md) -----------------------------------------------------

/**
 * State of a scenario step. running only appears in events (not in the steps of the result). skipped: the step
 * uses a variable that this run does not have; it does not make the scenario fail.
 */
export type ScenarioStepStatus = Open<
  'running' | 'passed' | 'failed' | 'unfinished' | 'not_run' | 'skipped'
>;

/** Overall result of a scenario. */
export type ScenarioStatus = Open<'passed' | 'failed' | 'incomplete' | 'not_run'>;

/** A resolved parameter scalar in a template call-stack frame or check parameter entry. */
export type ScenarioParamValue = string | number | boolean;

/** Declared parameter type derived from template parameter definitions. */
export type ScenarioParamType = Open<'integer' | 'number' | 'boolean' | 'string'>;

/** Metadata of one named case in a multi-case scenario (`scenario.cases[]`). */
export interface CheckScenarioCaseDetail extends FromLauncher {
  name: string;
  /** Variant restriction (`only:`) of the case, or null if unrestricted. */
  only: string[] | null;
}

/** Parameter metadata from template definitions (`scenario.param_meta[]`). */
export interface CheckScenarioParamMeta extends FromLauncher {
  name: string;
  type?: ScenarioParamType | null;
  values?: string[] | null;
  description?: string | null;
}

/** One resolved parameter entry (`params[]` of a check or scenario result). */
export interface CheckScenarioParam extends FromLauncher {
  name: string;
  value: ScenarioParamValue;
  from: string;
}

/** One frame in a step's template call stack (outermost to immediate caller). */
export interface ScenarioCallFrame extends FromLauncher {
  file: string | null;
  line: number | null;
  name: string | null;
  params: Readonly<Record<string, ScenarioParamValue>>;
}

export const readParamScalar: Reader<ScenarioParamValue> = (value, path) => {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new ProtocolError(path, 'a string, finite number, or boolean');
};

const readCheckScenarioCaseDetail = (
  value: unknown,
  path: string,
  u?: Unreadable,
): CheckScenarioCaseDetail => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    only: field(f, path, 'only', soft(nullable(items(string, u)), null, u)),
  });
};

const readCheckScenarioParamMeta = (
  value: unknown,
  path: string,
  u?: Unreadable,
): CheckScenarioParamMeta => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    ...(f['type'] === undefined
      ? {}
      : { type: field(f, path, 'type', soft(nullable(string), null, u)) }),
    ...(f['values'] === undefined
      ? {}
      : { values: field(f, path, 'values', soft(nullable(items(string, u)), null, u)) }),
    ...(f['description'] === undefined
      ? {}
      : { description: field(f, path, 'description', soft(nullable(string), null, u)) }),
  });
};

export const readCheckScenarioParam = (
  value: unknown,
  path: string,
  u?: Unreadable,
): CheckScenarioParam => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    value: field(f, path, 'value', readParamScalar),
    from: field(f, path, 'from', lenient(string, '', u)),
  });
};

const readScenarioCallFrame = (value: unknown, path: string, u?: Unreadable): ScenarioCallFrame => {
  const f = object(value, path);
  return withRaw(f, {
    file: field(f, path, 'file', soft(nullable(string), null, u)),
    line: field(f, path, 'line', soft(nullable(integer), null, u)),
    name: field(f, path, 'name', soft(nullable(string), null, u)),
    params: field(f, path, 'params', soft(record(readParamScalar), {}, u)),
  });
};

/** A scalar value reported in scenario failure details (boolean, finite number, or null). */
export type ScenarioStepFailureScalar = boolean | number | null;

/** One expected comparison in a failed scenario condition (`failure.conditions[].expected[]`). */
export interface ScenarioStepExpectedComparison extends FromLauncher {
  op: Open<'eq' | 'ne' | 'ge' | 'le' | 'gt' | 'lt' | 'near'>;
  value: ScenarioStepFailureScalar;
  /** Target variable name when comparing against another variable (omitted for literal comparisons). */
  variable?: string;
  tolerance: number | null;
}

/** One compared right-hand variable sample (`failure.conditions[].compared[]`). */
export interface ScenarioStepComparedValue extends FromLauncher {
  variable: string;
  value: ScenarioStepFailureScalar;
  sample_ms: number | null;
}

/** One failed condition in a scenario step failure (`failure.conditions[]`). */
export interface ScenarioStepFailedCondition extends FromLauncher {
  variable: string;
  expected: ScenarioStepExpectedComparison[];
  actual: ScenarioStepFailureScalar;
  sample_ms: number | null;
  compared?: ScenarioStepComparedValue[];
  expected_availability?: Open<'active' | 'inactive' | 'unknown'>;
  actual_availability?: Open<'active' | 'inactive' | 'unknown'> | null;
  availability_ms?: number | null;
  availability_since_ms?: number | null;
  availability_reason?: Open<
    | 'mismatch'
    | 'not_reported'
    | 'no_sample_yet'
    | 'no_sample_in_window'
    | 'no_value_since_availability'
    | 'disconnected'
  > | null;
  expected_transition?: Open<'changed' | 'rising' | 'falling'>;
  previous?: ScenarioStepFailureScalar;
  previous_sample_ms?: number | null;
  transition_reason?: Open<
    | 'mismatch'
    | 'no_prior_sample'
    | 'no_new_sample_at_time'
    | 'generation_reset'
    | 'sequence_gap'
    | 'disconnected'
    | 'non_finite'
  > | null;
}

/** One failed write in a scenario step failure (`failure.writes[]`). */
export interface ScenarioStepFailedWrite extends FromLauncher {
  variable: string;
  at_ms: number | null;
  value: ScenarioStepFailureScalar;
  applied: boolean | null;
  reason: string | null;
  expected_apply_ms?: number | null;
  actual_apply_ms?: number | null;
}

/** Structured failure details of a failed scenario step (`step.failure`). */
export interface ScenarioStepFailure extends FromLauncher {
  at_ms: number | null;
  code: string | null;
  conditions: ScenarioStepFailedCondition[];
  writes: ScenarioStepFailedWrite[];
}

/** One decoded CAN signal match/mismatch in `step.can_evidence.signals[]`. */
export interface ScenarioStepCanSignalEvidence extends FromLauncher {
  name: string;
  expected: string;
  actual: string;
  state: string;
  matched: boolean;
}

/** Structured CAN evidence of a decided `expect_can` scenario step (`step.can_evidence`). */
export interface ScenarioStepCanEvidence extends FromLauncher {
  network: string;
  kind: Open<'raw' | 'j1939'>;
  message?: string;
  can_id?: number;
  extended?: boolean;
  pgn?: number;
  sa?: number;
  da?: number;
  at_ms?: number;
  started_at_ms?: number;
  observable_at_ms?: number;
  ack_at_ms?: number;
  seq?: number;
  first_seq?: number;
  last_seq?: number;
  matched_count: number;
  signals: ScenarioStepCanSignalEvidence[];
}

const MAX_FAILURE_CONDITIONS = 64;
const MAX_FAILURE_EXPECTED = 32;
const MAX_FAILURE_COMPARED = 32;
const MAX_FAILURE_WRITES = 64;
const MAX_CAN_EVIDENCE_SIGNALS = 128;

const isPlainObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readFailureScalar = (
  value: unknown,
  path: string,
  u?: Unreadable,
): ScenarioStepFailureScalar => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  u?.add(path);
  return null;
};

const readFiniteOrNull = (value: unknown, path: string, u?: Unreadable): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  u?.add(path);
  return null;
};

const readStringOrNull = (value: unknown, path: string, u?: Unreadable): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  u?.add(path);
  return null;
};

const readOptFiniteNumber = (
  f: Fields,
  key: string,
  path: string,
  u?: Unreadable,
): number | undefined => {
  if (!(key in f) || f[key] === undefined) return undefined;
  const v = f[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  u?.add(`${path}.${key}`);
  return undefined;
};

const readOptNonNegInt = (
  f: Fields,
  key: string,
  path: string,
  u?: Unreadable,
): number | undefined => {
  if (!(key in f) || f[key] === undefined) return undefined;
  const v = f[key];
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v === 0 ? 0 : v;
  u?.add(`${path}.${key}`);
  return undefined;
};

const readOptBoolean = (
  f: Fields,
  key: string,
  path: string,
  u?: Unreadable,
): boolean | undefined => {
  if (!(key in f) || f[key] === undefined) return undefined;
  const v = f[key];
  if (typeof v === 'boolean') return v;
  u?.add(`${path}.${key}`);
  return undefined;
};

const readOptString = (
  f: Fields,
  key: string,
  path: string,
  u?: Unreadable,
): string | undefined => {
  if (!(key in f) || f[key] === undefined) return undefined;
  const v = f[key];
  if (typeof v === 'string') return v;
  u?.add(`${path}.${key}`);
  return undefined;
};

const readStepFailure = (
  value: unknown,
  path: string,
  u?: Unreadable,
): ScenarioStepFailure | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    u?.add(path);
    return undefined;
  }
  const f = value;
  const conditions: ScenarioStepFailedCondition[] = [];
  const rawConditions = f['conditions'];
  if (Array.isArray(rawConditions)) {
    const scanLimit = Math.min(rawConditions.length, MAX_FAILURE_CONDITIONS * 16);
    for (let i = 0; i < scanLimit && conditions.length < MAX_FAILURE_CONDITIONS; i++) {
      const cPath = `${path}.conditions[${i}]`;
      const rawCond = rawConditions[i];
      if (!isPlainObject(rawCond) || typeof rawCond['variable'] !== 'string') {
        u?.add(cPath);
        continue;
      }
      const expected: ScenarioStepExpectedComparison[] = [];
      const rawExpected = rawCond['expected'];
      if (Array.isArray(rawExpected)) {
        const expScan = Math.min(rawExpected.length, MAX_FAILURE_EXPECTED * 16);
        for (let j = 0; j < expScan && expected.length < MAX_FAILURE_EXPECTED; j++) {
          const ePath = `${cPath}.expected[${j}]`;
          const rawExp = rawExpected[j];
          if (!isPlainObject(rawExp) || typeof rawExp['op'] !== 'string') {
            u?.add(ePath);
            continue;
          }
          const expVar = readOptString(rawExp, 'variable', ePath, u);
          expected.push(
            withRaw(rawExp, {
              op: rawExp['op'],
              value: readFailureScalar(rawExp['value'], `${ePath}.value`, u),
              ...(expVar === undefined ? {} : { variable: expVar }),
              tolerance: readFiniteOrNull(rawExp['tolerance'], `${ePath}.tolerance`, u),
            }),
          );
        }
      } else if (rawExpected !== undefined) {
        u?.add(`${cPath}.expected`);
      }

      let compared: ScenarioStepComparedValue[] | undefined;
      if ('compared' in rawCond && rawCond['compared'] !== undefined) {
        if (Array.isArray(rawCond['compared'])) {
          compared = [];
          const cmpScan = Math.min(rawCond['compared'].length, MAX_FAILURE_COMPARED * 16);
          for (let j = 0; j < cmpScan && compared.length < MAX_FAILURE_COMPARED; j++) {
            const cmpPath = `${cPath}.compared[${j}]`;
            const rawCmp = rawCond['compared'][j];
            if (!isPlainObject(rawCmp) || typeof rawCmp['variable'] !== 'string') {
              u?.add(cmpPath);
              continue;
            }
            compared.push(
              withRaw(rawCmp, {
                variable: rawCmp['variable'],
                value: readFailureScalar(rawCmp['value'], `${cmpPath}.value`, u),
                sample_ms: readFiniteOrNull(rawCmp['sample_ms'], `${cmpPath}.sample_ms`, u),
              }),
            );
          }
        } else {
          u?.add(`${cPath}.compared`);
        }
      }

      const expAvail = readOptString(rawCond, 'expected_availability', cPath, u);
      const expTrans = readOptString(rawCond, 'expected_transition', cPath, u);

      conditions.push(
        withRaw(rawCond, {
          variable: rawCond['variable'],
          expected,
          actual: readFailureScalar(rawCond['actual'], `${cPath}.actual`, u),
          sample_ms: readFiniteOrNull(rawCond['sample_ms'], `${cPath}.sample_ms`, u),
          ...(compared === undefined ? {} : { compared }),
          ...(expAvail === undefined
            ? {}
            : {
                expected_availability: expAvail,
                actual_availability: readStringOrNull(
                  rawCond['actual_availability'],
                  `${cPath}.actual_availability`,
                  u,
                ),
                availability_ms: readFiniteOrNull(
                  rawCond['availability_ms'],
                  `${cPath}.availability_ms`,
                  u,
                ),
                availability_since_ms: readFiniteOrNull(
                  rawCond['availability_since_ms'],
                  `${cPath}.availability_since_ms`,
                  u,
                ),
                availability_reason: readStringOrNull(
                  rawCond['availability_reason'],
                  `${cPath}.availability_reason`,
                  u,
                ),
              }),
          ...(expTrans === undefined
            ? {}
            : {
                expected_transition: expTrans,
                previous: readFailureScalar(rawCond['previous'], `${cPath}.previous`, u),
                previous_sample_ms: readFiniteOrNull(
                  rawCond['previous_sample_ms'],
                  `${cPath}.previous_sample_ms`,
                  u,
                ),
                transition_reason: readStringOrNull(
                  rawCond['transition_reason'],
                  `${cPath}.transition_reason`,
                  u,
                ),
              }),
        }),
      );
    }
  } else if (rawConditions !== undefined) {
    u?.add(`${path}.conditions`);
  }

  const writes: ScenarioStepFailedWrite[] = [];
  const rawWrites = f['writes'];
  if (Array.isArray(rawWrites)) {
    const scanLimit = Math.min(rawWrites.length, MAX_FAILURE_WRITES * 16);
    for (let i = 0; i < scanLimit && writes.length < MAX_FAILURE_WRITES; i++) {
      const wPath = `${path}.writes[${i}]`;
      const rawWrite = rawWrites[i];
      if (!isPlainObject(rawWrite) || typeof rawWrite['variable'] !== 'string') {
        u?.add(wPath);
        continue;
      }
      let applied: boolean | null = null;
      if (rawWrite['applied'] === null || rawWrite['applied'] === undefined) {
        applied = null;
      } else if (typeof rawWrite['applied'] === 'boolean') {
        applied = rawWrite['applied'];
      } else {
        u?.add(`${wPath}.applied`);
      }
      writes.push(
        withRaw(rawWrite, {
          variable: rawWrite['variable'],
          at_ms: readFiniteOrNull(rawWrite['at_ms'], `${wPath}.at_ms`, u),
          value: readFailureScalar(rawWrite['value'], `${wPath}.value`, u),
          applied,
          reason: readStringOrNull(rawWrite['reason'], `${wPath}.reason`, u),
          ...('expected_apply_ms' in rawWrite && rawWrite['expected_apply_ms'] !== undefined
            ? {
                expected_apply_ms: readFiniteOrNull(
                  rawWrite['expected_apply_ms'],
                  `${wPath}.expected_apply_ms`,
                  u,
                ),
              }
            : {}),
          ...('actual_apply_ms' in rawWrite && rawWrite['actual_apply_ms'] !== undefined
            ? {
                actual_apply_ms: readFiniteOrNull(
                  rawWrite['actual_apply_ms'],
                  `${wPath}.actual_apply_ms`,
                  u,
                ),
              }
            : {}),
        }),
      );
    }
  } else if (rawWrites !== undefined) {
    u?.add(`${path}.writes`);
  }

  return withRaw(f, {
    at_ms: readFiniteOrNull(f['at_ms'], `${path}.at_ms`, u),
    code: readStringOrNull(f['code'], `${path}.code`, u),
    conditions,
    writes,
  });
};

const readStepCanEvidence = (
  value: unknown,
  path: string,
  u?: Unreadable,
): ScenarioStepCanEvidence | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    u?.add(path);
    return undefined;
  }
  const f = value;
  const network = f['network'];
  const kind = f['kind'];
  const rawMatched = f['matched_count'];
  if (
    typeof network !== 'string' ||
    typeof kind !== 'string' ||
    typeof rawMatched !== 'number' ||
    !Number.isSafeInteger(rawMatched) ||
    rawMatched < 0
  ) {
    u?.add(path);
    return undefined;
  }

  const message = readOptString(f, 'message', path, u);
  const canId = readOptNonNegInt(f, 'can_id', path, u);
  const extended = readOptBoolean(f, 'extended', path, u);
  const pgn = readOptNonNegInt(f, 'pgn', path, u);
  const sa = readOptNonNegInt(f, 'sa', path, u);
  const da = readOptNonNegInt(f, 'da', path, u);
  const atMs = readOptFiniteNumber(f, 'at_ms', path, u);
  const startedAtMs = readOptFiniteNumber(f, 'started_at_ms', path, u);
  const observableAtMs = readOptFiniteNumber(f, 'observable_at_ms', path, u);
  const ackAtMs = readOptFiniteNumber(f, 'ack_at_ms', path, u);
  const seq = readOptNonNegInt(f, 'seq', path, u);
  const firstSeq = readOptNonNegInt(f, 'first_seq', path, u);
  const lastSeq = readOptNonNegInt(f, 'last_seq', path, u);

  const signals: ScenarioStepCanSignalEvidence[] = [];
  const rawSignals = f['signals'];
  if (Array.isArray(rawSignals)) {
    const scanLimit = Math.min(rawSignals.length, MAX_CAN_EVIDENCE_SIGNALS * 16);
    for (let i = 0; i < scanLimit && signals.length < MAX_CAN_EVIDENCE_SIGNALS; i++) {
      const sPath = `${path}.signals[${i}]`;
      const rawSig = rawSignals[i];
      if (
        !isPlainObject(rawSig) ||
        typeof rawSig['name'] !== 'string' ||
        typeof rawSig['matched'] !== 'boolean'
      ) {
        u?.add(sPath);
        continue;
      }
      const expected =
        typeof rawSig['expected'] === 'string'
          ? rawSig['expected']
          : (u?.add(`${sPath}.expected`), '');
      const actual =
        typeof rawSig['actual'] === 'string' ? rawSig['actual'] : (u?.add(`${sPath}.actual`), '');
      const state =
        typeof rawSig['state'] === 'string' ? rawSig['state'] : (u?.add(`${sPath}.state`), '');
      signals.push(
        withRaw(rawSig, {
          name: rawSig['name'],
          expected,
          actual,
          state,
          matched: rawSig['matched'],
        }),
      );
    }
  } else if (rawSignals !== undefined) {
    u?.add(`${path}.signals`);
  }

  return withRaw(f, {
    network,
    kind,
    ...(message === undefined ? {} : { message }),
    ...(canId === undefined ? {} : { can_id: canId }),
    ...(extended === undefined ? {} : { extended }),
    ...(pgn === undefined ? {} : { pgn }),
    ...(sa === undefined ? {} : { sa }),
    ...(da === undefined ? {} : { da }),
    ...(atMs === undefined ? {} : { at_ms: atMs }),
    ...(startedAtMs === undefined ? {} : { started_at_ms: startedAtMs }),
    ...(observableAtMs === undefined ? {} : { observable_at_ms: observableAtMs }),
    ...(ackAtMs === undefined ? {} : { ack_at_ms: ackAtMs }),
    ...(seq === undefined ? {} : { seq }),
    ...(firstSeq === undefined ? {} : { first_seq: firstSeq }),
    ...(lastSeq === undefined ? {} : { last_seq: lastSeq }),
    matched_count: rawMatched === 0 ? 0 : rawMatched,
    signals,
  });
};

/**
 * One scenario step (the `scenario_step` event, `scenario.steps[]` of the result, `scenario.steps[]` of the summary).
 */
export interface ScenarioStep extends FromLauncher {
  /** From 1. */
  index: number;
  /** Source file path when defined in another file (e.g., a template). */
  file?: string | null;
  /** Line in the scenario (or source) file. */
  line: number | null;
  /** Failing clause line when the step failed on a clause distinct from `line`. */
  failed_line?: number | null;
  kind: Open<
    'set' | 'ramp' | 'wave' | 'dither' | 'expect' | 'expect_can' | 'wait_until' | 'start' | 'stop'
  >;
  /** Optional human-readable step name. */
  name?: string | null;
  /** Text of the step (shown in English, unchanged). */
  text: string;
  status: ScenarioStepStatus;
  /** Time of the step (virtual time, ms). */
  start_ms: number | null;
  /** Virtual time at which the step's result was decided. */
  at_ms: number | null;
  /** Virtual time at which the step ends (null if not fixed). */
  end_ms: number | null;
  /** code and text of the failure finding (shown in English, unchanged). */
  code: string | null;
  message: string | null;
  /** Caller frames when expanded from templates (outermost first). */
  call_stack?: ScenarioCallFrame[] | null;
  /** Structured failure details (`conditions`, `writes`) when provided. */
  failure?: ScenarioStepFailure;
  /** Structured CAN evidence of a decided `expect_can` step when provided. */
  can_evidence?: ScenarioStepCanEvidence;
}

const readScenarioStepFields = (f: Fields, path: string, u?: Unreadable): ScenarioStep => {
  const failure = readStepFailure(f['failure'], `${path}.failure`, u);
  const canEvidence = readStepCanEvidence(f['can_evidence'], `${path}.can_evidence`, u);
  return withRaw(f, {
    index: field(f, path, 'index', integer),
    file: field(f, path, 'file', soft(nullable(string), null, u)),
    line: field(f, path, 'line', soft(nullable(integer), null, u)),
    failed_line: field(f, path, 'failed_line', soft(nullable(integer), null, u)),
    kind: field(f, path, 'kind', lenient(string, '', u)),
    name: field(f, path, 'name', soft(nullable(string), null, u)),
    text: field(f, path, 'text', lenient(string, '', u)),
    status: field(f, path, 'status', string),
    start_ms: field(f, path, 'start_ms', soft(nullable(number), null, u)),
    at_ms: field(f, path, 'at_ms', soft(nullable(number), null, u)),
    end_ms: field(f, path, 'end_ms', soft(nullable(number), null, u)),
    code: field(f, path, 'code', soft(nullable(string), null, u)),
    message: field(f, path, 'message', soft(nullable(string), null, u)),
    call_stack: field(
      f,
      path,
      'call_stack',
      soft(
        nullable(
          u
            ? items((v, p) => readScenarioCallFrame(v, p, u), u)
            : array((v, p) => readScenarioCallFrame(v, p)),
        ),
        null,
        u,
      ),
    ),
    ...(failure === undefined ? {} : { failure }),
    ...(canEvidence === undefined ? {} : { can_evidence: canEvidence }),
  });
};

export const readScenarioStep = (value: unknown, path: string, u?: Unreadable): ScenarioStep =>
  readScenarioStepFields(object(value, path), path, u);

/** `scenario` of the check result (only with `--scenario`). */
export interface CheckScenario extends FromLauncher {
  /** The scenario file (as passed to the launcher). */
  file: string;
  name: string | null;
  /** Selected case name, or null if omitted. */
  case?: string | null;
  /** Available cases with variant restrictions (`only`) when the scenario defines `cases:`. */
  cases?: CheckScenarioCaseDetail[];
  /** Number of steps. */
  steps: number;
  /** Variant restriction (`only:`) of the scenario, if any. */
  only?: string[];
  /** Resolved parameters and their provenance (`{name, value, from}`). */
  params?: CheckScenarioParam[];
  /** Template parameter metadata (including parameters missing a value). */
  param_meta?: CheckScenarioParamMeta[];
  /** Required parameter names that have no value yet. */
  missing_params?: string[];
  /** Number of skipped steps when variables are absent in the variant. */
  skipped_steps?: number;
  /** Number of unchecked expect steps. */
  unchecked_expects?: number;
  /** Virtual end time from the scenario file (`end_ms`), or null if omitted. */
  end_ms?: number | null;
}

const readCheckScenario = (value: unknown, path: string, u?: Unreadable): CheckScenario => {
  const f = object(value, path);
  return withRaw(f, {
    file: field(f, path, 'file', lenient(string, '', u)),
    name: field(f, path, 'name', soft(nullable(string), null, u)),
    case: field(f, path, 'case', soft(nullable(string), null, u)),
    ...(f['cases'] === undefined
      ? {}
      : {
          cases: field(
            f,
            path,
            'cases',
            soft(
              items((v, p) => readCheckScenarioCaseDetail(v, p, u), u),
              [],
              u,
            ),
          ),
        }),
    steps: field(f, path, 'steps', lenient(integer, 0, u)),
    ...(f['only'] === undefined
      ? {}
      : { only: field(f, path, 'only', soft(items(string, u), [], u)) }),
    ...(f['params'] === undefined
      ? {}
      : {
          params: field(
            f,
            path,
            'params',
            soft(
              items((v, p) => readCheckScenarioParam(v, p, u), u),
              [],
              u,
            ),
          ),
        }),
    ...(f['param_meta'] === undefined
      ? {}
      : {
          param_meta: field(
            f,
            path,
            'param_meta',
            soft(
              items((v, p) => readCheckScenarioParamMeta(v, p, u), u),
              [],
              u,
            ),
          ),
        }),
    ...(f['missing_params'] === undefined
      ? {}
      : { missing_params: field(f, path, 'missing_params', soft(items(string, u), [], u)) }),
    ...(f['skipped_steps'] === undefined
      ? {}
      : { skipped_steps: field(f, path, 'skipped_steps', soft(integer, 0, u)) }),
    ...(f['unchecked_expects'] === undefined
      ? {}
      : { unchecked_expects: field(f, path, 'unchecked_expects', soft(integer, 0, u)) }),
    end_ms: field(f, path, 'end_ms', soft(nullable(integer), null, u)),
  });
};

/** `scenario` of the run result (only with `--scenario`). */
export interface ScenarioResult extends FromLauncher {
  file: string;
  name: string | null;
  /** Selected case name, or null if omitted. */
  case?: string | null;
  /** Resolved parameters used by the scenario, if any. */
  params?: CheckScenarioParam[];
  status: ScenarioStatus;
  /** The controller step at which the scenario ended (passed and failed; null otherwise). */
  over_at_ms: number | null;
  /** Virtual end time from the scenario file (`end_ms`), or null if omitted. */
  end_ms?: number | null;
  steps: ScenarioStep[];
}

const readScenarioResult = (value: unknown, path: string, u?: Unreadable): ScenarioResult => {
  const f = object(value, path);
  return withRaw(f, {
    file: field(f, path, 'file', lenient(string, '', u)),
    name: field(f, path, 'name', soft(nullable(string), null, u)),
    case: field(f, path, 'case', soft(nullable(string), null, u)),
    ...(f['params'] === undefined
      ? {}
      : {
          params: field(
            f,
            path,
            'params',
            soft(
              items((v, p) => readCheckScenarioParam(v, p, u), u),
              [],
              u,
            ),
          ),
        }),
    status: field(f, path, 'status', lenient(string, '', u)),
    over_at_ms: field(f, path, 'over_at_ms', soft(nullable(number), null, u)),
    end_ms: field(f, path, 'end_ms', soft(nullable(integer), null, u)),
    steps: field(
      f,
      path,
      'steps',
      items((v, p) => readScenarioStep(v, p, u), u),
    ),
  });
};

export type CheckStatus = Open<
  'described' | 'not_described' | 'not_checked' | 'failed' | 'skipped' | 'disabled'
>;

/** What a participant is for (`role` in the configuration file, "Test participants and bridges" in docs/simulation-config.md). */
export type ParticipantRole = Open<'ecu' | 'test' | 'bridge'>;

export interface CheckParticipant extends FromLauncher {
  /** null if unreadable. */
  name: string | null;
  line: number | null;
  required: boolean | null;
  enabled: boolean | null;
  /**
   * Started by the user (`manual: true` in the configuration file, or `--manual`). Older launchers do not write it, so
   * false.
   */
  manual: boolean;
  step_ms: number | null;
  status: CheckStatus;
  /** Self-declared variables. null means unknown (not declared, left out, or unreadable); an empty array means none. */
  variables: Variable[] | null;
  /** How the ECU declared it exposes its variables. null if not declared, not checked, or from an older launcher. */
  control: ControlOffer | null;
  /** What the participant is for. null from an older launcher that does not write it (absent on an object built by hand). */
  role?: ParticipantRole | null;
}

const readCheckParticipant = (value: unknown, path: string, u?: Unreadable): CheckParticipant => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', nullable(string)),
    line: field(f, path, 'line', soft(nullable(integer), null, u)),
    required: field(f, path, 'required', lenient(nullable(boolean), null, u)),
    enabled: field(f, path, 'enabled', lenient(nullable(boolean), null, u)),
    manual: field(f, path, 'manual', soft(boolean, false, u)),
    step_ms: field(f, path, 'step_ms', lenient(nullable(number), null, u)),
    status: field(f, path, 'status', lenient(string, '', u)),
    variables: field(
      f,
      path,
      'variables',
      soft(nullable(u ? items(readVariable, u) : array(readVariable)), null, u),
    ),
    control: field(
      f,
      path,
      CONTROL_CHECK_KEY,
      soft(
        nullable((v, p) => readControlOffer(v, p, u)),
        null,
        u,
      ),
    ),
    role: field(f, path, 'role', soft(nullable(string), null, u)),
  });
};

export interface CheckNetwork extends FromLauncher {
  name: string | null;
  kind: string | null;
  /** Participant names in use (in configuration file order). */
  participants: string[];
}

const readCheckNetwork = (value: unknown, path: string, u?: Unreadable): CheckNetwork => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', lenient(nullable(string), null, u)),
    kind: field(f, path, 'kind', lenient(nullable(string), null, u)),
    participants: field(f, path, 'participants', items(string, u)),
  });
};

export type CheckOutcome = Open<'passed' | 'failed' | 'unreadable' | 'usage'>;

/** Result of `vehicle_sil_launch check --json` (format version 1). */
export interface CheckResult extends FromLauncher {
  file: string | null;
  result: CheckOutcome;
  /** Selected variant name when the configuration has variants (null on usage). */
  variant?: string | null;
  /** Available variant names when the configuration defines `variants:`. */
  variants?: string[];
  /** Configuration-level parameters, if any. */
  params?: CheckScenarioParam[];
  errors: number;
  warnings: number;
  notes: number;
  stop_at_ms: number | null;
  time_step_ms?: number | null;
  participants: CheckParticipant[];
  networks: CheckNetwork[];
  findings: Finding[];
  /** The scenario (only for a check with `--scenario`; null otherwise). */
  scenario: CheckScenario | null;
}

/**
 * The check inside a run result (`check` of `run --json`, of the `result` event and of `test --json`): the check result
 * without `participants` and `networks`. Only the check itself (the `check` event, `check --json`, `api/check`) carries
 * them; the `check` event of the same run comes before its result.
 */
export type RunCheck = Omit<CheckResult, 'participants' | 'networks'>;

/** The keys that a check result and the check of a run result share. */
const readCheckFields = (f: Fields, path: string, u?: Unreadable): RunCheck => {
  version(f, path, 'vehicle_sil_check', 2, u);
  return {
    file: field(f, path, 'file', soft(nullable(string), null, u)),
    result: field(f, path, 'result', lenient(string, '', u)),
    ...(f['variant'] === undefined
      ? {}
      : { variant: field(f, path, 'variant', soft(nullable(string), null, u)) }),
    ...(f['variants'] === undefined
      ? {}
      : { variants: field(f, path, 'variants', soft(items(string, u), [], u)) }),
    ...(f['params'] === undefined
      ? {}
      : {
          params: field(
            f,
            path,
            'params',
            soft(
              items((v, p) => readCheckScenarioParam(v, p, u), u),
              [],
              u,
            ),
          ),
        }),
    errors: field(f, path, 'errors', lenient(integer, 0, u)),
    warnings: field(f, path, 'warnings', lenient(integer, 0, u)),
    notes: field(f, path, 'notes', lenient(integer, 0, u)),
    stop_at_ms: field(f, path, 'stop_at_ms', soft(nullable(number), null, u)),
    ...(f['time_step_ms'] === undefined
      ? {}
      : { time_step_ms: field(f, path, 'time_step_ms', soft(nullable(number), null, u)) }),
    findings: field(
      f,
      path,
      'findings',
      items((v, p) => readFinding(v, p, u), u),
    ),
    scenario: field(
      f,
      path,
      'scenario',
      soft(
        nullable((v, p) => readCheckScenario(v, p, u)),
        null,
        u,
      ),
    ),
  };
};

/** Reads a check result. With u, part by part. */
export const readCheckResult = (value: unknown, path: string, u?: Unreadable): CheckResult => {
  const f = object(value, path);
  return withRaw(f, {
    ...readCheckFields(f, path, u),
    participants: field(
      f,
      path,
      'participants',
      items((v, p) => readCheckParticipant(v, p, u), u),
    ),
    networks: field(
      f,
      path,
      'networks',
      items((v, p) => readCheckNetwork(v, p, u), u),
    ),
  });
};

/** Reads the check of a run result (keys it does not name, such as participants from an older launcher, are in raw). */
export const readRunCheck = (value: unknown, path: string, u?: Unreadable): RunCheck => {
  const f = object(value, path);
  return withRaw(f, readCheckFields(f, path, u));
};

// --- Launcher: run result (same shape as run --json) ---------------------------------------------

export interface RunParticipant extends FromLauncher {
  name: string;
  required: boolean;
  enabled: boolean;
  /**
   * A participant the user started (or is to start). ended stays not_started (the joined event tells whether it
   * joined).
   */
  manual: boolean;
  ended: Open<'exited' | 'stopped' | 'killed' | 'not_started'>;
  exit_code: number | null;
  signal: string | null;
  left_processes: boolean;
  /** State of the connection to the ECU's variables at the start (null from older launchers, which do not write it). */
  control_link: ControlLink | null;
  /**
   * The file the participant's output was written to (`--log-dir`). null without `--log-dir`, for a participant that
   * was not started, or from an older launcher (absent on an object built by hand).
   */
  log?: string | null;
}

/**
 * State of the connection to the ECU's variables (the launcher's control links). The launcher's words appear only here
 * (unknown values pass through as strings, in case names are added or changed).
 * connected: variables can be read and written; no_hello: the ECU declared that it exposes variables but no hello
 * came; version_mismatch: the format versions differ; not_offered: the ECU has variables but did not declare that it
 * exposes them (--no-control, an older executable); none: not an ECU that exposes variables.
 */
export type ControlState = Open<
  'connected' | 'no_hello' | 'version_mismatch' | 'not_offered' | 'none'
>;

/** Name of the launcher event (state of the connection to the ECU's variables). */
export const CONTROL_EVENT = 'control_link';
/** Key (an object) for the variable interface's connection in participants[] of the launcher's result. */
export const CONTROL_RESULT_KEY = 'control_link';
/**
 * Field for the variable interface's connection in participants[] of the GUI server's summary (the event fields laid
 * over each other).
 */
export const CONTROL_SUMMARY_KEY = 'control_link';
/** Field in participants[] of the check result for how the ECU declared it exposes its variables. */
export const CONTROL_CHECK_KEY = 'control';

/** How the ECU declared it exposes its variables (participants[].control of the check). */
export interface ControlOffer extends FromLauncher {
  /** Transport (silkit for now). */
  transport: string;
  /** Format version of the messages. */
  wire_version: number | null;
  /** Revision of the format (null from a launcher that does not say). */
  wire_revision: number | null;
}

const readControlOffer = (value: unknown, path: string, u?: Unreadable): ControlOffer => {
  const f = object(value, path);
  return withRaw(f, {
    transport: field(f, path, 'transport', lenient(string, '', u)),
    wire_version: field(f, path, 'wire_version', soft(nullable(integer), null, u)),
    wire_revision: field(f, path, 'wire_revision', soft(nullable(integer), null, u)),
  });
};

/**
 * The launcher's control_link event and result (and control_link of a participant in the summary): how a participant's
 * variable interface is connected.
 */
export interface ControlLink extends FromLauncher {
  state: ControlState;
  /** connected: number of variables the ECU exposes. */
  variables: number | null;
  /** version_mismatch: the other side's format version. */
  version: number | null;
  /** Number of messages that arrived later than promised (result only; events lack it, so null). */
  late_messages: number | null;
}

export const readControlLink = (value: unknown, path: string, u?: Unreadable): ControlLink => {
  const f = object(value, path);
  return withRaw(f, {
    state: field(f, path, 'state', string),
    variables: field(f, path, 'variables', soft(nullable(integer), null, u)),
    version: field(f, path, 'version', soft(nullable(integer), null, u)),
    late_messages: field(f, path, 'late_messages', soft(nullable(integer), null, u)),
  });
};

const readRunParticipant = (value: unknown, path: string, u?: Unreadable): RunParticipant => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    required: field(f, path, 'required', lenient(boolean, true, u)),
    enabled: field(f, path, 'enabled', lenient(boolean, true, u)),
    manual: field(f, path, 'manual', soft(boolean, false, u)),
    ended: field(f, path, 'ended', lenient(string, '', u)),
    exit_code: field(f, path, 'exit_code', soft(nullable(integer), null, u)),
    signal: field(f, path, 'signal', soft(nullable(string), null, u)),
    left_processes: field(f, path, 'left_processes', soft(boolean, false, u)),
    control_link: field(
      f,
      path,
      CONTROL_RESULT_KEY,
      soft(
        nullable((v, p) => readControlLink(v, p, u)),
        null,
        u,
      ),
    ),
    log: field(f, path, 'log', soft(nullable(string), null, u)),
  });
};

/** Name of the run result (`result.result` of the `result` event). */
export type RunResultName = Open<
  | 'passed'
  | 'stopped'
  | 'incomplete'
  | 'failed'
  | 'interrupted'
  | 'check_failed'
  | 'unreadable'
  | 'setup_failed'
  | 'usage'
>;

/** Why the run ended (`result.end` of the `result` event). */
export type RunEnd = Open<'completed' | 'stopped' | 'interrupted' | 'failed' | 'setup_failed'>;

/**
 * The result's timing: how time advanced (the numbers are defined in "Running at a set speed (`speed`)" in
 * docs/simulation-run.md). null in the result when nothing was started, or from an older launcher. Each field is null
 * when it is missing or cannot be read.
 */
export interface RunTiming extends FromLauncher {
  /** Speed at the end. */
  speed: Speed;
  /** The controller's time step (ms). A step command is rounded up to a multiple of it. */
  time_step_ms: number | null;
  ecu_step_ms: number | null;
  /** Maximum by which an ECU step runs late because the time step is coarser than the ECU's step (ms). */
  step_delay_ms: number | null;
  late_tolerance_ms: number | null;
  sim_ms: number | null;
  /** Real time taken (including time spent paused). */
  wall_ms: number | null;
  actual_speed: number | null;
  /** Number of paced time steps. 0 means it ran as fast as possible (lateness not counted). */
  paced_steps: number | null;
  late_steps: number | null;
  max_late_ms: number | null;
  slipped_ms: number | null;
  late_ms: number | null;
  paused_ms: number | null;
}

const readRunTiming = (value: unknown, path: string, u?: Unreadable): RunTiming => {
  const f = object(value, path);
  const count = (key: string) => field(f, path, key, soft(nullable(number), null, u));
  return withRaw(f, {
    speed: field(f, path, 'speed', soft(readSpeed, null, u)),
    time_step_ms: count('time_step_ms'),
    ecu_step_ms: count('ecu_step_ms'),
    step_delay_ms: count('step_delay_ms'),
    late_tolerance_ms: count('late_tolerance_ms'),
    sim_ms: count('sim_ms'),
    wall_ms: count('wall_ms'),
    actual_speed: count('actual_speed'),
    paced_steps: count('paced_steps'),
    late_steps: count('late_steps'),
    max_late_ms: count('max_late_ms'),
    slipped_ms: count('slipped_ms'),
    late_ms: count('late_ms'),
    paused_ms: count('paused_ms'),
  });
};

// The traffic of the run result: "Network traffic (`traffic:`)" in docs/simulation-run.md. The words of not_counted
// and reason may change, so they are plain strings.

/** A participant of the run that the launcher does not know to be on a network (or on any network). */
export interface TrafficUnplaced extends FromLauncher {
  participant: string;
  /** Why (for example no_control_link, no_counters). */
  reason: string;
}

const readTrafficUnplaced = (value: unknown, path: string, u?: Unreadable): TrafficUnplaced => {
  const f = object(value, path);
  return withRaw(f, {
    participant: field(f, path, 'participant', string),
    reason: field(f, path, 'reason', lenient(string, '', u)),
  });
};

/** The counts of one participant on one network. */
export interface TrafficParticipant extends FromLauncher {
  name: string;
  counted: boolean;
  /** Why it was not counted (for example no_control_link, restarted, real_time); null when counted. */
  not_counted: string | null;
  /** Whether it runs in virtual time; null if its connection to the ECU variables did not connect. */
  virtual_time: boolean | null;
  /** Virtual time of the step whose counts were read (ms); null when not counted. */
  at_ms: number | null;
  /** Frames the port accepted for sending; null when not counted. */
  frames_sent: number | null;
  /** J1939 frames of other participants that the port delivered; null when not counted. */
  frames_received: number | null;
}

const readTrafficParticipant = (
  value: unknown,
  path: string,
  u?: Unreadable,
): TrafficParticipant => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    counted: field(f, path, 'counted', lenient(boolean, false, u)),
    not_counted: field(f, path, 'not_counted', soft(nullable(string), null, u)),
    virtual_time: field(f, path, 'virtual_time', soft(nullable(boolean), null, u)),
    at_ms: field(f, path, 'at_ms', soft(nullable(number), null, u)),
    frames_sent: field(f, path, 'frames_sent', soft(nullable(integer), null, u)),
    frames_received: field(f, path, 'frames_received', soft(nullable(integer), null, u)),
  });
};

/** The traffic on one network of the configuration file. */
export interface TrafficNetwork extends FromLauncher {
  /** The simulation's name of the network. */
  name: string;
  kind: string | null;
  /** Number of counted participants. */
  counted: number;
  /** How many counted participants sent one frame or more. */
  senders: number;
  /** How many counted participants received one frame or more. */
  receivers: number;
  /** true: sent frames arrived; false: a counted participant sent and none received them; null: cannot be decided. */
  delivered: boolean | null;
  /** Participants that may be on this network without the launcher knowing. */
  unplaced: TrafficUnplaced[];
  /** The participants known to be on the network, in configuration file order. */
  participants: TrafficParticipant[];
}

const readTrafficNetwork = (value: unknown, path: string, u?: Unreadable): TrafficNetwork => {
  const f = object(value, path);
  return withRaw(f, {
    name: field(f, path, 'name', string),
    kind: field(f, path, 'kind', soft(nullable(string), null, u)),
    counted: field(f, path, 'counted', lenient(integer, 0, u)),
    senders: field(f, path, 'senders', lenient(integer, 0, u)),
    receivers: field(f, path, 'receivers', lenient(integer, 0, u)),
    delivered: field(f, path, 'delivered', soft(nullable(boolean), null, u)),
    unplaced: field(
      f,
      path,
      'unplaced',
      items((v, p) => readTrafficUnplaced(v, p, u), u),
    ),
    participants: field(
      f,
      path,
      'participants',
      items((v, p) => readTrafficParticipant(v, p, u), u),
    ),
  });
};

/** `traffic` of the run result: whether J1939 frames arrived on each network. */
export interface RunTraffic extends FromLauncher {
  /** The virtual time at which the run ended; the counts are from steps that started before it (ms). */
  before_ms: number | null;
  /** Participants of the run that the launcher knows on no network. */
  unplaced: TrafficUnplaced[];
  /** Every network of the configuration file, in its order. */
  networks: TrafficNetwork[];
}

const readRunTraffic = (value: unknown, path: string, u?: Unreadable): RunTraffic => {
  const f = object(value, path);
  return withRaw(f, {
    before_ms: field(f, path, 'before_ms', soft(nullable(number), null, u)),
    unplaced: field(
      f,
      path,
      'unplaced',
      items((v, p) => readTrafficUnplaced(v, p, u), u),
    ),
    networks: field(
      f,
      path,
      'networks',
      items((v, p) => readTrafficNetwork(v, p, u), u),
    ),
  });
};

/** Result of `vehicle_sil_launch run --json` (format version 3). */
export interface RunResult extends FromLauncher {
  file: string | null;
  result: RunResultName;
  /** Why the run ended. null if nothing was started (the check failed, the file or the command line was wrong). */
  end: RunEnd | null;
  /** Whether the result is a success (the launcher's exit code is 0). false if it cannot be read. */
  ok: boolean;
  /** One English sentence that says what the result is. '' if it cannot be read (or the server shrank the result). */
  message: string;
  errors: number;
  warnings: number;
  notes: number;
  simulation: string | null;
  interrupted_by: string | null;
  /** How time advanced. null from older launchers, and when nothing was started. */
  timing: RunTiming | null;
  participants: RunParticipant[];
  findings: Finding[];
  /** The check of the run, without participants and networks (those are in the `check` event). */
  check: RunCheck | null;
  /** Result of the scenario (only for a run with `--scenario`; null otherwise). */
  scenario: ScenarioResult | null;
  /**
   * Whether J1939 frames arrived on each network. null if the simulation did not start, from an older launcher, or in
   * a result the server shrank (absent on an object built by hand).
   */
  traffic?: RunTraffic | null;
}

/**
 * Reads a run result. With u, part by part: a result the server shrank to fit its limits (only the short, non-nested
 * fields) is still read as a result (participants and findings become empty and go into the unreadable parts). ''
 * if the result's name cannot be read.
 */
export const readRunResult = (value: unknown, path: string, u?: Unreadable): RunResult => {
  const f = object(value, path);
  version(f, path, 'vehicle_sil_run', 3, u);
  return withRaw(f, {
    file: field(f, path, 'file', soft(nullable(string), null, u)),
    result: field(f, path, 'result', lenient(string, '', u)),
    end: field(f, path, 'end', soft(nullable(string), null, u)),
    ok: field(f, path, 'ok', lenient(boolean, false, u)),
    message: field(f, path, 'message', lenient(string, '', u)),
    errors: field(f, path, 'errors', lenient(integer, 0, u)),
    warnings: field(f, path, 'warnings', lenient(integer, 0, u)),
    notes: field(f, path, 'notes', lenient(integer, 0, u)),
    simulation: field(f, path, 'simulation', soft(nullable(string), null, u)),
    interrupted_by: field(f, path, 'interrupted_by', soft(nullable(string), null, u)),
    timing: field(
      f,
      path,
      'timing',
      soft(
        nullable((v, p) => readRunTiming(v, p, u)),
        null,
        u,
      ),
    ),
    participants: field(
      f,
      path,
      'participants',
      items((v, p) => readRunParticipant(v, p, u), u),
    ),
    findings: field(
      f,
      path,
      'findings',
      items((v, p) => readFinding(v, p, u), u),
    ),
    check: field(
      f,
      path,
      'check',
      soft(
        nullable((v, p) => readRunCheck(v, p, u)),
        null,
        u,
      ),
    ),
    scenario: field(
      f,
      path,
      'scenario',
      soft(
        nullable((v, p) => readScenarioResult(v, p, u)),
        null,
        u,
      ),
    ),
    traffic: field(
      f,
      path,
      'traffic',
      soft(
        nullable((v, p) => readRunTraffic(v, p, u)),
        null,
        u,
      ),
    ),
  });
};

// --- Launcher: progress events (one line of run --events) ----------------------------------------

/** Phases. They advance in this order; one may be skipped, but they never go back. */
export const PHASES = ['checking', 'starting', 'waiting', 'running', 'stopping', 'ended'] as const;
export type Phase = Open<(typeof PHASES)[number]>;

export type ParticipantState = Open<
  | 'disabled'
  | 'not_started'
  | 'started'
  /** Not started because the user starts this participant (instead of started). joined follows once it joins. */
  | 'manual'
  | 'joined'
  | 'failed'
  | 'ended'
  | 'stop_requested'
  | 'killed'
>;

interface EventBase extends FromLauncher {
  seq: number;
  /** Real time since the launcher started (ms). Some events lack it (the server passes them through without it). */
  t_ms: number | null;
  /**
   * Names of the fields that could not be read (prefixed with the event kind, as in `finding.code`). Absent if none.
   */
  unreadable?: string[];
}

export type LauncherEvent =
  | (EventBase & {
      event: 'hello';
      vehicle_sil_events: number;
      vehicle_sil: string;
      pid: number | null;
      file: string | null;
      arguments: string[];
    })
  | (EventBase & {
      event: 'run_start';
      id: number | null;
      run: string | null;
      start_paused?: boolean | null;
    })
  | (EventBase & { event: 'phase'; phase: Phase })
  | (EventBase & { event: 'check'; check: CheckResult | null })
  | (EventBase & { event: 'registry'; uri: string | null })
  | (EventBase & {
      event: 'control_server';
      address: string | null;
      tls: boolean | null;
      credentials: boolean | null;
    })
  | (EventBase & {
      event: 'participant';
      name: string;
      state: ParticipantState;
      pid: number | null;
      exit_code: number | null;
      signal: string | null;
      /**
       * failed: why it was counted as failed (left_simulation, process_ended, ended_before_start; more may be added).
       */
      reason: string | null;
      /** not_started: why it could not be started. failed: the text of that finding (if decided). */
      message: string | null;
      /** manual: the command that starts it, as one line to paste into this OS's shell (as the launcher wrote it). */
      command_line: string | null;
      /** manual: the directory to run that command in. */
      working_directory: string | null;
      /**
       * manual: environment variables to set when starting it (names and values). Only when the registry is not on a
       * loopback address (`{"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"}`). null if none.
       */
      environment: Record<string, string> | null;
    })
  | (EventBase & { event: 'log'; source: string; line: string })
  /** State of the connection to the ECU's variables (once per started participant, just before the start). */
  | (EventBase & { event: typeof CONTROL_EVENT; name: string; link: ControlLink })
  /**
   * Number of log lines the launcher could not write because the reader was slow (per source). Arrives at their
   * position.
   */
  | (EventBase & { event: 'log_dropped'; count: number; sources: Record<string, number> })
  | (EventBase & { event: 'finding'; finding: Finding })
  | (EventBase & { event: 'time' } & TimeReport)
  | (EventBase & { event: 'command' } & CommandReport)
  /** What the run accepts now (docs/simulation-events.md): written whenever that changes. */
  | (EventBase & { event: 'state' } & StateReport)
  /** The counts of a network that `--connect` connected (at most once a second for each network). */
  | (EventBase & { event: 'outside'; network: string; to_outside: number; from_outside: number })
  /** A scenario step started (status running) or was decided. */
  | (EventBase & { event: 'scenario_step'; step: ScenarioStep })
  | (EventBase & { event: 'result'; result: RunResult });

/**
 * The time event (and time of the summary): the virtual time the controller sees, and how it keeps up with real time.
 * Whether the simulation is paused, and the speed set, are in the state event (StateReport). Fields that are absent
 * or unreadable are null (the screen does not show null values).
 */
export interface TimeReport {
  /** Virtual time (ms; never decreases). */
  sim_ms: number;
  /** Actual speed over roughly the last second. null when it has run only briefly, or in an event written while paused. */
  actual_speed: number | null;
  /** Number of late time steps so far (the value if it ended now; 0 when running as fast as possible). */
  late_steps: number | null;
  /** Max lateness so far (ms). */
  max_late_ms: number | null;
  /** Total slip so far (ms). */
  slipped_ms: number | null;
  /** Current lateness of a time step that is past its deadline and has not started yet (ms; 0 if none). */
  late_ms: number | null;
}

export function readTimeFields(f: Fields, path: string, u?: Unreadable): TimeReport {
  const count = (key: string) => field(f, path, key, soft(nullable(number), null, u));
  return {
    sim_ms: field(f, path, 'sim_ms', number),
    actual_speed: count('actual_speed'),
    late_steps: count('late_steps'),
    max_late_ms: count('max_late_ms'),
    slipped_ms: count('slipped_ms'),
    late_ms: count('late_ms'),
  };
}

/** The command event (and last_command of the summary): whether the launcher accepted a command from stdin. */
export interface CommandReport {
  /** Name of the command (null for an unreadable line). */
  command: string | null;
  /** stdin: arrived as a line; eof: end of stdin. */
  source: Open<'stdin' | 'eof'>;
  accepted: boolean;
  /** Why it was not accepted (shown in English, unchanged). null if accepted. */
  message: string | null;
  /**
   * For an accepted step, the virtual time it actually advances (rounded up to a multiple of the time step). null
   * otherwise.
   */
  ms: number | null;
  /** Why it was not accepted, as a code that stays the same (an entry of `reason` in the launcher's documents). null if accepted. */
  reason: string | null;
  /**
   * The `id` the line had (the GUI server passes the `id` of POST api/time on), so an answer is tied to the command it
   * answers. null when the line had none, and from a launcher before `state`.
   */
  id: number | null;
  /**
   * For an accepted `step`, `run_until` and `pause` with a time: the virtual time at which the simulation pauses (null
   * otherwise, and from a launcher that does not write it).
   */
  at_ms: number | null;
  /** Monotonic time_epoch reported by the launcher for this command (omitted when absent). */
  time_epoch?: number;
}

/**
 * last_command of the summary: the event's fields and that event's seq.
 */
export type SummaryCommand = CommandReport & { seq: number };

export function readCommandFields(f: Fields, path: string, u?: Unreadable): CommandReport {
  const timeEpoch =
    f['time_epoch'] === undefined
      ? undefined
      : field(f, path, 'time_epoch', lenient(uint53, undefined, u));
  return {
    command: field(f, path, 'command', nullable(string)),
    source: field(f, path, 'source', soft(string, 'stdin', u)),
    accepted: field(f, path, 'accepted', boolean),
    message: field(f, path, 'message', soft(nullable(string), null, u)),
    ms: field(f, path, 'ms', soft(nullable(integer), null, u)),
    reason: field(f, path, 'reason', soft(nullable(string), null, u)),
    id: field(f, path, 'id', soft(nullable(integer), null, u)),
    at_ms: field(f, path, 'at_ms', soft(nullable(number), null, u)),
    ...(timeEpoch === undefined ? {} : { time_epoch: timeEpoch }),
  };
}

/**
 * A reason with an English sentence: the `caution` of an operation that is accepted with a warning (of the launcher's
 * `allowed`, and of the GUI server's `allowed.save`).
 */
export interface Caution {
  code: string;
  message: string;
}

/** Reads a `caution` object (`{code, message}`). */
export const readCaution: Reader<Caution> = (value, path) => {
  const c = object(value, path);
  return { code: field(c, path, 'code', string), message: field(c, path, 'message', string) };
};

/**
 * Whether the launcher accepts one operation now (an entry of `allowed` in the `state` event). `ok` says "it would
 * accept it", not "it would change something". The other keys of the entry (`min_ms`, `max_ms` of step, `min`, `max`
 * of speed) are in `raw`.
 */
export interface LauncherAllowedItem extends FromLauncher {
  ok: boolean;
  /** Why not: a code that stays the same. null if ok. */
  reason: string | null;
  /** Why not, in one English sentence. null if ok. */
  message: string | null;
  /** Accepted, with a warning. null if none. */
  caution: Caution | null;
}

const readLauncherAllowedItem: Reader<LauncherAllowedItem> = (value, path) => {
  const f = object(value, path);
  return withRaw(f, {
    ok: field(f, path, 'ok', boolean),
    reason: field(f, path, 'reason', soft(nullable(string), null)),
    message: field(f, path, 'message', soft(nullable(string), null)),
    caution: field(f, path, 'caution', soft(nullable(readCaution), null)),
  });
};

/**
 * One network that `--connect` connected to a real bus, as `outside[]` of the state event has it ("The state of the
 * link and the bus" in docs/simulation-events.md). The counts are in the `outside` event.
 */
export interface OutsideState extends FromLauncher {
  network: string;
  /** What `--connect` gave for the network. */
  target: string | null;
  /** The bridge (`bridge.<network>`). */
  participant: string | null;
  /** Ethernet: up, down or unknown; null before the bridge has said. */
  link: Open<'up' | 'down' | 'unknown'> | null;
  /** CAN: active, passive, bus-off or unknown; null for Ethernet, or before the bridge has said. */
  bus: Open<'active' | 'passive' | 'bus-off' | 'unknown'> | null;
  /** Frames went to the bus and nothing came from a device there for 10 s. */
  nothing_received: boolean;
  condition: Open<'ok' | 'interrupted' | 'degraded'>;
  /** Codes of why the condition is not ok, in the launcher's order (empty when it is). */
  reasons: string[];
}

const readOutsideState = (value: unknown, path: string, u?: Unreadable): OutsideState => {
  const f = object(value, path);
  return withRaw(f, {
    network: field(f, path, 'network', string),
    target: field(f, path, 'target', soft(nullable(string), null, u)),
    participant: field(f, path, 'participant', soft(nullable(string), null, u)),
    link: field(f, path, 'link', soft(nullable(string), null, u)),
    bus: field(f, path, 'bus', soft(nullable(string), null, u)),
    nothing_received: field(f, path, 'nothing_received', soft(boolean, false, u)),
    condition: field(f, path, 'condition', lenient(string, '', u)),
    reasons: field(f, path, 'reasons', soft(items(string, u), [], u)),
  });
};

/**
 * The state event: where the run stands and what it accepts now. The set of keys of `allowed` can grow.
 */
export interface StateReport {
  /** Goes up with each change: tells a newer state from the same one sent again. */
  rev: number;
  /** The phase (as in the phase event). */
  phase: string;
  /** Whether the simulation stands still. null if not written. */
  paused: boolean | null;
  /**
   * The virtual time (ms) at which it stands still. null while it does not, and while `paused` is true but the
   * simulation has not come to a stand yet (before it starts; a pause at a time that has passed, until the next step).
   */
  paused_at_ms: number | null;
  /** Exact virtual time (ns) at which it stands still, or null when not standing / omitted by older launchers. */
  paused_at_ns?: bigint | null;
  /** Whether the run waits before the step at time 0 (a run started paused with a Control Server). null if not written. */
  holding: boolean | null;
  /** Monotonic time_epoch incremented on virtual-time advance or resume (omitted when absent). */
  time_epoch?: number;
  /** The speed that was asked for. null before the launcher knows it. */
  speed: Speed;
  /** Whether the run keeps to its speed: not-paced, on-time or late. */
  pacing: Open<'not-paced' | 'on-time' | 'late'> | null;
  /** The stop requests the run has had, and the first source. */
  stop: { requests: number; by: string | null } | null;
  /** Whether the run plays a scenario. */
  scenario: boolean | null;
  /** Whether the scenario has passed and handed over to manual control. */
  handed_over?: boolean;
  /** Virtual time (ms) at which the scenario completed and handed over, or null. */
  scenario_over_at_ms?: number | null;
  /** The operations: pause, resume, step, speed, run_until, stop, write. */
  allowed: Record<string, LauncherAllowedItem>;
  /**
   * The networks that `--connect` connected, in the order of the bridges; empty without `--connect`, and in a run that
   * a `role: bridge` participant of the file connects (so it does not tell whether the run is connected outside).
   * The parsers always set it (empty from a launcher that does not write it); absent on an object built by hand.
   */
  outside?: OutsideState[];
}

export function readStateFields(f: Fields, path: string, u?: Unreadable): StateReport {
  const timeEpoch =
    f['time_epoch'] === undefined
      ? undefined
      : field(f, path, 'time_epoch', lenient(uint53, undefined, u));
  return {
    rev: field(f, path, 'rev', integer),
    phase: field(f, path, 'phase', lenient(string, '', u)),
    paused: field(f, path, 'paused', soft(nullable(boolean), null, u)),
    paused_at_ms: field(f, path, 'paused_at_ms', soft(nullable(number), null, u)),
    paused_at_ns: field(
      f,
      path,
      'paused_at_ns',
      soft(nullable(bigIntOn(f, 'paused_at_ns')), null, u),
    ),
    holding: field(f, path, 'holding', soft(nullable(boolean), null, u)),
    ...(timeEpoch === undefined ? {} : { time_epoch: timeEpoch }),
    speed: field(f, path, 'speed', soft(readSpeed, null, u)),
    pacing: field(f, path, 'pacing', soft(nullable(string), null, u)),
    stop: field(
      f,
      path,
      'stop',
      soft(
        nullable((v, p) => {
          const s = object(v, p);
          return {
            requests: field(s, p, 'requests', integer),
            by: field(s, p, 'by', nullable(string)),
          };
        }),
        null,
        u,
      ),
    ),
    scenario: field(f, path, 'scenario', soft(nullable(boolean), null, u)),
    handed_over: field(f, path, 'handed_over', soft(boolean, false, u)),
    scenario_over_at_ms: field(f, path, 'scenario_over_at_ms', soft(nullable(number), null, u)),
    allowed: field(f, path, 'allowed', lenient(record(readLauncherAllowedItem), {}, u)),
    outside: field(
      f,
      path,
      'outside',
      soft(
        items((v, p) => readOutsideState(v, p, u), u),
        [],
        u,
      ),
    ),
  };
}

/** The last state event, as the summary of the session keeps it: with that event's seq. */
export type SummaryState = StateReport & { seq: number | null };

/**
 * Reads one launcher event. An unknown event is null (skipped). If partly is true, reads part by part: an unreadable
 * field gets its default value and its name goes into unreadable (throws only when the core seq and event, or the core
 * fields of the event kind, cannot be read).
 */
export const readLauncherEvent = (
  value: unknown,
  path: string,
  partly = false,
): LauncherEvent | null => {
  const f = object(value, path);
  const kind = field(f, path, 'event', string);
  const u = partly ? new Unreadable(path, `${kind}.`) : undefined;
  const event = readEventFields(
    f,
    path,
    kind,
    {
      seq: field(f, path, 'seq', integer),
      t_ms: field(f, path, 't_ms', soft(nullable(number), null, u)),
    },
    u,
  );
  if (event && u && u.parts.length > 0) event.unreadable = u.parts;
  return event && withRaw(f, event);
};

function readEventFields(
  f: Fields,
  path: string,
  kind: string,
  base: EventBase,
  u?: Unreadable,
): LauncherEvent | null {
  switch (kind) {
    case 'hello':
      // The server detects and reports a format version mismatch. The screen uses only the readable fields
      return {
        ...base,
        event: kind,
        vehicle_sil_events: field(f, path, 'vehicle_sil_events', lenient(integer, 0, u)),
        vehicle_sil: field(f, path, 'vehicle_sil', lenient(string, '', u)),
        pid: field(f, path, 'pid', soft(nullable(integer), null, u)),
        file: field(f, path, 'file', soft(nullable(string), null, u)),
        arguments: field(f, path, 'arguments', soft(items(string, u), [], u)),
      };
    case 'run_start':
      return {
        ...base,
        event: kind,
        id: field(f, path, 'id', soft(nullable(integer), null, u)),
        run: field(f, path, 'run', soft(nullable(string), null, u)),
        start_paused: field(f, path, 'start_paused', soft(nullable(boolean), null, u)),
      };
    case 'phase':
      return { ...base, event: kind, phase: field(f, path, 'phase', string) };
    case 'check':
      // An unreadable check is null (reported as an unreadable part; the other events are still applied)
      return {
        ...base,
        event: kind,
        check: field(
          f,
          path,
          'check',
          lenient((v, p) => readCheckResult(v, p, u), null, u),
        ),
      };
    case 'registry':
      return { ...base, event: kind, uri: field(f, path, 'uri', soft(nullable(string), null, u)) };
    case 'control_server':
      return {
        ...base,
        event: kind,
        address: field(f, path, 'address', soft(nullable(string), null, u)),
        tls: field(f, path, 'tls', soft(nullable(boolean), null, u)),
        credentials: field(f, path, 'credentials', soft(nullable(boolean), null, u)),
      };
    case 'participant':
      return {
        ...base,
        event: kind,
        name: field(f, path, 'name', string),
        state: field(f, path, 'state', string),
        pid: field(f, path, 'pid', soft(nullable(integer), null, u)),
        exit_code: field(f, path, 'exit_code', soft(nullable(integer), null, u)),
        signal: field(f, path, 'signal', soft(nullable(string), null, u)),
        reason: field(f, path, 'reason', soft(nullable(string), null, u)),
        message: field(f, path, 'message', soft(nullable(string), null, u)),
        command_line: field(f, path, 'command_line', soft(nullable(string), null, u)),
        working_directory: field(f, path, 'working_directory', soft(nullable(string), null, u)),
        environment: field(f, path, 'environment', soft(nullable(record(string)), null, u)),
      };
    case 'log_dropped':
      return {
        ...base,
        event: kind,
        count: field(f, path, 'count', integer),
        sources: field(f, path, 'sources', record(integer)),
      };
    case CONTROL_EVENT:
      return {
        ...base,
        event: kind,
        name: field(f, path, 'name', string),
        link: readControlLink(f, path, u),
      };
    case 'log':
      return {
        ...base,
        event: kind,
        source: field(f, path, 'source', string),
        line: field(f, path, 'line', string),
      };
    case 'finding':
      // The finding's fields sit directly in the event line
      return { ...base, event: kind, finding: readFinding(f, path, u) };
    case 'time':
      return { ...base, event: kind, ...readTimeFields(f, path, u) };
    case 'command':
      return { ...base, event: kind, ...readCommandFields(f, path, u) };
    case 'state':
      return { ...base, event: kind, ...readStateFields(f, path, u) };
    case 'outside':
      return {
        ...base,
        event: kind,
        network: field(f, path, 'network', string),
        to_outside: field(f, path, 'to_outside', integer),
        from_outside: field(f, path, 'from_outside', integer),
      };
    case 'scenario_step':
      // The step's fields sit directly in the event line
      return { ...base, event: kind, step: readScenarioStepFields(f, path, u) };
    case 'result':
      return {
        ...base,
        event: kind,
        result: field(f, path, 'result', (v, p) => readRunResult(v, p, u)),
      };
    default:
      return null;
  }
}
