// Pure Step-0 parameter parsing, merging, and metadata validation helpers. Internal module.
// Global `stageParameters` / `clearStagedParameters` / `stagedParameters` APIs were removed in v0.13.0:
// Step-0 parameters are scoped per `front.run.start(..., { parameters })` call.
import {
  ActionError,
  type RunState,
  type StagedParameterInput,
  type VariableWrite,
} from './front-types';
import { refOf } from './front-variable';
import type { CheckResult } from './protocol';
import type { SessionView } from './session-state';
import { validateVariableNumber, type WriteValue } from './variable-state';
import type { VariableInfo, VariablePeer, VariableRef } from './variables';

export interface ParsedStagedEntry {
  readonly key: string;
  readonly ref: VariableRef;
  readonly value: WriteValue;
}

export interface ParameterMeta {
  readonly role: string;
  readonly writable: boolean;
}

export function parameterMetaFromCheck(role: string): ParameterMeta {
  return { role, writable: role === 'input' || role === 'parameter' };
}

export function isVariableScalar(value: unknown): value is WriteValue {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

const FORBIDDEN_PARAM_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function parseStagedParameters(
  writes: StagedParameterInput,
  options?: { readonly allowDuplicates?: boolean },
): ParsedStagedEntry[] {
  const allowDuplicates = options?.allowDuplicates === true;
  const entries: ParsedStagedEntry[] = [];
  const seen = new Set<string>();
  const recordEntry = (ref: VariableRef, value: WriteValue) => {
    const id = `${ref.peer}\u0000${ref.name}`;
    if (!allowDuplicates && seen.has(id)) {
      throw new ActionError(
        'invalid-argument',
        `duplicate staged parameter '${ref.peer}.${ref.name}'`,
        'refused',
      );
    }
    seen.add(id);
    entries.push({ key: `${ref.peer}.${ref.name}`, ref, value });
  };
  if (Array.isArray(writes)) {
    for (const item of writes) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new ActionError(
          'invalid-argument',
          'each staged parameter entry must be an object with { peer, name, value } or { variable, value }',
          'refused',
        );
      }
      const record = item as Record<string, unknown>;
      const rawValue = record['value'];
      if (!isVariableScalar(rawValue)) {
        throw new ActionError(
          'invalid-argument',
          'staged parameter value must be a finite number, boolean, or string',
          'refused',
        );
      }
      let ref: VariableRef;
      const hasVariable = 'variable' in record && record['variable'] !== undefined;
      const hasPeerOrName =
        ('peer' in record && record['peer'] !== undefined) ||
        ('name' in record && record['name'] !== undefined);
      if (hasVariable && hasPeerOrName) {
        throw new ActionError(
          'invalid-argument',
          'staged parameter entry cannot specify both variable and peer/name',
          'refused',
        );
      }
      if (hasVariable) {
        if (typeof record['variable'] !== 'string') {
          throw new ActionError(
            'invalid-argument',
            'staged parameter variable must be a "ECU.variable" string',
            'refused',
          );
        }
        ref = refOf(record['variable']);
      } else {
        const peer = record['peer'];
        const name = record['name'];
        if (
          typeof peer !== 'string' ||
          peer.length === 0 ||
          typeof name !== 'string' ||
          name.length === 0
        ) {
          throw new ActionError(
            'invalid-argument',
            'staged parameter entry requires non-empty peer and name strings (or variable)',
            'refused',
          );
        }
        ref = { peer, name };
      }
      if (FORBIDDEN_PARAM_KEYS.has(ref.peer) || FORBIDDEN_PARAM_KEYS.has(ref.name)) {
        throw new ActionError(
          'invalid-argument',
          `invalid staged parameter key '${ref.peer}.${ref.name}'`,
          'refused',
        );
      }
      recordEntry(ref, rawValue);
    }
    return entries;
  }
  if (typeof writes !== 'object' || writes === null) {
    throw new ActionError(
      'invalid-argument',
      'parameters expects a Record<string, WriteValue> or readonly VariableWrite[]',
      'refused',
    );
  }
  for (const [rawKey, rawValue] of Object.entries(writes as Record<string, unknown>)) {
    const ref = refOf(rawKey);
    if (FORBIDDEN_PARAM_KEYS.has(ref.peer) || FORBIDDEN_PARAM_KEYS.has(ref.name)) {
      throw new ActionError(
        'invalid-argument',
        `invalid staged parameter key '${rawKey}'`,
        'refused',
      );
    }
    if (!isVariableScalar(rawValue)) {
      throw new ActionError(
        'invalid-argument',
        `value for '${rawKey}' must be a finite number, boolean, or string`,
        'refused',
      );
    }
    recordEntry(ref, rawValue);
  }
  return entries;
}

