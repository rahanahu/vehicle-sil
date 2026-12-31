// Pure, synchronous decision core for LaunchDraft (zero timers, zero Promises, zero Front, zero DOM).
// Owns atomic field invalidation, file/scenario confirmation, free-run exclusion, mutual-exclusion rules,
// real-time lock derivation, and canonical check/start request synthesis.
import { parseXlTargetValue, sameXlExpectation, validateXlExpectation } from './front-outside';
import { sameData } from './front-compose';
import { hasConnectTarget, readConnectSelection, type ConnectSelection } from './protocol/connect';
import { assertParameterMeta, parameterMetaFromCheck, parseStagedParameters } from './front-staged';
import {
  ActionError,
  readStartPaused,
  type Intent,
  type Reason,
  type StagedParameterInput,
  type XlExpectation,
} from './front-types';
import type {
  AfterScenario,
  CheckParticipant,
  CheckResult,
  CheckScenario,
  Open,
  ScenarioFile,
  ScenarioParamValue,
  Speed,
} from './protocol';
import { caseOptionsFor } from './scenario-params';
import type { WriteValue } from './variable-state';
import type { VariableRef } from './variable-data-types';

/** How a LaunchDraft determines and confirms its configuration file. */
export type LaunchFileMode = 'selector' | 'fixed' | 'server-default';

/** Whether LaunchDraft triggers `POST /api/check` automatically on edits or only on demand. */
export type LaunchCheckMode = 'on-demand' | 'auto';

/** Non-null speed value accepted as a preference or run intent speed. */
export type DraftSpeed = Exclude<Speed, null>;

/** Explicit user/policy configuration file selection state. */
export type FileSelection =
  | { readonly kind: 'unset' }
  | { readonly kind: 'explicit'; readonly file: string }
  | { readonly kind: 'cleared' };

/** Selected scenario path (relative to server root) or `null` when none is selected. */
export type ScenarioSelection = string | null;

/** Confirmation state of the draft's configuration file. */
export type DraftFileStatus =
  | 'confirmed'
  | 'loading'
  | 'error'
  | 'empty'
  | 'unselected'
  | 'cleared'
  | 'out-of-list'
  | 'unconfirmed';

/** Confirmation state of the draft's scenario selection. */
export type DraftScenarioStatus =
  'idle' | 'none' | 'confirmed' | 'loading' | 'error' | 'out-of-list' | 'unconfirmed';

/** State of the draft's latest configuration check. */
export type DraftCheckStatus = 'idle' | 'loading' | 'ready' | 'stale' | 'deferred' | 'error';

/**
 * Normalized Step-0 `role: parameter` write entry preserving dotted peer names
 * (never flattened to `"peer.name"` keys).
 */
export interface StagedParameterEntry {
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
}

/** Complete launch-draft field selection state (file-scoped + independent fields). */
export interface LaunchDraftSelection {
  readonly file: FileSelection;
  readonly variant: string | null;
  readonly scenario: ScenarioSelection;
  readonly case: string | null;
  readonly params: Readonly<Record<string, ScenarioParamValue>>;
  readonly after_scenario: AfterScenario;
  readonly record_after_fail_ms: number | null;
  readonly disable: readonly string[];
  readonly enable: readonly string[];
  readonly manual: readonly string[];
  readonly record: readonly string[];
  readonly record_events: boolean;
  readonly record_can: boolean;
  readonly can_max_bytes: number | null;
  readonly start_paused: boolean;
  readonly stop_at_ms: number | null;
  readonly late_tolerance_ms: number | null;
  readonly strict: boolean;
  readonly connect: Readonly<Record<string, ConnectSelection>>;
  /** Explicit Vector XL 4-tuple pins bound to `connect` entries on the active file (omitted from `POST api/check`). */
  readonly expect_xl: Readonly<Record<string, XlExpectation>>;
  readonly time_policy: Open<'realtime' | 'free'> | null;
  readonly freeRun: boolean;
  /** Step-0 ECU `role: parameter` writes (distinct from scenario `params`). */
  readonly parameters: readonly StagedParameterEntry[];
}

/** UI-supplied draft input validation flags (cleared automatically on file/scenario/case transitions). */
export interface LaunchDraftValidation {
  readonly stopAtInvalid?: boolean | undefined;
  readonly recordAfterFailInvalid?: boolean | undefined;
  readonly paramInvalid?: boolean | undefined;
}

/** Pure core state reduced by `reduceLaunchDraft()`. */
export interface LaunchDraftCoreState {
  readonly selection: LaunchDraftSelection;
  readonly validation: {
    readonly stopAtInvalid: boolean;
    readonly recordAfterFailInvalid: boolean;
    readonly paramInvalid: boolean;
  };
}

/** Atomic non-file, non-parameters patch accepted by `LaunchDraft.update()`. */
export interface LaunchDraftPatch {
  readonly variant?: string | null | undefined;
  readonly scenario?: ScenarioSelection | undefined;
  readonly case?: string | null | undefined;
  readonly params?: Readonly<Record<string, ScenarioParamValue>> | undefined;
  readonly after_scenario?: AfterScenario | undefined;
  readonly record_after_fail_ms?: number | null | undefined;
  readonly disable?: readonly string[] | undefined;
  readonly enable?: readonly string[] | undefined;
  readonly manual?: readonly string[] | undefined;
  readonly record?: readonly string[] | undefined;
  readonly record_events?: boolean | undefined;
  readonly record_can?: boolean | undefined;
  readonly can_max_bytes?: number | null | undefined;
  readonly start_paused?: boolean | undefined;
  readonly stop_at_ms?: number | null | undefined;
  readonly late_tolerance_ms?: number | null | undefined;
  readonly strict?: boolean | undefined;
  readonly connect?: Readonly<Record<string, ConnectSelection>> | undefined;
  readonly expect_xl?: Readonly<Record<string, XlExpectation>> | undefined;
  readonly time_policy?: Open<'realtime' | 'free'> | null | undefined;
  readonly freeRun?: boolean | undefined;
}

/** Optional explicit Vector XL pin passed to `LaunchDraft.setConnect()`. */
export interface SetConnectOptions {
  readonly expect_xl?: XlExpectation | null | undefined;
}

/** Discriminated action union accepted by `reduceLaunchDraft()`. */
export type LaunchDraftAction =
  | { readonly type: 'set-file'; readonly file: string }
  | { readonly type: 'clear-file' }
  | { readonly type: 'clear-file-scoped' }
  | { readonly type: 'update'; readonly patch: LaunchDraftPatch }
  | { readonly type: 'set-free-run'; readonly enabled: boolean }
  | {
      readonly type: 'set-connect';
      readonly network: string;
      readonly target: ConnectSelection;
      readonly expect_xl?: XlExpectation | null | undefined;
    }
  | { readonly type: 'stage-parameters'; readonly writes: StagedParameterInput }
  | {
      readonly type: 'clear-staged-parameters';
      readonly targets?: readonly (string | VariableRef)[] | undefined;
    }
  | { readonly type: 'set-validation'; readonly validation: LaunchDraftValidation }
  | { readonly type: 'reset'; readonly keepFile?: FileSelection | undefined };

