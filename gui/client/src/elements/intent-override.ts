import type { ConnectSelection, Intent } from '../index';
import { copyConnectMap } from '../front-low';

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
// and dictionaries (including nested Ethernet connect objects) may be reactive framework proxies.
export function copyIntent(value: Intent | null): Intent | null {
  if (value == null) return null;
  const copy: Record<string, unknown> = {};
  for (const key of INTENT_KEYS) {
    if (!(key in value)) continue;
    const item = value[key];
    if (Array.isArray(item)) copy[key] = [...item];
    else if (key === 'connect' && item && typeof item === 'object') {
      copy[key] = copyConnectMap(item as Record<string, ConnectSelection>);
    } else if (item && typeof item === 'object') {
      copy[key] = Object.fromEntries(Object.entries(item));
    } else copy[key] = item;
  }
  return copy as Intent;
}
