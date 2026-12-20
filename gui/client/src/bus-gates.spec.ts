import {
  BUS_GATE_MODES,
  ECU_BUS_PREFIX,
  ECU_CONNECTED_VARIABLE,
  busGateVariableName,
  busGateWritesForMode,
  computeBusGateState,
  discoverBusGateNetworks,
  discoverPeerBusGates,
  isBusGateVariableName,
  parseBusGateVariable,
} from './bus-gates';
import type { VariableInfo, VariablePeer } from './variables';

function boolVar(name: string, overrides: Partial<VariableInfo> = {}): VariableInfo {
  return {
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: true,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...overrides,
  };
}

describe('parseBusGateVariable & variable naming helpers', () => {
  it('parses ecu.connected and ecu.bus.<net>.{connected,tx,rx}', () => {
    expect(parseBusGateVariable(ECU_CONNECTED_VARIABLE)).toEqual({ kind: 'ecu-connected' });
    expect(parseBusGateVariable('ecu.bus.CAN1.connected')).toEqual({
      kind: 'bus',
      network: 'CAN1',
      axis: 'connected',
    });
    expect(parseBusGateVariable('ecu.bus.CAN1.tx')).toEqual({
      kind: 'bus',
      network: 'CAN1',
      axis: 'tx',
    });
    expect(parseBusGateVariable('ecu.bus.CAN1.rx')).toEqual({
      kind: 'bus',
      network: 'CAN1',
      axis: 'rx',
    });
  });

  it('uses lastIndexOf(".") after ecu.bus. so network names containing dots work', () => {
    expect(parseBusGateVariable('ecu.bus.CAN.1.connected')).toEqual({
      kind: 'bus',
      network: 'CAN.1',
      axis: 'connected',
    });
    expect(parseBusGateVariable('ecu.bus.veh.powertrain.j1939.rx')).toEqual({
      kind: 'bus',
      network: 'veh.powertrain.j1939',
      axis: 'rx',
    });
    expect(parseBusGateVariable('ecu.bus.net.tx.rx')).toEqual({
      kind: 'bus',
      network: 'net.tx',
      axis: 'rx',
    });
  });

  it('rejects malformed or unrelated variable names', () => {
    for (const invalid of [
      '',
      'ecu.connected.extra',
      'ecu.bus.',
      'ecu.bus.rx',
      'ecu.bus..rx',
      'ecu.bus.CAN1.',
      'ecu.bus.CAN1.status',
      'ecu.bus.CAN1.TX',
      'can.CAN1.rx',
      'engine.throttle',
    ]) {
      expect(parseBusGateVariable(invalid), invalid).toBeNull();
      expect(isBusGateVariableName(invalid), invalid).toBe(false);
    }
    expect(isBusGateVariableName('ecu.connected')).toBe(true);
    expect(isBusGateVariableName('ecu.bus.CAN1.tx')).toBe(true);
  });

  it('builds canonical names via busGateVariableName and rejects empty networks', () => {
    expect(ECU_BUS_PREFIX).toBe('ecu.bus.');
    expect(busGateVariableName('CAN.1', 'connected')).toBe('ecu.bus.CAN.1.connected');
    expect(busGateVariableName('CAN1', 'tx')).toBe('ecu.bus.CAN1.tx');
    expect(busGateVariableName('CAN1', 'rx')).toBe('ecu.bus.CAN1.rx');
    expect(() => busGateVariableName('', 'rx')).toThrow(/non-empty/);
  });
});