/** Metadata for synchronous case and Step-0 validation. */
export interface LaunchDraftReduceContext {
  readonly checkScenario?: CheckScenario | null | undefined;
  /** Only from a check of the selected file. Unknown variables are checked at start. */
  readonly checkParticipants?: readonly CheckParticipant[] | undefined;
}

/** Result of `reduceLaunchDraft()`. */
export interface LaunchDraftReduceResult {
  readonly state: LaunchDraftCoreState;
  readonly changed: boolean;
  readonly fileChanged: boolean;
}

/** Snapshot of `GET /api/configs` list state. */
export type ConfigsListState =
  | {
      readonly status: 'idle' | 'loading';
      readonly files: readonly string[];
      readonly truncated: boolean;
      readonly error: null;
    }
  | {
      readonly status: 'loaded';
      readonly files: readonly string[];
      readonly truncated: boolean;
      readonly error: null;
    }
  | {
      readonly status: 'error';
      readonly files: readonly string[];
      readonly truncated: boolean;
      readonly error: ActionError;
    };

/** Snapshot of `GET /api/scenarios` list state for one configuration file. */
export type ScenariosListState =
  | {
      readonly status: 'idle' | 'loading';
      readonly file: string | null;
      readonly items: readonly ScenarioFile[];
      readonly truncated: boolean;
      readonly error: null;
    }
  | {
      readonly status: 'loaded';
      readonly file: string;
      readonly items: readonly ScenarioFile[];
      readonly truncated: boolean;
      readonly error: null;
    }
  | {
      readonly status: 'error';
      readonly file: string;
      readonly items: readonly ScenarioFile[];
      readonly truncated: boolean;
      readonly error: ActionError;
    };

/** Real-time lock summary derived from check results and outside connections. */
export interface RealTimeLockInfo {
  readonly locked: boolean;
  readonly because: readonly string[];
}

/** Speed limits used for validating preferred speed before sending. */
export interface SpeedLimitsInfo {
  readonly min: number;
  readonly max: number;
  readonly defaultSpeed: DraftSpeed;
  readonly fastest: boolean;
}

/** Canonical `POST /api/check` request (never contains `if_current` or Step-0 `parameters`). */
export interface CanonicalCheckRequest {
  readonly file: string;
  readonly intent: Intent;
  readonly key: string;
}

/** Canonical `front.run.start()` request (exact same canonical `intent` and `key` as `checkRequest`). */
export interface CanonicalStartRequest {
  readonly file: string;
  readonly intent: Intent;
  readonly expect_xl?: Readonly<Record<string, XlExpectation>>;
  readonly parameters?: readonly StagedParameterEntry[];
  readonly key: string;
}

/** Runtime context passed to `buildCanonicalLaunchRequest()`. */
export interface CanonicalLaunchBuildContext {
  readonly mode: LaunchFileMode;
  readonly fixedFile?: string | null | undefined;
  readonly configs: ConfigsListState;
  readonly scenarios: ScenariosListState;
  readonly statusFile: string | null;
  readonly preferredSpeed: DraftSpeed | null;
  readonly speedLimits: SpeedLimitsInfo;
  readonly checkResult?: CheckResult | null | undefined;
  /** Scenario path that produced `checkResult` (when known), preventing stale cross-scenario case validation. */
  readonly checkResultScenario?: string | null | undefined;
  readonly lastCheckedConnect?: Readonly<Record<string, ConnectSelection>> | undefined;
}

/** Result of `buildCanonicalLaunchRequest()`. */
export interface CanonicalLaunchBuildResult {
  readonly file: string | null;
  readonly fileStatus: DraftFileStatus;
  readonly scenario: string | null;
  readonly scenarioStatus: DraftScenarioStatus;
  readonly effectiveTimeLock: RealTimeLockInfo | null;
  readonly checkRequest: CanonicalCheckRequest | null;
  readonly startRequest: CanonicalStartRequest | null;
  readonly startRefusal: Reason | null;
  readonly blockingReasons: readonly Reason[];
}

/**
 * Single source of truth for scenario-scoped fields stripped when running without a scenario or in FreeRun.
 * Adding a new scenario-scoped field here automatically excludes it from both `checkRequest` and `startRequest`.
 */
export const SCENARIO_SCOPED_FIELDS = [
  'scenario',
  'case',
  'params',
  'after_scenario',
  'record_after_fail_ms',
] as const;

/**
 * Single source of truth for configuration-file-scoped fields invalidated atomically when the config file changes.
 * Adding a new file-scoped field here automatically resets it in `reduceLaunchDraft()`.
 */
export const FILE_SCOPED_FIELDS = [
  'variant',
  'scenario',
  'case',
  'params',
  'after_scenario',
  'disable',
  'enable',
  'manual',
  'record',
  'connect',
  'expect_xl',
  'parameters',
] as const;

/** Default empty validation state. */
export const DEFAULT_LAUNCH_DRAFT_VALIDATION: LaunchDraftCoreState['validation'] = Object.freeze({
  stopAtInvalid: false,
  recordAfterFailInvalid: false,
  paramInvalid: false,
});

