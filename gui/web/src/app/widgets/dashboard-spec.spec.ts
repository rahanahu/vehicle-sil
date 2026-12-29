import { DashboardFile, VariableInfo, VariablePeer } from '@vehicle-sil/gui-client';
import {
  WIDGET_KINDS,
  autoDashboard,
  checkDashboard,
  checkItem,
  countItems,
  defaultWidget,
  fileDashboard,
  filterDashboard,
  isMonitoring,
} from './dashboard-spec';

const info = (fields: Partial<VariableInfo>): VariableInfo => ({
  name: 'x',
  type: 'real',
  role: 'input',
  writable: true,
  builtin: false,
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

const OUTPUT = { role: 'output', writable: false } as const;
const ITEMS = [
  { name: 'off', value: 0 },
  { name: 'on', value: 1 },
];

describe('defaultWidget (the table in docs/gui.md)', () => {
  it.each([
    ['bool, writable', info({ type: 'bool' }), 'switch'],
    ['bool parameter', info({ type: 'bool', role: 'parameter' }), 'switch'],
    ['bool, read only', info({ type: 'bool', ...OUTPUT }), 'lamp'],
    ['enum, writable', info({ type: 'enum', enum: ITEMS }), 'select'],
    ['enum, read only', info({ type: 'enum', enum: ITEMS, ...OUTPUT }), 'value'],
    ['enum without items', info({ type: 'enum', enum: [] }), 'value'],
    ['real with a range', info({ min: 0, max: 100 }), 'slider'],
    ['integer with a range', info({ type: 'integer', min: -5, max: 5 }), 'slider'],
    ['real with one end', info({ min: 0 }), 'number'],
    ['real with an empty range', info({ min: 3, max: 3 }), 'number'],
    ['integer without a range', info({ type: 'integer' }), 'number'],
    ['real, read only', info({ ...OUTPUT, min: 0, max: 100 }), 'graph'],
    ['integer, read only', info({ type: 'integer', ...OUTPUT }), 'graph'],
    ['a type it does not know', info({ type: 'string' }), 'value'],
  ] as const)('%s', (_, variable, widget) => {
    expect(defaultWidget(variable)).toBe(widget);
  });
});

describe('the automatic dashboard', () => {
  const peers: VariablePeer[] = [
    {
      name: 'Engine',
      connected: true,
      step0_eligible: true,
      variables: [
        info({ name: 'engine.throttle', min: 0, max: 100 }),
        info({ name: 'engine.speed', type: 'integer', ...OUTPUT }),
        info({ name: 'peer.steps', type: 'integer', builtin: true, ...OUTPUT }),
        info({ name: 'j1939.J1939_CAN.frames_sent', type: 'integer', builtin: true, ...OUTPUT }),
      ],
    },
    { name: 'Logger', connected: true, step0_eligible: true, variables: [] },
    {
      name: 'Dashboard',
      connected: true,
      step0_eligible: true,
      variables: [info({ name: 'dashboard.engine_speed', type: 'integer', ...OUTPUT })],
    },
  ];

  const monitoring = (peer: string) => `${peer} monitoring`;

  it('puts the variables of each ECU together, in the order they were declared, with their default widgets', () => {
    expect(autoDashboard(peers, monitoring)).toEqual({
      sections: [
        {
          title: 'Engine',
          items: [
            { peer: 'Engine', name: 'engine.throttle', widget: 'slider' },
            { peer: 'Engine', name: 'engine.speed', widget: 'graph' },
          ],
        },
        // ECU が自分で足す監視の変数は、畳んだ別のまとまり
        {
          title: 'Engine monitoring',
          collapsed: true,
          items: [
            { peer: 'Engine', name: 'peer.steps', widget: 'graph' },
            { peer: 'Engine', name: 'j1939.J1939_CAN.frames_sent', widget: 'graph' },
          ],
        },
        {
          title: 'Dashboard',
          items: [{ peer: 'Dashboard', name: 'dashboard.engine_speed', widget: 'graph' }],
        },
      ],
    });
  });

  it('filters by name: every word, in the ECU or the variable, in any case', () => {
    const all = autoDashboard(peers, monitoring);
    expect(filterDashboard(all, '   ')).toBe(all);
    expect(countItems(filterDashboard(all, 'SPEED'))).toBe(2);
    // 畳んだまとまりの中も探す
    expect(filterDashboard(all, 'frames')).toEqual({
      sections: [
        {
          title: 'Engine monitoring',
          collapsed: true,
          items: [{ peer: 'Engine', name: 'j1939.J1939_CAN.frames_sent', widget: 'graph' }],
        },
      ],
    });
    expect(filterDashboard(all, 'engine speed').sections.map((s) => s.title)).toEqual([
      'Engine',
      'Dashboard',
    ]);
    expect(filterDashboard(all, 'dashboard speed')).toEqual({
      sections: [
        {
          title: 'Dashboard',
          items: [{ peer: 'Dashboard', name: 'dashboard.engine_speed', widget: 'graph' }],
        },
      ],
    });
    expect(filterDashboard(all, 'brake')).toEqual({ sections: [] });
  });

  it('copes with hundreds of variables', () => {
    const many: VariablePeer[] = [
      {
        name: 'Big',
        connected: true,
        step0_eligible: true,
        variables: Array.from({ length: 800 }, (_, i) => info({ name: `big.v${i}` })),
      },
    ];
    const dashboard = autoDashboard(many, monitoring);
    expect(countItems(dashboard)).toBe(800);
    expect(countItems(filterDashboard(dashboard, 'v79'))).toBe(11); // v79, v790..v799
  });
});

describe('which variables are the monitoring ones, and whether a widget fits a variable', () => {
  const item = (widget: string, options?: Record<string, unknown>) =>
    ({ peer: 'E', name: 'x', widget, options }) as Parameters<typeof checkItem>[0];

  it('classifies monitoring variables from VariableInfo.builtin including can., lin., and eth.', () => {
    expect(isMonitoring(info({ name: 'peer.steps', builtin: true }))).toBe(true);
    expect(isMonitoring(info({ name: 'j1939.J1939_CAN.node0.address', builtin: true }))).toBe(true);
    expect(isMonitoring(info({ name: 'can.CAN1.frames_sent', builtin: true }))).toBe(true);
    expect(isMonitoring(info({ name: 'lin.LIN1.frames_received', builtin: true }))).toBe(true);
    expect(isMonitoring(info({ name: 'eth.ETH0.frames_sent', builtin: true }))).toBe(true);
    expect(isMonitoring(info({ name: 'ecu.connected', builtin: true }))).toBe(true);
    expect(isMonitoring(info({ name: 'engine.speed', builtin: false }))).toBe(false);
    expect(isMonitoring(info({ name: 'peer.like', builtin: false }))).toBe(false);
    expect(isMonitoring(info({ name: 'can.custom', builtin: false }))).toBe(false);
  });

  it('places builtin can., lin., and eth. monitoring variables into the collapsed monitoring section', () => {
    const busPeers: VariablePeer[] = [
      {
        name: 'Gateway',
        connected: true,
        step0_eligible: true,
        variables: [
          info({ name: 'gateway.active', type: 'bool', ...OUTPUT }),
          info({ name: 'can.CAN1.frames_sent', type: 'integer', builtin: true, ...OUTPUT }),
          info({ name: 'lin.LIN1.frames_sent', type: 'integer', builtin: true, ...OUTPUT }),
          info({ name: 'eth.ETH0.frames_received', type: 'integer', builtin: true, ...OUTPUT }),
        ],
      },
    ];
    expect(autoDashboard(busPeers, (p) => `${p} monitoring`)).toEqual({
      sections: [
        {
          title: 'Gateway',
          items: [{ peer: 'Gateway', name: 'gateway.active', widget: 'lamp' }],
        },
        {
          title: 'Gateway monitoring',
          collapsed: true,
          items: [
            { peer: 'Gateway', name: 'can.CAN1.frames_sent', widget: 'graph' },
            { peer: 'Gateway', name: 'lin.LIN1.frames_sent', widget: 'graph' },
            { peer: 'Gateway', name: 'eth.ETH0.frames_received', widget: 'graph' },
          ],
        },
      ],
    });
  });

  it('refuses a widget that does not fit the type, a writing widget on an output, and wrong options', () => {
    expect(checkItem(item('switch'), info({ type: 'real' }))).toEqual({
      kind: 'wrong-type',
      types: ['bool'],
    });
    expect(checkItem(item('switch'), info({ type: 'bool', ...OUTPUT }))).toEqual({
      kind: 'read-only',
    });
    expect(checkItem(item('lamp'), info({ type: 'bool' }))).toBeNull();
    expect(checkItem(item('slider'), info({ min: 0 }))).toEqual({ kind: 'no-range' });
    expect(checkItem(item('slider', { step: 5 }), info({ min: 0, max: 100 }))).toBeNull();
    expect(checkItem(item('slider', { step: -1 }), info({ min: 0, max: 100 }))).toEqual({
      kind: 'bad-option',
      key: 'step',
    });
    expect(checkItem(item('graph', { colour: 'red' }), info({}))).toEqual({
      kind: 'unknown-option',
      key: 'colour',
    });
    expect(checkItem(item('select'), info({ type: 'enum', enum: [] }))).toEqual({
      kind: 'no-items',
    });
    expect(checkItem(item('gauge'), info({}))).toEqual({ kind: 'unknown-widget' });
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    'a widget or an option named %s is unknown (not a key of the object prototype)',
    (name) => {
      expect(checkItem(item(name), info({}))).toEqual({ kind: 'unknown-widget' });
      expect(checkItem(item(name), undefined)).toEqual({ kind: 'unknown-widget' });
      // JSON.parse makes __proto__ an own key, as the server's answer does
      const options = JSON.parse(`{"${name}": 1}`) as Record<string, unknown>;
      expect(checkItem(item('graph', options), info({}))).toEqual({
        kind: 'unknown-option',
        key: name,
      });
    },
  );

  it('the rest of checkItem', () => {
    // いまの実行にない変数: 設定だけを見る（部品が「この実行にない変数」と出す）
    expect(checkItem(item('switch'), undefined)).toBeNull();
    expect(
      checkDashboard(
        {
          sections: [
            { title: 'a', items: [item('value'), item('switch')] },
            { title: 'b', items: [item('number')] },
          ],
        },
        () => info({ type: 'bool', ...OUTPUT }),
      ),
    ).toEqual([
      { section: 0, item: 1, problem: { kind: 'read-only' } },
      { section: 1, item: 0, problem: { kind: 'wrong-type', types: ['integer', 'real'] } },
    ]);
  });
});

describe('fileDashboard (a dashboard file, as the server checked it)', () => {
  const peers: VariablePeer[] = [
    {
      name: 'Engine',
      connected: true,
      step0_eligible: true,
      variables: [
        info({ name: 'engine.throttle', min: 0, max: 100 }),
        info({ name: 'engine.speed', type: 'integer', ...OUTPUT }),
        info({ name: 'engine.mode', type: 'enum', enum: ITEMS }),
        info({ name: 'peer.steps', type: 'integer', builtin: true, ...OUTPUT }),
      ],
    },
    {
      name: 'Dashboard',
      connected: true,
      step0_eligible: true,
      variables: [info({ name: 'dashboard.lamp', type: 'bool', ...OUTPUT })],
    },
  ];
  const file: DashboardFile = {
    title: 'Bench',
    panels: [{ module: 'panels/rpm-bar.js', url: 'panels/KEY/panels/rpm-bar.js' }],
    sections: [
      {
        title: 'Engine',
        collapsed: false,
        items: [
          {
            variable: { peer: 'Engine', name: 'engine.throttle' },
            widget: 'number',
            label: 'Throttle',
            options: {},
          },
          {
            variable: { peer: 'Engine', name: 'engine.gone' },
            widget: null,
            label: null,
            options: {},
          },
          {
            panel: 'rpm-bar',
            label: null,
            options: { max: 4000 },
            variables: [{ peer: 'Engine', name: 'engine.speed' }],
          },
          { auto: 'Engine' },
          { auto: 'Engine' },
        ],
      },
      {
        title: 'Others',
        collapsed: true,
        items: [{ auto: 'Dashboard' }, { auto: 'Nobody' }],
      },
    ],
  };

  it('places what the file says, and auto places the rest of a participant', () => {
    const spec = fileDashboard(file, peers, (peer) => `${peer} monitoring`);
    expect(spec.title).toBe('Bench');
    expect(spec.modules).toEqual(file.panels);
    expect(spec.sections).toEqual([
      {
        title: 'Engine',
        items: [
          { peer: 'Engine', name: 'engine.throttle', widget: 'number', label: 'Throttle' },
          // not in this run: the value widget says so
          { peer: 'Engine', name: 'engine.gone', widget: 'value' },
          {
            panel: 'rpm-bar',
            options: { max: 4000 },
            variables: [{ peer: 'Engine', name: 'engine.speed' }],
          },
          // engine.speed is the panel's: not placed again; the second auto places nothing
          { peer: 'Engine', name: 'engine.mode', widget: 'select' },
        ],
      },
      {
        title: 'Engine monitoring',
        collapsed: true,
        items: [{ peer: 'Engine', name: 'peer.steps', widget: 'graph' }],
      },
      {
        title: 'Others',
        collapsed: true,
        // a participant that this run does not have: said in place
        items: [
          { peer: 'Dashboard', name: 'dashboard.lamp', widget: 'lamp' },
          { missing: 'Nobody' },
        ],
      },
    ]);
  });

  it('appends only unplaced variables, leaving explicit widgets and panel variables in place', () => {
    const custom = {
      ...file.sections[0],
      title: 'Explicit',
      items: file.sections[0].items.slice(0, 3),
    };
    const spec = fileDashboard(
      { ...file, sections: [custom] },
      peers,
      (peer) => `${peer} monitoring`,
    );
    expect(spec.sections.map((s) => s.title)).toEqual([
      'Explicit',
      'Engine',
      'Engine monitoring',
      'Dashboard',
    ]);
    expect(spec.sections[1].items).toEqual([
      { peer: 'Engine', name: 'engine.mode', widget: 'select' },
    ]);
    expect(spec.sections[2].collapsed).toBe(true);
    expect(countItems(filterDashboard(spec, 'engine.speed'))).toBe(1);
    expect(countItems(filterDashboard(spec, 'engine.throttle'))).toBe(1);
  });

  it('keeps panels through the name filter and the check', () => {
    const spec = fileDashboard(file, peers, (peer) => `${peer} monitoring`);
    expect(countItems(filterDashboard(spec, 'rpm'))).toBe(1);
    expect(countItems(filterDashboard(spec, 'engine.speed'))).toBe(1);
    expect(filterDashboard(spec, 'rpm').modules).toEqual(spec.modules);
    expect(checkDashboard(spec, () => undefined)).toEqual([]);
  });

  it('the JSON Schema (gui/protocol) lists the same widgets as the screen', async () => {
    // 本物のブラウザーはファイルを読めない。Node で動く命令（vitest-base.config.mts）が文字列を渡す
    const { commands } = (await import('vitest/browser')) as unknown as {
      commands: { readDashboardSchema(): Promise<string> };
    };
    const schema = JSON.parse(await commands.readDashboardSchema()) as {
      $defs: { item: { oneOf: { properties: { widget?: { enum: string[] } } }[] } };
    };
    expect(schema.$defs.item.oneOf[0].properties.widget?.enum).toEqual([...WIDGET_KINDS]);
  });
});

describe('fileDashboard before a run', () => {
  it('says nothing about auto: while there are no variables yet', () => {
    const spec = fileDashboard(
      {
        title: null,
        panels: [],
        sections: [{ title: 'A', collapsed: false, items: [{ auto: 'Engine' }] }],
      },
      [],
      (peer) => peer,
    );
    expect(spec.sections).toEqual([{ title: 'A', items: [] }]);
  });
});

describe('the bus connection (ecu.connected) and the builtin variables', () => {
  const connected = info({ name: 'ecu.connected', type: 'bool', builtin: true });
  const peers: VariablePeer[] = [
    {
      name: 'Engine',
      connected: true,
      step0_eligible: true,
      variables: [
        connected,
        info({ name: 'engine.speed', type: 'integer', ...OUTPUT }),
        info({ name: 'ecu.future', type: 'integer', builtin: true, ...OUTPUT }),
        info({ name: 'peer.steps', type: 'integer', builtin: true, ...OUTPUT }),
      ],
    },
    { name: 'Logger', connected: true, step0_eligible: true, variables: [connected] },
  ];
  const monitoring = (peer: string) => `${peer} monitoring`;

  it('puts ecu.connected at the heading of each ECU, also of an ECU without variables of its own', () => {
    expect(autoDashboard(peers, monitoring)).toEqual({
      sections: [
        {
          title: 'Engine',
          items: [{ peer: 'Engine', name: 'engine.speed', widget: 'graph' }],
          connection: { peer: 'Engine', name: 'ecu.connected' },
        },
        {
          title: 'Engine monitoring',
          collapsed: true,
          items: [
            { peer: 'Engine', name: 'ecu.future', widget: 'graph' },
            { peer: 'Engine', name: 'peer.steps', widget: 'graph' },
          ],
        },
        { title: 'Logger', items: [], connection: { peer: 'Logger', name: 'ecu.connected' } },
      ],
    });
  });

  it("a declared variable is the application's when builtin is false, whatever its name", () => {
    const odd: VariablePeer[] = [
      {
        name: 'Engine',
        connected: true,
        step0_eligible: true,
        variables: [info({ name: 'peer.like', builtin: false, ...OUTPUT })],
      },
    ];
    const sections = autoDashboard(odd, monitoring).sections;
    expect(sections.map((s) => s.title)).toEqual(['Engine']);
  });

  it('keeps the switch through the filter only when its name matches, and counts it', () => {
    const spec = autoDashboard(peers, monitoring);
    expect(countItems(spec)).toBe(5);
    expect(filterDashboard(spec, 'logger connected').sections).toEqual([
      { title: 'Logger', items: [], connection: { peer: 'Logger', name: 'ecu.connected' } },
    ]);
    expect(filterDashboard(spec, 'engine.speed').sections[0].connection).toBeUndefined();
  });

  it("a file: the first auto gives its section the switch, a second ECU's is a switch there", () => {
    const file = (items: DashboardFile['sections'][number]['items']): DashboardFile => ({
      title: null,
      panels: [],
      sections: [{ title: 'Both', collapsed: false, items }],
    });
    const both = fileDashboard(file([{ auto: 'Engine' }, { auto: 'Logger' }]), peers, monitoring);
    expect(both.sections[0].connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(both.sections[0].items).toEqual([
      { peer: 'Engine', name: 'engine.speed', widget: 'graph' },
      { peer: 'Logger', name: 'ecu.connected', widget: 'switch' },
    ]);
    const placed = fileDashboard(
      file([
        {
          variable: { peer: 'Engine', name: 'ecu.connected' },
          widget: null,
          label: null,
          options: {},
        },
        { auto: 'Engine' },
      ]),
      peers,
      monitoring,
    );
    expect(placed.sections[0].connection).toBeUndefined();
    expect(placed.sections[0].items[0]).toEqual({
      peer: 'Engine',
      name: 'ecu.connected',
      widget: 'switch',
    });
  });

  it('groups ecu.bus.<net>.{connected,tx,rx} as structured busGates instead of collapsed monitoring and matches search queries', () => {
    const busPeers: VariablePeer[] = [
      {
        name: 'Engine',
        connected: true,
        step0_eligible: true,
        variables: [
          info({ name: 'ecu.connected', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.CAN1.connected', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.CAN1.tx', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.CAN1.rx', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.LIN.body.connected', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.LIN.body.tx', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.LIN.body.rx', type: 'bool', builtin: true }),
          info({ name: 'engine.speed', type: 'integer', ...OUTPUT }),
          info({ name: 'peer.steps', type: 'integer', builtin: true, ...OUTPUT }),
        ],
      },
      {
        name: 'Gateway',
        connected: true,
        step0_eligible: true,
        variables: [
          info({ name: 'ecu.bus.ETH0.connected', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.ETH0.tx', type: 'bool', builtin: true }),
          info({ name: 'ecu.bus.ETH0.rx', type: 'bool', builtin: true }),
        ],
      },
    ];

    const spec = autoDashboard(busPeers, monitoring);
    expect(spec.sections.map((s) => s.title)).toEqual(['Engine', 'Engine monitoring', 'Gateway']);

    const engine = spec.sections[0];
    expect(engine.connection).toEqual({ peer: 'Engine', name: 'ecu.connected' });
    expect(engine.busGates?.map((g) => g.network)).toEqual(['CAN1', 'LIN.body']);
    expect(engine.items).toEqual([{ peer: 'Engine', name: 'engine.speed', widget: 'graph' }]);

    // Per-bus gate variables must NOT be buried in collapsed monitoring
    const engineMon = spec.sections[1];
    expect(engineMon.collapsed).toBe(true);
    expect(engineMon.items).toEqual([{ peer: 'Engine', name: 'peer.steps', widget: 'graph' }]);

    // ECU with only per-bus gates still gets its own section
    const gateway = spec.sections[2];
    expect(gateway.busGates?.map((g) => g.network)).toEqual(['ETH0']);

    // Search queries (`ecu.bus`, `<net>`, `rx`, `tx`) keep matching sections and busGates
    expect(filterDashboard(spec, 'ecu.bus').sections.map((s) => s.title)).toEqual([
      'Engine',
      'Gateway',
    ]);
    expect(filterDashboard(spec, 'LIN.body').sections[0].busGates?.map((g) => g.network)).toEqual([
      'LIN.body',
    ]);
    expect(filterDashboard(spec, 'engine rx').sections[0].busGates?.map((g) => g.network)).toEqual([
      'CAN1',
      'LIN.body',
    ]);
    expect(filterDashboard(spec, 'eth0 tx').sections.map((s) => s.title)).toEqual(['Gateway']);
    expect(countItems(spec)).toBe(6); // 1 app + 1 conn + 2 gates + 1 mon + 1 gateway gate
  });

  it('propagates span (normal, wide, full) from DashboardFile onto sections, variable items, and panels', () => {
    const spanFile: DashboardFile = {
      title: 'Spans',
      panels: [{ module: 'panels/wide.js', url: 'panels/KEY/panels/wide.js' }],
      sections: [
        {
          title: 'Wide Section',
          collapsed: false,
          span: 'wide',
          items: [
            {
              variable: { peer: 'Engine', name: 'engine.speed' },
              widget: 'graph',
              label: null,
              span: 'full',
              options: {},
            },
            {
              variable: { peer: 'Engine', name: 'engine.throttle' },
              widget: 'slider',
              label: null,
              span: 'normal',
              options: {},
            },
            {
              panel: 'wide-panel',
              label: 'Wide Panel',
              span: 'wide',
              options: {},
              variables: [],
            },
          ],
        },
      ],
    };
    const spec = fileDashboard(spanFile, peers, monitoring);
    expect(spec.sections[0].span).toBe('wide');
    expect(spec.sections[0].items).toEqual([
      { peer: 'Engine', name: 'engine.speed', widget: 'graph', span: 'full' },
      { peer: 'Engine', name: 'engine.throttle', widget: 'slider', span: 'normal' },
      {
        panel: 'wide-panel',
        label: 'Wide Panel',
        span: 'wide',
        options: {},
        variables: [],
      },
    ]);
  });
});
