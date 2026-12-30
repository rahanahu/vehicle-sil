import { fmtMs } from './format.ts';
import { t } from './i18n.ts';
import type { Translator } from './i18n.ts';
import { FORMAT, KNOWN, SUPPORTED_FORMATS, isNum, isObject, knows } from './types.ts';
import type {
  AvailabilityGap,
  RawAvailabilityDropped,
  RawAvailabilityEntry,
  RawCanEvidence,
  RawCanEvidenceSignal,
  RawComparison,
  RawEcuEvent,
  RawFailed,
  RawFailedCompared,
  RawFailedCondition,
  RawFailedWrite,
  RawLimits,
  RawPeerGeneration,
  RawScenario,
  RawSeries,
  RawSeriesGap,
  RawStep,
  RawTimeline,
  RawWatch,
  ScalarValue,
  SeriesGap,
  SeriesModel,
  TimelineAvailabilityState,
  TimelineEventsRecording,
  TimelineNetworkKind,
  VehicleSilTimelineCanLogMeta,
  VehicleSilTimelineFault,
} from './types.ts';

export type ReadTimelineResult =
  { timeline: RawTimeline; error?: undefined } | { error: string; timeline?: undefined };

const SUPPORTED_FORMAT_LABEL = SUPPORTED_FORMATS.join(' / ');
const VALID_NETWORK_KINDS = new Set<string>(['can', 'lin', 'ethernet']);
const VALID_AVAILABILITY_STATES = new Set<string>(['active', 'inactive', 'unknown']);
const VALID_AVAILABILITY_REASONS = new Set<string>([
  'mismatch',
  'not_reported',
  'no_sample_yet',
  'no_sample_in_window',
  'no_value_since_availability',
  'disconnected',
]);
const VALID_TRANSITIONS = new Set<string>(['changed', 'rising', 'falling']);
const VALID_TRANSITION_REASONS = new Set<string>([
  'mismatch',
  'no_prior_sample',
  'no_new_sample_at_time',
  'generation_reset',
  'sequence_gap',
  'disconnected',
  'non_finite',
]);
const CAN_EVIDENCE_TIME_KEYS = ['at_ms', 'started_at_ms', 'observable_at_ms', 'ack_at_ms'] as const;
const CAN_EVIDENCE_INT_BOUNDS: readonly (readonly [string, number])[] = [
  ['can_id', 0x1fffffff],
  ['pgn', 0x3ffff],
  ['sa', 255],
  ['da', 255],
];
const CAN_EVIDENCE_SEQ_KEYS = ['seq', 'first_seq', 'last_seq'] as const;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function fieldPath(...parts: readonly string[]): string {
  return parts.join('.');
}

function isStrictInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function validateFiniteNumber(v: unknown): number | null {
  if (!isNum(v)) return null;
  return v === 0 ? 0 : v;
}

function validateNonNegFiniteNumber(v: unknown): number | null {
  if (!isNum(v) || v < 0) return null;
  return v === 0 ? 0 : v;
}

function validateNullableScalar(
  v: unknown,
): { ok: true; value: number | boolean | null } | { ok: false } {
  if (v === null || v === undefined) return { ok: true, value: null };
  if (typeof v === 'boolean') return { ok: true, value: v };
  if (isNum(v)) return { ok: true, value: v === 0 ? 0 : v };
  return { ok: false };
}

type NormalizeResult<T> = { value: T; errorField?: undefined } | { errorField: string };

function normalizeComparisons(
  rawList: readonly unknown[],
  prefix: string,
): NormalizeResult<RawComparison[]> {
  const out: RawComparison[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const rawExp = rawList[i];
    const itemPath = `${prefix}[${i}]`;
    if (!isObject(rawExp)) return { errorField: itemPath };
    const exp: Record<string, unknown> = { ...rawExp };
    if (!hasOwn(exp, 'op') || typeof exp['op'] !== 'string') {
      return { errorField: fieldPath(itemPath, 'op') };
    }
    const valRes = validateNullableScalar(hasOwn(exp, 'value') ? exp['value'] : null);
    if (!valRes.ok) return { errorField: fieldPath(itemPath, 'value') };
    exp['value'] = valRes.value;

    const tolRaw = hasOwn(exp, 'tolerance') ? exp['tolerance'] : null;
    if (tolRaw === null || tolRaw === undefined) {
      exp['tolerance'] = null;
    } else {
      const tol = validateFiniteNumber(tolRaw);
      if (tol === null) return { errorField: fieldPath(itemPath, 'tolerance') };
      exp['tolerance'] = tol;
    }

    if (hasOwn(exp, 'variable')) {
      if (exp['variable'] === null || exp['variable'] === undefined) {
        delete exp['variable'];
      } else if (typeof exp['variable'] !== 'string') {
        return { errorField: fieldPath(itemPath, 'variable') };
      }
    }
    out.push(exp as RawComparison);
  }
  return { value: out };
}

function normalizeCanEvidence(rawCe: unknown, prefix: string): NormalizeResult<RawCanEvidence> {
  if (!isObject(rawCe)) return { errorField: prefix };
  const ce: Record<string, unknown> = { ...rawCe };
  for (const reqStr of ['network', 'kind'] as const) {
    if (!hasOwn(ce, reqStr) || typeof ce[reqStr] !== 'string') {
      return { errorField: fieldPath(prefix, reqStr) };
    }
  }
  if (
    !hasOwn(ce, 'matched_count') ||
    !isStrictInt(ce['matched_count']) ||
    ce['matched_count'] < 0
  ) {
    return { errorField: fieldPath(prefix, 'matched_count') };
  }
  if (ce['matched_count'] === 0) ce['matched_count'] = 0;
  if (!hasOwn(ce, 'signals') || !Array.isArray(ce['signals'])) {
    return { errorField: fieldPath(prefix, 'signals') };
  }

  for (const tkey of CAN_EVIDENCE_TIME_KEYS) {
    if (hasOwn(ce, tkey)) {
      if (ce[tkey] === null || ce[tkey] === undefined) {
        delete ce[tkey];
      } else {
        const val = validateNonNegFiniteNumber(ce[tkey]);
        if (val === null) return { errorField: fieldPath(prefix, tkey) };
        ce[tkey] = val;
      }
    }
  }
  if (hasOwn(ce, 'started_at_ms') && hasOwn(ce, 'at_ms') && ce['started_at_ms'] === ce['at_ms']) {
    delete ce['started_at_ms'];
  }

  if (hasOwn(ce, 'message')) {
    if (ce['message'] === null || ce['message'] === undefined) {
      delete ce['message'];
    } else if (typeof ce['message'] !== 'string') {
      return { errorField: fieldPath(prefix, 'message') };
    }
  }
  if (hasOwn(ce, 'extended')) {
    if (ce['extended'] === null || ce['extended'] === undefined) {
      delete ce['extended'];
    } else if (typeof ce['extended'] !== 'boolean') {
      return { errorField: fieldPath(prefix, 'extended') };
    }
  }
  for (const [ikey, maxVal] of CAN_EVIDENCE_INT_BOUNDS) {
    if (hasOwn(ce, ikey)) {
      if (ce[ikey] === null || ce[ikey] === undefined) {
        delete ce[ikey];
      } else if (!isStrictInt(ce[ikey]) || ce[ikey] < 0 || ce[ikey] > maxVal) {
        return { errorField: fieldPath(prefix, ikey) };
      } else if (ce[ikey] === 0) {
        ce[ikey] = 0;
      }
    }
  }
  for (const skey of CAN_EVIDENCE_SEQ_KEYS) {
    if (hasOwn(ce, skey)) {
      if (ce[skey] === null || ce[skey] === undefined) {
        delete ce[skey];
      } else if (!isStrictInt(ce[skey]) || ce[skey] < 1) {
        return { errorField: fieldPath(prefix, skey) };
      }
    }
  }

  const rawSignals = ce['signals'] as unknown[];
  const normSignals: RawCanEvidenceSignal[] = [];
  for (let sidx = 0; sidx < rawSignals.length; sidx++) {
    const rawSig = rawSignals[sidx];
    const sigPath = `${fieldPath(prefix, 'signals')}[${sidx}]`;
    if (!isObject(rawSig)) return { errorField: sigPath };
    const sig: Record<string, unknown> = { ...rawSig };
    for (const sf of ['name', 'expected', 'actual', 'state'] as const) {
      if (!hasOwn(sig, sf) || typeof sig[sf] !== 'string') {
        return { errorField: fieldPath(sigPath, sf) };
      }
    }
    if (!hasOwn(sig, 'matched') || typeof sig['matched'] !== 'boolean') {
      return { errorField: fieldPath(sigPath, 'matched') };
    }
    normSignals.push(sig as RawCanEvidenceSignal);
  }
  ce['signals'] = normSignals;
  return { value: ce as RawCanEvidence };
}