/** Default empty launch draft selection. */
export const DEFAULT_LAUNCH_DRAFT_SELECTION: LaunchDraftSelection = Object.freeze({
  file: Object.freeze({ kind: 'unset' } as const),
  variant: null,
  scenario: null,
  case: null,
  params: Object.freeze({}),
  after_scenario: 'stop' as const,
  record_after_fail_ms: null,
  disable: Object.freeze([]),
  enable: Object.freeze([]),
  manual: Object.freeze([]),
  record: Object.freeze([]),
  record_events: false,
  record_can: false,
  can_max_bytes: null,
  start_paused: false,
  stop_at_ms: null,
  late_tolerance_ms: null,
  strict: false,
  connect: Object.freeze({}),
  expect_xl: Object.freeze({}),
  time_policy: null,
  freeRun: false,
  parameters: Object.freeze([]),
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStringList(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.length > 0 ? value : null;
}

function normalizeOptionalFiniteNumber(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeParams(
  params: Readonly<Record<string, ScenarioParamValue>>,
): Readonly<Record<string, ScenarioParamValue>> {
  const keys = Object.keys(params).sort();
  if (keys.length === 0) return DEFAULT_LAUNCH_DRAFT_SELECTION.params;
  const out: Record<string, ScenarioParamValue> = {};
  for (const key of keys) {
    const val = params[key];
    if (
      typeof val === 'string' ||
      typeof val === 'boolean' ||
      (typeof val === 'number' && Number.isFinite(val))
    ) {
      out[key] = val;
    }
  }
  return Object.freeze(out);
}

function normalizeConnect(
  connect: Readonly<Record<string, ConnectSelection>>,
): Readonly<Record<string, ConnectSelection>> {
  const entries: [string, ConnectSelection][] = [];
  for (const key of Object.keys(connect).sort()) {
    const target = connect[key];
    if (target === undefined || target === '' || target === 'none') continue;
    try {
      const value = readConnectSelection(target, `connect[${JSON.stringify(key)}]`);
      entries.push([key, typeof value === 'string' ? value : Object.freeze(value)]);
    } catch (error) {
      throw new ActionError('invalid-argument', String(error), 'refused');
    }
  }
  return entries.length === 0
    ? DEFAULT_LAUNCH_DRAFT_SELECTION.connect
    : Object.freeze(Object.fromEntries(entries));
}

function normalizeExpectXl(
  raw: Readonly<Record<string, XlExpectation>>,
  connect: Readonly<Record<string, ConnectSelection>>,
): Readonly<Record<string, XlExpectation>> {
  if (!isObject(raw)) {
    throw new ActionError('invalid-argument', 'expect_xl must be an object', 'refused');
  }
  const keys = Object.keys(raw).sort();
  const out: Record<string, XlExpectation> = {};
  let count = 0;
  for (const key of keys) {
    if (key.length === 0) {
      throw new ActionError(
        'invalid-argument',
        'expect_xl network keys must be non-empty',
        'refused',
      );
    }
    const validated = validateXlExpectation(raw[key]);
    if (validated === null) {
      throw new ActionError(
        'invalid-argument',
        `expect_xl['${key}'] must be a 4-tuple of uint32 integers`,
        'refused',
      );
    }
    const target = connect[key];
    if (target === undefined || parseXlTargetValue(target) === null) continue;
    out[key] = validated;
    count += 1;
  }
  return count === 0 ? DEFAULT_LAUNCH_DRAFT_SELECTION.expect_xl : Object.freeze(out);
}

function sameExpectXlMap(
  a: Readonly<Record<string, XlExpectation>>,
  b: Readonly<Record<string, XlExpectation>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => Object.hasOwn(b, k) && sameXlExpectation(a[k]!, b[k]!));
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameRecord<T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]));
}

function sameFileSelection(a: FileSelection, b: FileSelection): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'explicit' && b.kind === 'explicit') return a.file === b.file;
  return true;
}

function sameStagedParameters(
  a: readonly StagedParameterEntry[],
  b: readonly StagedParameterEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (entry, i) =>
        entry.peer === b[i]!.peer &&
        entry.name === b[i]!.name &&
        Object.is(entry.value, b[i]!.value),
    )
  );
}

function sameSelection(a: LaunchDraftSelection, b: LaunchDraftSelection): boolean {
  return (
    sameFileSelection(a.file, b.file) &&
    a.variant === b.variant &&
    a.scenario === b.scenario &&
    a.case === b.case &&
    sameRecord(a.params, b.params) &&
    a.after_scenario === b.after_scenario &&
    Object.is(a.record_after_fail_ms, b.record_after_fail_ms) &&
    sameStringArray(a.disable, b.disable) &&
    sameStringArray(a.enable, b.enable) &&
    sameStringArray(a.manual, b.manual) &&
    sameStringArray(a.record, b.record) &&
    a.record_events === b.record_events &&
    a.record_can === b.record_can &&
    Object.is(a.can_max_bytes, b.can_max_bytes) &&
    a.start_paused === b.start_paused &&
    Object.is(a.stop_at_ms, b.stop_at_ms) &&
    Object.is(a.late_tolerance_ms, b.late_tolerance_ms) &&
    a.strict === b.strict &&
    sameData(a.connect, b.connect) &&
    sameExpectXlMap(a.expect_xl, b.expect_xl) &&
    a.time_policy === b.time_policy &&
    a.freeRun === b.freeRun &&
    sameStagedParameters(a.parameters, b.parameters)
  );
}

function sameValidation(
  a: LaunchDraftCoreState['validation'],
  b: LaunchDraftCoreState['validation'],
): boolean {
  return (
    a.stopAtInvalid === b.stopAtInvalid &&
    a.recordAfterFailInvalid === b.recordAfterFailInvalid &&
    a.paramInvalid === b.paramInvalid
  );
}

/** Resets every field listed in `FILE_SCOPED_FIELDS` back to its default value (single source of truth). */
function resetFileScopedFields(
  selection: LaunchDraftSelection,
  nextFile: FileSelection,
): LaunchDraftSelection {
  const next: Record<string, unknown> = { ...selection, file: nextFile };
  for (const field of FILE_SCOPED_FIELDS) {
    next[field] = DEFAULT_LAUNCH_DRAFT_SELECTION[field];
  }
  return Object.freeze(next as unknown as LaunchDraftSelection);
}

function isCaseIncompatibleWithVariant(
  checkScenario: CheckScenario | null | undefined,
  scenarioCase: string | null,
  variant: string | null,
): boolean {
  if (!checkScenario || scenarioCase === null) return false;
  const options = caseOptionsFor(checkScenario, variant);
  if (options.length === 0) return false;
  const match = options.find((opt) => opt.name === scenarioCase);
  return match !== undefined && match.disabled;
}

/** Creates the initial `LaunchDraftCoreState`, applying optional initial fields atomically. */
export function createInitialLaunchDraftState(
  initial?: Partial<Omit<LaunchDraftSelection, 'file' | 'scenario' | 'parameters'>> & {
    readonly scenario?: ScenarioSelection | undefined;
    readonly parameters?: StagedParameterInput | undefined;
  },
  fixedFile?: string | null,
): LaunchDraftCoreState {
  const baseFile: FileSelection =
    fixedFile !== undefined && fixedFile !== null
      ? Object.freeze({ kind: 'explicit', file: fixedFile } as const)
      : DEFAULT_LAUNCH_DRAFT_SELECTION.file;
  let state: LaunchDraftCoreState = {
    selection: Object.freeze({ ...DEFAULT_LAUNCH_DRAFT_SELECTION, file: baseFile }),
    validation: DEFAULT_LAUNCH_DRAFT_VALIDATION,
  };
  if (!initial) return state;
  const { parameters, start_paused, ...rest } = initial;
  const patch: LaunchDraftPatch = { ...rest, start_paused };
  if (start_paused !== undefined || Object.keys(rest).length > 0) {
    state = reduceLaunchDraft(state, { type: 'update', patch }).state;
  }
  if (parameters !== undefined) {
    state = reduceLaunchDraft(state, { type: 'stage-parameters', writes: parameters }).state;
  }
  return state;
}

