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
import type { WriteValue } from './variable-state';
import type { VariableRef } from './variables';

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

export function parseStagedParameters(writes: StagedParameterInput): ParsedStagedEntry[] {
  const entries: ParsedStagedEntry[] = [];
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
      if ('variable' in record && record['variable'] !== undefined) {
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
      entries.push({ key: `${ref.peer}.${ref.name}`, ref, value: rawValue });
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
    entries.push({ key: `${ref.peer}.${ref.name}`, ref, value: rawValue });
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
