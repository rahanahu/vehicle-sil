import type { DraftSpeed, Intent, LaunchDraftPatch } from '../index';

type ArrayIntentKey = 'disable' | 'enable' | 'manual' | 'record';
type BoolIntentKey = 'record_events' | 'record_can' | 'start_paused' | 'strict';

const ARRAY_KEYS: readonly ArrayIntentKey[] = ['disable', 'enable', 'manual', 'record'];
const BOOL_KEYS: readonly BoolIntentKey[] = [
  'record_events',
  'record_can',
  'start_paused',
  'strict',
];

const STRING_KEYS = ['variant', 'scenario', 'case', 'time_policy'] as const;
const NUMBER_KEYS = [
  'record_after_fail_ms',
  'can_max_bytes',
  'stop_at_ms',
  'late_tolerance_ms',
] as const;
const INTENT_KEYS = [
  ...ARRAY_KEYS,
  ...BOOL_KEYS,
  ...STRING_KEYS,
  ...NUMBER_KEYS,
  'params',
  'connect',
  'speed',
  'after_scenario',
  'vehicle_sil_run_request',
] as const;

// Read each supported property once, including inherited accessors. Intent lists
// and dictionaries have scalar entries, and may be reactive framework proxies.
export function copyIntent(value: Intent | null): Intent | null {
  if (value == null) return null;
  const copy: Record<string, unknown> = {};
  for (const key of INTENT_KEYS) {
    if (!(key in value)) continue;
    const item = value[key];
    if (Array.isArray(item)) copy[key] = [...item];
    else if (item && typeof item === 'object') copy[key] = { ...item };
    else copy[key] = item;
  }
  return copy as Intent;
}

function isValidDraftSpeed(value: unknown): value is DraftSpeed {
  return value === 'max' || (typeof value === 'number' && Number.isFinite(value) && value > 0);
}

/**
 * Converts a button override into a `LaunchDraftPatch` (excluding `speed`, which belongs to `SpeedPreference`).
 * Empty strings and `undefined` clear the corresponding field cleanly.
 */
export function buttonOverride(patch: Intent): {
  readonly draftPatch: LaunchDraftPatch;
  readonly hasSpeed: boolean;
  readonly speed: DraftSpeed | null;
} {
  const out: Record<string, unknown> = {};
  const raw = patch as Record<string, unknown>;
  let hasSpeed = false;
  let speed: DraftSpeed | null = null;

  if ('speed' in raw) {
    hasSpeed = true;
    const val = raw['speed'];
    speed = isValidDraftSpeed(val) ? val : null;
  }
  for (const key of STRING_KEYS) {
    if (key in raw) {
      const val = raw[key];
      out[key] = typeof val === 'string' && val !== '' ? val : null;
    }
  }
  for (const key of NUMBER_KEYS) {
    if (key in raw) {
      const val = raw[key];
      out[key] = typeof val === 'number' && Number.isFinite(val) ? val : null;
    }
  }
  if ('params' in raw) {
    const val = raw['params'];
    out['params'] = val && typeof val === 'object' ? val : {};
  }
  if ('after_scenario' in raw) {
    const val = raw['after_scenario'];
    out['after_scenario'] = val === 'pause' ? 'pause' : 'stop';
  }
  for (const key of ARRAY_KEYS) {
    if (key in raw) {
      const val = raw[key];
      out[key] = Array.isArray(val) ? val : [];
    }
  }
  for (const key of BOOL_KEYS) {
    if (key in raw) {
      out[key] = raw[key] === true;
    }
  }
  if ('connect' in raw) {
    const val = raw['connect'];
    out['connect'] = val && typeof val === 'object' ? val : {};
  }

  return { draftPatch: out as LaunchDraftPatch, hasSpeed, speed };
}