/**
 * Pure atomic reducer for `LaunchDraftCoreState`.
 * Enforces file-scoped invalidation (`FILE_SCOPED_FIELDS`), scenario->case->params dependency precedence,
 * variant->case revalidation when `context.checkScenario` is available, dotted-peer Step-0 parameter staging,
 * and automatic clearing of `paramInvalid` / `recordAfterFailInvalid` on file/scenario/case transitions.
 */
export function reduceLaunchDraft(
  state: LaunchDraftCoreState,
  action: LaunchDraftAction,
  context?: LaunchDraftReduceContext,
): LaunchDraftReduceResult {
  const prevSelection = state.selection;
  const prevValidation = state.validation;
  let nextSelection = prevSelection;
  let nextValidation = prevValidation;
  let fileChanged = false;

  switch (action.type) {
    case 'set-file': {
      if (typeof action.file !== 'string' || action.file.length === 0) {
        throw new ActionError('invalid-argument', 'file must be a non-empty string', 'refused');
      }
      const nextFile: FileSelection = Object.freeze({ kind: 'explicit', file: action.file });
      if (sameFileSelection(prevSelection.file, nextFile)) {
        return { state, changed: false, fileChanged: false };
      }
      fileChanged = true;
      nextSelection = resetFileScopedFields(prevSelection, nextFile);
      nextValidation = Object.freeze({
        ...prevValidation,
        paramInvalid: false,
        recordAfterFailInvalid: false,
      });
      break;
    }
    case 'clear-file': {
      const nextFile: FileSelection = Object.freeze({ kind: 'cleared' });
      if (sameFileSelection(prevSelection.file, nextFile)) {
        return { state, changed: false, fileChanged: false };
      }
      fileChanged = true;
      nextSelection = resetFileScopedFields(prevSelection, nextFile);
      nextValidation = Object.freeze({
        ...prevValidation,
        paramInvalid: false,
        recordAfterFailInvalid: false,
      });
      break;
    }
    case 'clear-file-scoped': {
      nextSelection = resetFileScopedFields(prevSelection, prevSelection.file);
      nextValidation = Object.freeze({
        ...prevValidation,
        paramInvalid: false,
        recordAfterFailInvalid: false,
      });
      break;
    }
    case 'set-free-run': {
      const enabled = Boolean(action.enabled);
      if (prevSelection.freeRun === enabled) {
        return { state, changed: false, fileChanged: false };
      }
      // Never auto-clear selection.scenario/case/params/after_scenario/record_after_fail_ms.
      nextSelection = Object.freeze({ ...prevSelection, freeRun: enabled });
      break;
    }
    case 'set-connect': {
      if (typeof action.network !== 'string' || action.network.length === 0) {
        throw new ActionError('invalid-argument', 'network must be a non-empty string', 'refused');
      }
      const copy = { ...prevSelection.connect };
      const expectCopy: Record<string, XlExpectation> = { ...prevSelection.expect_xl };
      if (action.target === 'none' || action.target === '') {
        delete copy[action.network];
        delete expectCopy[action.network];
      } else {
        copy[action.network] = action.target;
        if (action.expect_xl !== undefined && action.expect_xl !== null) {
          if (parseXlTargetValue(action.target) === null) {
            throw new ActionError(
              'invalid-argument',
              `expect_xl requires a Vector XL target (virtual:<n> or physical:<n>), got '${action.target}'`,
              'refused',
            );
          }
          const validated = validateXlExpectation(action.expect_xl);
          if (validated === null) {
            throw new ActionError(
              'invalid-argument',
              `expect_xl['${action.network}'] must be a 4-tuple of uint32 integers`,
              'refused',
            );
          }
          expectCopy[action.network] = validated;
        } else {
          // Changing or rewriting a target without an explicit new XL pin must never retain an old pin.
          delete expectCopy[action.network];
        }
      }
      const normalized = normalizeConnect(copy);
      const normalizedExpect = normalizeExpectXl(expectCopy, normalized);
      if (
        sameData(prevSelection.connect, normalized) &&
        sameExpectXlMap(prevSelection.expect_xl, normalizedExpect)
      ) {
        return { state, changed: false, fileChanged: false };
      }
      nextSelection = Object.freeze({
        ...prevSelection,
        connect: normalized,
        expect_xl: normalizedExpect,
      });
      break;
    }
    case 'stage-parameters': {
      const parsed = parseStagedParameters(action.writes, { allowDuplicates: true });
      const byKey = new Map<string, StagedParameterEntry>();
      for (const existing of prevSelection.parameters) {
        byKey.set(`${existing.peer}\u0000${existing.name}`, existing);
      }
      for (const entry of parsed) {
        const peer = context?.checkParticipants?.find((p) => p.name === entry.ref.peer);
        const variable = peer?.variables?.find((v) => v.name === entry.ref.name);
        if (variable) {
          const meta = parameterMetaFromCheck(variable.causality);
          const problem = assertParameterMeta(entry.key, meta);
          if (problem) throw problem;
        }
        byKey.set(
          `${entry.ref.peer}\u0000${entry.ref.name}`,
          Object.freeze({ peer: entry.ref.peer, name: entry.ref.name, value: entry.value }),
        );
      }
      const nextParams = Object.freeze([...byKey.values()]);
      if (sameStagedParameters(prevSelection.parameters, nextParams)) {
        return { state, changed: false, fileChanged: false };
      }
      nextSelection = Object.freeze({ ...prevSelection, parameters: nextParams });
      break;
    }
    case 'clear-staged-parameters': {
      if (prevSelection.parameters.length === 0) {
        return { state, changed: false, fileChanged: false };
      }
      if (action.targets === undefined) {
        nextSelection = Object.freeze({
          ...prevSelection,
          parameters: DEFAULT_LAUNCH_DRAFT_SELECTION.parameters,
        });
      } else {
        const refKeys = new Set<string>();
        const flatKeys = new Set<string>();
        for (const target of action.targets) {
          if (typeof target === 'string') {
            flatKeys.add(target);
          } else if (
            target &&
            typeof target === 'object' &&
            typeof target.peer === 'string' &&
            typeof target.name === 'string'
          ) {
            refKeys.add(`${target.peer}\u0000${target.name}`);
          }
        }
        const remaining = Object.freeze(
          prevSelection.parameters.filter(
            (entry) =>
              !refKeys.has(`${entry.peer}\u0000${entry.name}`) &&
              !flatKeys.has(`${entry.peer}.${entry.name}`),
          ),
        );
        if (sameStagedParameters(prevSelection.parameters, remaining)) {
          return { state, changed: false, fileChanged: false };
        }
        nextSelection = Object.freeze({ ...prevSelection, parameters: remaining });
      }
      break;
    }
    case 'set-validation': {
      const candidate = Object.freeze({
        stopAtInvalid: action.validation.stopAtInvalid ?? prevValidation.stopAtInvalid,
        recordAfterFailInvalid:
          action.validation.recordAfterFailInvalid ?? prevValidation.recordAfterFailInvalid,
        paramInvalid: action.validation.paramInvalid ?? prevValidation.paramInvalid,
      });
      if (sameValidation(prevValidation, candidate)) {
        return { state, changed: false, fileChanged: false };
      }
      nextValidation = candidate;
      break;
    }
    case 'reset': {
      const nextFile: FileSelection = action.keepFile ?? Object.freeze({ kind: 'cleared' });
      fileChanged = !sameFileSelection(prevSelection.file, nextFile);
      nextSelection = Object.freeze({ ...DEFAULT_LAUNCH_DRAFT_SELECTION, file: nextFile });
      nextValidation = DEFAULT_LAUNCH_DRAFT_VALIDATION;
      break;
    }
    case 'update': {
      const patch = action.patch;
      let variant = prevSelection.variant;
      let scenario = prevSelection.scenario;
      let scenarioCase = prevSelection.case;
      let params = prevSelection.params;
      let afterScenario = prevSelection.after_scenario;
      let paramInvalid = prevValidation.paramInvalid;
      let recordAfterFailInvalid = prevValidation.recordAfterFailInvalid;

      const hasVariant = 'variant' in patch && patch.variant !== undefined;
      const hasScenario = 'scenario' in patch && patch.scenario !== undefined;
      const hasCase = 'case' in patch && patch.case !== undefined;
      const hasParams = 'params' in patch && patch.params !== undefined;
      const hasAfterScenario = 'after_scenario' in patch && patch.after_scenario !== undefined;

      // Precedence 1: variant (revalidates current case if scenario does not change and case is not also replaced)
      const scenarioWillChange =
        hasScenario && normalizeOptionalString(patch.scenario) !== scenario;
      if (hasVariant) {
        const nextVariant = normalizeOptionalString(patch.variant);
        if (nextVariant !== variant) {
          variant = nextVariant;
          if (
            !scenarioWillChange &&
            !hasCase &&
            isCaseIncompatibleWithVariant(context?.checkScenario, scenarioCase, variant)
          ) {
            scenarioCase = null;
            params = DEFAULT_LAUNCH_DRAFT_SELECTION.params;
            paramInvalid = false;
            recordAfterFailInvalid = false;
          }
        }
      }

      // Precedence 2: scenario (clears case, params, paramInvalid, recordAfterFailInvalid; clearing resets after_scenario)
      if (hasScenario) {
        const nextScenario = normalizeOptionalString(patch.scenario);
        if (nextScenario !== scenario) {
          scenario = nextScenario;
          scenarioCase = null;
          params = DEFAULT_LAUNCH_DRAFT_SELECTION.params;
          paramInvalid = false;
          recordAfterFailInvalid = false;
          if (nextScenario === null) {
            afterScenario = 'stop';
          }
        }
      }

      // Precedence 3: case (clears params, paramInvalid, recordAfterFailInvalid; requires non-null scenario)
      if (hasCase) {
        const nextCase = scenario === null ? null : normalizeOptionalString(patch.case);
        if (nextCase !== scenarioCase) {
          scenarioCase = nextCase;
          params = DEFAULT_LAUNCH_DRAFT_SELECTION.params;
          paramInvalid = false;
          recordAfterFailInvalid = false;
        }
      }

      // Precedence 4: params (requires non-null scenario)
      if (hasParams) {
        params =
          scenario === null
            ? DEFAULT_LAUNCH_DRAFT_SELECTION.params
            : normalizeParams(patch.params!);
      }

      // Precedence 5: after_scenario (requires non-null scenario for 'pause')
      if (hasAfterScenario) {
        afterScenario = scenario === null ? 'stop' : patch.after_scenario!;
      }

      const nextConnect =
        'connect' in patch && patch.connect !== undefined
          ? normalizeConnect(patch.connect)
          : prevSelection.connect;
      const nextExpectXl = (() => {
        if ('expect_xl' in patch && patch.expect_xl !== undefined) {
          return normalizeExpectXl(patch.expect_xl, nextConnect);
        }
        if ('connect' in patch && patch.connect !== undefined) {
          const retained: Record<string, XlExpectation> = {};
          for (const [net, pin] of Object.entries(prevSelection.expect_xl)) {
            if (
              Object.hasOwn(nextConnect, net) &&
              nextConnect[net] === prevSelection.connect[net]
            ) {
              retained[net] = pin;
            }
          }
          return normalizeExpectXl(retained, nextConnect);
        }
        return prevSelection.expect_xl;
      })();

      const candidateSelection: LaunchDraftSelection = Object.freeze({
        file: prevSelection.file,
        variant,
        scenario,
        case: scenarioCase,
        params,
        after_scenario: afterScenario,
        record_after_fail_ms:
          'record_after_fail_ms' in patch && patch.record_after_fail_ms !== undefined
            ? normalizeOptionalFiniteNumber(patch.record_after_fail_ms)
            : prevSelection.record_after_fail_ms,
        disable:
          'disable' in patch && patch.disable !== undefined
            ? normalizeStringList(patch.disable)
            : prevSelection.disable,
        enable:
          'enable' in patch && patch.enable !== undefined
            ? normalizeStringList(patch.enable)
            : prevSelection.enable,
        manual:
          'manual' in patch && patch.manual !== undefined
            ? normalizeStringList(patch.manual)
            : prevSelection.manual,
        record:
          'record' in patch && patch.record !== undefined
            ? normalizeStringList(patch.record)
            : prevSelection.record,
        record_events:
          'record_events' in patch && patch.record_events !== undefined
            ? Boolean(patch.record_events)
            : prevSelection.record_events,
        record_can:
          'record_can' in patch && patch.record_can !== undefined
            ? Boolean(patch.record_can)
            : prevSelection.record_can,
        can_max_bytes:
          'can_max_bytes' in patch && patch.can_max_bytes !== undefined
            ? normalizeOptionalFiniteNumber(patch.can_max_bytes)
            : prevSelection.can_max_bytes,
        start_paused: readStartPaused(patch.start_paused, prevSelection.start_paused),
        stop_at_ms:
          'stop_at_ms' in patch && patch.stop_at_ms !== undefined
            ? normalizeOptionalFiniteNumber(patch.stop_at_ms)
            : prevSelection.stop_at_ms,
        late_tolerance_ms:
          'late_tolerance_ms' in patch && patch.late_tolerance_ms !== undefined
            ? normalizeOptionalFiniteNumber(patch.late_tolerance_ms)
            : prevSelection.late_tolerance_ms,
        strict:
          'strict' in patch && patch.strict !== undefined
            ? Boolean(patch.strict)
            : prevSelection.strict,
        connect: nextConnect,
        expect_xl: nextExpectXl,
        time_policy:
          'time_policy' in patch && patch.time_policy !== undefined
            ? patch.time_policy
            : prevSelection.time_policy,
        freeRun:
          'freeRun' in patch && patch.freeRun !== undefined
            ? Boolean(patch.freeRun)
            : prevSelection.freeRun,
        parameters: prevSelection.parameters,
      });

      const candidateValidation = Object.freeze({
        stopAtInvalid: prevValidation.stopAtInvalid,
        recordAfterFailInvalid,
        paramInvalid,
      });

      nextSelection = candidateSelection;
      nextValidation = candidateValidation;
      break;
    }
  }

  const changed =
    !sameSelection(prevSelection, nextSelection) || !sameValidation(prevValidation, nextValidation);
  if (!changed) {
    return { state, changed: false, fileChanged: false };
  }
  return {
    state: Object.freeze({ selection: nextSelection, validation: nextValidation }),
    changed: true,
    fileChanged,
  };
}