describe('discoverPeerBusGates & discoverBusGateNetworks', () => {
  it('preserves peer order and schema network order per peer, including dotted network names', () => {
    const peers: VariablePeer[] = [
      {
        name: 'Gateway',
        connected: true,
        step0_eligible: true,
        variables: [
          boolVar('ecu.connected'),
          boolVar('engine.flag', { builtin: false }),
          boolVar('ecu.bus.ETH.0.connected'),
          boolVar('ecu.bus.ETH.0.tx'),
          boolVar('ecu.bus.ETH.0.rx'),
          boolVar('ecu.bus.CAN_B.rx'),
          boolVar('ecu.bus.CAN_B.tx'),
          boolVar('ecu.bus.CAN_B.connected'),
          boolVar('ecu.bus.CAN_A.connected'),
          boolVar('ecu.bus.CAN_A.tx'),
          boolVar('ecu.bus.CAN_A.rx'),
        ],
      },
      {
        name: 'Sensor',
        connected: false,
        step0_eligible: true,
        variables: [
          boolVar('ecu.connected'),
          boolVar('ecu.bus.CAN_A.connected'),
          boolVar('ecu.bus.CAN_A.tx', { writable: false, role: 'output' }),
          boolVar('ecu.bus.CAN_A.rx'),
          // Partial bus missing tx
          boolVar('ecu.bus.LIN1.connected'),
          boolVar('ecu.bus.LIN1.rx'),
          // Non-bool variable with matching name is ignored
          boolVar('ecu.bus.BAD.connected', { type: 'integer' }),
        ],
      },
      {
        name: 'PlainEcu',
        connected: true,
        step0_eligible: true,
        variables: [boolVar('ecu.connected')],
      },
    ];

    const grouped = discoverPeerBusGates(peers);
    expect(grouped.map((g) => g.peer)).toEqual(['Gateway', 'Sensor', 'PlainEcu']);
    expect(grouped[0]!.networks.map((n) => n.network)).toEqual(['ETH.0', 'CAN_B', 'CAN_A']);
    expect(grouped[0]!.networks[0]).toEqual({
      peer: 'Gateway',
      peerConnected: true,
      network: 'ETH.0',
      hasEcuConnected: true,
      ecuConnectedWritable: true,
      connected: 'ecu.bus.ETH.0.connected',
      tx: 'ecu.bus.ETH.0.tx',
      rx: 'ecu.bus.ETH.0.rx',
      complete: true,
      writable: true,
    });
    expect(grouped[1]!.networks.map((n) => n.network)).toEqual(['CAN_A', 'LIN1']);
    expect(grouped[1]!.networks[0]!.complete).toBe(true);
    expect(grouped[1]!.networks[0]!.writable).toBe(false);
    expect(grouped[1]!.networks[1]!.complete).toBe(false);
    expect(grouped[1]!.networks[1]!.writable).toBe(false);
    expect(grouped[2]!.hasEcuConnected).toBe(true);
    expect(grouped[2]!.networks).toEqual([]);

    expect(discoverBusGateNetworks(peers).map((n) => `${n.peer}/${n.network}`)).toEqual([
      'Gateway/ETH.0',
      'Gateway/CAN_B',
      'Gateway/CAN_A',
      'Sensor/CAN_A',
      'Sensor/LIN1',
    ]);
    expect(
      discoverBusGateNetworks(peers, { peer: 'Gateway' }).map((n) => `${n.peer}/${n.network}`),
    ).toEqual(['Gateway/ETH.0', 'Gateway/CAN_B', 'Gateway/CAN_A']);
    expect(
      discoverBusGateNetworks(peers, { network: 'CAN_A' }).map((n) => `${n.peer}/${n.network}`),
    ).toEqual(['Gateway/CAN_A', 'Sensor/CAN_A']);
    expect(
      discoverBusGateNetworks(peers, { peer: 'Sensor', network: 'CAN_A' }).map(
        (n) => `${n.peer}/${n.network}`,
      ),
    ).toEqual(['Sensor/CAN_A']);
    expect(
      discoverBusGateNetworks(peers, { peer: '', network: null }).map(
        (n) => `${n.peer}/${n.network}`,
      ),
    ).toHaveLength(5);
  });
});

