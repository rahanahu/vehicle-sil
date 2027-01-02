// What the front door shows about connecting a network outside the simulation: the list of where a network can be
// connected (`connections()`, from POST api/connections) laid out as one list, and the rows of the networks that a run
// connected (`outside`, from the launcher's `state` and `outside` events). Nothing here is a rule: the sentences are the
// launcher's and the bridges', and whether a target can be used is the launcher's `usable`.
import type { GuiClient } from './client';
import type { CheckResult, Connections, ServerMessage } from './protocol';
import type {
  ConnectEntry,
  ConnectTarget,
  Link,
  Outside,
  XlChannelIdentity,
  XlExpectation,
  XlTargetKind,
} from './front-types';
import { sameData } from './front-compose';
import { isRunActive } from './session-state';
import { ErrorSink, Readable, Writable, derived } from './values';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Largest unsigned 32-bit integer accepted in `expect_xl` 4-tuples. */
export const XL_UINT32_MAX = 4_294_967_295;

const XL_TARGET_RE = /^(virtual|physical):([1-9]\d*)$/;

/** True when `value` is a strict unsigned 32-bit JavaScript integer (`0..4294967295`). */
export function isXlUint32(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= XL_UINT32_MAX
  );
}

/** Parses a Vector XL target string (`virtual:1..64` or `physical:1..64`), or returns `null`. */
export function parseXlTargetValue(
  value: unknown,
): { readonly target: XlTargetKind; readonly number: number } | null {
  if (typeof value !== 'string') return null;
  const match = XL_TARGET_RE.exec(value);
  if (!match) return null;
  const number = Number(match[2]);
  if (!Number.isInteger(number) || number < 1 || number > 64) return null;
  return { target: match[1] as XlTargetKind, number };
}

/** Validates a `[hw_type, hw_index, serial, hw_channel]` uint32 4-tuple and returns a frozen copy, or `null`. */
export function validateXlExpectation(value: unknown): XlExpectation | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [hwType, hwIndex, serial, hwChannel] = value as unknown[];
  if (
    !isXlUint32(hwType) ||
    !isXlUint32(hwIndex) ||
    !isXlUint32(serial) ||
    !isXlUint32(hwChannel)
  ) {
    return null;
  }
  return Object.freeze([hwType, hwIndex, serial, hwChannel] as const);
}

/** Strict element-wise equality between two Vector XL 4-tuples. */
export function sameXlExpectation(a: XlExpectation, b: XlExpectation): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function parseXlNetworkIdentities(
  list: Record<string, unknown>,
  rawTargets: readonly unknown[],
): ReadonlyMap<string, XlChannelIdentity> | null {
  if (list['vehicle_sil_targets'] !== 1 || text(list['tool']) !== 'vehicle_sil_vector_xl_bridge') {
    return null;
  }
  const byValue = new Map<string, XlChannelIdentity>();
  const seenKeys = new Set<string>();
  for (const target of rawTargets) {
    if (!isObject(target) || typeof target['usable'] !== 'boolean') return null;
    if (!target['usable']) continue;
    const value = text(target['value']);
    const can = target['can'];
    if (value === null || !isObject(can)) return null;
    const kind = can['target'];
    const num = can['number'];
    if (
      (kind !== 'virtual' && kind !== 'physical') ||
      typeof num !== 'number' ||
      !Number.isInteger(num) ||
      num < 1 ||
      num > 64
    ) {
      return null;
    }
    if (value !== `${kind}:${num}`) return null;
    const expectXl = validateXlExpectation([
      can['hw_type'],
      can['hw_index'],
      can['serial'],
      can['hw_channel'],
    ]);
    if (expectXl === null) return null;
    const key = expectXl.join(':');
    if (byValue.has(value) || seenKeys.has(key)) return null;
    seenKeys.add(key);
    byValue.set(value, Object.freeze({ target: kind, number: num, expect_xl: expectXl }));
  }
  return byValue;
}

/**
 * The entries of every backend of the answer, in its order: the targets of a backend that listed, and one entry with
 * the launcher's sentence for a backend that could not (`list.error`). An error finding of the answer (a file that
 * cannot be read) is an entry of its own, after them. A target without a `value` is left out.
 */
export function entriesOf(answer: Connections): ConnectEntry[] {
  const entries: ConnectEntry[] = [];
  const networks = answer.connections['networks'];
  for (const network of Array.isArray(networks) ? networks : []) {
    if (!isObject(network) || !isObject(network['list'])) continue; // a LIN network has no list
    const list = network['list'];
    const backend = text(list['backend']) ?? text(network['backend']);
    const kind = text(network['kind']);
    const rawTargets = Array.isArray(list['targets']) ? list['targets'] : [];
    const xlIdentities =
      kind === 'can' && backend === 'xl' ? parseXlNetworkIdentities(list, rawTargets) : null;
    for (const target of rawTargets) {
      if (!isObject(target)) continue;
      const value = text(target['value']);
      if (value === null) continue;
      const usable = target['usable'] === true;
      const xl = usable && xlIdentities !== null ? xlIdentities.get(value) : undefined;
      entries.push({
        backend,
        value,
        label: text(target['label']) ?? value,
        detail: text(target['detail']) ?? '',
        usable,
        reason: text(target['reason']),
        ...(xl !== undefined ? { xl } : {}),
      });
    }
    if (isObject(list['error'])) {
      entries.push({ backend, error: text(list['error']['message']) ?? 'the list failed' });
    }
  }
  const findings = answer.connections['findings'];
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (isObject(finding) && finding['severity'] === 'error' && text(finding['message']) !== null) {
      entries.push({ backend: null, error: text(finding['message'])! });
    }
  }
  return entries;
}