/**
 * Evaluates the confirmed configuration file and its status for `selector`, `fixed`, and `server-default` modes.
 * Never falls back to `statusFile` or `files[0]` in `selector` mode.
 */
export function evaluateFileStatus(
  mode: LaunchFileMode,
  configs: ConfigsListState,
  fileSelection: FileSelection,
  statusFile: string | null,
  fixedFile?: string | null,
): { readonly file: string | null; readonly status: DraftFileStatus } {
  if (mode === 'fixed') {
    const resolved = fixedFile ?? (fileSelection.kind === 'explicit' ? fileSelection.file : null);
    if (resolved !== null && resolved.length > 0) {
      return { file: resolved, status: 'confirmed' };
    }
    return { file: null, status: 'unselected' };
  }

  if (mode === 'server-default') {
    if (fileSelection.kind === 'explicit') {
      return { file: fileSelection.file, status: 'confirmed' };
    }
    if (fileSelection.kind === 'cleared') {
      return { file: null, status: 'cleared' };
    }
    if (statusFile !== null && statusFile.length > 0) {
      return { file: statusFile, status: 'confirmed' };
    }
    return { file: null, status: 'unselected' };
  }

  // mode === 'selector'
  if (configs.status === 'idle' || configs.status === 'loading') {
    return { file: null, status: 'loading' };
  }
  if (configs.status === 'error') {
    return { file: null, status: 'error' };
  }
  if (configs.files.length === 0) {
    if (configs.truncated && fileSelection.kind === 'explicit') {
      return { file: null, status: 'unconfirmed' };
    }
    return { file: null, status: 'empty' };
  }
  if (fileSelection.kind === 'unset') {
    return { file: null, status: 'unselected' };
  }
  if (fileSelection.kind === 'cleared') {
    return { file: null, status: 'cleared' };
  }
  if (configs.files.includes(fileSelection.file)) {
    return { file: fileSelection.file, status: 'confirmed' };
  }
  return { file: null, status: configs.truncated ? 'unconfirmed' : 'out-of-list' };
}

