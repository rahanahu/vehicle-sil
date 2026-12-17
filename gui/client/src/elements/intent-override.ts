import type { Intent } from '../index';

const INTENT_KEYS = [
  'disable',
  'enable',
  'manual',
  'record',
  'record_events',
  'record_can',
  'start_paused',
  'strict',
  'variant',
  'scenario',
  'case',
  'time_policy',
  'record_after_fail_ms',
  'can_max_bytes',
  'stop_at_ms',
  'late_tolerance_ms',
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