function normalizeFailureObject(
  rawFail: Record<string, unknown>,
  rawWatch: RawStep['watch'],
  prefix: string,
): NormalizeResult<RawFailed> {
  const out: Record<string, unknown> = { ...rawFail };
  if (hasOwn(out, 'at_ms') && out['at_ms'] !== null && out['at_ms'] !== undefined) {
    const atMs = validateFiniteNumber(out['at_ms']);
    if (atMs === null) return { errorField: fieldPath(prefix, 'at_ms') };
    out['at_ms'] = atMs;
  }
  if (
    hasOwn(out, 'code') &&
    out['code'] !== null &&
    out['code'] !== undefined &&
    typeof out['code'] !== 'string'
  ) {
    return { errorField: fieldPath(prefix, 'code') };
  }

  const watchConds =
    isObject(rawWatch) && Array.isArray(rawWatch.conditions) ? rawWatch.conditions : [];

  const normConds: RawFailedCondition[] = [];
  if (hasOwn(out, 'conditions') && out['conditions'] !== undefined) {
    const rawConds = out['conditions'];
    const condsPath = fieldPath(prefix, 'conditions');
    if (!Array.isArray(rawConds)) return { errorField: condsPath };
    const seenCondIndices = new Set<number>();
    for (let cidx = 0; cidx < rawConds.length; cidx++) {
      const rawFc = rawConds[cidx];
      const fcPath = `${condsPath}[${cidx}]`;
      if (!isObject(rawFc)) return { errorField: fcPath };
      const fc: Record<string, unknown> = { ...rawFc };

      let condIdx: number;
      if (!hasOwn(fc, 'condition') || fc['condition'] === undefined) {
        condIdx = cidx;
        fc['condition'] = condIdx;
      } else {
        const condRaw = fc['condition'];
        if (!isStrictInt(condRaw) || condRaw < 0) {
          return { errorField: fieldPath(fcPath, 'condition') };
        }
        condIdx = condRaw === 0 ? 0 : condRaw;
        fc['condition'] = condIdx;
      }
      if (seenCondIndices.has(condIdx)) {
        return { errorField: fieldPath(fcPath, 'condition') };
      }
      seenCondIndices.add(condIdx);

      const wc =
        condIdx >= 0 && condIdx < watchConds.length && isObject(watchConds[condIdx])
          ? watchConds[condIdx]
          : null;

      let rawActual: unknown;
      if (!hasOwn(fc, 'actual')) {
        rawActual = hasOwn(fc, 'value') ? fc['value'] : null;
      } else {
        rawActual = fc['actual'];
      }
      delete fc['value'];
      const actualRes = validateNullableScalar(rawActual);
      if (!actualRes.ok) return { errorField: fieldPath(fcPath, 'actual') };
      fc['actual'] = actualRes.value;

      if (
        hasOwn(fc, 'variable') &&
        fc['variable'] !== null &&
        fc['variable'] !== undefined &&
        typeof fc['variable'] !== 'string'
      ) {
        return { errorField: fieldPath(fcPath, 'variable') };
      }
      if (typeof fc['variable'] !== 'string' && wc && typeof wc.variable === 'string') {
        fc['variable'] = wc.variable;
      }

      if (hasOwn(fc, 'expected') && fc['expected'] !== undefined) {
        const expPath = fieldPath(fcPath, 'expected');
        if (!Array.isArray(fc['expected'])) return { errorField: expPath };
        const expRes = normalizeComparisons(fc['expected'], expPath);
        if (expRes.errorField !== undefined) return expRes;
        fc['expected'] = expRes.value;
      } else if (wc && Array.isArray(wc.compare)) {
        const expRes = normalizeComparisons(wc.compare, fieldPath(fcPath, 'expected'));
        if (expRes.errorField !== undefined) return expRes;
        fc['expected'] = expRes.value;
      }

      if (hasOwn(fc, 'sample_ms') && fc['sample_ms'] !== null && fc['sample_ms'] !== undefined) {
        const sampleMs = validateFiniteNumber(fc['sample_ms']);
        if (sampleMs === null) return { errorField: fieldPath(fcPath, 'sample_ms') };
        fc['sample_ms'] = sampleMs;
      }

      if (hasOwn(fc, 'expected_availability') && fc['expected_availability'] !== undefined) {
        const expAv = fc['expected_availability'];
        if (typeof expAv !== 'string' || !VALID_AVAILABILITY_STATES.has(expAv)) {
          return { errorField: fieldPath(fcPath, 'expected_availability') };
        }
      } else if (wc && typeof wc.availability === 'string') {
        fc['expected_availability'] = wc.availability;
      }

      if (
        hasOwn(fc, 'actual_availability') &&
        fc['actual_availability'] !== null &&
        fc['actual_availability'] !== undefined
      ) {
        const actAv = fc['actual_availability'];
        if (typeof actAv !== 'string' || !VALID_AVAILABILITY_STATES.has(actAv)) {
          return { errorField: fieldPath(fcPath, 'actual_availability') };
        }
      }

      for (const avTKey of ['availability_ms', 'availability_since_ms'] as const) {
        if (hasOwn(fc, avTKey) && fc[avTKey] !== null && fc[avTKey] !== undefined) {
          const avTVal = validateNonNegFiniteNumber(fc[avTKey]);
          if (avTVal === null) return { errorField: fieldPath(fcPath, avTKey) };
          fc[avTKey] = avTVal;
        }
      }

      if (
        hasOwn(fc, 'availability_reason') &&
        fc['availability_reason'] !== null &&
        fc['availability_reason'] !== undefined
      ) {
        const avReason = fc['availability_reason'];
        if (typeof avReason !== 'string' || !VALID_AVAILABILITY_REASONS.has(avReason)) {
          return { errorField: fieldPath(fcPath, 'availability_reason') };
        }
      }

      if (hasOwn(fc, 'expected_transition') && fc['expected_transition'] !== undefined) {
        const expTr = fc['expected_transition'];
        if (typeof expTr !== 'string' || !VALID_TRANSITIONS.has(expTr)) {
          return { errorField: fieldPath(fcPath, 'expected_transition') };
        }
      } else if (wc && typeof wc.transition === 'string') {
        fc['expected_transition'] = wc.transition;
      }

      if (hasOwn(fc, 'previous') && fc['previous'] !== undefined) {
        const prevRes = validateNullableScalar(fc['previous']);
        if (!prevRes.ok) return { errorField: fieldPath(fcPath, 'previous') };
        fc['previous'] = prevRes.value;
      }

      if (
        hasOwn(fc, 'previous_sample_ms') &&
        fc['previous_sample_ms'] !== null &&
        fc['previous_sample_ms'] !== undefined
      ) {
        const prevMs = validateFiniteNumber(fc['previous_sample_ms']);
        if (prevMs === null) return { errorField: fieldPath(fcPath, 'previous_sample_ms') };
        fc['previous_sample_ms'] = prevMs;
      }

      if (
        hasOwn(fc, 'transition_reason') &&
        fc['transition_reason'] !== null &&
        fc['transition_reason'] !== undefined
      ) {
        const trReason = fc['transition_reason'];
        if (typeof trReason !== 'string' || !VALID_TRANSITION_REASONS.has(trReason)) {
          return { errorField: fieldPath(fcPath, 'transition_reason') };
        }
      }

      if (hasOwn(fc, 'compared')) {
        const rawCmp = fc['compared'];
        const cmpPath = fieldPath(fcPath, 'compared');
        if (rawCmp === null || rawCmp === undefined) {
          delete fc['compared'];
        } else if (!Array.isArray(rawCmp)) {
          return { errorField: cmpPath };
        } else if (rawCmp.length === 0) {
          delete fc['compared'];
        } else {
          const normCmp: RawFailedCompared[] = [];
          for (let cmIdx = 0; cmIdx < rawCmp.length; cmIdx++) {
            const rawCm = rawCmp[cmIdx];
            const cmPath = `${cmpPath}[${cmIdx}]`;
            if (!isObject(rawCm)) return { errorField: cmPath };
            const cm: Record<string, unknown> = { ...rawCm };
            if (typeof cm['variable'] !== 'string') {
              return { errorField: fieldPath(cmPath, 'variable') };
            }
            const cmValRes = validateNullableScalar(hasOwn(cm, 'value') ? cm['value'] : null);
            if (!cmValRes.ok) return { errorField: fieldPath(cmPath, 'value') };
            cm['value'] = cmValRes.value;
            if (cm['sample_ms'] !== null && cm['sample_ms'] !== undefined) {
              const cmMs = validateFiniteNumber(cm['sample_ms']);
              if (cmMs === null) return { errorField: fieldPath(cmPath, 'sample_ms') };
              cm['sample_ms'] = cmMs;
            } else {
              cm['sample_ms'] = null;
            }
            normCmp.push(cm as RawFailedCompared);
          }
          fc['compared'] = normCmp;
        }
      }

      normConds.push(fc as RawFailedCondition);
    }
  }
  out['conditions'] = normConds;

  const normWrites: RawFailedWrite[] = [];
  if (hasOwn(out, 'writes') && out['writes'] !== undefined) {
    const rawFw = out['writes'];
    const writesPath = fieldPath(prefix, 'writes');
    if (!Array.isArray(rawFw)) return { errorField: writesPath };
    for (let widx = 0; widx < rawFw.length; widx++) {
      const rawW = rawFw[widx];
      const wPath = `${writesPath}[${widx}]`;
      if (!isObject(rawW)) return { errorField: wPath };
      const fw: Record<string, unknown> = { ...rawW };
      if (!hasOwn(fw, 'variable') || typeof fw['variable'] !== 'string') {
        return { errorField: fieldPath(wPath, 'variable') };
      }
      if (hasOwn(fw, 'at_ms')) {
        if (fw['at_ms'] === null) {
          return { errorField: fieldPath(wPath, 'at_ms') };
        }
        if (fw['at_ms'] !== undefined) {
          const wAtMs = validateFiniteNumber(fw['at_ms']);
          if (wAtMs === null) return { errorField: fieldPath(wPath, 'at_ms') };
          fw['at_ms'] = wAtMs;
        }
      }
      if (hasOwn(fw, 'value') && fw['value'] !== undefined) {
        const wValRes = validateNullableScalar(fw['value']);
        if (!wValRes.ok) return { errorField: fieldPath(wPath, 'value') };
        fw['value'] = wValRes.value;
      }
      if (
        hasOwn(fw, 'applied') &&
        fw['applied'] !== null &&
        fw['applied'] !== undefined &&
        typeof fw['applied'] !== 'boolean'
      ) {
        return { errorField: fieldPath(wPath, 'applied') };
      }
      if (!hasOwn(fw, 'reason') || fw['reason'] === undefined) {
        fw['reason'] = null;
      } else if (fw['reason'] !== null && typeof fw['reason'] !== 'string') {
        return { errorField: fieldPath(wPath, 'reason') };
      }
      if (hasOwn(fw, 'point') && fw['point'] !== null && fw['point'] !== undefined) {
        if (!isStrictInt(fw['point']) || fw['point'] < 0) {
          return { errorField: fieldPath(wPath, 'point') };
        }
      }
      normWrites.push(fw as unknown as RawFailedWrite);
    }
  }
  out['writes'] = normWrites;

  if (!hasOwn(out, 'write') || out['write'] === null || out['write'] === undefined) {
    out['write'] = null;
  } else {
    const wIdx = out['write'];
    if (!isStrictInt(wIdx) || wIdx < 0 || wIdx >= normWrites.length) {
      return { errorField: fieldPath(prefix, 'write') };
    }
    if (wIdx === 0) out['write'] = 0;
  }

  return { value: out as RawFailed };
}