/**
 * Resolves the default `FileSelection` in selector mode (used by `initialFilePolicy: 'default'` and `resetToDefault()`).
 * On `truncated: true`:
 * - If `candidateFile` (`status.file ?? initial_file`) is listed -> `{ kind: 'explicit', file: candidateFile }` (`confirmed: true`).
 * - If `candidateFile` is non-null and absent -> `{ kind: 'explicit', file: candidateFile }` (`confirmed: false`, yields `fileStatus: 'unconfirmed'`); NEVER falls back to `files[0]`.
 * - If `candidateFile` is null -> returns `null` (NEVER auto-picks `files[0]`).
 */
export function resolveDefaultFileSelection(
  configs: ConfigsListState,
  candidateFile: string | null,
): { readonly selection: FileSelection; readonly confirmed: boolean } | null {
  if (configs.status !== 'loaded') return null;
  const candidate = candidateFile !== null && candidateFile.length > 0 ? candidateFile : null;
  if (candidate !== null) {
    if (configs.files.includes(candidate)) {
      return { selection: Object.freeze({ kind: 'explicit', file: candidate }), confirmed: true };
    }
    if (configs.truncated) {
      return { selection: Object.freeze({ kind: 'explicit', file: candidate }), confirmed: false };
    }
    if (configs.files.length > 0) {
      return {
        selection: Object.freeze({ kind: 'explicit', file: configs.files[0]! }),
        confirmed: true,
      };
    }
    return null;
  }
  if (configs.truncated || configs.files.length === 0) {
    return null;
  }
  return {
    selection: Object.freeze({ kind: 'explicit', file: configs.files[0]! }),
    confirmed: true,
  };
}

/**
 * Evaluates the effective scenario and its confirmation status.
 * When `freeRun` is `true` or `scenarioSelection` is `null`, returns `{ scenario: null, status: 'none' }`.
 * Never auto-clears an unconfirmed/missing/errored scenario into `'none'`.
 */
export function evaluateScenarioStatus(
  freeRun: boolean,
  scenarios: ScenariosListState,
  scenarioSelection: ScenarioSelection,
): { readonly scenario: string | null; readonly status: DraftScenarioStatus } {
  if (freeRun || scenarioSelection === null) {
    return { scenario: null, status: 'none' };
  }
  if (scenarios.status === 'idle') {
    return { scenario: null, status: 'idle' };
  }
  if (scenarios.status === 'loading') {
    return { scenario: null, status: 'loading' };
  }
  if (scenarios.status === 'error') {
    return { scenario: null, status: 'error' };
  }
  if (scenarios.items.some((item) => item.path === scenarioSelection)) {
    return { scenario: scenarioSelection, status: 'confirmed' };
  }
  return { scenario: null, status: scenarios.truncated ? 'unconfirmed' : 'out-of-list' };
}

/** Extracts `RealTimeLockInfo` from a `CheckResult`'s `raw.time_lock`, or `null` if absent. */
export function extractTimeLock(check: CheckResult | null | undefined): RealTimeLockInfo | null {
  const rawLock = check?.raw?.['time_lock'];
  if (!isObject(rawLock)) return null;
  const locked = rawLock['locked'] === true;
  const rawBecause = rawLock['because'];
  const because: string[] = [];
  if (Array.isArray(rawBecause)) {
    const seen = new Set<string>();
    for (const entry of rawBecause) {
      if (typeof entry === 'string' && entry.length > 0 && !seen.has(entry)) {
        seen.add(entry);
        because.push(entry);
      }
    }
  }
  return Object.freeze({ locked, because: Object.freeze(because) });
}

/**
 * Computes effective real-time lock status from the current draft selection and latest same-file check result
 * without oscillating when `connect` or `time_policy` is edited.
 */
