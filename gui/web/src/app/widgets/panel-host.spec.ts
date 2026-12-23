import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Injectable } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { definePanel } from '@vehicle-sil/gui-client/panel';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { GUI_CLIENT, GUI_FRONT, SOCKET_FACTORY } from '../core/session/gui-client';
import { engineProtocol, variable } from '../testing/widget-test-harness';
import { DashboardPanel } from './dashboard-spec';
import { PanelHost, PanelModules } from './panel-host';

// 持ち込みのパネルの枠: モジュールを読み終えてから要素を作り、client、options、variables を渡してページに入れる。
// 読み込めない、定義されていない、作れないときは、その場所に理由を出す。

/** 読み込みの代わり: URL ごとに、要素を定義するか失敗する。 */
@Injectable()
class FakeModules extends PanelModules {
  readonly imported: string[] = [];
  hotVersion = 0;
  disconnectedCount = 0;
  flakyBroken = true;

  protected override importModule(href: string): Promise<unknown> {
    this.imported.push(href);
    const parsed = new URL(href);
    if (parsed.pathname.endsWith('/broken.js')) {
      return Promise.reject(new SyntaxError(`Unexpected token at ${href}`));
    }
    if (parsed.pathname.endsWith('/flaky.js')) {
      if (this.flakyBroken) {
        return Promise.reject(new SyntaxError(`Transient syntax error at ${href}`));
      }
      definePanel('test-flaky-panel', (ctx) => {
        ctx.host.textContent = 'flaky recovered';
      });
    }
    if (parsed.pathname.endsWith('/good.js') && !customElements.get('test-good-panel')) {
      customElements.define(
        'test-good-panel',
        class extends HTMLElement {
          connectedCallback() {
            const self = this as unknown as { options: { max: number }; variables: unknown[] };
            this.textContent = `max ${self.options.max}, ${self.variables.length} variable`;
          }
        },
      );
    }
    if (parsed.pathname.endsWith('/hot.js')) {
      const version = ++this.hotVersion;
      const onDisconnect = () => {
        this.disconnectedCount += 1;
      };
      definePanel('test-hot-panel', (ctx) => {
        ctx.host.textContent = `hot v${version}`;
        return () => onDisconnect();
      });
    }
    if (parsed.pathname.endsWith('/legacy.js')) {
      // Raw customElements.define throws DOMException NotSupportedError on second import
      customElements.define(
        'test-legacy-panel',
        class extends HTMLElement {
          connectedCallback() {
            this.textContent = 'legacy v1';
          }
        },
      );
    }
    if (parsed.pathname.endsWith('/legacy-cache.js')) {
      customElements.define(
        'test-legacy-cache-panel',
        class extends HTMLElement {
          connectedCallback() {
            this.textContent = 'legacy-cache v1';
          }
        },
      );
    }
    if (parsed.pathname.endsWith('/paused-rpm.js')) {
      definePanel('test-paused-rpm-panel', (ctx) => {
        const handle = ctx.variable(0);
        const out = document.createElement('output');
        out.dataset['testid'] = 'paused-rpm-value';
        out.textContent = '—';
        ctx.host.append(out);
        if (!handle) return;
        handle.subscribe(
          (snap) => {
            out.textContent = typeof snap.value === 'number' ? `${snap.value} / 4000` : '—';
          },
          { periodMs: 100, immediate: true },
        );
      });
    }
    return Promise.resolve({});
  }
}