/** Result of reconciling a current draft connect choice against a fresh candidate listing. */
export type ConnectReconcileDecision =
  { readonly action: 'keep' } | { readonly action: 'revert'; readonly reason: string };

/**
 * Checks whether an existing `(chosen, pinned)` selection remains valid under fresh `entries`.
 * Never auto-backfills or updates `expect_xl` to a newer channel: any unknown, ambiguous, missing-pin,
 * backend-switched, or changed Vector XL channel reverts to `'none'` for explicit re-selection.
 */
export function reconcileConnectChoice(
  chosen: string,
  pinned: XlExpectation | null,
  entries: readonly ConnectEntry[],
  fallback = 'back to SIL Kit only',
): ConnectReconcileDecision {
  if (chosen === 'none' || chosen === '') return { action: 'keep' };
  const matches = entries.filter((e): e is ConnectTarget => !('error' in e) && e.value === chosen);
  if (matches.length === 0) {
    return {
      action: 'revert',
      reason: `'${chosen}' is not in the list of this computer: ${fallback}`,
    };
  }
  if (matches.length > 1) {
    return {
      action: 'revert',
      reason: `'${chosen}' is ambiguous in the list of this computer: ${fallback}`,
    };
  }
  const offered = matches[0]!;
  if (!offered.usable) {
    return {
      action: 'revert',
      reason: `'${chosen}' cannot be used${offered.reason ? ` (${offered.reason})` : ''}: ${fallback}`,
    };
  }
  if (offered.backend === 'xl') {
    if (!offered.xl || offered.value !== `${offered.xl.target}:${offered.xl.number}`) {
      return {
        action: 'revert',
        reason: `'${chosen}' has no verified Vector XL channel identity: ${fallback}`,
      };
    }
    if (pinned === null) {
      return {
        action: 'revert',
        reason: `'${chosen}' requires explicit Vector XL channel selection: ${fallback}`,
      };
    }
    if (!sameXlExpectation(pinned, offered.xl.expect_xl)) {
      return {
        action: 'revert',
        reason: `'${chosen}' changed to a different Vector XL channel: ${fallback}`,
      };
    }
    return { action: 'keep' };
  }
  if (pinned !== null) {
    return {
      action: 'revert',
      reason: `'${chosen}' is no longer a Vector XL channel: ${fallback}`,
    };
  }
  return { action: 'keep' };
}

/** Result of an explicit operator selection from a rendered `<vsil-connect>` dropdown. */
export type ExplicitConnectSelection =
  | { readonly target: string; readonly expect_xl: XlExpectation | null }
  | { readonly revert: string };

/**
 * Resolves an explicit operator choice against the rendered `offered` entry.
 * Unlisted, ambiguous, or unusable targets revert to `'none'` without committing an unpinned selection.
 * Vector XL targets require a verified `entry.xl` 4-tuple; non-XL targets clear any prior `expect_xl`.
 */
export function selectConnectChoice(
  value: string,
  offered: ConnectTarget | undefined,
  options?: { readonly ambiguous?: boolean | undefined; readonly fallback?: string | undefined },
): ExplicitConnectSelection {
  if (value === 'none' || value === '') return { target: 'none', expect_xl: null };
  const fallback = options?.fallback ?? 'back to SIL Kit only';
  if (options?.ambiguous === true) {
    return {
      revert: `'${value}' is ambiguous in the list of this computer: ${fallback}`,
    };
  }
  if (!offered || offered.value !== value) {
    return {
      revert: `'${value}' is not in the list of this computer: ${fallback}`,
    };
  }
  if (!offered.usable) {
    return {
      revert: `'${value}' cannot be used${offered.reason ? ` (${offered.reason})` : ''}: ${fallback}`,
    };
  }
  if (offered.backend === 'xl') {
    if (!offered.xl || offered.value !== `${offered.xl.target}:${offered.xl.number}`) {
      return {
        revert: `'${value}' has no verified Vector XL channel identity: ${fallback}`,
      };
    }
    return { target: value, expect_xl: offered.xl.expect_xl };
  }
  return { target: value, expect_xl: null };
}

/** Tracks link and server instance across `Front.status` updates for `<vsil-connect>` invalidation. */
export interface ConnectLinkCursor {
  readonly link: Link;
  readonly instance: string | null;
  readonly initialConnecting: boolean;
}

/**
 * Advances the `<vsil-connect>` link/instance cursor and reports whether cached candidates and in-flight
 * listing requests must be invalidated. Initial `connecting -> online` preserves a listing obtained during
 * startup; any disconnect, reconnect, or server instance switch invalidates.
 */
