import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { RunCommands } from '../core/session/run-commands';
import { DESIGN_CHECK_DELAY_MS, DesignPage } from './design-page';

type Rec = Record<string, unknown>;

const tid = (id: string) => `[data-testid="${id}"]`;
const finding = (over: Rec) => ({
  severity: 'warning',
  code: 'single-participant',
  file: 'bad-lines.yaml',
  line: 6,
  participant: null,
  network: null,
  message: 'finding message',
  detail: null,
  ...over,
});
const configList = (entries: [string, boolean][]) => ({
  root: '/path/to/root',
  files: entries.map(([path, simulation]) => ({
    path,
    modified: '2026-01-01T00:00:00Z',
    size: 100,
    simulation,
  })),
  truncated: false,
});

describe('DesignPage', () => {
  let examples: Map<string, unknown>;
  let http: HttpTestingController;
  let fake: FakeWebSockets;

  beforeAll(async () => {
    examples = await protocolExamples();
  });

  const server = (name: string) =>
    structuredClone((examples.get(name) as { server: unknown[] }).server);
  const response = (name: string) =>
    structuredClone((examples.get(name) as { response: object }).response);
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** 要求の応答を待たずに、画面を更新する（応答待ちの要求があると whenStable は終わらない）。 */
  const settle = async () => {
    await advance(0);
    TestBed.tick();
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [DesignPage],
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const element = (f: ComponentFixture<DesignPage>) => f.nativeElement as HTMLElement;
  const q = <T extends Element>(f: ComponentFixture<DesignPage>, selector: string) =>
    element(f).querySelector<T>(selector);
  const area = (f: ComponentFixture<DesignPage>) => q<HTMLTextAreaElement>(f, tid('design-text'))!;
  const text = (f: ComponentFixture<DesignPage>, id: string) =>
    (q(f, tid(id))?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const click = (f: ComponentFixture<DesignPage>, id: string) => {
    q<HTMLButtonElement>(f, tid(id))!.click();
    TestBed.tick();
  };
  const setInput = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    el.value = value;
    el.dispatchEvent(new Event('input'));
    TestBed.tick();
  };
  const addNetwork = (f: ComponentFixture<DesignPage>, name: string) => {
    setInput(q<HTMLInputElement>(f, tid('network-name'))!, name);
    click(f, 'network-add');
  };
  const configGet = () =>
    http.expectOne((r) => r.method === 'GET' && r.url.startsWith('api/config?'));
  const configPost = () => http.expectOne((r) => r.method === 'POST' && r.url === 'api/config');

  /** 保存してある文と、その照合の答え。`mutate` で答えを変える。 */
  async function openWith(
    mutate: (check: Rec) => void = () => undefined,
    save?: { ok: boolean; reason: string | null; message: string | null; caution: unknown },
  ) {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    fake.last().open();
    const messages = server('ws-pass') as { allowed?: { save: unknown } }[];
    if (save) for (const m of messages) if (m.allowed) m.allowed.save = save;
    for (const m of messages.slice(0, 3)) fake.last().send(m);
    await advance(BATCH_MS);
    http.expectOne('api/app').flush(response('app'));
    http.expectOne('api/configs').flush(response('configs'));
    await settle();
    configGet().flush(response('config'));
    await settle();
    await advance(DESIGN_CHECK_DELAY_MS);
    const body = response('check-text') as { check: Rec };
    mutate(body.check);
    http.expectOne('api/check').flush(body);
    await settle();
    return fixture;
  }

  /** 文を直して（ネットワークを足して）、保存を押す。 */
  async function editAndSave(fixture: ComponentFixture<DesignPage>) {
    addNetwork(fixture, 'ETH_AB');
    await settle();
    click(fixture, 'save');
  }

  it('shows the protocol mismatch without opening or checking a configuration', async () => {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http.expectOne('api/app').flush({ ...response('app'), vehicle_sil_gui: 2 });
    http.expectOne('api/configs').flush(response('configs'));
    fake.last().open();
    fake.last().send({ ...(server('ws-pass')[0] as object), vehicle_sil_gui: 2 });
    await advance(DESIGN_CHECK_DELAY_MS + BATCH_MS);
    TestBed.tick();
    expect(text(fixture, 'design-connection-error')).toContain('server speaks version 2');
    http.expectNone((request) => request.url.startsWith('api/config?'));
    http.expectNone('api/check');
    http.expectNone('api/describe');
  });

  it('builds the tables from the check of the text, and puts the findings on their rows', async () => {
    const fixture = await openWith((check) => {
      check['findings'] = [finding({ network: 'J1939_CAN' })];
    });
    expect(text(fixture, 'network-J1939_CAN')).toContain('J1939_CAN');
    expect(text(fixture, 'network-J1939_CAN')).toContain('single-participant');
    expect(element(fixture).querySelectorAll(tid('finding')).length).toBe(1);
    expect(q(fixture, tid('not-described'))).toBeNull();
    expect(area(fixture).value).toContain('vehicle_sil_simulation: 2');
  });

  it('distinguishes note, warning, and error severities on row findings badges', async () => {
    let participantName = '';
    const fixture = await openWith((check) => {
      participantName = (check['participants'] as { name: string }[])[0].name;
      check['findings'] = [
        finding({
          severity: 'note',
          code: 'version-mismatch',
          line: 1,
          participant: participantName,
        }),
        finding({ severity: 'warning', code: 'single-participant', line: 6, network: 'J1939_CAN' }),
        finding({
          severity: 'error',
          code: 'unknown-network',
          line: 9,
          participant: participantName,
        }),
      ];
    });

    const badges = (rowId: string) =>
      [
        ...element(fixture).querySelectorAll(`${tid(rowId)} ${tid('row-findings')} .code-badge`),
      ].map((b) => [b.textContent?.trim(), b.getAttribute('data-severity')]);
    expect(badges(`participant-${participantName}`)).toEqual([
      ['version-mismatch', '2'],
      ['unknown-network', '0'],
    ]);
    expect(badges('network-J1939_CAN')).toEqual([['single-participant', '1']]);
  });

  it('says that a passed check did not compare a participant it could not describe, and describes again', async () => {
    const fixture = await openWith((check) => {
      (check['participants'] as { status: string }[])[0].status = 'not_described';
    });
    expect(text(fixture, 'not-described')).toContain('申告を読んでいない participant が 1 個');
    expect(q(fixture, tid('design-outcome'))?.getAttribute('data-result')).toBe('passed');
    click(fixture, 'describe-again');
    expect(http.expectOne('api/describe').request.body).toMatchObject({ file: 'bad-lines.yaml' });
  });

  it('sends a participant that the saved file does not have to saving, not to describing again', async () => {
    const fixture = await openWith((check) => {
      const first = (check['participants'] as { name: string; status: string }[])[0];
      first.name = 'AddedInText';
      first.status = 'not_described';
    });
    expect(text(fixture, 'save-first-names')).toContain('AddedInText');
    expect(q(fixture, tid('describe-again'))).toBeNull();
  });

  it('asks before an edit is thrown away by reading the file again', async () => {
    const fixture = await openWith();
    setInput(area(fixture), 'a: 1\n');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    click(fixture, 'design-reload');
    expect(confirm).toHaveBeenCalledOnce();
    http.expectNone((r) => r.url.startsWith('api/config?'));
    confirm.mockReturnValue(true);
    click(fixture, 'design-reload');
    configGet();
    confirm.mockRestore();
  });

  it('does not say that it is checking after the check failed', async () => {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http.expectOne('api/app').flush(response('app'));
    http.expectOne('api/configs').flush(response('configs'));
    await settle();
    configGet().flush(response('config'));
    await settle();
    await advance(DESIGN_CHECK_DELAY_MS);
    http
      .expectOne('api/check')
      .flush(
        { error: { code: 'check-failed', message: 'the launcher failed' } },
        { status: 500, statusText: 'x' },
      );
    await settle();
    expect(text(fixture, 'design-check-error')).not.toBe('');
    expect(element(fixture).textContent).not.toContain('照合しています');
  });

  it('checks the text again after an edit, once, and sends no more than the last text', async () => {
    const fixture = await openWith();
    for (const edited of ['a: 1\n', 'a: 2\n', 'a: 3\n']) setInput(area(fixture), edited);
    await advance(DESIGN_CHECK_DELAY_MS);
    expect(http.expectOne('api/check').request.body).toMatchObject({
      file: 'bad-lines.yaml',
      text: 'a: 3\n',
    });
    expect(text(fixture, 'design-outcome')).toContain('照合しています');
  });

  it('adds a network to the text, saves with the read stamp, and keeps edits typed while saving', async () => {
    const fixture = await openWith();
    const stamp = (response('config') as { stamp: string }).stamp;
    await editAndSave(fixture);
    const saved = configPost();
    expect(saved.request.body).toMatchObject({ file: 'bad-lines.yaml', stamp });
    const sentText = (saved.request.body as { text: string }).text;
    expect(sentText).toContain('name: ETH_AB');
    expect(sentText).toContain('# A configuration of the GUI server');

    // typed while the answer was awaited
    const draft = area(fixture);
    setInput(draft, `${draft.value}# typed while saving\n`);
    saved.flush({ file: 'bad-lines.yaml', stamp: 'f'.repeat(64) });
    await advance(100);
    TestBed.tick();
    http.expectNone((r) => r.method === 'GET' && r.url.startsWith('api/config?'));
    expect(draft.value).toContain('# typed while saving');
    expect(text(fixture, 'saved')).toBe('');
  });

  it('says that it saved, until the next edit', async () => {
    const fixture = await openWith();
    await editAndSave(fixture);
    configPost().flush({ file: 'bad-lines.yaml', stamp: 'f'.repeat(64) });
    await advance(100);
    TestBed.tick();
    expect(text(fixture, 'saved')).not.toBe('');
    setInput(area(fixture), `${area(fixture).value}# more\n`);
    expect(text(fixture, 'saved')).toBe('');
  });

  it('does not offer describing again for a participant of the saved file that describing again did not fix', async () => {
    const stuckCheck = (check: Rec) => {
      (check['participants'] as { status: string }[])[0].status = 'not_described';
    };
    const fixture = await openWith(stuckCheck);
    const name = (response('check-text') as { check: { participants: { name: string }[] } }).check
      .participants[0].name;
    expect(text(fixture, 'reread-names')).toContain(name);
    click(fixture, 'describe-again');
    http.expectOne('api/describe').flush(response('describe'));
    await advance(DESIGN_CHECK_DELAY_MS + 100);
    TestBed.tick();
    const body = response('check-text') as { check: Rec };
    stuckCheck(body.check);
    http.expectOne('api/check').flush(body);
    await settle();
    expect(text(fixture, 'save-first-names')).toContain(name);
    expect(q(fixture, tid('describe-again'))).toBeNull();
  });

  it('explains which configuration Start uses after the server rejects invalid YAML', async () => {
    const fixture = await openWith();
    setInput(area(fixture), 'networks: [');
    await settle();
    click(fixture, 'save');
    configPost().flush(
      { error: { code: 'invalid-config', message: 'Cannot read the configuration file' } },
      { status: 422, statusText: 'Unprocessable Entity' },
    );
    await settle();
    expect(text(fixture, 'save-problem')).toContain('Cannot read the configuration file');
    expect(text(fixture, 'save-problem')).toContain('保存済みの構成ファイル');
    expect(area(fixture).value).toBe('networks: [');
  });

  it("says why a save was refused, with the launcher's finding", async () => {
    const fixture = await openWith();
    await editAndSave(fixture);
    const refused = (examples.get('error-commands-changed') as { response: object }).response;
    configPost().flush(structuredClone(refused), { status: 403, statusText: 'Forbidden' });
    await settle();
    expect(text(fixture, 'save-problem')).toContain('--allow-command-changes');
    expect(text(fixture, 'saved')).toBe('');
  });

  it('asks before it reads a file again that changed outside, and does so when told to', async () => {
    const fixture = await openWith();
    await editAndSave(fixture);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    configPost().flush(
      { error: { code: 'config-changed', message: 'the file changed after it was read' } },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    configGet();
    confirm.mockRestore();
  });

  it('cannot save when the server does not save, and says why', async () => {
    const fixture = await openWith(undefined, {
      ok: false,
      reason: 'save-disabled',
      message: 'the GUI server was started with --no-save',
      caution: null,
    });
    addNetwork(fixture, 'ETH_AB');
    await settle();
    expect(q<HTMLButtonElement>(fixture, tid('save'))!.disabled).toBe(true);
    expect(text(fixture, 'save-reason')).toContain('--no-save');
  });

  it('asks to be opened from the server URL when there is no token and the server rejects it', async () => {
    sessionStorage.clear();
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    for (const url of ['api/app', 'api/configs']) {
      http
        .expectOne(url)
        .flush(
          { error: { code: 'unauthorized', message: 'missing token', detail: null } },
          { status: 401, statusText: 'Unauthorized' },
        );
    }
    await settle();
    expect(text(fixture, 'no-token')).toContain('#token=');
  });

  it('works without a token when the server allows --no-auth', async () => {
    sessionStorage.clear();
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    const appReq = http.expectOne('api/app');
    expect(appReq.request.headers.has('Authorization')).toBe(false);
    appReq.flush(response('app'));
    http.expectOne('api/configs').flush(response('configs'));
    await settle();
    expect(q(fixture, tid('no-token'))).toBeNull();
    configGet().flush(response('config'));
    await settle();
  });

  it.each([
    {
      label: 'shows hint without auto-selecting when none are simulation configs',
      entries: [
        ['vehicle-sil.yaml', false],
        ['notes.yaml', false],
      ] as [string, boolean][],
      expectedFile: null as string | null,
    },
    {
      label: 'selects the first simulation: true config and skips simulation: false entries',
      entries: [
        ['aaa-non-sim.yaml', false],
        ['simulation.yaml', true],
      ] as [string, boolean][],
      expectedFile: 'simulation.yaml' as string | null,
    },
  ])('$label', async ({ entries, expectedFile }) => {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http.expectOne('api/app').flush({ ...response('app'), initial_file: null });
    http.expectOne('api/configs').flush(configList(entries));
    await settle();
    if (!expectedFile) {
      expect(text(fixture, 'no-simulation-configs')).toContain('vehicle_sil_simulation');
      http.expectNone((r) => r.url.startsWith('api/config?'));
    } else {
      const req = configGet();
      expect(req.request.url).toContain(`file=${expectedFile}`);
      req.flush(response('config'));
      await settle();
      expect(q(fixture, tid('no-simulation-configs'))).toBeNull();
    }
  });

  it('opens the shared active config file from Run and follows changes when unedited', async () => {
    const commands = TestBed.inject(RunCommands);
    commands.setActiveFile('simulation.yaml');
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    fake.last().open();
    const messages = server('ws-pass') as { type: string }[];
    for (const m of messages.slice(0, 3)) fake.last().send(m);
    await advance(BATCH_MS);
    http.expectOne('api/app').flush({ ...response('app'), initial_file: 'bad-lines.yaml' });
    http.expectOne('api/configs').flush(response('configs'));
    await settle();

    const first = configGet();
    expect(first.request.url).toContain('file=simulation.yaml');
    first.flush({ ...(response('config') as object), file: 'simulation.yaml' });
    await settle();
    await advance(DESIGN_CHECK_DELAY_MS);
    http.expectOne('api/check').flush(response('check-text'));
    await settle();

    // Unedited DesignPage follows activeFile update from Run and newly started session from server
    commands.setActiveFile('forever.yaml');
    await settle();
    const second = configGet();
    expect(second.request.url).toContain('file=forever.yaml');
    second.flush({
      ...(response('config') as object),
      file: 'forever.yaml',
      text: 'vehicle_sil_simulation: 2\n# forever\n',
    });
    await settle();
    expect(area(fixture).value).toContain('# forever');
    expect(area(fixture).readOnly).toBe(false);

    fake.last().send(messages[3]);
    await advance(BATCH_MS);
    await settle();
    const third = configGet();
    expect(third.request.url).toContain('file=simulation.yaml');
    third.flush({
      ...(response('config') as object),
      file: 'simulation.yaml',
      text: 'vehicle_sil_simulation: 2\n# running session\n',
    });
    await settle();
    expect(area(fixture).value).toContain('# running session');
    expect(area(fixture).readOnly).toBe(true);
  });

  it('never overwrites unsaved edits when the active Run config or running session changes', async () => {
    const commands = TestBed.inject(RunCommands);
    const fixture = await openWith();
    const edited = 'vehicle_sil_simulation: 2\n# unsaved user edit\n';
    setInput(area(fixture), edited);
    await advance(DESIGN_CHECK_DELAY_MS);
    http.expectOne('api/check').flush(response('check-text'));
    await settle();

    commands.setActiveFile('simulation.yaml');
    await settle();
    http.expectNone((r) => r.url.startsWith('api/config?'));
    expect(area(fixture).value).toBe(edited);

    fake.last().send(server('ws-pass')[3]);
    await advance(BATCH_MS);
    await settle();
    http.expectNone((r) => r.url.startsWith('api/config?'));
    expect(area(fixture).value).toBe(edited);

    click(fixture, 'save');
    const saved = configPost();
    expect(saved.request.body).toMatchObject({ file: 'bad-lines.yaml', text: edited });
    saved.flush({ file: 'bad-lines.yaml', stamp: 'a'.repeat(64) });
    await settle();
    http.expectNone((r) => r.method === 'GET' && r.url.startsWith('api/config?'));
    expect(area(fixture).value).toBe(edited);
  });

  it('updates RunCommands.activeFile when choosing a configuration file on DesignPage', async () => {
    const commands = TestBed.inject(RunCommands);
    const fixture = await openWith();
    for (const message of server('ws-pass').slice(3)) fake.last().send(message);
    await advance(BATCH_MS);
    await settle();
    const page = fixture.componentInstance as unknown as {
      selectFile: (change: { value: string; source: { value: string | null } }) => void;
    };
    page.selectFile({ value: 'simulation.yaml', source: { value: 'simulation.yaml' } });
    await settle();

    expect(commands.activeFile()).toBe('simulation.yaml');
    expect(configGet().request.url).toContain('file=simulation.yaml');
  });

  it('opens another file locally while preserving the running launch selection and staged parameters', async () => {
    const commands = TestBed.inject(RunCommands);
    const fixture = await openWith();
    commands.draft.stageParameters({ 'Engine.engine.mode': 1 });
    fake.last().send(server('ws-pass')[3]);
    await advance(BATCH_MS);
    await settle();
    const before = commands.draftSnapshot().selection;
    const staged = [...commands.stagedParameters().entries()];
    const page = fixture.componentInstance as unknown as {
      selectFile: (change: { value: string; source: { value: string | null } }) => void;
    };
    page.selectFile({ value: 'forever.yaml', source: { value: 'forever.yaml' } });
    await settle();
    expect(
      http
        .match((r) => r.method === 'GET' && r.url.startsWith('api/config?'))
        .some((r) => r.request.url.includes('file=forever.yaml')),
    ).toBe(true);
    expect(commands.draftSnapshot().selection).toEqual(before);
    expect([...commands.stagedParameters().entries()]).toEqual(staged);
  });

  it('keeps launcher execution findings separate from saving a readable draft, and quotes tricky network names', async () => {
    const failCheck = (check: Rec) => {
      check['result'] = 'failed';
      check['errors'] = 1;
      check['findings'] = [
        finding({ severity: 'error', code: 'unknown-network', line: 9, network: '0b1010' }),
      ];
    };
    const fixture = await openWith(failCheck);

    addNetwork(fixture, '0b1010');
    await settle();
    expect(area(fixture).value).toContain('name: "0b1010"');

    click(fixture, 'save');
    const saved = configPost();
    expect((saved.request.body as { text: string }).text).toContain('name: "0b1010"');
    saved.flush({ file: 'bad-lines.yaml', stamp: 'e'.repeat(64) });
    await advance(DESIGN_CHECK_DELAY_MS);
    const recheck = response('check-text') as { check: Rec };
    failCheck(recheck.check);
    http.expectOne('api/check').flush(recheck);
    await settle();

    expect(text(fixture, 'saved')).not.toBe('');
    expect(text(fixture, 'save-problem')).toBe('');
    expect(q(fixture, tid('design-outcome'))?.getAttribute('data-result')).toBe('failed');
    expect(element(fixture).querySelectorAll(tid('finding')).length).toBe(1);
  });

  it('shows MAC only on Ethernet channels (or channels with a MAC) and hides it on CAN/J1939/LIN channels', async () => {
    let participantName = '';
    const fixture = await openWith((check) => {
      const first = (check['participants'] as Rec[])[0];
      participantName = first['name'] as string;
      first['status'] = 'described';
      first['reported'] = {
        networks: [
          { name: 'ETH_NOMAC', kind: 'ethernet', use: 'ethernet', mac: null },
          { name: 'ETH_MAC', kind: 'ethernet', use: 'ethernet', mac: '02:00:00:00:00:01' },
          { name: 'CAN_CH', kind: 'can', use: 'can', mac: null },
          { name: 'J1939_CH', kind: 'can', use: 'j1939', mac: null },
          { name: 'LIN_CH', kind: 'lin', use: 'lin', mac: null },
        ],
      };
    });

    const ethNoMac = text(fixture, `channel-${participantName}-ETH_NOMAC`);
    expect(ethNoMac).toContain('MAC 報告なし');
    expect(ethNoMac).not.toContain('MAC:');

    const ethWithMac = text(fixture, `channel-${participantName}-ETH_MAC`);
    expect(ethWithMac).toContain('MAC 02:00:00:00:00:01');
    expect(ethWithMac).not.toContain('MAC:');

    for (const ch of ['CAN_CH', 'J1939_CH', 'LIN_CH']) {
      const chText = text(fixture, `channel-${participantName}-${ch}`);
      expect(chText).toContain(ch);
      expect(chText).not.toContain('MAC');
      expect(chText).not.toContain('報告なし');
    }
  });

  it('renders network codecs chips and J1939/LIN/controller/min_slot channel metadata on /design', async () => {
    let participantName = '';
    const fixture = await openWith((check) => {
      (check['networks'] as Rec[])[0]['codecs'] = [
        { file: 'codecs/engine.yaml', dbc_mode: 'auto', line: 6 },
        { file: 'codecs/j1939.dbc', dbc_mode: 'j1939', line: 7 },
      ];
      const first = (check['participants'] as Rec[])[0];
      participantName = first['name'] as string;
      first['status'] = 'described';
      first['reported'] = {
        networks: [
          {
            name: 'J1939_CAN',
            kind: 'can',
            use: 'j1939',
            nodes: [
              { address: 0, j1939_name: '0x8000000000000001', arbitrary_address_capable: true },
            ],
            mac: null,
            controller: 'J1939_CAN',
          },
          {
            name: 'BODY_LIN',
            kind: 'lin',
            use: 'lin_master',
            nodes: [],
            mac: null,
            controller: 'BODY_LIN',
            min_slot_ns: 10_000_000,
          },
          { name: 'DOOR_LIN', kind: 'lin', use: 'lin_slave', nodes: [], mac: null },
        ],
      };
    });

    const netRow = q(fixture, tid('network-J1939_CAN'))!;
    const codecChips = [...netRow.querySelectorAll(tid('network-codec-chip'))].map((el) =>
      el.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(codecChips).toEqual(['Codec codecs/engine.yaml', 'Codec codecs/j1939.dbc j1939']);

    const j1939Text = text(fixture, `channel-${participantName}-J1939_CAN`);
    expect(j1939Text).toContain('Addr 0x00');
    expect(j1939Text).toContain('NAME 0x8000000000000001');
    expect(j1939Text).toContain('AAC');
    expect(j1939Text).toContain('controller J1939_CAN');
    expect(j1939Text).not.toContain('MAC');

    const linMasterText = text(fixture, `channel-${participantName}-BODY_LIN`);
    expect(linMasterText).toContain('LIN Master');
    expect(linMasterText).toContain('min_slot 10 ms');
    expect(linMasterText).toContain('controller BODY_LIN');

    const linSlaveText = text(fixture, `channel-${participantName}-DOOR_LIN`);
    expect(linSlaveText).toContain('LIN Slave');
    expect(linSlaveText).not.toContain('min_slot');
  });
});