describe('PanelHost', () => {
  let modules: FakeModules;
  let sockets: FakeWebSockets;

  beforeEach(() => {
    sockets = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: sockets.factory },
        { provide: PanelModules, useClass: FakeModules },
      ],
    });
    modules = TestBed.inject(PanelModules) as FakeModules;
  });

  /** モジュールの名前から、配る URL の形（key 入り）を作って渡す。 */
  async function render(panel: DashboardPanel, names: string[]) {
    const mods = names.map((module) => ({ module, url: `panels/KEY/${module}` }));
    const fixture = TestBed.createComponent(PanelHost);
    fixture.componentRef.setInput('panel', panel);
    fixture.componentRef.setInput('modules', mods);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0)); // the modules' promises
    fixture.detectChanges();
    return { fixture, host: fixture.nativeElement as HTMLElement };
  }

  it('makes the element with the client, the options and the variables, once its module is loaded', async () => {
    const { host } = await render(
      {
        panel: 'test-good-panel',
        label: 'Speed',
        options: { max: 4000 },
        variables: [{ peer: 'Engine', name: 'engine.speed' }],
      },
      ['panels/good.js'],
    );
    const element = host.querySelector('test-good-panel') as HTMLElement & Record<string, unknown>;
    expect(element.textContent).toBe('max 4000, 1 variable');
    expect(element['client']).toBeUndefined();
    expect(element['front']).toBe(TestBed.inject(GUI_FRONT));
    expect(element['variables']).toEqual([{ peer: 'Engine', name: 'engine.speed' }]);
    expect(host.querySelector('header')?.textContent).toBe('Speed');
    expect(host.querySelector('[data-testid="panel-problem"]')).toBeNull();
    expect(modules.imported).toEqual([new URL('panels/KEY/panels/good.js', document.baseURI).href]);
  });

  it('says why when the module does not load or does not define the element', async () => {
    let { host } = await render({ panel: 'test-missing-panel' }, ['panels/broken.js']);
    let problem = host.querySelector('[data-testid="panel-problem"]')?.textContent ?? '';
    expect(problem).toContain('test-missing-panel');
    // the name in the file, not the URL with the server's key (the browser's own text may hold the URL)
    expect(problem).toContain('panels/broken.js: Unexpected token at panels/broken.js');
    expect(problem).not.toContain('KEY');
    expect(host.querySelector('test-missing-panel')).toBeNull();

    ({ host } = await render({ panel: 'test-missing-panel' }, ['panels/good.js']));
    problem = host.querySelector('[data-testid="panel-problem"]')?.textContent ?? '';
    expect(problem).toContain('customElements.define');
  });

  it('draws an element defined before, and says that a module of this file did not load', async () => {
    await render({ panel: 'test-good-panel', options: { max: 1 } }, ['panels/good.js']);
    // another configuration's panel of the same name: its module throws (already defined)
    const { host } = await render({ panel: 'test-good-panel', options: { max: 1 } }, [
      'panels/broken.js',
    ]);
    expect(host.querySelector('test-good-panel')).not.toBeNull();
    const problem = host.querySelector('[data-testid="panel-problem"]')?.textContent ?? '';
    expect(problem).toContain('前に読み込んだ定義');
    expect(problem).toContain('panels/broken.js');
  });

  it('loads each module once', async () => {
    await render({ panel: 'test-good-panel' }, ['panels/good.js']);
    await render({ panel: 'test-good-panel' }, ['panels/good.js']);
    expect(modules.imported).toHaveLength(1);
  });

  it('hot-reloads a definePanel module via ?v=<n>, tearing down and remounting the element', async () => {
    const { fixture, host } = await render({ panel: 'test-hot-panel', label: 'Hot Panel' }, [
      'panels/hot.js',
    ]);
    expect(host.querySelector('test-hot-panel')?.textContent).toBe('hot v1');
    expect(modules.disconnectedCount).toBe(0);

    const reloadBtn = host.querySelector<HTMLButtonElement>('[data-testid="panel-reload"]')!;
    expect(reloadBtn).not.toBeNull();
    expect(reloadBtn.getAttribute('aria-label')).toContain('Hot Panel');
    reloadBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(modules.disconnectedCount).toBe(1);
    expect(host.querySelector('test-hot-panel')?.textContent).toBe('hot v2');
    expect(host.querySelector('[data-testid="panel-problem"]')).toBeNull();
    expect(modules.imported).toHaveLength(2);
    expect(new URL(modules.imported[1]).searchParams.get('v')).toBe('1');
    expect(new URL(modules.imported[1]).origin).toBe(new URL(document.baseURI).origin);
  });

  it('appends &v=<n> when reloading a module URL that already carries query params', async () => {
    const failures = await modules.reload([
      { module: 'panels/good.js', url: 'panels/KEY/panels/good.js?foo=1' },
    ]);
    expect(failures).toEqual([]);
    const last = new URL(modules.imported[modules.imported.length - 1]);
    expect(last.searchParams.get('foo')).toBe('1');
    expect(last.searchParams.get('v')).toBe('1');
  });

  it('catches NotSupportedError on reload of a raw customElements.define panel and guides authors to definePanel', async () => {
    const { fixture, host } = await render({ panel: 'test-legacy-panel', label: 'Legacy' }, [
      'panels/legacy.js',
    ]);
    expect(host.querySelector('test-legacy-panel')?.textContent).toBe('legacy v1');
    expect(host.querySelector('[data-testid="panel-problem"]')).toBeNull();

    host.querySelector<HTMLButtonElement>('[data-testid="panel-reload"]')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const problem = host.querySelector('[data-testid="panel-problem"]')?.textContent ?? '';
    expect(problem).toContain('definePanel');
    expect(problem).toContain('@vehicle-sil/gui-client/panel');
    expect(problem).not.toContain('KEY');
    expect(host.querySelector('test-legacy-panel')).not.toBeNull();
  });

  it('does not poison cached load() or sibling panels when a reload fails with NotSupportedError', async () => {
    const sharedMods = [
      { module: 'panels/hot.js', url: 'panels/KEY/panels/hot.js' },
      { module: 'panels/legacy-cache.js', url: 'panels/KEY/panels/legacy-cache.js' },
    ];
    // Initial mount of both panels succeeds
    const firstLegacy = await render({ panel: 'test-legacy-cache-panel', label: 'Legacy' }, [
      'panels/hot.js',
      'panels/legacy-cache.js',
    ]);
    expect(firstLegacy.host.querySelector('[data-testid="panel-problem"]')).toBeNull();

    // Triggering reload on the legacy panel fails with NotSupportedError
    firstLegacy.host.querySelector<HTMLButtonElement>('[data-testid="panel-reload"]')!.click();
    firstLegacy.fixture.detectChanges();
    await firstLegacy.fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    firstLegacy.fixture.detectChanges();
    expect(firstLegacy.host.querySelector('[data-testid="panel-problem"]')?.textContent).toContain(
      'definePanel',
    );

    // Subsequent normal load() and remounts (tab switch / filter clear / sibling panel) remain healthy
    expect(await modules.load(sharedMods)).toEqual([]);

    const remountedLegacy = await render({ panel: 'test-legacy-cache-panel', label: 'Legacy' }, [
      'panels/hot.js',
      'panels/legacy-cache.js',
    ]);
    expect(remountedLegacy.host.querySelector('[data-testid="panel-problem"]')).toBeNull();
    expect(remountedLegacy.host.querySelector('test-legacy-cache-panel')?.textContent).toBe(
      'legacy-cache v1',
    );

    const siblingHot = await render({ panel: 'test-hot-panel', label: 'Hot' }, [
      'panels/hot.js',
      'panels/legacy-cache.js',
    ]);
    expect(siblingHot.host.querySelector('[data-testid="panel-problem"]')).toBeNull();
    expect(siblingHot.host.querySelector('test-hot-panel')?.textContent).toBe('hot v2');
  });

  it('updates cached load() to success when a reload recovers from an initial load error', async () => {
    const flakyMod = [{ module: 'panels/flaky.js', url: 'panels/KEY/panels/flaky.js' }];
    modules.flakyBroken = true;
    const initialFailures = await modules.load(flakyMod);
    expect(initialFailures).toHaveLength(1);

    modules.flakyBroken = false;
    const reloadFailures = await modules.reload(flakyMod);
    expect(reloadFailures).toEqual([]);
    expect(await modules.load(flakyMod)).toEqual([]);
  });

  it('rejects cross-origin module URLs without calling importModule', async () => {
    const countBefore = modules.imported.length;
    const crossOrigin = [
      { module: 'panels/evil.js', url: 'https://evil.example/panels/evil.js' },
      { module: 'panels/data.js', url: 'data:text/javascript,export default 1' },
    ];
    const loadFailures = await modules.load(crossOrigin);
    expect(loadFailures).toHaveLength(2);
    expect(loadFailures.every((f) => f.message.includes('same-origin'))).toBe(true);
    const reloadFailures = await modules.reload(crossOrigin);
    expect(reloadFailures).toHaveLength(2);
    expect(modules.imported).toHaveLength(countBefore);
  });

  it('warns on the panel frame for misspelled variables only after the run catalog is ready, never for availability=unknown, and clears on typo fix or run switch', async () => {
    sessionStorage.setItem('vehicle-sil-gui-token', 'token');
    try {
      const pumpSchema = [
        variable('pump.actual_output', {
          role: 'output',
          writable: false,
          unit: '%',
          availability: 'unknown',
        }),
      ];
      const { hello } = engineProtocol(pumpSchema);
      const pumpVars = (state: string, peers: object[]) => ({
        state,
        reason: null,
        initial:
          state === 'connecting'
            ? { state: 'pending' }
            : state === 'failed'
              ? { state: 'failed', code: 'ended', peer: null, reason: null }
              : { state: 'ready' },
        peers: peers.map((p) => ('step0_eligible' in p ? p : { step0_eligible: true, ...p })),
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      });

      TestBed.inject(GUI_CLIENT).connect();
      const ws = sockets.last();
      ws.open();
      let streamSeq = 1;
      const send = async (msg: Record<string, unknown>) => {
        ws.send({ ...msg, stream_seq: streamSeq++ });
        await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 10));
      };

      const { fixture, host } = await render(
        {
          panel: 'test-good-panel',
          label: 'Pump Gauge',
          options: { max: 100 },
          variables: [
            { peer: 'Pump', name: 'pump.actual_outpu' },
            { peer: 'Pump', name: 'pump.actual_output' },
          ],
        },
        ['panels/good.js'],
      );

      // 1. Before catalog is finalized (connecting): NO warning on panel frame
      const baseHello = hello('connecting', 'run-1');
      await send({
        ...baseHello,
        session: {
          ...baseHello.session,
          variables: pumpVars('connecting', []),
        },
      });
      fixture.detectChanges();
      expect(host.querySelector('[data-testid="panel-missing-variables"]')).toBeNull();
      expect(host.querySelector('[data-testid="panel-problem"]')).toBeNull();

      // 2. Run catalog finalized (ready) with pump.actual_output having availability='unknown':
      //    warns ONLY for the misspelled Pump.pump.actual_outpu, NOT for Pump.pump.actual_output
      await send({
        type: 'variables',
        run_id: 'run-1',
        variables: pumpVars('ready', [{ name: 'Pump', connected: true, variables: pumpSchema }]),
      });
      fixture.detectChanges();
      const warning = host.querySelector('[data-testid="panel-missing-variables"]');
      expect(warning).not.toBeNull();
      expect(warning!.textContent).toContain('Pump.pump.actual_outpu');
      expect(warning!.textContent).not.toContain('Pump.pump.actual_output');
      expect(host.querySelector('[data-testid="panel-problem"]')).toBeNull();
      expect(host.querySelector('test-good-panel')).not.toBeNull();

      // 3. Switching to a new run resets variables status to unknown -> warning suppressed until finalized
      await send({
        type: 'session',
        session: {
          ...baseHello.session,
          id: 'run-2',
          state: 'starting',
          variables: pumpVars('connecting', []),
        },
      });
      fixture.detectChanges();
      expect(host.querySelector('[data-testid="panel-missing-variables"]')).toBeNull();

      // 4. New run becomes ready -> warning reappears for typo
      await send({
        type: 'variables',
        run_id: 'run-2',
        variables: pumpVars('ready', [{ name: 'Pump', connected: true, variables: pumpSchema }]),
      });
      fixture.detectChanges();
      expect(host.querySelector('[data-testid="panel-missing-variables"]')?.textContent).toContain(
        'Pump.pump.actual_outpu',
      );

      // 5. Fixing the typo and reloading dashboard spec clears the warning even while availability is still 'unknown'
      fixture.componentRef.setInput('panel', {
        panel: 'test-good-panel',
        label: 'Pump Gauge',
        options: { max: 100 },
        variables: [{ peer: 'Pump', name: 'pump.actual_output' }],
      });
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
      fixture.detectChanges();
      expect(host.querySelector('[data-testid="panel-missing-variables"]')).toBeNull();
    } finally {
      sessionStorage.clear();
    }
  });

  it('does not falsely warn on a late-connecting ECU in a 2-ECU config while still flagging connected-ECU typos and unknown peers', async () => {
    sessionStorage.setItem('vehicle-sil-gui-token', 'token');
    try {
      const engineSchema = [
        variable('speed', {
          role: 'output',
          writable: false,
          unit: 'rpm',
        }),
      ];
      const pumpSchema = [
        variable('speed', {
          role: 'output',
          writable: false,
          unit: 'rpm',
        }),
      ];
      const { hello } = engineProtocol(engineSchema);
      const makeVars = (state: string, peers: object[]) => ({
        state,
        reason: null,
        initial:
          state === 'connecting'
            ? { state: 'pending' }
            : state === 'failed'
              ? { state: 'failed', code: 'ended', peer: null, reason: null }
              : { state: 'ready' },
        peers: peers.map((p) => ('step0_eligible' in p ? p : { step0_eligible: true, ...p })),
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      });

      TestBed.inject(GUI_CLIENT).connect();
      const ws = sockets.last();
      ws.open();
      let streamSeq = 1;
      const send = async (msg: Record<string, unknown>) => {
        ws.send({ ...msg, stream_seq: streamSeq++ });
        await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 10));
      };

      const { fixture, host } = await render(
        {
          panel: 'test-good-panel',
          label: 'Dual ECU Gauge',
          options: { max: 4000 },
          variables: [
            { peer: 'Engine', name: 'speed' },
            { peer: 'Engine', name: 'spee' },
            { peer: 'Pump', name: 'speed' },
            { peer: 'Unknown', name: 'foo' },
          ],
        },
        ['panels/good.js'],
      );

      // 1. 2-ECU config starts; Engine connects first -> server emits status='ready',
      //    peers_omitted=0, variables_omitted=0 with ONLY Engine in variables.peers while Pump is still starting.
      const baseHello = hello('ready', 'run-2ecu');
      await send({
        ...baseHello,
        session: {
          ...baseHello.session,
          check: {
            vehicle_sil_check: 2,
            file: 'dual.yaml',
            result: 'passed',
            errors: 0,
            warnings: 0,
            notes: 0,
            stop_at_ms: null,
            findings: [],
            scenario: null,
            networks: [],
            participants: [
              {
                name: 'Engine',
                line: 2,
                required: true,
                enabled: true,
                manual: false,
                step_ms: 10,
                status: 'described',
                variables: [
                  {
                    name: 'speed',
                    type: 'real',
                    causality: 'output',
                    unit: 'rpm',
                    min: null,
                    max: null,
                    builtin: false,
                  },
                ],
                control: { transport: 'silkit', wire_version: 1, wire_revision: 0 },
              },
              {
                name: 'Pump',
                line: 5,
                required: true,
                enabled: true,
                manual: false,
                step_ms: 10,
                status: 'described',
                variables: [
                  {
                    name: 'speed',
                    type: 'real',
                    causality: 'output',
                    unit: 'rpm',
                    min: null,
                    max: null,
                    builtin: false,
                  },
                ],
                control: { transport: 'silkit', wire_version: 1, wire_revision: 0 },
              },
            ],
          },
          participants: [
            { name: 'Engine', state: 'joined' },
            { name: 'Pump', state: 'started' },
          ],
          variables: makeVars('ready', [
            { name: 'Engine', connected: true, variables: engineSchema },
          ]),
        },
      });
      fixture.detectChanges();

      // Engine.spee (connected ECU typo) and Unknown.foo (unconfigured peer) MUST warn;
      // Pump.speed (configured late-connecting ECU) MUST NOT falsely warn!
      const warningBeforePump = host.querySelector('[data-testid="panel-missing-variables"]');
      expect(warningBeforePump).not.toBeNull();
      expect(warningBeforePump!.textContent).toContain('Engine.spee');
      expect(warningBeforePump!.textContent).toContain('Unknown.foo');
      expect(warningBeforePump!.textContent).not.toContain('Engine.speed');
      expect(warningBeforePump!.textContent).not.toContain('Pump.speed');

      // 2. Switch panel to test Pump.spee (genuine typo) + Pump.speed (valid) once Pump connects
      fixture.componentRef.setInput('panel', {
        panel: 'test-good-panel',
        label: 'Pump Gauge',
        options: { max: 4000 },
        variables: [
          { peer: 'Pump', name: 'spee' },
          { peer: 'Pump', name: 'speed' },
        ],
      });
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
      fixture.detectChanges();

      // Still waiting for Pump -> no false warning yet
      expect(host.querySelector('[data-testid="panel-missing-variables"]')).toBeNull();

      // 3. Pump connects and reports its live variable catalog -> genuine typo Pump.spee warns, Pump.speed does not
      await send({
        type: 'variables',
        run_id: 'run-2ecu',
        variables: makeVars('ready', [
          { name: 'Engine', connected: true, variables: engineSchema },
          { name: 'Pump', connected: true, variables: pumpSchema },
        ]),
      });
      fixture.detectChanges();
      const warningAfterPump = host.querySelector('[data-testid="panel-missing-variables"]');
      expect(warningAfterPump).not.toBeNull();
      expect(warningAfterPump!.textContent).toContain('Pump.spee');
      expect(warningAfterPump!.textContent).not.toContain('Pump.speed');
    } finally {
      sessionStorage.clear();
    }
  });

  it('restores paused value on PanelHost reload and adjacent definePanel remount without Step/Resume, then tracks next sample', async () => {
    sessionStorage.setItem('vehicle-sil-gui-token', 'token');
    try {
      const speedSchema = [
        variable('engine.speed', { role: 'output', writable: false, unit: 'rpm' }),
      ];
      const { hello } = engineProtocol(speedSchema);
      const client = TestBed.inject(GUI_CLIENT);
      client.connect();
      const ws = sockets.last();
      ws.open();
      let streamSeq = 1;
      const send = async (msg: Record<string, unknown>) => {
        ws.send({ ...msg, stream_seq: streamSeq++ });
        await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 10));
      };

      // Sibling widget watch keeps WatchRegistry.readings populated during Pause while panel unsubscribes/resubscribes.
      const siblingWatch = client.variables.watch([{ peer: 'Engine', name: 'engine.speed' }], {
        periodMs: 100,
      });
      try {
        const { fixture, host } = await render(
          {
            panel: 'test-paused-rpm-panel',
            label: 'Paused RPM',
            variables: [{ peer: 'Engine', name: 'engine.speed' }],
          },
          ['panels/paused-rpm.js'],
        );
        // Unsampled state shows '—'
        expect(host.querySelector('[data-testid="paused-rpm-value"]')?.textContent).toBe('—');

        const baseHello = hello('ready', 'run-pause');
        await send({
          ...baseHello,
          session: {
            ...baseHello.session,
            launcher_state: {
              paused: true,
              holding: false,
              paused_at_ms: 500,
              paused_at_ns: 500_000_000,
            },
          },
        });
        const watchMsg = [...ws.sent]
          .map(
            (raw) =>
              (typeof raw === 'string' ? JSON.parse(raw) : raw) as { type?: string; id?: number },
          )
          .reverse()
          .find((m) => m.type === 'watch' && typeof m.id === 'number');
        expect(watchMsg?.id).toBeTypeOf('number');
        ws.send({
          type: 'values',
          watch_id: watchMsg!.id,
          run_id: 'run-pause',
          sim_ms: 500,
          paused: true,
          holding: false,
          peers: { Engine: { sample_ms: 500, values: { 'engine.speed': 2000 } } },
        });
        await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 10));
        fixture.detectChanges();
        expect(host.querySelector('[data-testid="paused-rpm-value"]')?.textContent).toBe(
          '2000 / 4000',
        );

        // 1. PanelHost ↻ reload while Paused (no new WS values frame, no Step/Resume): recreated element restores 2000 / 4000.
        const oldEl = host.querySelector('test-paused-rpm-panel')!;
        host.querySelector<HTMLButtonElement>('[data-testid="panel-reload"]')!.click();
        fixture.detectChanges();
        await fixture.whenStable();
        await new Promise((resolve) => setTimeout(resolve, 0));
        fixture.detectChanges();
        const newEl = host.querySelector('test-paused-rpm-panel')!;
        expect(newEl).not.toBe(oldEl);
        expect(oldEl.isConnected).toBe(false);
        expect(newEl.querySelector('[data-testid="paused-rpm-value"]')?.textContent).toBe(
          '2000 / 4000',
        );

        // 2. Adjacent path: in-place definePanel remountFromRegistry() while Paused restores 2000 / 4000 immediately.
        definePanel('test-paused-rpm-panel', (ctx) => {
          const handle = ctx.variable(0);
          const out = document.createElement('output');
          out.dataset['testid'] = 'paused-rpm-value';
          out.textContent = '—';
          ctx.host.append(out);
          if (!handle) return;
          handle.subscribe(
            (snap) => {
              out.textContent = typeof snap.value === 'number' ? `${snap.value} / 4000` : '—';
            },
            { periodMs: 100, immediate: true },
          );
        });
        expect(newEl.querySelector('[data-testid="paused-rpm-value"]')?.textContent).toBe(
          '2000 / 4000',
        );

        // 3. Next valid operation: subsequent sample update continues to track cleanly.
        ws.send({
          type: 'values',
          watch_id: watchMsg!.id,
          run_id: 'run-pause',
          sim_ms: 600,
          paused: false,
          holding: false,
          peers: { Engine: { sample_ms: 600, values: { 'engine.speed': 2400 } } },
        });
        await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 10));
        expect(newEl.querySelector('[data-testid="paused-rpm-value"]')?.textContent).toBe(
          '2400 / 4000',
        );
      } finally {
        siblingWatch.close();
      }
    } finally {
      sessionStorage.clear();
    }
  });
});