describe('computeBusGateState', () => {
  it('computes all four canonical modes when ecu.connected is true', () => {
    expect(computeBusGateState(true, true, true, true)).toEqual({
      effectiveTx: true,
      effectiveRx: true,
      overriddenByEcu: false,
      mode: 'connected',
    });
    expect(computeBusGateState(true, true, true, false)).toEqual({
      effectiveTx: true,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'rx-cut',
    });
    expect(computeBusGateState(true, true, false, true)).toEqual({
      effectiveTx: false,
      effectiveRx: true,
      overriddenByEcu: false,
      mode: 'tx-cut',
    });
    expect(computeBusGateState(true, false, true, true)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
    expect(computeBusGateState(true, true, false, false)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
  });

  it('marks overriddenByEcu and blocks effective TX/RX when ecu.connected is false while preserving per-bus mode', () => {
    expect(computeBusGateState(false, true, true, true)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'connected',
    });
    expect(computeBusGateState(false, true, true, false)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'rx-cut',
    });
    expect(computeBusGateState(false, false, true, true)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'disconnected',
    });
    expect(computeBusGateState(false, null, null, null)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: true,
      mode: 'unknown',
    });
  });

  it('handles three-valued logic with null / undefined inputs accurately', () => {
    // Unknown ecu.connected, known bus gates: any false wins for effective TX/RX; all-true stays null
    expect(computeBusGateState(null, true, true, true)).toEqual({
      effectiveTx: null,
      effectiveRx: null,
      overriddenByEcu: false,
      mode: 'connected',
    });
    expect(computeBusGateState(null, true, true, false)).toEqual({
      effectiveTx: null,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'rx-cut',
    });
    expect(computeBusGateState(undefined, false, null, null)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
    // Partial bus readings: unknown axis prevents mode determination unless both are definitively false
    expect(computeBusGateState(true, null, true, false)).toEqual({
      effectiveTx: null,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'unknown',
    });
    expect(computeBusGateState(true, null, false, false)).toEqual({
      effectiveTx: false,
      effectiveRx: false,
      overriddenByEcu: false,
      mode: 'disconnected',
    });
    expect(computeBusGateState(null, null, null, null)).toEqual({
      effectiveTx: null,
      effectiveRx: null,
      overriddenByEcu: false,
      mode: 'unknown',
    });
  });
});

describe('busGateWritesForMode', () => {
  it('returns deterministic atomic multi-variable batches for all 4 modes', () => {
    expect(BUS_GATE_MODES).toEqual(['connected', 'rx-cut', 'tx-cut', 'disconnected']);

    expect(busGateWritesForMode('CAN1', 'connected')).toEqual({
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });
    expect(Object.keys(busGateWritesForMode('CAN1', 'connected'))).toEqual([
      'ecu.bus.CAN1.connected',
      'ecu.bus.CAN1.tx',
      'ecu.bus.CAN1.rx',
    ]);

    expect(busGateWritesForMode('CAN1', 'rx-cut')).toEqual({
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': false,
    });
    expect(busGateWritesForMode('CAN1', 'tx-cut')).toEqual({
      'ecu.bus.CAN1.connected': true,
      'ecu.bus.CAN1.tx': false,
      'ecu.bus.CAN1.rx': true,
    });
    expect(busGateWritesForMode('CAN1', 'disconnected')).toEqual({
      'ecu.bus.CAN1.connected': false,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });

    // Dotted network name
    expect(busGateWritesForMode('CAN.1', 'rx-cut')).toEqual({
      'ecu.bus.CAN.1.connected': true,
      'ecu.bus.CAN.1.tx': true,
      'ecu.bus.CAN.1.rx': false,
    });
  });

  it('round-trips every targetMode through computeBusGateState(true, ...)', () => {
    for (const mode of BUS_GATE_MODES) {
      const writes = busGateWritesForMode('CAN1', mode);
      const state = computeBusGateState(
        true,
        writes['ecu.bus.CAN1.connected'],
        writes['ecu.bus.CAN1.tx'],
        writes['ecu.bus.CAN1.rx'],
      );
      expect(state.mode).toBe(mode);
    }
  });

  it('distinguishes canonical disconnected writes from non-canonical tx=false,rx=false readings and handles peers without ecu.connected', () => {
    const writes = busGateWritesForMode('CAN1', 'disconnected');
    expect(writes).toEqual({
      'ecu.bus.CAN1.connected': false,
      'ecu.bus.CAN1.tx': true,
      'ecu.bus.CAN1.rx': true,
    });
    // Non-canonical (connected=true, tx=false, rx=false) computes mode='disconnected' but differs from canonical writes.
    expect(computeBusGateState(true, true, false, false).mode).toBe('disconnected');
    expect(writes['ecu.bus.CAN1.connected']).toBe(false);

    const peers: VariablePeer[] = [
      {
        name: 'Standalone',
        connected: true,
        step0_eligible: true,
        variables: [
          boolVar('ecu.bus.CAN1.connected'),
          boolVar('ecu.bus.CAN1.tx'),
          boolVar('ecu.bus.CAN1.rx'),
        ],
      },
    ];
    const [net] = discoverBusGateNetworks(peers);
    expect(net).toMatchObject({
      peer: 'Standalone',
      network: 'CAN1',
      hasEcuConnected: false,
      ecuConnectedWritable: false,
      complete: true,
      writable: true,
    });
  });
});