export function stepConnectLink(
  prev: ConnectLinkCursor,
  next: { readonly link: Link; readonly instance: string | null },
): { readonly cursor: ConnectLinkCursor; readonly invalidate: boolean } {
  const instanceChanged =
    prev.instance !== null && next.instance !== null && next.instance !== prev.instance;
  const isInitialConnect =
    prev.initialConnecting && (next.link === 'connecting' || next.link === 'online');
  const linkChanged = !isInitialConnect && (next.link !== 'online' || prev.link !== 'online');
  return {
    cursor: {
      link: next.link,
      instance: next.instance ?? prev.instance,
      initialConnecting: prev.initialConnecting && next.link === 'connecting' && !instanceChanged,
    },
    invalidate: linkChanged || instanceChanged,
  };
}

/** The counts of the `outside` events of one run. */
interface Counts {
  run_id: string;
  networks: ReadonlyMap<string, { to: number; from: number }>;
}

/**
 * Extracts `role: bridge` outside rows from `check.raw.time_lock.because` for participants not already represented
 * by `--connect` rows.
 */
export function bridgeTimeLockRows(
  check: CheckResult | null | undefined,
  connectedNetworks: ReadonlySet<string>,
): Outside[] {
  if (!check) return [];
  const rawLock = check.raw?.['time_lock'];
  if (!isObject(rawLock)) return [];
  const rawBecause = rawLock['because'];
  if (!Array.isArray(rawBecause) || rawBecause.length === 0) return [];
  const locked = rawLock['locked'] === true;

  const networkNames = new Set(
    check.networks.map((n) => n.name).filter((name): name is string => typeof name === 'string'),
  );
  const bridgeParticipants = new Set(
    check.participants
      .filter((p) => p.role === 'bridge' && p.enabled !== false && typeof p.name === 'string')
      .map((p) => p.name as string),
  );
  const rows: Outside[] = [];
  const seen = new Set<string>();
  for (const entry of rawBecause) {
    if (typeof entry !== 'string' || entry.length === 0 || seen.has(entry)) continue;
    if (connectedNetworks.has(entry)) continue;
    const isDeclaredBridge = bridgeParticipants.has(entry);
    const isUnknownNonNetwork = bridgeParticipants.size === 0 && !networkNames.has(entry);
    if (!isDeclaredBridge && !isUnknownNonNetwork) continue;
    seen.add(entry);
    const attachedNetworks = check.networks
      .filter((n) => typeof n.name === 'string' && n.participants.includes(entry))
      .map((n) => n.name as string);
    rows.push({
      network: attachedNetworks.length > 0 ? attachedNetworks.join(', ') : entry,
      target: 'role: bridge',
      participant: entry,
      link: null,
      bus: null,
      condition: 'ok',
      reasons: locked ? ['time-locked'] : [],
      nothing_received: false,
      to_outside: null,
      from_outside: null,
      role: 'bridge',
      time_locked: locked,
    });
  }
  return rows;
}

/**
 * The rows of `front.outside`: `outside[]` of the launcher's last `state` while the launcher of the run runs, each with
 * the counts of the last `outside` event of its network in that run (null until one has arrived on this page: the
 * server does not send old ones again after a reconnect), followed by any `role: bridge` participants surfaced from
 * `session.check.raw.time_lock.because`. Returns the value and the function that stops it.
 */
export function outsideRows(
  low: GuiClient,
  onError: ErrorSink,
): { value: Readable<readonly Outside[]>; stop: () => void } {
  const counts = new Writable<Counts | null>(null, Object.is, onError);
  const stop = low.session.onMessages((batch: readonly ServerMessage[]) => {
    let next = counts.get();
    for (const message of batch) {
      if (message.type !== 'event' || message.event.event !== 'outside') continue;
      const { network, to_outside, from_outside } = message.event;
      const networks = new Map(next?.run_id === message.run_id ? next.networks : []);
      networks.set(network, { to: to_outside, from: from_outside });
      next = { run_id: message.run_id, networks };
    }
    if (next !== counts.get()) counts.set(next);
  });
  const value = derived(
    [low.session.session, counts],
    (): readonly Outside[] => {
      const session = low.session.session.get();
      if (!session || !isRunActive(session)) return [];
      const known = counts.get();
      const of = known?.run_id === session.id ? known.networks : new Map();
      const connected = (session.launcherState?.outside ?? []).map((row) => {
        const count = of.get(row.network);
        return {
          network: row.network,
          target: row.target,
          ...(row.virtual_target !== undefined ? { virtual_target: row.virtual_target } : {}),
          participant: row.participant,
          link: row.link,
          bus: row.bus,
          condition: row.condition,
          reasons: row.reasons,
          nothing_received: row.nothing_received,
          to_outside: count?.to ?? null,
          from_outside: count?.from ?? null,
        };
      });
      const connectedNetworks = new Set(connected.map((r) => r.network));
      const bridges = bridgeTimeLockRows(session.check, connectedNetworks);
      return bridges.length > 0 ? [...connected, ...bridges] : connected;
    },
    sameData,
    onError,
  );
  return { value, stop };
}