function normalizeScenario(rawSc: Record<string, unknown>): NormalizeResult<RawScenario> {
  const sc: Record<string, unknown> = { ...rawSc };
  if (
    hasOwn(sc, 'failed_at_ms') &&
    sc['failed_at_ms'] !== null &&
    sc['failed_at_ms'] !== undefined
  ) {
    const failAt = validateNonNegFiniteNumber(sc['failed_at_ms']);
    if (failAt === null) return { errorField: fieldPath('scenario', 'failed_at_ms') };
    sc['failed_at_ms'] = failAt;
  }
  for (const sf of ['code', 'message', 'failed_file', 'failed_name'] as const) {
    if (hasOwn(sc, sf) && sc[sf] !== null && sc[sf] !== undefined && typeof sc[sf] !== 'string') {
      return { errorField: fieldPath('scenario', sf) };
    }
  }
  if (hasOwn(sc, 'failed_line') && sc['failed_line'] !== null && sc['failed_line'] !== undefined) {
    if (!isStrictInt(sc['failed_line']) || sc['failed_line'] < 1) {
      return { errorField: fieldPath('scenario', 'failed_line') };
    }
  }
  return { value: sc as RawScenario };
}

function normalizeTimelineDocument(
  raw: Record<string, unknown>,
  fmt: number,
): NormalizeResult<RawTimeline> {
  let normalizedScenario: RawScenario | null = null;
  if (isObject(raw['scenario'])) {
    const scRes = normalizeScenario(raw['scenario']);
    if (scRes.errorField !== undefined) return scRes;
    normalizedScenario = scRes.value;
  }

  const rawRecTo = raw['recorded_to_ms'];
  const normalizedRecTo =
    rawRecTo === null ? null : (rawRecTo as number) === 0 ? 0 : (rawRecTo as number);

  const rawSteps = raw['steps'] as Record<string, unknown>[];
  const normalizedSteps: RawStep[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const step = rawSteps[i];
    const stepPath = `steps[${i}]`;
    const copy: Record<string, unknown> = { ...step };

    if (hasOwn(copy, 'index') && copy['index'] !== null && copy['index'] !== undefined) {
      if (!isStrictInt(copy['index'])) {
        return { errorField: fieldPath(stepPath, 'index') };
      }
    }
    for (const tfield of ['start_ms', 'at_ms', 'end_ms'] as const) {
      if (hasOwn(copy, tfield) && copy[tfield] !== null && copy[tfield] !== undefined) {
        const val = validateFiniteNumber(copy[tfield]);
        if (val === null) return { errorField: fieldPath(stepPath, tfield) };
        copy[tfield] = val;
      }
    }

    if (isObject(copy['watch'])) {
      const watchCopy: Record<string, unknown> = { ...copy['watch'] };
      if (hasOwn(watchCopy, 'combinator') && watchCopy['combinator'] !== undefined) {
        const comb = watchCopy['combinator'];
        if (typeof comb !== 'string' || (comb !== 'all' && comb !== 'any')) {
          return { errorField: fieldPath(stepPath, 'watch', 'combinator') };
        }
      }
      if (Array.isArray(watchCopy['conditions'])) {
        const rawWConds = watchCopy['conditions'] as unknown[];
        const normWConds: unknown[] = [];
        for (let wci = 0; wci < rawWConds.length; wci++) {
          const wc = rawWConds[wci];
          if (isObject(wc)) {
            const wcPath = `${fieldPath(stepPath, 'watch', 'conditions')}[${wci}]`;
            const wcCopy: Record<string, unknown> = { ...wc };
            if (Array.isArray(wcCopy['compare'])) {
              const cmpRes = normalizeComparisons(wcCopy['compare'], fieldPath(wcPath, 'compare'));
              if (cmpRes.errorField !== undefined) return cmpRes;
              wcCopy['compare'] = cmpRes.value;
            }
            if (hasOwn(wcCopy, 'availability') && wcCopy['availability'] !== undefined) {
              const wcAv = wcCopy['availability'];
              if (typeof wcAv !== 'string' || !VALID_AVAILABILITY_STATES.has(wcAv)) {
                return { errorField: fieldPath(wcPath, 'availability') };
              }
            }
            if (hasOwn(wcCopy, 'transition') && wcCopy['transition'] !== undefined) {
              const wcTr = wcCopy['transition'];
              if (typeof wcTr !== 'string' || !VALID_TRANSITIONS.has(wcTr)) {
                return { errorField: fieldPath(wcPath, 'transition') };
              }
            }
            normWConds.push(wcCopy);
          } else {
            normWConds.push(wc);
          }
        }
        watchCopy['conditions'] = normWConds;
      }
      copy['watch'] = watchCopy as RawWatch;
    }

    const hasFailureKey = hasOwn(copy, 'failure');
    const hasFailure = hasFailureKey && copy['failure'] !== null && copy['failure'] !== undefined;
    if (hasFailure && !isObject(copy['failure'])) {
      return { errorField: fieldPath(stepPath, 'failure') };
    }
    if (
      fmt === 2 &&
      hasOwn(copy, 'failed') &&
      copy['failed'] !== null &&
      copy['failed'] !== undefined &&
      !isObject(copy['failed'])
    ) {
      return { errorField: fieldPath(stepPath, 'failed') };
    }

    const rawLegacyFailed = fmt === 2 && hasOwn(copy, 'failed') ? copy['failed'] : undefined;
    delete copy['failed'];

    let rawFail: Record<string, unknown> | null = null;
    if (hasFailure) {
      rawFail = copy['failure'] as Record<string, unknown>;
    } else if (fmt === 2 && !hasFailureKey && isObject(rawLegacyFailed)) {
      rawFail = rawLegacyFailed;
    }

    if (rawFail !== null) {
      const failRes = normalizeFailureObject(
        rawFail,
        copy['watch'] as RawStep['watch'],
        fieldPath(stepPath, 'failure'),
      );
      if (failRes.errorField !== undefined) return failRes;
      copy['failure'] = failRes.value;
    } else if (hasFailureKey || fmt === 2) {
      copy['failure'] = null;
    }

    if (hasOwn(copy, 'can_evidence')) {
      const ceRes = normalizeCanEvidence(copy['can_evidence'], fieldPath(stepPath, 'can_evidence'));
      if (ceRes.errorField !== undefined) return ceRes;
      copy['can_evidence'] = ceRes.value;
    }

    normalizedSteps.push(copy as unknown as RawStep);
  }

  const rawSeriesList = raw['series'] as Record<string, unknown>[];
  const normalizedSeries: RawSeries[] = [];
  for (let sidx = 0; sidx < rawSeriesList.length; sidx++) {
    const rs = rawSeriesList[sidx];
    const sPath = `series[${sidx}]`;
    const seriesCopy: Record<string, unknown> = { ...rs };
    if (hasOwn(rs, 'availability') && rs['availability'] !== undefined) {
      const rawAvail = rs['availability'];
      const avPath = fieldPath(sPath, 'availability');
      if (!Array.isArray(rawAvail)) return { errorField: avPath };
      const normAvail: RawAvailabilityEntry[] = [];
      let prevAt: number | null = null;
      for (let aidx = 0; aidx < rawAvail.length; aidx++) {
        const entry = rawAvail[aidx];
        const ePath = `${avPath}[${aidx}]`;
        if (!isObject(entry)) return { errorField: ePath };
        if (!hasOwn(entry, 'at_ms')) return { errorField: fieldPath(ePath, 'at_ms') };
        if (!hasOwn(entry, 'state')) return { errorField: fieldPath(ePath, 'state') };
        const atVal = validateNonNegFiniteNumber(entry['at_ms']);
        if (atVal === null) return { errorField: fieldPath(ePath, 'at_ms') };
        if (prevAt !== null && atVal < prevAt) {
          return { errorField: fieldPath(ePath, 'at_ms') };
        }
        prevAt = atVal;
        const stVal = entry['state'];
        if (
          stVal !== null &&
          (typeof stVal !== 'string' || !VALID_AVAILABILITY_STATES.has(stVal))
        ) {
          return { errorField: fieldPath(ePath, 'state') };
        }
        normAvail.push({ at_ms: atVal, state: stVal as TimelineAvailabilityState | null });
      }
      seriesCopy['availability'] = normAvail;
    }
    if (hasOwn(rs, 'gaps') && rs['gaps'] !== undefined) {
      const rawGaps = rs['gaps'];
      const gapsPath = fieldPath(sPath, 'gaps');
      if (fmt < 4) return { errorField: gapsPath };
      if (!Array.isArray(rawGaps)) return { errorField: gapsPath };
      const normGaps: RawSeriesGap[] = [];
      for (let gidx = 0; gidx < rawGaps.length; gidx++) {
        const rawGap = rawGaps[gidx];
        const gPath = `${gapsPath}[${gidx}]`;
        if (!isObject(rawGap)) return { errorField: gPath };
        if (!hasOwn(rawGap, 'after_ms')) return { errorField: fieldPath(gPath, 'after_ms') };
        const afterMs = validateNonNegFiniteNumber(rawGap['after_ms']);
        if (afterMs === null) return { errorField: fieldPath(gPath, 'after_ms') };
        if (!hasOwn(rawGap, 'before_ms')) return { errorField: fieldPath(gPath, 'before_ms') };
        let beforeMs: number | null;
        if (rawGap['before_ms'] === null) {
          beforeMs = null;
        } else {
          const parsedBefore = validateNonNegFiniteNumber(rawGap['before_ms']);
          if (parsedBefore === null || parsedBefore < afterMs) {
            return { errorField: fieldPath(gPath, 'before_ms') };
          }
          beforeMs = parsedBefore;
        }
        if (
          !hasOwn(rawGap, 'kind') ||
          typeof rawGap['kind'] !== 'string' ||
          rawGap['kind'].length === 0
        ) {
          return { errorField: fieldPath(gPath, 'kind') };
        }
        if (
          !hasOwn(rawGap, 'from_generation') ||
          !isStrictInt(rawGap['from_generation']) ||
          rawGap['from_generation'] < 1
        ) {
          return { errorField: fieldPath(gPath, 'from_generation') };
        }
        if (!hasOwn(rawGap, 'to_generation')) {
          return { errorField: fieldPath(gPath, 'to_generation') };
        }
        let toGen: number | null;
        if (rawGap['to_generation'] === null) {
          toGen = null;
        } else if (!isStrictInt(rawGap['to_generation']) || rawGap['to_generation'] < 1) {
          return { errorField: fieldPath(gPath, 'to_generation') };
        } else {
          toGen = rawGap['to_generation'];
        }
        normGaps.push({
          ...rawGap,
          after_ms: afterMs,
          before_ms: beforeMs,
          kind: rawGap['kind'],
          from_generation: rawGap['from_generation'],
          to_generation: toGen,
        });
      }
      seriesCopy['gaps'] = normGaps;
    }
    normalizedSeries.push(seriesCopy as unknown as RawSeries);
  }

  let normalizedPeerGenerations: RawPeerGeneration[] | undefined;
  if (hasOwn(raw, 'peer_generations') && raw['peer_generations'] !== undefined) {
    if (fmt < 4) return { errorField: 'peer_generations' };
    const rawPg = raw['peer_generations'];
    if (!Array.isArray(rawPg)) return { errorField: 'peer_generations' };
    const normPg: RawPeerGeneration[] = [];
    const seenPg = new Set<string>();
    for (let pidx = 0; pidx < rawPg.length; pidx++) {
      const rawEntry = rawPg[pidx];
      const pgPath = `peer_generations[${pidx}]`;
      if (!isObject(rawEntry)) return { errorField: pgPath };
      if (
        !hasOwn(rawEntry, 'participant') ||
        typeof rawEntry['participant'] !== 'string' ||
        rawEntry['participant'].length === 0
      ) {
        return { errorField: fieldPath(pgPath, 'participant') };
      }
      if (
        !hasOwn(rawEntry, 'generation') ||
        !isStrictInt(rawEntry['generation']) ||
        rawEntry['generation'] < 1
      ) {
        return { errorField: fieldPath(pgPath, 'generation') };
      }
      const pgKey = JSON.stringify([rawEntry['participant'], rawEntry['generation']]);
      if (seenPg.has(pgKey)) return { errorField: pgPath };
      seenPg.add(pgKey);
      if (!hasOwn(rawEntry, 'first_step_ms')) {
        return { errorField: fieldPath(pgPath, 'first_step_ms') };
      }
      let firstStepMs: number | null;
      if (rawEntry['first_step_ms'] === null) {
        firstStepMs = null;
      } else {
        const parsedFirst = validateNonNegFiniteNumber(rawEntry['first_step_ms']);
        if (parsedFirst === null) return { errorField: fieldPath(pgPath, 'first_step_ms') };
        firstStepMs = parsedFirst;
      }
      if (
        !hasOwn(rawEntry, 'first_step_origin') ||
        typeof rawEntry['first_step_origin'] !== 'string' ||
        rawEntry['first_step_origin'].length === 0
      ) {
        return { errorField: fieldPath(pgPath, 'first_step_origin') };
      }
      if (
        !hasOwn(rawEntry, 'reconnects') ||
        !isStrictInt(rawEntry['reconnects']) ||
        rawEntry['reconnects'] < 0
      ) {
        return { errorField: fieldPath(pgPath, 'reconnects') };
      }
      const reconnects = rawEntry['reconnects'] === 0 ? 0 : rawEntry['reconnects'];
      normPg.push({
        ...rawEntry,
        participant: rawEntry['participant'],
        generation: rawEntry['generation'],
        first_step_ms: firstStepMs,
        first_step_origin: rawEntry['first_step_origin'],
        reconnects,
      });
    }
    normalizedPeerGenerations = normPg;
  }

  let normalizedEvents: RawEcuEvent[] | undefined;
  if (hasOwn(raw, 'events') && raw['events'] !== undefined && raw['events'] !== null) {
    const rawEvents = raw['events'];
    if (!Array.isArray(rawEvents)) return { errorField: 'events' };
    const normEvents: RawEcuEvent[] = [];
    for (let eidx = 0; eidx < rawEvents.length; eidx++) {
      const rawEv = rawEvents[eidx];
      const evPath = `events[${eidx}]`;
      if (!isObject(rawEv)) return { errorField: evPath };
      const evCopy: Record<string, unknown> = { ...rawEv };
      const hasGen = hasOwn(rawEv, 'generation');
      if (hasGen) {
        if (fmt < 4) return { errorField: fieldPath(evPath, 'generation') };
        const gen = rawEv['generation'];
        if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 1) {
          return { errorField: fieldPath(evPath, 'generation') };
        }
        evCopy['generation'] = gen;
      }
      if (hasOwn(rawEv, 'generation_reset')) {
        if (rawEv['generation_reset'] === undefined) {
          delete evCopy['generation_reset'];
        } else {
          if (fmt < 4 || !hasGen) return { errorField: fieldPath(evPath, 'generation_reset') };
          const genReset = rawEv['generation_reset'];
          if (typeof genReset !== 'number' || !Number.isSafeInteger(genReset) || genReset < 1) {
            return { errorField: fieldPath(evPath, 'generation_reset') };
          }
          evCopy['generation_reset'] = genReset;
        }
      }
      normEvents.push(evCopy as unknown as RawEcuEvent);
    }
    normalizedEvents = normEvents;
  }

  let normalizedLimits: RawLimits | undefined = raw['limits'] as RawLimits | undefined;
  if (hasOwn(raw, 'limits') && raw['limits'] !== null && raw['limits'] !== undefined) {
    if (!isObject(raw['limits'])) return { errorField: 'limits' };
    const limCopy: Record<string, unknown> = { ...raw['limits'] };
    for (const intKey of ['availability_per_series', 'availability_total'] as const) {
      if (hasOwn(limCopy, intKey) && limCopy[intKey] !== undefined) {
        const v = limCopy[intKey];
        if (!isStrictInt(v) || v < 0) return { errorField: fieldPath('limits', intKey) };
        if (v === 0) limCopy[intKey] = 0;
      }
    }
    if (hasOwn(limCopy, 'availability_dropped') && limCopy['availability_dropped'] !== undefined) {
      const rawAvDrop = limCopy['availability_dropped'];
      const adPath = fieldPath('limits', 'availability_dropped');
      if (!Array.isArray(rawAvDrop)) return { errorField: adPath };
      const normAvDrop: RawAvailabilityDropped[] = [];
      for (let didx = 0; didx < rawAvDrop.length; didx++) {
        const d = rawAvDrop[didx];
        const dPath = `${adPath}[${didx}]`;
        if (!isObject(d)) return { errorField: dPath };
        if (typeof d['variable'] !== 'string' || d['variable'] === '') {
          return { errorField: fieldPath(dPath, 'variable') };
        }
        if (!hasOwn(d, 'dropped') || !isStrictInt(d['dropped']) || d['dropped'] < 0) {
          return { errorField: fieldPath(dPath, 'dropped') };
        }
        let fromMs: number | null = null;
        if (
          hasOwn(d, 'dropped_from_ms') &&
          d['dropped_from_ms'] !== null &&
          d['dropped_from_ms'] !== undefined
        ) {
          fromMs = validateNonNegFiniteNumber(d['dropped_from_ms']);
          if (fromMs === null) return { errorField: fieldPath(dPath, 'dropped_from_ms') };
        }
        let beforeMs: number | null = null;
        if (
          hasOwn(d, 'dropped_before_ms') &&
          d['dropped_before_ms'] !== null &&
          d['dropped_before_ms'] !== undefined
        ) {
          beforeMs = validateNonNegFiniteNumber(d['dropped_before_ms']);
          if (beforeMs === null) return { errorField: fieldPath(dPath, 'dropped_before_ms') };
        }
        if (fromMs !== null && beforeMs !== null && beforeMs < fromMs) {
          return { errorField: fieldPath(dPath, 'dropped_before_ms') };
        }
        normAvDrop.push({
          ...d,
          variable: d['variable'],
          dropped: d['dropped'] === 0 ? 0 : d['dropped'],
          dropped_from_ms: fromMs,
          dropped_before_ms: beforeMs,
        });
      }
      limCopy['availability_dropped'] = normAvDrop;
    }
    normalizedLimits = limCopy as RawLimits;
  }

  const normalizedDoc: RawTimeline = {
    ...(raw as unknown as RawTimeline),
    vehicle_sil_timeline: FORMAT,
    recorded_to_ms: normalizedRecTo,
    scenario: normalizedScenario,
    steps: normalizedSteps,
    series: normalizedSeries,
  };
  if (hasOwn(raw, 'recording') && raw['recording'] !== null && raw['recording'] !== undefined) {
    const rawRec: unknown = raw['recording'];
    if (!isObject(rawRec)) return { errorField: 'recording' };
    if (
      hasOwn(rawRec, 'events') &&
      rawRec['events'] !== undefined &&
      typeof rawRec['events'] !== 'boolean'
    ) {
      return { errorField: fieldPath('recording', 'events') };
    }
  }
  if (normalizedLimits !== undefined) {
    normalizedDoc.limits = normalizedLimits;
  }
  if (normalizedEvents !== undefined) {
    normalizedDoc.events = normalizedEvents;
  }
  if (normalizedPeerGenerations !== undefined) {
    normalizedDoc.peer_generations = normalizedPeerGenerations;
  }
  return { value: normalizedDoc };
}

