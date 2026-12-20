import { VariableInfo, VariablePeer } from '@vehicle-sil/gui-client';
import {
  DashboardSpec,
  autoDashboard,
  countItems,
  filterDashboard,
} from '../widgets/dashboard-spec';
import {
  DENSITY_STORAGE_KEY,
  DenseEcuGroup,
  PINS_STORAGE_KEY,
  VIEW_MODE_STORAGE_KEY,
  buildDenseGroups,
  collectEcuNames,
  countDenseGroupItems,
  denseBadgeOf,
  filterDashboardByPeer,
  filterDenseGroups,
  orderPeersByParticipants,
  readStoredDensity,
  readStoredPins,
  readStoredViewMode,
  storeDensity,
  storePins,
  storeViewMode,
  valuesDiffer,
  variableKey,
} from './workbench-model';

const makeVar = (overrides: Partial<VariableInfo> & { name: string }): VariableInfo => ({
  type: 'real',
  role: 'output',
  writable: false,
  builtin: false,
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...overrides,
});
const inputVar = (name: string, over: Partial<VariableInfo> = {}) =>
  makeVar({ name, type: 'bool', role: 'input', writable: true, ...over });
const peerOf = (name: string, ...variables: VariableInfo[]): VariablePeer => ({
  name,
  connected: true,
  step0_eligible: true,
  variables,
});
const connectedVar = (builtin = true) => inputVar('ecu.connected', { builtin });
const busVars = (net: string) =>
  ['connected', 'tx', 'rx'].map((leaf) => inputVar(`ecu.bus.${net}.${leaf}`, { builtin: true }));
const monitoringVar = (name: string) =>
  makeVar({ name, type: 'integer', role: 'output', writable: false, builtin: true });

const EMPTY = new Set<string>();
const filter = (
  groups: readonly DenseEcuGroup[],
  over: Partial<Parameters<typeof filterDenseGroups>[1]> = {},
) =>
  filterDenseGroups(groups, {
    selectedEcu: null,
    query: '',
    filter: 'all',
    pins: EMPTY,
    changed: EMPTY,
    ...over,
  });