/** Merges base and override `StagedParameterInput` values (last write wins per `(peer, name)`). */
export function mergeStagedParameters(
  base?: StagedParameterInput,
  override?: StagedParameterInput,
): readonly VariableWrite[] | undefined {
  if (base === undefined && override === undefined) return undefined;
  const byKey = new Map<string, ParsedStagedEntry>();
  if (base !== undefined) {
    for (const entry of parseStagedParameters(base)) {
      byKey.set(`${entry.ref.peer}\u0000${entry.ref.name}`, entry);
    }
  }
  if (override !== undefined) {
    for (const entry of parseStagedParameters(override)) {
      byKey.set(`${entry.ref.peer}\u0000${entry.ref.name}`, entry);
    }
  }
  if (byKey.size === 0) return undefined;
  return [...byKey.values()].map((entry) => ({
    peer: entry.ref.peer,
    name: entry.ref.name,
    value: entry.value,
  }));
}

export function assertParameterMeta(
  key: string,
  meta: ParameterMeta,
  outcome: 'refused' | 'unknown' = 'refused',
  detail?: unknown,
): ActionError | null {
  if (!meta.writable || meta.role !== 'parameter') {
    return new ActionError(
      'not-parameter',
      `'${key}' has role '${meta.role}' and cannot be staged for t=0 (only writable role: parameter variables can be staged)`,
      outcome,
      [],
      detail,
    );
  }
  return null;
}

/** Validates one staged parameter value against its live `VariableInfo` (type, enum items, min/max). */
export function validateStagedParameterValue(
  key: string,
  info: VariableInfo,
  value: WriteValue,
  outcome: 'refused' | 'unknown' = 'unknown',
  detail?: unknown,
): { readonly value: WriteValue } | { readonly error: ActionError } {
  const invalid = (code: 'invalid-argument' | 'out-of-range', message: string) => ({
    error: new ActionError(code, message, outcome, [], detail),
  });
  switch (info.type) {
    case 'bool':
      if (typeof value !== 'boolean') {
        return invalid('invalid-argument', `staged parameter '${key}' expects a boolean value`);
      }
      return { value };
    case 'integer':
    case 'real': {
      if (typeof value !== 'number') {
        return invalid(
          'invalid-argument',
          `staged parameter '${key}' expects a ${info.type} number`,
        );
      }
      const checked = validateVariableNumber(info, value);
      if ('value' in checked) return { value: checked.value };
      switch (checked.problem) {
        case 'not-integer':
          return invalid(
            'invalid-argument',
            `staged parameter '${key}' expects a safe integer value`,
          );
        case 'below':
          return invalid(
            'out-of-range',
            `staged parameter '${key}' value ${value} is below minimum ${info.min}`,
          );
        case 'above':
          return invalid(
            'out-of-range',
            `staged parameter '${key}' value ${value} is above maximum ${info.max}`,
          );
        case 'invalid-range':
          return invalid('out-of-range', `staged parameter '${key}' has an invalid declared range`);
        default:
          return invalid('invalid-argument', `staged parameter '${key}' expects a finite number`);
      }
    }
    case 'enum': {
      const items = info.enum ?? [];
      if (typeof value === 'string') {
        if (!items.some((item) => item.name === value)) {
          return invalid(
            'invalid-argument',
            `staged parameter '${key}' value '${value}' is not a declared enum item`,
          );
        }
        return { value };
      }
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || !items.some((item) => item.value === value)) {
          return invalid(
            'invalid-argument',
            `staged parameter '${key}' value ${value} is not a declared enum item`,
          );
        }
        const checked = validateVariableNumber(info, value);
        if ('problem' in checked) {
          return invalid(
            checked.problem === 'below' ||
              checked.problem === 'above' ||
              checked.problem === 'invalid-range'
              ? 'out-of-range'
              : 'invalid-argument',
            `staged parameter '${key}' value ${value} is out of range`,
          );
        }
        return { value: checked.value };
      }
      return invalid(
        'invalid-argument',
        `staged parameter '${key}' expects a declared enum name or integer value`,
      );
    }
    default:
      return invalid(
        'invalid-argument',
        `staged parameter '${key}' has unsupported variable type '${info.type}'`,
      );
  }
}