export function resolveEffectiveTimeLock(
  selection: Pick<LaunchDraftSelection, 'connect' | 'time_policy'>,
  checkResult: CheckResult | null | undefined,
  lastCheckedConnect: Readonly<Record<string, ConnectSelection>> = {},
): RealTimeLockInfo | null {
  const checkLock = extractTimeLock(checkResult);
  const active = (connect: Readonly<Record<string, ConnectSelection>>) =>
    Object.keys(connect).filter((net) => hasConnectTarget(connect[net]));
  const activeConnectNetworks = active(selection.connect).sort();
  const removedConnect = new Set(
    active(lastCheckedConnect).filter((net) => !hasConnectTarget(selection.connect[net])),
  );
  // Under realtime/default policy, any remaining external lock cause from check.raw.time_lock.because
  // (including a role: bridge observed under a prior time_policy: 'free' check) re-locks immediately.
  const remainingFromCheck =
    checkLock !== null ? checkLock.because.filter((entry) => !removedConnect.has(entry)) : [];
  const mergedBecause = [...new Set<string>([...remainingFromCheck, ...activeConnectNetworks])];

  if (selection.time_policy === 'free') {
    return mergedBecause.length > 0
      ? Object.freeze({ locked: false, because: Object.freeze(mergedBecause) })
      : null;
  }

  if (mergedBecause.length > 0 || (checkLock?.locked === true && checkLock.because.length === 0)) {
    return Object.freeze({ locked: true, because: Object.freeze(mergedBecause) });
  }
  return null;
}

/** Checks whether a `DraftSpeed` is valid under the given `min`/`max`/`fastest` speed limits. */
export function isSpeedWithinLimits(
  speed: DraftSpeed,
  limits: { readonly min: number; readonly max: number; readonly fastest: boolean },
): boolean {
  if (speed === 'max') return limits.fastest;
  return (
    typeof speed === 'number' &&
    Number.isFinite(speed) &&
    speed >= limits.min &&
    speed <= limits.max
  );
}

export function launchSpeedRefusal(
  speed: DraftSpeed | null,
  limits: SpeedLimitsInfo,
): Reason | null {
  if (speed === null || isSpeedWithinLimits(speed, limits)) return null;
  return {
    code: 'invalid-speed',
    message:
      speed === 'max'
        ? 'fastest speed ("max") is not permitted by current speed limits'
        : `preferred speed ${speed} is outside [${limits.min}, ${limits.max}]`,
  };
}

function fileStatusRefusal(
  status: DraftFileStatus,
  selection: FileSelection,
  configs: ConfigsListState,
): Reason | null {
  const name = selection.kind === 'explicit' ? selection.file : null;
  switch (status) {
    case 'confirmed':
      return null;
    case 'loading':
      return { code: 'configs-loading', message: 'configuration list is still loading' };
    case 'error':
      return {
        code: 'configs-error',
        message:
          configs.status === 'error' ? configs.error.message : 'failed to load configuration list',
      };
    case 'empty':
      return { code: 'no-configs', message: 'no simulation configuration files are available' };
    case 'unselected':
      return { code: 'file-unselected', message: 'select a configuration file before starting' };
    case 'cleared':
      return {
        code: 'file-cleared',
        message:
          'configuration file selection was cleared: select a configuration file before starting',
      };
    case 'out-of-list':
      return {
        code: 'file-not-listed',
        message: `configuration file '${name ?? ''}' is not in the server's simulation list`,
      };
    case 'unconfirmed':
      return {
        code: 'file-unconfirmed',
        message: `configuration file '${name ?? ''}' could not be confirmed because the configuration list is truncated`,
      };
  }
}

function scenarioStatusRefusal(
  status: DraftScenarioStatus,
  scenarioSelection: ScenarioSelection,
  scenarios: ScenariosListState,
): Reason | null {
  switch (status) {
    case 'none':
    case 'confirmed':
      return null;
    case 'idle':
      return {
        code: 'scenarios-not-loaded',
        message: 'scenario list has not been loaded yet for the selected configuration file',
      };
    case 'loading':
      return { code: 'scenarios-loading', message: 'scenario list is still loading' };
    case 'error':
      return {
        code: 'scenarios-error',
        message:
          scenarios.status === 'error' ? scenarios.error.message : 'failed to load scenario list',
      };
    case 'out-of-list':
      return {
        code: 'scenario-not-listed',
        message: `scenario '${scenarioSelection ?? ''}' is not in the scenario list for this configuration`,
      };
    case 'unconfirmed':
      return {
        code: 'scenario-unconfirmed',
        message: `scenario '${scenarioSelection ?? ''}' could not be confirmed because the scenario list is truncated`,
      };
  }
}

/**
 * Single canonical builder for `checkRequest`, `startRequest`, `blockingReasons`, and `startRefusal`.
 * Enforces all free-run (`SCENARIO_SCOPED_FIELDS`), mutual-exclusion (`start_paused`, `stop_at_ms`,
 * `can_max_bytes`, Step-0 `parameters`), real-time lock speed omission, speed limit validation,
 * and variant-case compatibility rules in one place.
 */