/**
 * Reads the text (or the parsed JSON) of a timeline file (format 2, 3, or 4).
 * Returns { timeline } (normalized to canonical format 4 without mutating input) or { error }.
 */
export function readTimeline(
  input: unknown,
  name?: string | null,
  tr: Translator = t,
): ReadTimelineResult {
  const label = name ? tr('file.named', { name }) : tr('file.this');
  const how = tr('file.howToWrite');
  let data: unknown = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { error: tr('read.notJson', { label, error: msg, how }) };
    }
  }
  if (!isObject(data) || !('vehicle_sil_timeline' in data)) {
    return { error: tr('read.notTimeline', { label, how }) };
  }
  const rawFormat = data['vehicle_sil_timeline'];
  if (
    typeof rawFormat !== 'number' ||
    !Number.isInteger(rawFormat) ||
    !SUPPORTED_FORMATS.includes(rawFormat as (typeof SUPPORTED_FORMATS)[number])
  ) {
    const by =
      typeof data['vehicle_sil'] === 'string'
        ? tr('read.writtenBy', { version: data['vehicle_sil'] })
        : '';
    const format = rawFormat === undefined ? 'undefined' : JSON.stringify(rawFormat);
    return { error: tr('read.otherFormat', { label, format, by, known: SUPPORTED_FORMAT_LABEL }) };
  }
  if (data['scenario'] !== null && !isObject(data['scenario'])) {
    return { error: tr('read.noScenario', { label, how }) };
  }
  if (!Object.prototype.hasOwnProperty.call(data, 'recorded_to_ms')) {
    return { error: tr('read.badRecordedTo', { label, how }) };
  }
  const recTo = data['recorded_to_ms'];
  if (recTo !== null && (!isNum(recTo) || recTo < 0)) {
    return { error: tr('read.badRecordedTo', { label, how }) };
  }
  for (const key of ['variables', 'steps', 'series'] as const) {
    const arr = data[key];
    if (!Array.isArray(arr)) {
      return { error: tr('read.noArray', { label, key, how }) };
    }
    const bad = arr.findIndex((item) => !isObject(item));
    if (bad >= 0) {
      return { error: tr('read.notObject', { label, key, index: bad, how }) };
    }
  }
  const variables = data['variables'] as Record<string, unknown>[];
  if (variables.some((v) => typeof v['name'] !== 'string')) {
    return { error: tr('read.noName', { label, how }) };
  }
  const normalized = normalizeTimelineDocument(data, rawFormat);
  if (normalized.errorField !== undefined) {
    return { error: tr('read.invalidField', { label, field: normalized.errorField, how }) };
  }
  return { timeline: normalized.value };
}