function describeIneligiblePeer(
  entry: ParsedStagedEntry,
  peer: VariablePeer | undefined,
  session: SessionView | null,
): string {
  const name = entry.ref.peer;
  const checkParticipant = session?.check?.participants.find((p) => p.name === name);
  const runParticipant = session?.participants.find((p) => p.name === name);
  if (checkParticipant?.enabled === false || runParticipant?.state === 'disabled') {
    return `staged parameter '${entry.key}' cannot be written: participant '${name}' is disabled and not eligible for Step-0 initial parameters`;
  }
  if (checkParticipant?.role === 'optional') {
    return `staged parameter '${entry.key}' cannot be written: participant '${name}' is optional (only required controllable ECUs are eligible for Step-0 initial parameters)`;
  }
  const controlState = runParticipant?.controlLink?.state;
  if (
    controlState === 'not_offered' ||
    controlState === 'none' ||
    controlState === 'version_mismatch'
  ) {
    return `staged parameter '${entry.key}' cannot be written: participant '${name}' is not controllable (${controlState}) and not eligible for Step-0 initial parameters`;
  }
  if (peer) {
    return `staged parameter '${entry.key}' cannot be written: participant '${name}' is not eligible for Step-0 initial parameters (only required controllable ECUs are eligible)`;
  }
  return `staged parameter '${entry.key}' cannot be written: participant '${name}' is not an eligible Step-0 initial-parameter target in this run`;
}

/**
 * Validates every staged parameter against the authoritative `initial.ready` peer catalog before
 * any `POST api/write` is sent. Checks `step0_eligible === true` FIRST so ineligible/optional/
 * disabled/non-existent peers are never misclassified as `unknown-variable`.
 */
export function validateStagedBatchForRun(
  entries: readonly ParsedStagedEntry[],
  peers: readonly VariablePeer[],
  session: SessionView | null,
  detail: Record<string, unknown>,
):
  | { readonly grouped: Record<string, Record<string, WriteValue>> }
  | { readonly error: ActionError } {
  const peerByName = new Map<string, VariablePeer>();
  for (const peer of peers) {
    peerByName.set(peer.name, peer);
  }
  const grouped: Record<string, Record<string, WriteValue>> = {};
  for (const entry of entries) {
    const peer = peerByName.get(entry.ref.peer);
    if (!peer || !peer.step0_eligible) {
      return {
        error: new ActionError(
          'not-step0-target',
          describeIneligiblePeer(entry, peer, session),
          'unknown',
          [],
          {
            ...detail,
            peer: entry.ref.peer,
            variable: entry.ref.name,
            eligible: false,
          },
        ),
      };
    }
    const info = peer.variables.find((v) => v.name === entry.ref.name);
    if (!info) {
      return {
        error: new ActionError(
          'unknown-variable',
          `staged parameter '${entry.key}' is not in this run: check the ECU and variable name`,
          'unknown',
          [],
          detail,
        ),
      };
    }
    const metaErr = assertParameterMeta(entry.key, info, 'unknown', detail);
    if (metaErr) return { error: metaErr };
    const valChecked = validateStagedParameterValue(
      entry.key,
      info,
      entry.value,
      'unknown',
      detail,
    );
    if ('error' in valChecked) return { error: valChecked.error };
    const peerWrites = (grouped[entry.ref.peer] ??= {});
    peerWrites[entry.ref.name] = valChecked.value;
  }
  return { grouped };
}

/** Bounded file/variant cache of variable role metadata observed from `front.check()`. */
export class CheckMetadataCache {
  private readonly maxFiles = 16;
  private readonly byFile = new Map<string, Map<string, ParameterMeta>>();

  record(result: CheckResult, fallbackFile?: string | null): void {
    const file = result.file ?? fallbackFile;
    if (!file) return;
    const fileKey = JSON.stringify([file, result.variant ?? null]);
    const map = new Map<string, ParameterMeta>();
    let hasAny = false;
    for (const participant of result.participants) {
      if (!participant.name || !participant.variables) continue;
      for (const v of participant.variables) {
        hasAny = true;
        map.set(`${participant.name}\u0000${v.name}`, parameterMetaFromCheck(v.causality));
      }
    }
    if (!hasAny) return;
    this.byFile.delete(fileKey);
    this.byFile.set(fileKey, map);
    while (this.byFile.size > this.maxFiles) {
      const oldest = this.byFile.keys().next().value;
      if (oldest === undefined) break;
      this.byFile.delete(oldest);
    }
  }

  lookup(file: string | null, variant: string | undefined, ref: VariableRef): ParameterMeta | null {
    if (!file) return null;
    return (
      this.byFile
        .get(JSON.stringify([file, variant ?? null]))
        ?.get(`${ref.peer}\u0000${ref.name}`) ?? null
    );
  }

  clear(): void {
    this.byFile.clear();
  }
}

export function isActiveRunState(run: RunState): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

export function isRunBusy(run: RunState): boolean {
  return isActiveRunState(run) || run === 'stopping';
}
