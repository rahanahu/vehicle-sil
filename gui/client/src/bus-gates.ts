// Pure helpers for per-bus ECU connection gates (`ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}`).
import type { VariableInfo, VariablePeer } from './variables';

/** Built-in ECU-wide bus connection variable name. */
export const ECU_CONNECTED_VARIABLE = 'ecu.connected';

/** Prefix of built-in per-bus directional gate variable names (`ecu.bus.<net>.{connected,tx,rx}`). */
export const ECU_BUS_PREFIX = 'ecu.bus.';

/** One directional axis of a per-bus gate. */
export type BusGateAxis = 'connected' | 'tx' | 'rx';

/** The four target modes a per-bus gate can be switched to via one atomic multi-variable write. */
export type BusGateTargetMode = 'connected' | 'rx-cut' | 'tx-cut' | 'disconnected';

/** Observed mode of a per-bus gate (`unknown` when required readings have not arrived yet). */
export type BusGateMode = BusGateTargetMode | 'unknown';

/** All four target modes in display order. */
export const BUS_GATE_MODES: readonly BusGateTargetMode[] = [
  'connected',
  'rx-cut',
  'tx-cut',
  'disconnected',
] as const;

/** Result of parsing a built-in ECU or per-bus gate variable name. */
export type ParsedBusGateVariable =
  | { readonly kind: 'ecu-connected' }
  | { readonly kind: 'bus'; readonly network: string; readonly axis: BusGateAxis };

/** Discovered per-bus gate variables for one `(peer, network)` pair. */
export interface BusGateNetwork {
  readonly peer: string;
  readonly peerConnected: boolean;
  readonly network: string;
  readonly hasEcuConnected: boolean;
  readonly ecuConnectedWritable: boolean;
  readonly connected: string | null;
  readonly tx: string | null;
  readonly rx: string | null;
  /** True when all three `ecu.bus.<net>.{connected,tx,rx}` variables exist as bools. */
  readonly complete: boolean;
  /** True when all three `ecu.bus.<net>.{connected,tx,rx}` variables exist as writable bools. */
  readonly writable: boolean;
}

/** Per-ECU grouping of discovered `ecu.connected` and per-bus gate networks in schema order. */
export interface PeerBusGates {
  readonly peer: string;
  readonly peerConnected: boolean;
  readonly hasEcuConnected: boolean;
  readonly ecuConnectedWritable: boolean;
  readonly networks: readonly BusGateNetwork[];
}

/** Computed effective TX/RX state, ECU override flag, and per-bus gate mode. */
export interface BusGateState {
  readonly effectiveTx: boolean | null;
  readonly effectiveRx: boolean | null;
  readonly overriddenByEcu: boolean;
  readonly mode: BusGateMode;
}

/** Optional peer/network filter for `discoverBusGateNetworks`. */
export interface BusGateFilter {
  readonly peer?: string | null;
  readonly network?: string | null;
}

/** Builds the canonical variable name `ecu.bus.<network>.<axis>`. */
export function busGateVariableName(network: string, axis: BusGateAxis): string {
  if (network.length === 0) {
    throw new Error('bus gate network name must be non-empty');
  }
  return `${ECU_BUS_PREFIX}${network}.${axis}`;
}

/**
 * Parses `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}` variable names.
 * Uses `lastIndexOf('.')` after `ecu.bus.` so network names containing dots work reliably.
 */