/** Whether a value fits its variable's type. null fits all (a real that is no number); a type not known takes all. */
export function fitsType(value: unknown, type: string): boolean {
  if (value === null || !knows(KNOWN.type, type)) return true;
  if (type === 'bool') return typeof value === 'boolean';
  if (type === 'real') return isNum(value);
  return Number.isInteger(value);
}

export type ReadSeriesResult =
  | { series: SeriesModel; notes: string[]; note?: undefined }
  | { note: string; series?: undefined; notes?: undefined };

/**
 * Reads one series of a variable of type `type` into columns. Returns { series, notes } or { note } when the
 * page cannot draw it. A value that is not of the type becomes undefined (not drawn) and is named in the notes.
 */
export function readSeries(s: RawSeries, type: string, tr: Translator = t): ReadSeriesResult {
  const what = tr('series.what', { source: s.source });
  if (!Object.prototype.hasOwnProperty.call(KNOWN.encoding, s.source)) {
    return { note: tr('series.unknownSource', { what, source: s.source }) };
  }
  if (s.encoding !== KNOWN.encoding[s.source]) {
    return { note: tr('series.unknownEncoding', { what, encoding: s.encoding }) };
  }
  if (!Array.isArray(s.points)) return { note: tr('series.noPoints', { what }) };
  let ti = 0;
  let vi = 1;
  let bi = -1;
  if (Array.isArray(s.columns)) {
    ti = s.columns.indexOf('at_ms');
    vi = s.columns.indexOf('value');
    bi = s.columns.indexOf('base');
    if (ti < 0 || vi < 0) {
      return { note: tr('series.noColumns', { what }) };
    }
  }
  const times: number[] = [];
  const v: ScalarValue[] = [];
  const base: ScalarValue[] | null = bi >= 0 ? [] : null;
  const wrong: [number, unknown][] = [];
  let rounded = 0;
  for (const p of s.points) {
    if (!Array.isArray(p) || !isNum(p[ti])) {
      return { note: tr('series.badPoint', { what }) };
    }
    times.push(p[ti]);
    const value = p[vi] === undefined ? null : p[vi];
    if (!fitsType(value, type)) {
      wrong.push([p[ti], value]);
      v.push(undefined);
    } else {
      if (type === 'integer' && value !== null && !Number.isSafeInteger(value)) rounded++;
      v.push(value as ScalarValue);
    }
    if (base) base.push(p[bi] === undefined ? null : (p[bi] as ScalarValue));
  }
  const notes: string[] = [];
  if (wrong.length) {
    const [at, value] = wrong[0];
    notes.push(
      tr('series.wrongType', {
        count: wrong.length,
        what,
        words: tr(`type.${type}`),
        type,
        value: JSON.stringify(value),
        at: fmtMs(at),
      }),
    );
  }
  if (rounded) {
    notes.push(tr('series.rounded', { count: rounded, what, max: Number.MAX_SAFE_INTEGER }));
  }
  return {
    notes,
    series: {
      source: s.source,
      t: times,
      v,
      base,
      applied: null,
      notAppliedFrom: Number.isInteger(s.not_applied_from) ? (s.not_applied_from as number) : null,
      dithered: bi >= 0,
      beforeApplied: false,
      firstMs: isNum(s.first_ms) ? s.first_ms : null,
      lastMs: isNum(s.last_ms) ? s.last_ms : null,
      samples: Number.isInteger(s.samples) ? (s.samples as number) : null,
      availability: Array.isArray(s.availability) ? s.availability : null,
      gaps: Array.isArray(s.gaps) ? s.gaps.map((g) => ({ ...g })) : [],
    },
  };
}

