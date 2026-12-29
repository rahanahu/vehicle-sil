import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { ServerConnection } from '../core/session/server-connection';
import { provideVisibleNow } from '../testing/visible-now';
import { DashboardSpec, fileDashboard } from './dashboard-spec';
import { EAGER_VARIABLE_WATCH } from './visibility';
import { DashboardView } from './dashboard-view';

/**
 * 偽の IntersectionObserver: 部品を作る時（@defer の viewport）を試験が決める。本物は描画の後に非同期で知らせ、
 * いつ知らせるかを決められない。値の watch の見え方（Visibility）は VisibleNow に替えてあるので、これを使うのは
 * @defer だけ。
 */
class FakeObserver {
  static last: FakeObserver | null = null;
  readonly observed = new Set<Element>();
  constructor(
    private readonly callback: (entries: { target: Element; isIntersecting: boolean }[]) => void,
  ) {
    FakeObserver.last = this;
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.observed.clear();
  }
  tell(target: Element, isIntersecting: boolean) {
    this.callback([{ target, isIntersecting }]);
  }
}

const variable = (name: string, fields: object = {}) => ({
  name,
  type: 'real',
  role: 'output',
  writable: false,
  builtin: false,
  availability: 'active',
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

const okAllow = { ok: true, reason: null, message: null };
const allowed = {
  start: okAllow,
  stop: okAllow,
  force: okAllow,
  save: { ...okAllow, caution: null },
};

const hello = {
  type: 'hello',
  stream_seq: 1,
  vehicle_sil_gui: 7,
  version: '0.1.0',
  instance: 'x',
  runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
  allowed,
  session: {
    id: '1',
    state: 'running',
    launcher: {
      mode: 'cold',
      pid: 1,
      running: true,
      process_alive: true,
      exit_code: null,
      signal: null,
      silent_s: null,
    },
    stop: 'none',
    allowed,
    timeline_url: null,
    intent: {},
    variables: {
      state: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [
        {
          name: 'Engine',
          connected: true,
          step0_eligible: true,
          variables: [variable('engine.speed'), variable('engine.load'), variable('engine.temp')],
        },
      ],
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
    },
  },
  replay: null,
};

const SPEC: DashboardSpec = {
  sections: [
    {
      title: 'Engine',
      items: [
        { peer: 'Engine', name: 'engine.speed', widget: 'value' },
        { peer: 'Engine', name: 'engine.load', widget: 'value', label: 'Load' },
        { peer: 'Engine', name: 'engine.temp', widget: 'value' },
      ],
    },
  ],
};

describe('DashboardView', () => {
  let fake: FakeWebSockets;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        provideVisibleNow(),
      ],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  async function settle(fixture: ComponentFixture<unknown>) {
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
  }

  const all = (fixture: ComponentFixture<unknown>, css: string) => [
    ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(css),
  ];

  it('creates all open widgets without a viewport event when eager watching is enabled', async () => {
    TestBed.overrideProvider(EAGER_VARIABLE_WATCH, { useValue: () => true });
    TestBed.inject(ServerConnection);
    fake.sockets[0].open();
    fake.sockets[0].send(hello);
    const fixture = TestBed.createComponent(DashboardView);
    fixture.componentRef.setInput('spec', {
      sections: [...SPEC.sections, { ...SPEC.sections[0], title: 'Hidden', collapsed: true }],
    });
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(all(fixture, 'app-variable-frame')).toHaveLength(3);
    });
    expect(all(fixture, '[data-testid="widget-placeholder"]')).toHaveLength(0);
  });

  it('creates a widget only when it comes near the screen, and shows its name until then', async () => {
    TestBed.inject(ServerConnection);
    fake.sockets[0].open();
    fake.sockets[0].send(hello);
    const fixture = TestBed.createComponent(DashboardView);
    fixture.componentRef.setInput('spec', SPEC);
    await settle(fixture);

    // 画面の外の部品は作らない: 名前だけの枠が、部品の代わりに並ぶ
    expect(all(fixture, 'app-variable-frame')).toEqual([]);
    const stands = all(fixture, '[data-testid="widget-placeholder"]');
    expect(stands.map((stand) => stand.textContent?.trim())).toEqual([
      'engine.speed',
      'Load',
      'engine.temp',
    ]);

    // 2 つ目が画面に近づいた: その部品だけを作る
    const observer = FakeObserver.last as FakeObserver;
    expect(observer.observed.has(stands[1])).toBe(true);
    observer.tell(stands[1], true);
    // @defer の中でだけ使う NgComponentOutlet は、動的な import で読まれる（偽のタイマーでは進まない）ので、描かれるまで待つ
    await vi.waitFor(
      async () => {
        await settle(fixture);
        expect(all(fixture, '[data-variable]').map((frame) => frame.dataset['variable'])).toEqual([
          'Engine/engine.load',
        ]);
      },
      { timeout: 10_000 },
    );
    expect(
      all(fixture, '[data-testid="widget-placeholder"]').map((stand) => stand.textContent?.trim()),
    ).toEqual(['engine.speed', 'engine.temp']);
  });

  it('identifies peers in mixed multi-ECU sections (auto mix & explicit built-ins) while keeping single-ECU sections unchanged', async () => {
    const busGateVars = (net: string) => [
      variable(`ecu.bus.${net}.connected`, {
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
      variable(`ecu.bus.${net}.tx`, { type: 'bool', role: 'input', writable: true, builtin: true }),
      variable(`ecu.bus.${net}.rx`, { type: 'bool', role: 'input', writable: true, builtin: true }),
    ];
    const multiPeers = [
      {
        name: 'Engine',
        connected: true,
        step0_eligible: true,
        variables: [
          variable('ecu.connected', { type: 'bool', role: 'input', writable: true, builtin: true }),
          ...busGateVars('CAN1'),
          variable('engine.throttle'),
          variable('engine.speed'),
          variable('peer.steps', {
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
        ],
      },
      {
        name: 'Dashboard',
        connected: true,
        step0_eligible: true,
        variables: [
          variable('ecu.connected', { type: 'bool', role: 'input', writable: true, builtin: true }),
          ...busGateVars('CAN1'),
          variable('dashboard.temp'),
          variable('dashboard.rpm'),
          variable('peer.steps', {
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
        ],
      },
    ];
    const multiHello = {
      ...hello,
      session: {
        ...hello.session,
        variables: {
          ...hello.session.variables,
          peers: multiPeers,
        },
      },
    };
    TestBed.inject(ServerConnection);
    fake.sockets[0].open();
    fake.sockets[0].send(multiHello);

    const mixedSpec = fileDashboard(
      {
        title: null,
        panels: [],
        sections: [
          {
            title: 'Mixed Auto',
            collapsed: false,
            items: [{ auto: 'Engine' }, { auto: 'Dashboard' }],
          },
          {
            title: 'Explicit Builtins',
            collapsed: false,
            items: [
              {
                variable: { peer: 'Engine', name: 'peer.steps' },
                widget: 'value',
                label: null,
                options: {},
              },
              {
                variable: { peer: 'Dashboard', name: 'peer.steps' },
                widget: 'value',
                label: null,
                options: {},
              },
              {
                variable: { peer: 'Dashboard', name: 'dashboard.rpm' },
                widget: 'value',
                label: 'Custom RPM',
                options: {},
              },
            ],
          },
          {
            title: 'Single ECU',
            collapsed: false,
            items: [
              {
                variable: { peer: 'Engine', name: 'engine.speed' },
                widget: 'value',
                label: null,
                options: {},
              },
            ],
          },
        ],
      },
      multiPeers,
      (peer) => `${peer} (monitoring)`,
    );
    // Add single-ECU connection and busGates to verify single-ECU section keeps peer badges hidden.
    const singleSection = mixedSpec.sections.find((s) => s.title === 'Single ECU')!;
    singleSection.connection = { peer: 'Engine', name: 'ecu.connected' };
    singleSection.busGates = [
      {
        peer: 'Engine',
        peerConnected: true,
        network: 'CAN1',
        connected: 'ecu.bus.CAN1.connected',
        tx: 'ecu.bus.CAN1.tx',
        rx: 'ecu.bus.CAN1.rx',
        hasEcuConnected: true,
        ecuConnectedWritable: true,
        complete: true,
        writable: true,
      },
    ];

    const fixture = TestBed.createComponent(DashboardView);
    fixture.componentRef.setInput('spec', mixedSpec);
    await settle(fixture);

    const sections = all(fixture, 'section.section');
    const mixedSection = sections.find((s) =>
      s.querySelector('[data-testid="dashboard-section"]')?.textContent?.includes('Mixed Auto'),
    )!;
    const explicitSection = sections.find((s) =>
      s
        .querySelector('[data-testid="dashboard-section"]')
        ?.textContent?.includes('Explicit Builtins'),
    )!;
    const singleEl = sections.find((s) =>
      s.querySelector('[data-testid="dashboard-section"]')?.textContent?.includes('Single ECU'),
    )!;

    // Mixed Auto section: BusConnection shows Engine peer badge; BusGates shows Engine & Dashboard peer badges.
    expect(
      mixedSection.querySelector('[data-testid="bus-connection-peer"]')?.textContent?.trim(),
    ).toBe('Engine');
    expect(
      [...mixedSection.querySelectorAll('[data-testid="bus-gate-peer"]')].map((e) =>
        e.textContent?.trim(),
      ),
    ).toEqual(['Engine', 'Dashboard']);

    // Mixed Auto placeholders: unlabeled items (including 2nd ECU's ecu.connected switch) include peer / name.
    const mixedPlaceholders = [
      ...mixedSection.querySelectorAll<HTMLElement>('[data-testid="widget-placeholder"]'),
    ];
    expect(mixedPlaceholders.map((p) => p.textContent?.trim())).toEqual([
      'Engine / engine.throttle',
      'Dashboard / ecu.connected',
      'Dashboard / dashboard.temp',
    ]);

    // Hydrate Dashboard / ecu.connected switch and verify VariableFrame renders the same peer-qualified label.
    const observer = FakeObserver.last as FakeObserver;
    observer.tell(mixedPlaceholders[1], true);
    await vi.waitFor(
      async () => {
        await settle(fixture);
        const frame = mixedSection.querySelector<HTMLElement>(
          '[data-variable="Dashboard/ecu.connected"]',
        );
        expect(frame?.querySelector('.name')?.textContent?.trim()).toBe(
          'Dashboard / ecu.connected',
        );
      },
      { timeout: 10_000 },
    );

    // Explicit Builtins section: unlabeled built-ins get peer / name; explicit label stays unchanged.
    const explicitPlaceholders = [
      ...explicitSection.querySelectorAll<HTMLElement>('[data-testid="widget-placeholder"]'),
    ];
    expect(explicitPlaceholders.map((p) => p.textContent?.trim())).toEqual([
      'Engine / peer.steps',
      'Dashboard / peer.steps',
      'Custom RPM',
    ]);

    // Single ECU section: no peer badges on BusConnection / BusGates, and unlabeled item shows bare name.
    expect(singleEl.querySelector('[data-testid="bus-connection-peer"]')).toBeNull();
    expect(singleEl.querySelector('[data-testid="bus-gate-peer"]')).toBeNull();
    expect(
      [...singleEl.querySelectorAll('[data-testid="widget-placeholder"]')].map((p) =>
        p.textContent?.trim(),
      ),
    ).toEqual(['engine.speed']);
  });

  it('applies normal, wide, and full column spans and clamps wide safely on narrow 360px containers', async () => {
    TestBed.inject(ServerConnection);
    fake.sockets[0].open();
    fake.sockets[0].send(hello);

    const spanSpec: DashboardSpec = {
      sections: [
        {
          title: 'Mixed Spans',
          span: 'wide',
          items: [
            { peer: 'Engine', name: 'engine.speed', widget: 'value', span: 'normal' },
            { peer: 'Engine', name: 'engine.load', widget: 'value' }, // inherits section span: 'wide'
            { peer: 'Engine', name: 'engine.temp', widget: 'value', span: 'full' },
          ],
        },
      ],
    };

    const fixture = TestBed.createComponent(DashboardView);
    fixture.componentRef.setInput('spec', spanSpec);
    const hostEl = fixture.nativeElement as HTMLElement;
    hostEl.style.width = '960px';
    await settle(fixture);

    const cells = all(fixture, '[data-testid="dashboard-cell"]');
    expect(cells.map((c) => c.dataset['span'])).toEqual(['normal', 'wide', 'full']);

    const grid = hostEl.querySelector<HTMLElement>('.grid')!;
    const normalW = cells[0].getBoundingClientRect().width;
    const wideW = cells[1].getBoundingClientRect().width;
    const fullW = cells[2].getBoundingClientRect().width;
    expect(wideW).toBeGreaterThan(normalW * 1.5);
    expect(fullW).toBeGreaterThan(wideW);
    expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth + 1);

    // Narrow 360px 1-column viewport: wide must clamp to 1 column with zero horizontal overflow
    hostEl.style.width = '360px';
    fixture.detectChanges();
    const narrowNormalW = cells[0].getBoundingClientRect().width;
    const narrowWideW = cells[1].getBoundingClientRect().width;
    const narrowFullW = cells[2].getBoundingClientRect().width;
    expect(Math.abs(narrowWideW - narrowNormalW)).toBeLessThanOrEqual(2);
    expect(Math.abs(narrowFullW - narrowNormalW)).toBeLessThanOrEqual(2);
    expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth + 1);
  });
});