export function buildCanonicalLaunchRequest(
  state: LaunchDraftCoreState,
  ctx: CanonicalLaunchBuildContext,
): CanonicalLaunchBuildResult {
  const { selection, validation } = state;
  const fileEval = evaluateFileStatus(
    ctx.mode,
    ctx.configs,
    selection.file,
    ctx.statusFile,
    ctx.fixedFile,
  );
  const scenariosForFile: ScenariosListState =
    fileEval.file !== null &&
    ctx.scenarios.status !== 'idle' &&
    ctx.scenarios.file !== fileEval.file
      ? Object.freeze({
          status: 'idle',
          file: null,
          items: Object.freeze([]),
          truncated: false,
          error: null,
        })
      : ctx.scenarios;
  const scenarioEval = evaluateScenarioStatus(
    selection.freeRun,
    scenariosForFile,
    selection.scenario,
  );
  const effectiveScenario = scenarioEval.scenario;
  const hasStaticCheckScenario =
    !selection.freeRun &&
    effectiveScenario === null &&
    selection.scenario === null &&
    (ctx.checkResultScenario === undefined || ctx.checkResultScenario === null) &&
    ctx.checkResult?.scenario !== null &&
    ctx.checkResult?.scenario !== undefined;
  const hasActiveScenario = effectiveScenario !== null || hasStaticCheckScenario;
  const effectiveTimeLock = resolveEffectiveTimeLock(
    selection,
    ctx.checkResult,
    ctx.lastCheckedConnect,
  );
  const timeLocked = effectiveTimeLock?.locked === true;

  const blockingReasons: Reason[] = [];
  const fileRefusal = fileStatusRefusal(fileEval.status, selection.file, ctx.configs);
  if (fileRefusal) blockingReasons.push(fileRefusal);

  const scenarioRefusal = scenarioStatusRefusal(
    scenarioEval.status,
    selection.scenario,
    ctx.scenarios,
  );
  if (scenarioRefusal) blockingReasons.push(scenarioRefusal);

  // Case compatibility validation against check.result (when scenario is active and checkResult matches that scenario)
  const checkMatchesScenario =
    ctx.checkResultScenario === undefined || ctx.checkResultScenario === effectiveScenario;
  if (
    effectiveScenario !== null &&
    selection.case !== null &&
    checkMatchesScenario &&
    ctx.checkResult?.scenario?.cases &&
    ctx.checkResult.scenario.cases.length > 0
  ) {
    const options = caseOptionsFor(ctx.checkResult.scenario, selection.variant);
    const match = options.find((opt) => opt.name === selection.case);
    if (!match) {
      blockingReasons.push({
        code: 'case-not-listed',
        message: `case '${selection.case}' is not defined in scenario '${effectiveScenario}'`,
      });
    } else if (match.disabled) {
      blockingReasons.push({
        code: 'case-incompatible',
        message: `case '${selection.case}' is not available for variant '${selection.variant ?? ''}'`,
      });
    }
  }

  // Mutual exclusion: a scenario run cannot start paused (libs/launch/src/request/request.cpp)
  if (hasActiveScenario && selection.start_paused) {
    blockingReasons.push({
      code: 'start-paused-with-scenario',
      message: 'a scenario run cannot start paused',
    });
  }

  // Mutual exclusion: Step-0 parameters cannot be staged when running a scenario
  if (hasActiveScenario && selection.parameters.length > 0) {
    blockingReasons.push({
      code: 'staged-parameters-with-scenario',
      message: 'Step-0 parameters cannot be staged when running a scenario',
    });
  }

  // Validation flags: mask paramInvalid and recordAfterFailInvalid when effectiveScenario === null;
  // mask stopAtInvalid when after_scenario === 'pause' omits stop_at_ms.
  const pauseAfter = effectiveScenario !== null && selection.after_scenario === 'pause';
  if (validation.stopAtInvalid && !pauseAfter) {
    blockingReasons.push({
      code: 'invalid-stop-at',
      message: 'stop_at_ms value is invalid',
    });
  }
  if (effectiveScenario !== null && validation.recordAfterFailInvalid) {
    blockingReasons.push({
      code: 'invalid-record-after-fail',
      message: 'record_after_fail_ms value is invalid',
    });
  }
  if (effectiveScenario !== null && validation.paramInvalid) {
    blockingReasons.push({
      code: 'invalid-scenario-param',
      message: 'one or more scenario parameter values are invalid',
    });
  }

  const speedRefusal = launchSpeedRefusal(ctx.preferredSpeed, ctx.speedLimits);
  if (speedRefusal) blockingReasons.push(speedRefusal);
  const speedForIntent = timeLocked || speedRefusal ? null : ctx.preferredSpeed;

  // Build canonical Intent (always omits `if_current` and Step-0 `parameters`)
  const rawIntent: Record<string, unknown> = {};
  if (selection.disable.length > 0) rawIntent['disable'] = [...selection.disable];
  if (selection.enable.length > 0) rawIntent['enable'] = [...selection.enable];
  if (selection.manual.length > 0) rawIntent['manual'] = [...selection.manual];
  if (selection.variant !== null) rawIntent['variant'] = selection.variant;

  // Populate scenario-scoped fields before the single-source-of-truth SCENARIO_SCOPED_FIELDS strip below.
  if (effectiveScenario !== null) rawIntent['scenario'] = effectiveScenario;
  if (selection.case !== null) rawIntent['case'] = selection.case;
  if (Object.keys(selection.params).length > 0) rawIntent['params'] = { ...selection.params };
  if (selection.after_scenario === 'pause') rawIntent['after_scenario'] = 'pause';
  if (selection.record_after_fail_ms !== null) {
    rawIntent['record_after_fail_ms'] = selection.record_after_fail_ms;
  }

  if (selection.record.length > 0) rawIntent['record'] = [...selection.record];
  if (selection.record_events) rawIntent['record_events'] = true;
  if (selection.record_can) {
    rawIntent['record_can'] = true;
    if (selection.can_max_bytes !== null) rawIntent['can_max_bytes'] = selection.can_max_bytes;
  }
  if (speedForIntent !== null) rawIntent['speed'] = speedForIntent;
  if (selection.start_paused) rawIntent['start_paused'] = true;
  if (!pauseAfter && selection.stop_at_ms !== null) rawIntent['stop_at_ms'] = selection.stop_at_ms;
  if (selection.late_tolerance_ms !== null) {
    rawIntent['late_tolerance_ms'] = selection.late_tolerance_ms;
  }
  if (selection.strict) rawIntent['strict'] = true;
  if (Object.keys(selection.connect).length > 0) rawIntent['connect'] = { ...selection.connect };
  if (selection.time_policy !== null) rawIntent['time_policy'] = selection.time_policy;

  // Single source of truth: strip every SCENARIO_SCOPED_FIELDS key when effectiveScenario === null.
  if (effectiveScenario === null) {
    for (const field of SCENARIO_SCOPED_FIELDS) {
      delete rawIntent[field];
    }
  }

  const intent = rawIntent as Intent;
  const canBuildCheck =
    fileEval.status === 'confirmed' &&
    fileEval.file !== null &&
    (scenarioEval.status === 'none' || scenarioEval.status === 'confirmed') &&
    !(effectiveScenario !== null && validation.paramInvalid);

  const key = canBuildCheck ? JSON.stringify({ file: fileEval.file, intent }) : null;
  const checkRequest: CanonicalCheckRequest | null =
    canBuildCheck && key !== null ? Object.freeze({ file: fileEval.file!, intent, key }) : null;

  const activeExpectXl = normalizeExpectXl(selection.expect_xl, selection.connect);
  const hasExpectXl = Object.keys(activeExpectXl).length > 0;
  const startRefusal = blockingReasons[0] ?? null;
  const startRequest: CanonicalStartRequest | null =
    checkRequest !== null && startRefusal === null
      ? Object.freeze({
          file: checkRequest.file,
          intent: checkRequest.intent,
          ...(hasExpectXl ? { expect_xl: activeExpectXl } : {}),
          ...(!hasActiveScenario && selection.parameters.length > 0
            ? { parameters: selection.parameters }
            : {}),
          key: checkRequest.key,
        })
      : null;

  return Object.freeze({
    file: fileEval.file,
    fileStatus: fileEval.status,
    scenario: effectiveScenario,
    scenarioStatus: scenarioEval.status,
    effectiveTimeLock,
    checkRequest,
    startRequest,
    startRefusal,
    blockingReasons: Object.freeze(blockingReasons),
  });
}