export function parseBusGateVariable(name: string): ParsedBusGateVariable | null {
  if (name === ECU_CONNECTED_VARIABLE) {
    return { kind: 'ecu-connected' };
  }
  if (!name.startsWith(ECU_BUS_PREFIX)) {
    return null;
  }
  const rest = name.slice(ECU_BUS_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const network = rest.slice(0, dot);
  const suffix = rest.slice(dot + 1);
  if (suffix === 'connected' || suffix === 'tx' || suffix === 'rx') {
    return { kind: 'bus', network, axis: suffix };
  }
  return null;
}

/** Returns true when `name` is `ecu.connected` or `ecu.bus.<net>.{connected,tx,rx}`. */
export function isBusGateVariableName(name: string): boolean {
  return parseBusGateVariable(name) !== null;
}

interface MutableAxes {
  connected: VariableInfo | null;
  tx: VariableInfo | null;
  rx: VariableInfo | null;
}

/**
 * Extracts `ecu.connected` and per-bus `ecu.bus.<net>.{connected,tx,rx}` boolean variables
 * for each peer, preserving peer order and each peer's schema network order.
 */
export function discoverPeerBusGates(peers: readonly VariablePeer[]): PeerBusGates[] {
  const result: PeerBusGates[] = [];
  for (const peer of peers) {
    let ecuConnected: VariableInfo | null = null;
    const byNetwork = new Map<string, MutableAxes>();

    for (const info of peer.variables) {
      if (info.type !== 'bool') continue;
      const parsed = parseBusGateVariable(info.name);
      if (!parsed) continue;
      if (parsed.kind === 'ecu-connected') {
        ecuConnected ??= info;
        continue;
      }
      let entry = byNetwork.get(parsed.network);
      if (!entry) {
        entry = { connected: null, tx: null, rx: null };
        byNetwork.set(parsed.network, entry);
      }
      entry[parsed.axis] ??= info;
    }

    const hasEcuConnected = ecuConnected !== null;
    const ecuConnectedWritable = ecuConnected?.writable ?? false;
    const networks: BusGateNetwork[] = [];
    for (const [network, axes] of byNetwork) {
      const complete = axes.connected !== null && axes.tx !== null && axes.rx !== null;
      const writable =
        complete && axes.connected!.writable && axes.tx!.writable && axes.rx!.writable;
      networks.push({
        peer: peer.name,
        peerConnected: peer.connected,
        network,
        hasEcuConnected,
        ecuConnectedWritable,
        connected: axes.connected?.name ?? null,
        tx: axes.tx?.name ?? null,
        rx: axes.rx?.name ?? null,
        complete,
        writable,
      });
    }

    result.push({
      peer: peer.name,
      peerConnected: peer.connected,
      hasEcuConnected,
      ecuConnectedWritable,
      networks,
    });
  }
  return result;
}

/**
 * Flattens discovered per-bus gate networks across peers in schema order, applying optional
 * exact `peer` and/or `network` filters (empty/null filters match all).
 */
export function discoverBusGateNetworks(
  peers: readonly VariablePeer[],
  filter?: BusGateFilter,
): BusGateNetwork[] {
  const peerFilter = filter?.peer && filter.peer.length > 0 ? filter.peer : null;
  const networkFilter = filter?.network && filter.network.length > 0 ? filter.network : null;
  const out: BusGateNetwork[] = [];
  for (const group of discoverPeerBusGates(peers)) {
    if (peerFilter !== null && group.peer !== peerFilter) continue;
    for (const net of group.networks) {
      if (networkFilter !== null && net.network !== networkFilter) continue;
      out.push(net);
    }
  }
  return out;
}

function normalizeBool(value: boolean | null | undefined): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function andThree(a: boolean | null, b: boolean | null, c: boolean | null): boolean | null {
  if (a === false || b === false || c === false) return false;
  if (a === true && b === true && c === true) return true;
  return null;
}

function modeFromPair(tx: boolean | null, rx: boolean | null): BusGateMode {
  if (tx === true && rx === true) return 'connected';
  if (tx === true && rx === false) return 'rx-cut';
  if (tx === false && rx === true) return 'tx-cut';
  if (tx === false && rx === false) return 'disconnected';
  return 'unknown';
}

/**
 * Computes effective TX/RX gate status, parent `ecu.connected` override flag, and per-bus mode.
 *
 * - `effectiveTx`: `false` if any of `(ecuConnected, busConnected, busTx)` is `false`,
 *   `true` if all 3 are `true`, else `null`.
 * - `effectiveRx`: `false` if any of `(ecuConnected, busConnected, busRx)` is `false`,
 *   `true` if all 3 are `true`, else `null`.
 * - `overriddenByEcu`: `ecuConnected === false`.
 * - `mode`: per-bus gate mode derived from `(busConnected, busTx, busRx)` so the 4 mode buttons
 *   truthfully reflect the configured `ecu.bus.<net>.*` gates even when `ecu.connected === false`
 *   overrides effective TX and RX.
 */
export function computeBusGateState(
  ecuConnected: boolean | null | undefined,
  busConnected: boolean | null | undefined,
  busTx: boolean | null | undefined,
  busRx: boolean | null | undefined,
): BusGateState {
  const ecu = normalizeBool(ecuConnected);
  const bus = normalizeBool(busConnected);
  const tx = normalizeBool(busTx);
  const rx = normalizeBool(busRx);

  const effectiveTx = andThree(ecu, bus, tx);
  const effectiveRx = andThree(ecu, bus, rx);
  const overriddenByEcu = ecu === false;

  const busEffTx = andThree(true, bus, tx);
  const busEffRx = andThree(true, bus, rx);
  const mode = modeFromPair(busEffTx, busEffRx);

  return { effectiveTx, effectiveRx, overriddenByEcu, mode };
}

/**
 * Produces the deterministic multi-variable write map for one atomic `POST /api/write` batch
 * switching `ecu.bus.<network>.{connected,tx,rx}` to `targetMode`.
 *
 * - `'connected'`: connected=true, tx=true, rx=true
 * - `'rx-cut'` (TX & TxConfirmation safe): connected=true, tx=true, rx=false
 * - `'tx-cut'` (RX-only): connected=true, tx=false, rx=true
 * - `'disconnected'` (both cut): connected=false, tx=true, rx=true
 */
export function busGateWritesForMode(
  network: string,
  targetMode: BusGateTargetMode,
): Record<string, boolean> {
  const connectedName = busGateVariableName(network, 'connected');
  const txName = busGateVariableName(network, 'tx');
  const rxName = busGateVariableName(network, 'rx');

  switch (targetMode) {
    case 'connected':
      return { [connectedName]: true, [txName]: true, [rxName]: true };
    case 'rx-cut':
      return { [connectedName]: true, [txName]: true, [rxName]: false };
    case 'tx-cut':
      return { [connectedName]: true, [txName]: false, [rxName]: true };
    case 'disconnected':
      return { [connectedName]: false, [txName]: true, [rxName]: true };
    default: {
      const exhaustive: never = targetMode;
      throw new Error(`unknown bus gate target mode: ${String(exhaustive)}`);
    }
  }
}