export function participantOf(name: string): string {
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The intervals in which a series lost points at the limits: { from, before, dropped } or null. */
export function gapOf(
  limits: RawLimits | undefined,
  variable: string,
  source: string,
): SeriesGap | null {
  if (!isObject(limits) || !Array.isArray(limits.dropped)) return null;
  const d = limits.dropped.find(
    (x) => isObject(x) && x.variable === variable && x.source === source,
  );
  if (!d || !isNum(d.dropped_from_ms) || !isNum(d.dropped_before_ms)) return null;
  return { from: d.dropped_from_ms, before: d.dropped_before_ms, dropped: d.dropped };
}

/**
 * Returns eviction gaps for a variable's availability transitions from `limits.availability_dropped`.
 * Preserves open-ended `before: null` (when 0 surviving transitions remain).
 */
export function availabilityGapsOf(
  limits: RawLimits | undefined,
  variable: string,
): AvailabilityGap[] {
  if (!isObject(limits) || !Array.isArray(limits.availability_dropped)) return [];
  const gaps: AvailabilityGap[] = [];
  for (const d of limits.availability_dropped) {
    if (!isObject(d) || d.variable !== variable) continue;
    if (!isStrictInt(d.dropped) || d.dropped <= 0) continue;
    if (!isNum(d.dropped_from_ms) || d.dropped_from_ms < 0) continue;
    const before =
      isNum(d.dropped_before_ms) && d.dropped_before_ms >= 0 ? d.dropped_before_ms : null;
    gaps.push({
      from: d.dropped_from_ms === 0 ? 0 : d.dropped_from_ms,
      before: before === 0 ? 0 : before,
      dropped: d.dropped,
    });
  }
  gaps.sort((a, b) => a.from - b.from);
  return gaps;
}

/**
 * Evaluates piecewise-constant effective I/O availability and its transition timestamp at `atMs`.
 * Completely independent of `series.lastMs`.
 */
export function availabilitySinceAt(
  entries: readonly RawAvailabilityEntry[] | null | undefined,
  atMs: number,
  recordedTo: number | null,
  gaps?: readonly AvailabilityGap[] | null,
): { state: TimelineAvailabilityState | null; atMs: number } | null {
  if (!isNum(atMs) || atMs < 0) return null;
  if (isNum(recordedTo) && atMs > recordedTo) return null;
  if (Array.isArray(gaps)) {
    for (const g of gaps) {
      if (g.dropped > 0 && atMs >= g.from && (g.before === null || atMs < g.before)) {
        return null;
      }
    }
  }
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (atMs < entries[0].at_ms) return null;
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].at_ms <= atMs) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo - 1;
  if (idx < 0) return null;
  return { state: entries[idx].state, atMs: entries[idx].at_ms };
}

