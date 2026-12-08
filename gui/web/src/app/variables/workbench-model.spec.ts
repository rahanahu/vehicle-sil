import { VariableInfo, VariablePeer } from '@vehicle-sil/gui-client';
import {
  DashboardSpec,
  autoDashboard,
  countItems,
  filterDashboard,
} from '../widgets/dashboard-spec';
import {
  DENSITY_STORAGE_KEY,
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

describe('workbench-model', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('classifies variables into DI / DO / AI / AO / IN / OUT badges', () => {
    expect(denseBadgeOf(makeVar({ name: 'a', type: 'bool', writable: true }))).toBe('DI');
    expect(denseBadgeOf(makeVar({ name: 'b', type: 'bool', writable: false }))).toBe('DO');
    expect(denseBadgeOf(makeVar({ name: 'c', type: 'real', writable: true }))).toBe('AI');
    expect(denseBadgeOf(makeVar({ name: 'd', type: 'integer', writable: true }))).toBe('AI');
    expect(denseBadgeOf(makeVar({ name: 'e', type: 'real', writable: false }))).toBe('AO');
    expect(denseBadgeOf(makeVar({ name: 'f', type: 'integer', writable: false }))).toBe('AO');
    expect(denseBadgeOf(makeVar({ name: 'g', type: 'enum', writable: true }))).toBe('IN');
    expect(denseBadgeOf(makeVar({ name: 'h', type: 'enum', writable: false }))).toBe('OUT');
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
    const peers: VariablePeer[] = [
      {
        name: 'Engine',
        connected: true,
        variables: [makeVar({ name: 'rpm' })],
      },
      {
        name: 'Body',
        connected: true,
        variables: [makeVar({ name: 'door', type: 'bool' })],
      },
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
    const peers: VariablePeer[] = [
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({ name: 'ecu.connected', type: 'bool', role: 'input', writable: true }),
          makeVar({ name: 'en', type: 'bool', role: 'input', writable: true }),
          makeVar({
            name: 'rpm',
            type: 'real',
            role: 'output',
            writable: false,
            min: 0,
            max: 8000,
          }),
        ],
      },
      {
        name: 'Brake',
        connected: true,
        variables: [makeVar({ name: 'pressure', type: 'real', role: 'input', writable: true })],
      },
    ];

    const groups = buildDenseGroups(peers);
    expect(groups).toHaveLength(2);
    expect(groups[0].connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(groups[0].items.map((i) => i.info.name)).toEqual(['en', 'rpm']);
    expect(groups[0].items[1].hasRange).toBe(true);

    const pins = new Set([variableKey('Engine', 'rpm')]);
    const changed = new Set([variableKey('Brake', 'pressure')]);

    const allResult = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'all',
      pins,
      changed,
    });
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

    const pinnedResult = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'pinned',
      pins,
      changed,
    });
    expect(pinnedResult.shown).toBe(1);
    expect(pinnedResult.groups[0].items[0].key).toBe('Engine/rpm');

    const changedResult = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'changed',
      pins,
      changed,
    });
    expect(changedResult.shown).toBe(1);
    expect(changedResult.groups[0].items[0].key).toBe('Brake/pressure');

    const ecuInputResult = filterDenseGroups(groups, {
      selectedEcu: 'Engine',
      query: '',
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
    const peers: VariablePeer[] = [
      {
        name: 'Gateway',
        connected: true,
        variables: [
          makeVar({ name: 'ecu.connected', type: 'bool', role: 'input', writable: true }),
        ],
      },
      {
        name: 'Engine',
        connected: true,
        variables: [makeVar({ name: 'rpm', type: 'real', role: 'output', writable: false })],
      },
    ];
    const groups = buildDenseGroups(peers);
    const empty = new Set<string>();

    // Visible under All and Input with empty query
    const allRes = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'all',
      pins: empty,
      changed: empty,
    });
    expect(allRes.groups.map((g) => g.peer)).toEqual(['Gateway', 'Engine']);

    const inputRes = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'input',
      pins: empty,
      changed: empty,
    });
    expect(inputRes.groups.map((g) => g.peer)).toEqual(['Gateway']);

    // Hidden under Output, Pinned, and Changed
    for (const filter of ['output', 'pinned', 'changed'] as const) {
      const res = filterDenseGroups(groups, {
        selectedEcu: null,
        query: '',
        filter,
        pins: empty,
        changed: empty,
      });
      expect(res.groups.map((g) => g.peer)).not.toContain('Gateway');
    }

    // Query matching peer name or ecu.connected keeps Gateway; unrelated query hides it
    expect(
      filterDenseGroups(groups, {
        selectedEcu: null,
        query: 'gateway',
        filter: 'all',
        pins: empty,
        changed: empty,
      }).groups.map((g) => g.peer),
    ).toEqual(['Gateway']);
    expect(
      filterDenseGroups(groups, {
        selectedEcu: null,
        query: 'ecu.connected',
        filter: 'input',
        pins: empty,
        changed: empty,
      }).groups.map((g) => g.peer),
    ).toEqual(['Gateway']);
    expect(
      filterDenseGroups(groups, {
        selectedEcu: null,
        query: 'unrelated',
        filter: 'all',
        pins: empty,
        changed: empty,
      }).groups,
    ).toEqual([]);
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
    const peers: VariablePeer[] = [
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({
            name: 'ecu.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({
            name: 'ecu.bus.CAN1.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({
            name: 'ecu.bus.CAN1.tx',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({
            name: 'ecu.bus.CAN1.rx',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({
            name: 'ecu.bus.LIN1.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({
            name: 'ecu.bus.LIN1.tx',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({
            name: 'ecu.bus.LIN1.rx',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          makeVar({ name: 'rpm', type: 'real', role: 'output', writable: false }),
        ],
      },
    ];

    const groups = buildDenseGroups(peers);
    expect(groups).toHaveLength(1);
    expect(groups[0].connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(groups[0].busGates.map((g) => g.network)).toEqual(['CAN1', 'LIN1']);
    expect(groups[0].items.map((i) => i.info.name)).toEqual(['rpm']);

    const empty = new Set<string>();
    for (const q of ['ecu.bus', 'CAN1', 'rx', 'tx', 'engine lin1']) {
      const res = filterDenseGroups(groups, {
        selectedEcu: null,
        query: q,
        filter: 'all',
        pins: empty,
        changed: empty,
      });
      expect(res.groups, `query=${q}`).toHaveLength(1);
      expect(res.groups[0].busGates.length, `query=${q}`).toBeGreaterThan(0);
    }

    const onlyCan1 = filterDenseGroups(groups, {
      selectedEcu: null,
      query: 'CAN1',
      filter: 'input',
      pins: empty,
      changed: empty,
    });
    expect(onlyCan1.groups[0].busGates.map((g) => g.network)).toEqual(['CAN1']);

    // Output filter does not retain bus-gate-only groups
    const outputOnly = filterDenseGroups(groups, {
      selectedEcu: null,
      query: 'CAN1',
      filter: 'output',
      pins: empty,
      changed: empty,
    });
    expect(outputOnly.groups).toEqual([]);
    expect(outputOnly.shown).toBe(0);
  });

  it('matches Standard countItems across unfiltered, ecu.bus, ecu.connected, and variable queries', () => {
    const busVars = (net: string): VariableInfo[] => [
      makeVar({
        name: `ecu.bus.${net}.connected`,
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
      makeVar({
        name: `ecu.bus.${net}.tx`,
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
      makeVar({
        name: `ecu.bus.${net}.rx`,
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
    ];
    const peers: VariablePeer[] = [
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({
            name: 'ecu.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          ...busVars('PowertrainCAN'),
          makeVar({ name: 'engine.throttle', type: 'real', role: 'input', writable: true }),
          makeVar({ name: 'engine.speed', type: 'real', role: 'output', writable: false }),
        ],
      },
      {
        name: 'Transmission',
        connected: true,
        variables: [
          makeVar({
            name: 'ecu.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          ...busVars('PowertrainCAN'),
          ...busVars('BodyCAN'),
          makeVar({ name: 'trans.gear', type: 'integer', role: 'output', writable: false }),
        ],
      },
    ];

    const standard = autoDashboard(peers, (p) => `${p} monitoring`);
    const groups = buildDenseGroups(peers);
    const empty = new Set<string>();

    // Standard: 3 regular items + 2 ecu.connected + 3 busGates = 8
    expect(countItems(standard)).toBe(8);

    for (const query of ['', 'ecu.bus', 'ecu.connected', 'BodyCAN', 'engine.speed']) {
      const stdFiltered = filterDashboard(standard, query);
      const wbFiltered = filterDenseGroups(groups, {
        selectedEcu: null,
        query,
        filter: 'all',
        pins: empty,
        changed: empty,
      });
      expect(wbFiltered.total, `total for query=${query}`).toBe(countItems(standard));
      expect(wbFiltered.shown, `shown for query=${query}`).toBe(countItems(stdFiltered));
      expect(wbFiltered.counts.all, `counts.all for query=${query}`).toBe(countItems(stdFiltered));
      expect(
        wbFiltered.groups.reduce((sum, g) => sum + countDenseGroupItems(g), 0),
        `sum of ECU badges for query=${query}`,
      ).toBe(wbFiltered.shown);
    }

    // Specifically verify ecu.bus shows 3 of 8 (not 0 of 3) and hides non-matching connection toggles
    const busSearch = filterDenseGroups(groups, {
      selectedEcu: null,
      query: 'ecu.bus',
      filter: 'all',
      pins: empty,
      changed: empty,
    });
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
    const peers: VariablePeer[] = [
      { name: 'ExternalProbe', connected: true, variables: [makeVar({ name: 'p' })] },
      { name: 'Transmission', connected: true, variables: [makeVar({ name: 'g' })] },
      { name: 'Dashboard', connected: true, variables: [makeVar({ name: 'd' })] },
      { name: 'ExtraNode', connected: true, variables: [makeVar({ name: 'e' })] },
      { name: 'Engine', connected: true, variables: [makeVar({ name: 'r' })] },
    ];

    expect(
      orderPeersByParticipants(peers, ['Engine', 'Transmission', 'Dashboard']).map((p) => p.name),
    ).toEqual(['Engine', 'Transmission', 'Dashboard', 'ExternalProbe', 'ExtraNode']);

    // Falls back to connection order when check participants are absent or empty
    expect(orderPeersByParticipants(peers, []).map((p) => p.name)).toEqual([
      'ExternalProbe',
      'Transmission',
      'Dashboard',
      'ExtraNode',
      'Engine',
    ]);
    expect(orderPeersByParticipants(peers, null).map((p) => p.name)).toEqual([
      'ExternalProbe',
      'Transmission',
      'Dashboard',
      'ExtraNode',
      'Engine',
    ]);
  });

  it('collapses built-in monitoring variables (peer.*, j1939.*, can.*, lin.*, eth.*) until toggled or searched', () => {
    const peers: VariablePeer[] = [
      {
        name: 'Gateway',
        connected: true,
        variables: [
          makeVar({ name: 'gateway.throttle', type: 'real', role: 'input', writable: true }),
          makeVar({
            name: 'peer.steps',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'j1939.CAN1.frames_sent',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'can.CAN1.frames_received',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'lin.LIN1.frames_sent',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'eth.ETH0.frames_sent',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
        ],
      },
    ];
    const groups = buildDenseGroups(peers);
    const empty = new Set<string>();

    // Collapsed by default
    const collapsed = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'all',
      showMonitoring: false,
      pins: empty,
      changed: empty,
    });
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

    // Expanded when toggled on
    const expanded = filterDenseGroups(groups, {
      selectedEcu: null,
      query: '',
      filter: 'all',
      showMonitoring: true,
      pins: empty,
      changed: empty,
    });
    expect(expanded.shown).toBe(6);
    expect(expanded.counts).toEqual({
      all: 6,
      input: 1,
      output: 5,
      pinned: 0,
      changed: 0,
      monitoring: 5,
    });

    // Search query auto-reveals matching monitoring variables even while collapsed
    const searched = filterDenseGroups(groups, {
      selectedEcu: null,
      query: 'lin.',
      filter: 'all',
      showMonitoring: false,
      pins: empty,
      changed: empty,
    });
    expect(searched.shown).toBe(1);
    expect(searched.groups[0].items.map((i) => i.info.name)).toEqual(['lin.LIN1.frames_sent']);
  });
});