describe('workbench-model', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('classifies variables into DI / DO / AI / AO / IN / OUT badges', () => {
    const cases: [Partial<VariableInfo> & { name: string }, string][] = [
      [{ name: 'a', type: 'bool', writable: true }, 'DI'],
      [{ name: 'b', type: 'bool', writable: false }, 'DO'],
      [{ name: 'c', type: 'real', writable: true }, 'AI'],
      [{ name: 'd', type: 'integer', writable: true }, 'AI'],
      [{ name: 'e', type: 'real', writable: false }, 'AO'],
      [{ name: 'f', type: 'integer', writable: false }, 'AO'],
      [{ name: 'g', type: 'enum', writable: true }, 'IN'],
      [{ name: 'h', type: 'enum', writable: false }, 'OUT'],
    ];
    for (const [spec, expected] of cases) {
      expect(denseBadgeOf(makeVar(spec))).toBe(expected);
    }
  });

  it('reads and writes view mode, density, and pins safely even with corrupt or missing storage', () => {
    expect(readStoredViewMode(window)).toBe('standard');
    expect(readStoredDensity(window)).toBe('M');
    expect([...readStoredPins(window)]).toEqual([]);

    storeViewMode(window, 'workbench');
    storeDensity(window, 'S');
    storePins(window, new Set(['Engine/speed', 'Body/lamp']));

    expect(readStoredViewMode(window)).toBe('workbench');
    expect(readStoredDensity(window)).toBe('S');
    expect([...readStoredPins(window)]).toEqual(['Engine/speed', 'Body/lamp']);

    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'bogus');
    localStorage.setItem(DENSITY_STORAGE_KEY, 'XL');
    localStorage.setItem(PINS_STORAGE_KEY, '{not-json');
    expect(readStoredViewMode(window)).toBe('standard');
    expect(readStoredDensity(window)).toBe('M');
    expect([...readStoredPins(window)]).toEqual([]);

    localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify([42, null, 'no-slash', 'Engine/ok']));
    expect([...readStoredPins(window)]).toEqual(['Engine/ok']);

    const throwingWin = {
      get localStorage(): Storage {
        throw new Error('blocked');
      },
    } as unknown as Window;
    expect(readStoredViewMode(throwingWin)).toBe('standard');
    expect(readStoredDensity(throwingWin)).toBe('M');
    expect([...readStoredPins(throwingWin)]).toEqual([]);
    expect(() => storeViewMode(throwingWin, 'workbench')).not.toThrow();
    expect(() => storeDensity(throwingWin, 'L')).not.toThrow();
    expect(() => storePins(throwingWin, new Set(['Engine/a']))).not.toThrow();
  });

  it('collects ECU names and filters DashboardSpec including custom panels and connections', () => {
    const peers = [
      peerOf('Engine', makeVar({ name: 'rpm' })),
      peerOf('Body', makeVar({ name: 'door', type: 'bool' })),
    ];
    const spec: DashboardSpec = {
      sections: [
        {
          title: 'Engine',
          connection: { peer: 'Engine', name: 'ecu.connected' },
          items: [
            { peer: 'Engine', name: 'rpm', widget: 'value' },
            { panel: 'engine-panel', variables: [{ peer: 'Engine', name: 'rpm' }] },
          ],
        },
        {
          title: 'Body',
          items: [{ peer: 'Body', name: 'door', widget: 'lamp' }, { panel: 'body-panel' }],
        },
      ],
    };

    expect(collectEcuNames(peers, spec)).toEqual(['Engine', 'Body']);
    expect(filterDashboardByPeer(spec, null)).toBe(spec);

    const onlyEngine = filterDashboardByPeer(spec, 'Engine');
    expect(onlyEngine.sections).toHaveLength(1);
    expect(onlyEngine.sections[0].title).toBe('Engine');
    expect(onlyEngine.sections[0].connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(onlyEngine.sections[0].items).toHaveLength(2);

    const onlyBody = filterDashboardByPeer(spec, 'Body');
    expect(onlyBody.sections).toHaveLength(1);
    expect(onlyBody.sections[0].title).toBe('Body');
    expect(onlyBody.sections[0].items).toHaveLength(2);
  });

  it('builds dense groups, strips ecu.connected into header, and filters by ECU/query/chip', () => {
    const groups = buildDenseGroups([
      peerOf(
        'Engine',
        connectedVar(false),
        inputVar('en'),
        makeVar({ name: 'rpm', min: 0, max: 8000 }),
      ),
      peerOf('Brake', inputVar('pressure', { type: 'real' })),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(groups[0].items.map((i) => i.info.name)).toEqual(['en', 'rpm']);
    expect(groups[0].items[1].hasRange).toBe(true);

    const pins = new Set([variableKey('Engine', 'rpm')]);
    const changed = new Set([variableKey('Brake', 'pressure')]);

    const allResult = filter(groups, { pins, changed });
    expect(allResult.total).toBe(4);
    expect(allResult.shown).toBe(4);
    expect(allResult.counts).toEqual({
      all: 4,
      input: 3,
      output: 1,
      pinned: 1,
      changed: 1,
      monitoring: 0,
    });

    const pinnedResult = filter(groups, { filter: 'pinned', pins, changed });
    expect(pinnedResult.shown).toBe(1);
    expect(pinnedResult.groups[0].items[0].key).toBe('Engine/rpm');

    const changedResult = filter(groups, { filter: 'changed', pins, changed });
    expect(changedResult.shown).toBe(1);
    expect(changedResult.groups[0].items[0].key).toBe('Brake/pressure');

    const ecuInputResult = filter(groups, {
      selectedEcu: 'Engine',
      filter: 'input',
      pins,
      changed,
    });
    expect(ecuInputResult.shown).toBe(2);
    expect(ecuInputResult.counts).toEqual({
      all: 3,
      input: 2,
      output: 1,
      pinned: 1,
      changed: 0,
      monitoring: 0,
    });
  });

  it('retains connection-only ECU groups in All and Input filters when query matches peer or ecu.connected', () => {
    const groups = buildDenseGroups([
      peerOf('Gateway', connectedVar(false)),
      peerOf('Engine', makeVar({ name: 'rpm' })),
    ]);

    expect(filter(groups).groups.map((g) => g.peer)).toEqual(['Gateway', 'Engine']);
    expect(filter(groups, { filter: 'input' }).groups.map((g) => g.peer)).toEqual(['Gateway']);

    for (const f of ['output', 'pinned', 'changed'] as const) {
      expect(filter(groups, { filter: f }).groups.map((g) => g.peer)).not.toContain('Gateway');
    }

    expect(filter(groups, { query: 'gateway' }).groups.map((g) => g.peer)).toEqual(['Gateway']);
    expect(
      filter(groups, { query: 'ecu.connected', filter: 'input' }).groups.map((g) => g.peer),
    ).toEqual(['Gateway']);
    expect(filter(groups, { query: 'unrelated' }).groups).toEqual([]);
  });

  it('compares values accurately with valuesDiffer', () => {
    expect(valuesDiffer(false, false)).toBe(false);
    expect(valuesDiffer(false, true)).toBe(true);
    expect(valuesDiffer(10, 10)).toBe(false);
    expect(valuesDiffer(10, 10.5)).toBe(true);
    expect(valuesDiffer(null, null)).toBe(false);
    expect(valuesDiffer(null, 0)).toBe(true);
  });

  it('groups ecu.bus.<net>.{connected,tx,rx} into busGates on DenseEcuGroup and matches ecu.bus / net / rx / tx queries', () => {
    const groups = buildDenseGroups([
      peerOf(
        'Engine',
        connectedVar(),
        ...busVars('CAN1'),
        ...busVars('LIN1'),
        makeVar({ name: 'rpm' }),
      ),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(groups[0].busGates.map((g) => g.network)).toEqual(['CAN1', 'LIN1']);
    expect(groups[0].items.map((i) => i.info.name)).toEqual(['rpm']);

    for (const query of ['ecu.bus', 'CAN1', 'rx', 'tx', 'engine lin1']) {
      const res = filter(groups, { query });
      expect(res.groups, `query=${query}`).toHaveLength(1);
      expect(res.groups[0].busGates.length, `query=${query}`).toBeGreaterThan(0);
    }

    const onlyCan1 = filter(groups, { query: 'CAN1', filter: 'input' });
    expect(onlyCan1.groups[0].busGates.map((g) => g.network)).toEqual(['CAN1']);

    const outputOnly = filter(groups, { query: 'CAN1', filter: 'output' });
    expect(outputOnly.groups).toEqual([]);
    expect(outputOnly.shown).toBe(0);
  });

  it('matches Standard countItems across unfiltered, ecu.bus, ecu.connected, and variable queries', () => {
    const peers = [
      peerOf(
        'Engine',
        connectedVar(),
        ...busVars('PowertrainCAN'),
        inputVar('engine.throttle', { type: 'real' }),
        makeVar({ name: 'engine.speed' }),
      ),
      peerOf(
        'Transmission',
        connectedVar(),
        ...busVars('PowertrainCAN'),
        ...busVars('BodyCAN'),
        makeVar({ name: 'trans.gear', type: 'integer' }),
      ),
    ];

    const standard = autoDashboard(peers, (p) => `${p} monitoring`);
    const groups = buildDenseGroups(peers);

    // Standard: 3 regular items + 2 ecu.connected + 3 busGates = 8
    expect(countItems(standard)).toBe(8);

    for (const query of ['', 'ecu.bus', 'ecu.connected', 'BodyCAN', 'engine.speed']) {
      const stdFiltered = filterDashboard(standard, query);
      const wbFiltered = filter(groups, { query });
      expect(wbFiltered.total, `total for query=${query}`).toBe(countItems(standard));
      expect(wbFiltered.shown, `shown for query=${query}`).toBe(countItems(stdFiltered));
      expect(wbFiltered.counts.all, `counts.all for query=${query}`).toBe(countItems(stdFiltered));
      expect(
        wbFiltered.groups.reduce((sum, g) => sum + countDenseGroupItems(g), 0),
        `sum of ECU badges for query=${query}`,
      ).toBe(wbFiltered.shown);
    }

    const busSearch = filter(groups, { query: 'ecu.bus' });
    expect(busSearch.total).toBe(8);
    expect(busSearch.shown).toBe(3);
    expect(busSearch.counts).toEqual({
      all: 3,
      input: 3,
      output: 0,
      pinned: 0,
      changed: 0,
      monitoring: 0,
    });
    expect(busSearch.groups.every((g) => g.connection === null)).toBe(true);
    expect(busSearch.groups.map((g) => countDenseGroupItems(g))).toEqual([1, 2]);
  });

  it('orders peers by check.participants declaration order and appends unlisted peers in connection order', () => {
    const peers = ['ExternalProbe', 'Transmission', 'Dashboard', 'ExtraNode', 'Engine'].map(
      (name) => peerOf(name, makeVar({ name: name[0].toLowerCase() })),
    );

    expect(
      orderPeersByParticipants(peers, ['Engine', 'Transmission', 'Dashboard']).map((p) => p.name),
    ).toEqual(['Engine', 'Transmission', 'Dashboard', 'ExternalProbe', 'ExtraNode']);

    const connectionOrder = ['ExternalProbe', 'Transmission', 'Dashboard', 'ExtraNode', 'Engine'];
    expect(orderPeersByParticipants(peers, []).map((p) => p.name)).toEqual(connectionOrder);
    expect(orderPeersByParticipants(peers, null).map((p) => p.name)).toEqual(connectionOrder);
  });

  it('collapses built-in monitoring variables (peer.*, j1939.*, can.*, lin.*, eth.*) until toggled or searched', () => {
    const groups = buildDenseGroups([
      peerOf(
        'Gateway',
        inputVar('gateway.throttle', { type: 'real' }),
        monitoringVar('peer.steps'),
        monitoringVar('j1939.CAN1.frames_sent'),
        monitoringVar('can.CAN1.frames_received'),
        monitoringVar('lin.LIN1.frames_sent'),
        monitoringVar('eth.ETH0.frames_sent'),
      ),
    ]);

    const collapsed = filter(groups, { showMonitoring: false });
    expect(collapsed.total).toBe(6);
    expect(collapsed.shown).toBe(1);
    expect(collapsed.counts).toEqual({
      all: 1,
      input: 1,
      output: 0,
      pinned: 0,
      changed: 0,
      monitoring: 5,
    });
    expect(collapsed.groups[0].items.map((i) => i.info.name)).toEqual(['gateway.throttle']);

    const expanded = filter(groups, { showMonitoring: true });
    expect(expanded.shown).toBe(6);
    expect(expanded.counts).toEqual({
      all: 6,
      input: 1,
      output: 5,
      pinned: 0,
      changed: 0,
      monitoring: 5,
    });

    const searched = filter(groups, { query: 'lin.', showMonitoring: false });
    expect(searched.shown).toBe(1);
    expect(searched.groups[0].items.map((i) => i.info.name)).toEqual(['lin.LIN1.frames_sent']);
  });
});