/**
 * Evaluates piecewise-constant effective I/O availability state at `atMs`.
 * Completely independent of `series.lastMs`.
 */
export function availabilityAt(
  entries: readonly RawAvailabilityEntry[] | null | undefined,
  atMs: number,
  recordedTo: number | null,
  gaps?: readonly AvailabilityGap[] | null,
): TimelineAvailabilityState | null {
  const obs = availabilitySinceAt(entries, atMs, recordedTo, gaps);
  return obs ? obs.state : null;
}

/**
 * Parses optional `timeline.faults[]` entries into normalized fault models.
 * Returns `[]` when `raw` is absent or not an array (backward-compatible with format-2 files without `faults`).
 */
export function readFaults(raw: unknown): VehicleSilTimelineFault[] {
  if (!Array.isArray(raw)) return [];
  const faults: VehicleSilTimelineFault[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isObject(item)) continue;
    const requestedStartMs =
      isNum(item['requested_start_ms']) && item['requested_start_ms'] >= 0
        ? item['requested_start_ms']
        : null;
    if (requestedStartMs === null) continue;
    const rawIndex = item['index'];
    const index =
      Number.isInteger(rawIndex) && (rawIndex as number) >= 0
        ? (rawIndex as number)
        : faults.length;
    const requestedEndMs =
      isNum(item['requested_end_ms']) && item['requested_end_ms'] >= 0
        ? item['requested_end_ms']
        : null;
    const effectiveStartMs =
      isNum(item['effective_start_ms']) && item['effective_start_ms'] >= 0
        ? item['effective_start_ms']
        : null;
    const effectiveEndMs =
      isNum(item['effective_end_ms']) && item['effective_end_ms'] >= 0
        ? item['effective_end_ms']
        : null;
    const applied =
      effectiveStartMs !== null && effectiveEndMs !== null && effectiveEndMs >= effectiveStartMs;
    const placement = typeof item['placement'] === 'string' ? item['placement'] : '';
    const rawDrop = isObject(item['drop_counts']) ? item['drop_counts'] : null;
    const rawMeasured =
      rawDrop && typeof rawDrop['measured'] === 'boolean' ? rawDrop['measured'] : null;
    let txCanceled: number | null;
    let rxSuppressed: number | null;
    if (rawMeasured === false) {
      txCanceled = null;
      rxSuppressed = null;
    } else {
      txCanceled =
        rawDrop && isNum(rawDrop['tx_canceled']) && rawDrop['tx_canceled'] >= 0
          ? Math.trunc(rawDrop['tx_canceled'])
          : null;
      rxSuppressed =
        rawDrop && isNum(rawDrop['rx_suppressed']) && rawDrop['rx_suppressed'] >= 0
          ? Math.trunc(rawDrop['rx_suppressed'])
          : null;
      if (
        rawMeasured === null &&
        placement === 'ecu_gate' &&
        txCanceled === 0 &&
        rxSuppressed === 0
      ) {
        txCanceled = null;
        rxSuppressed = null;
      }
    }
    const matchedControllers =
      isNum(item['matched_controllers']) && item['matched_controllers'] >= 0
        ? Math.trunc(item['matched_controllers'])
        : 0;
    const rawController = item['controller'];
    const controller =
      typeof rawController === 'string' && rawController.trim().length > 0
        ? rawController.trim()
        : null;
    const rawNetworkKind = item['network_kind'];
    let networkKind: TimelineNetworkKind | null = null;
    if (typeof rawNetworkKind === 'string' && VALID_NETWORK_KINDS.has(rawNetworkKind)) {
      networkKind = rawNetworkKind as TimelineNetworkKind;
    } else if (placement === 'can_bus_simulator') {
      networkKind = 'can';
    }
    faults.push({
      index,
      placement,
      network: typeof item['network'] === 'string' ? item['network'] : '',
      networkKind,
      participant: typeof item['participant'] === 'string' ? item['participant'] : '',
      controller,
      direction: typeof item['direction'] === 'string' ? item['direction'] : '',
      requestedStartMs,
      requestedEndMs,
      effectiveStartMs,
      effectiveEndMs,
      endReason: typeof item['end_reason'] === 'string' ? item['end_reason'] : '',
      dropCounts: { txCanceled, rxSuppressed },
      matchedControllers,
      applied,
    });
  }
  return faults;
}

/**
 * Determines ECU event recording state from explicit `timeline.recording.events`,
 * falling back to `'enabled'` when `events` or `limits.events_*` is present, and
 * `'unknown'` for legacy timelines where recording disabled cannot be distinguished.
 */
export function readEventsRecording(tl: RawTimeline): TimelineEventsRecording {
  if (isObject(tl.recording) && typeof tl.recording['events'] === 'boolean') {
    return tl.recording['events'] ? 'enabled' : 'disabled';
  }
  if (
    Array.isArray(tl.events) ||
    (isObject(tl.limits) &&
      (isNum(tl.limits['events_per_participant']) ||
        isNum(tl.limits['events_total']) ||
        Array.isArray(tl.limits['events_dropped'])))
  ) {
    return 'enabled';
  }
  return 'unknown';
}

/** Parses optional top-level `timeline.can_log` sidecar metadata, or returns `null` when absent/invalid. */
export function readCanLogMeta(raw: unknown): VehicleSilTimelineCanLogMeta | null {
  if (!isObject(raw)) return null;
  const format = isNum(raw['format']) && raw['format'] >= 1 ? Math.trunc(raw['format']) : null;
  const maxBytes =
    isNum(raw['max_bytes']) && raw['max_bytes'] >= 1 ? Math.trunc(raw['max_bytes']) : null;
  const totalFrames =
    isNum(raw['total_frames']) && raw['total_frames'] >= 0 ? Math.trunc(raw['total_frames']) : null;
  const retainedFrames =
    isNum(raw['retained_frames']) && raw['retained_frames'] >= 0
      ? Math.trunc(raw['retained_frames'])
      : null;
  if (format === null || maxBytes === null || totalFrames === null || retainedFrames === null) {
    return null;
  }
  const droppedFrames =
    isNum(raw['dropped_frames']) && raw['dropped_frames'] >= 0
      ? Math.trunc(raw['dropped_frames'])
      : 0;
  const untimedDropped =
    isNum(raw['untimed_dropped']) && raw['untimed_dropped'] >= 0
      ? Math.trunc(raw['untimed_dropped'])
      : 0;
  const oldestSeq =
    isNum(raw['oldest_seq']) && raw['oldest_seq'] >= 0 ? Math.trunc(raw['oldest_seq']) : 0;
  const latestSeq =
    isNum(raw['latest_seq']) && raw['latest_seq'] >= 0 ? Math.trunc(raw['latest_seq']) : 0;
  const oldestMs = isNum(raw['oldest_ms']) && raw['oldest_ms'] >= 0 ? raw['oldest_ms'] : null;
  const latestMs = isNum(raw['latest_ms']) && raw['latest_ms'] >= 0 ? raw['latest_ms'] : null;
  const bytes = isNum(raw['bytes']) && raw['bytes'] >= 0 ? Math.trunc(raw['bytes']) : null;
  const sha256 =
    typeof raw['sha256'] === 'string' && raw['sha256'].length > 0 ? raw['sha256'] : null;
  return {
    format,
    maxBytes,
    totalFrames,
    retainedFrames,
    droppedFrames,
    untimedDropped,
    oldestSeq,
    latestSeq,
    oldestMs,
    latestMs,
    bytes,
    sha256,
  };
}
