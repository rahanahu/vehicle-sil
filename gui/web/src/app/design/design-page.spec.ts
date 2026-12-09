import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { RunCommands } from '../core/session/run-commands';
import { DESIGN_CHECK_DELAY_MS, DesignPage } from './design-page';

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
  const text = (f: ComponentFixture<DesignPage>, id: string) =>
    (element(f).querySelector(`[data-testid="${id}"]`)?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();

  /** 保存してある文と、その照合の答え。`mutate` で答えを変える。 */
  async function openWith(
    mutate: (check: Record<string, unknown>) => void = () => undefined,
    save?: { ok: boolean; reason: string | null; message: string | null; caution: unknown },
  ) {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    // the server's hello: what it allows (save too)
    fake.last().open();
    const messages = server('ws-pass') as { allowed?: { save: unknown } }[];
    if (save) for (const m of messages) if (m.allowed) m.allowed.save = save;
    for (const m of messages.slice(0, 3)) fake.last().send(m);
    await advance(BATCH_MS);
    http.expectOne('api/app').flush(response('app'));
    http.expectOne('api/configs').flush(response('configs'));
    await settle();
    http.expectOne((r) => r.url.startsWith('api/config?')).flush(response('config'));
    await settle();
    await advance(DESIGN_CHECK_DELAY_MS);
    const body = response('check-text') as { check: Record<string, unknown> };
    mutate(body.check);
    http.expectOne('api/check').flush(body);
    await settle();
    return fixture;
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
      check['findings'] = [
        {
          severity: 'warning',
          code: 'single-participant',
          file: 'bad-lines.yaml',
          line: 6,
          participant: null,
          network: 'J1939_CAN',
          message: 'network J1939_CAN: only one participant is on it',
          detail: null,
        },
      ];
    });
    expect(text(fixture, 'network-J1939_CAN')).toContain('J1939_CAN');
    expect(text(fixture, 'network-J1939_CAN')).toContain('single-participant');
    expect(element(fixture).querySelectorAll('[data-testid="finding"]').length).toBe(1);
    expect(element(fixture).querySelector('[data-testid="not-described"]')).toBeNull();
    expect(
      (element(fixture).querySelector('[data-testid="design-text"]') as HTMLTextAreaElement).value,
    ).toContain('vehicle_sil_simulation: 2');
  });

  it('distinguishes note, warning, and error severities on row findings badges', async () => {
    let participantName = '';
    const fixture = await openWith((check) => {
      participantName = (check['participants'] as { name: string }[])[0].name;
      check['findings'] = [
        {
          severity: 'note',
          code: 'version-mismatch',
          file: 'bad-lines.yaml',
          line: 1,
          participant: participantName,
          network: null,
          message: 'config uses vehicle_sil_simulation: 1',
          detail: null,
        },
        {
          severity: 'warning',
          code: 'single-participant',
          file: 'bad-lines.yaml',
          line: 6,
          participant: null,
          network: 'J1939_CAN',
          message: 'network J1939_CAN: only one participant is on it',
          detail: null,
        },
        {
          severity: 'error',
          code: 'unknown-network',
          file: 'bad-lines.yaml',
          line: 9,
          participant: participantName,
          network: null,
          message: 'participant references missing network',
          detail: null,
        },
      ];
    });

    const participantFindings = element(fixture).querySelectorAll(
      `[data-testid="participant-${participantName}"] [data-testid="row-findings"] .code-badge`,
    );
    expect(participantFindings.length).toBe(2);
    expect(participantFindings[0].textContent?.trim()).toBe('version-mismatch');
    expect(participantFindings[0].getAttribute('data-severity')).toBe('2');
    expect(participantFindings[1].textContent?.trim()).toBe('unknown-network');
    expect(participantFindings[1].getAttribute('data-severity')).toBe('0');

    const netFindings = element(fixture).querySelectorAll(
      '[data-testid="network-J1939_CAN"] [data-testid="row-findings"] .code-badge',
    );
    expect(netFindings.length).toBe(1);
    expect(netFindings[0].textContent?.trim()).toBe('single-participant');
    expect(netFindings[0].getAttribute('data-severity')).toBe('1');
  });

  it('says that a passed check did not compare a participant it could not describe, and describes again', async () => {
    const fixture = await openWith((check) => {
      (check['participants'] as { status: string }[])[0].status = 'not_described';
    });
    expect(text(fixture, 'not-described')).toContain('申告を読んでいない participant が 1 個');
    expect(
      element(fixture).querySelector('[data-testid="design-outcome"]')?.getAttribute('data-result'),
    ).toBe('passed');
    (element(fixture).querySelector('[data-testid="describe-again"]') as HTMLButtonElement).click();
    TestBed.tick();
    const described = http.expectOne('api/describe');
    expect(described.request.body).toMatchObject({ file: 'bad-lines.yaml' });
  });

  it('sends a participant that the saved file does not have to saving, not to describing again', async () => {
    const fixture = await openWith((check) => {
      const participants = check['participants'] as { name: string; status: string }[];
      participants[0].name = 'AddedInText';
      participants[0].status = 'not_described';
    });
    expect(text(fixture, 'save-first-names')).toContain('AddedInText');
    expect(element(fixture).querySelector('[data-testid="describe-again"]')).toBeNull();
  });

  it('asks before an edit is thrown away by reading the file again', async () => {
    const fixture = await openWith();
    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    area.value = 'a: 1\n';
    area.dispatchEvent(new Event('input'));
    TestBed.tick();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    (element(fixture).querySelector('[data-testid="design-reload"]') as HTMLButtonElement).click();
    TestBed.tick();
    expect(confirm).toHaveBeenCalledOnce();
    http.expectNone((r) => r.url.startsWith('api/config?'));
    confirm.mockReturnValue(true);
    (element(fixture).querySelector('[data-testid="design-reload"]') as HTMLButtonElement).click();
    TestBed.tick();
    http.expectOne((r) => r.url.startsWith('api/config?'));
    confirm.mockRestore();
  });

  it('does not say that it is checking after the check failed', async () => {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http.expectOne('api/app').flush(response('app'));
    http.expectOne('api/configs').flush(response('configs'));
    await settle();
    http.expectOne((r) => r.url.startsWith('api/config?')).flush(response('config'));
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
    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    for (const edited of ['a: 1\n', 'a: 2\n', 'a: 3\n']) {
      area.value = edited;
      area.dispatchEvent(new Event('input'));
      TestBed.tick();
    }
    await advance(DESIGN_CHECK_DELAY_MS);
    const check = http.expectOne('api/check');
    expect(check.request.body).toMatchObject({ file: 'bad-lines.yaml', text: 'a: 3\n' });
    expect(text(fixture, 'design-outcome')).toContain('照合しています');
  });

  it('adds a network to the text through the table', async () => {
    const fixture = await openWith();
    const name = element(fixture).querySelector('[data-testid="network-name"]') as HTMLInputElement;
    name.value = 'ETH_AB';
    name.dispatchEvent(new Event('input'));
    TestBed.tick();
    (element(fixture).querySelector('[data-testid="network-add"]') as HTMLButtonElement).click();
    TestBed.tick();
    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    expect(area.value).toContain('name: ETH_AB');
    expect(area.value).toContain('# A configuration of the GUI server');
  });

  /** 文を直して（ネットワークを足して）、保存を押す。 */
  async function editAndSave(fixture: ComponentFixture<DesignPage>) {
    const name = element(fixture).querySelector('[data-testid="network-name"]') as HTMLInputElement;
    name.value = 'ETH_AB';
    name.dispatchEvent(new Event('input'));
    TestBed.tick();
    (element(fixture).querySelector('[data-testid="network-add"]') as HTMLButtonElement).click();
    TestBed.tick();
    await settle();
    (element(fixture).querySelector('[data-testid="save"]') as HTMLButtonElement).click();
    TestBed.tick();
  }

  it('saves the text with the stamp that it read, and keeps what was typed while it waited', async () => {
    const fixture = await openWith();
    const stamp = (response('config') as { stamp: string }).stamp;
    await editAndSave(fixture);
    const saved = http.expectOne((r) => r.method === 'POST' && r.url === 'api/config');
    expect(saved.request.body).toMatchObject({ file: 'bad-lines.yaml', stamp });
    expect((saved.request.body as { text: string }).text).toContain('name: ETH_AB');
    // typed while the answer was awaited
    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    area.value = `${area.value}# typed while saving\n`;
    area.dispatchEvent(new Event('input'));
    TestBed.tick();
    saved.flush({ file: 'bad-lines.yaml', stamp: 'f'.repeat(64) });
    await advance(100);
    TestBed.tick();
    http.expectNone((r) => r.method === 'GET' && r.url.startsWith('api/config?'));
    expect(area.value).toContain('# typed while saving');
    // the edit after the save is a change again, so the note of the save is gone
    expect(text(fixture, 'saved')).toBe('');
  });

  it('says that it saved, until the next edit', async () => {
    const fixture = await openWith();
    await editAndSave(fixture);
    http
      .expectOne((r) => r.method === 'POST' && r.url === 'api/config')
      .flush({ file: 'bad-lines.yaml', stamp: 'f'.repeat(64) });
    await advance(100);
    TestBed.tick();
    expect(text(fixture, 'saved')).not.toBe('');
    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    area.value = `${area.value}# more\n`;
    area.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(text(fixture, 'saved')).toBe('');
  });

  it('does not offer describing again for a participant of the saved file that describing again did not fix', async () => {
    const stuckCheck = (check: Record<string, unknown>) => {
      (check['participants'] as { status: string }[])[0].status = 'not_described';
    };
    const fixture = await openWith(stuckCheck);
    const name = (response('check-text') as { check: { participants: { name: string }[] } }).check
      .participants[0].name;
    expect(text(fixture, 'reread-names')).toContain(name);
    (element(fixture).querySelector('[data-testid="describe-again"]') as HTMLButtonElement).click();
    TestBed.tick();
    http.expectOne('api/describe').flush(response('describe'));
    await advance(DESIGN_CHECK_DELAY_MS + 100);
    TestBed.tick();
    const body = response('check-text') as { check: Record<string, unknown> };
    stuckCheck(body.check);
    http.expectOne('api/check').flush(body);
    await settle();
    expect(text(fixture, 'save-first-names')).toContain(name);
    expect(element(fixture).querySelector('[data-testid="describe-again"]')).toBeNull();
  });

  it("says why a save was refused, with the launcher's finding", async () => {
    const fixture = await openWith();
    await editAndSave(fixture);
    const refused = (examples.get('error-commands-changed') as { response: object }).response;
    http
      .expectOne((r) => r.method === 'POST' && r.url === 'api/config')
      .flush(structuredClone(refused), { status: 403, statusText: 'Forbidden' });
    await settle();
    expect(text(fixture, 'save-problem')).toContain('--allow-command-changes');
    expect(text(fixture, 'saved')).toBe('');
  });

  it('asks before it reads a file again that changed outside, and does so when told to', async () => {
    const fixture = await openWith();
    await editAndSave(fixture);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    http
      .expectOne((r) => r.method === 'POST' && r.url === 'api/config')
      .flush(
        { error: { code: 'config-changed', message: 'the file changed after it was read' } },
        { status: 409, statusText: 'Conflict' },
      );
    await settle();
    expect(confirm).toHaveBeenCalledOnce();
    http.expectOne((r) => r.method === 'GET' && r.url.startsWith('api/config?'));
    confirm.mockRestore();
  });

  it('cannot save when the server does not save, and says why', async () => {
    const fixture = await openWith(undefined, {
      ok: false,
      reason: 'save-disabled',
      message: 'the GUI server was started with --no-save',
      caution: null,
    });
    const name = element(fixture).querySelector('[data-testid="network-name"]') as HTMLInputElement;
    name.value = 'ETH_AB';
    name.dispatchEvent(new Event('input'));
    TestBed.tick();
    (element(fixture).querySelector('[data-testid="network-add"]') as HTMLButtonElement).click();
    TestBed.tick();
    await settle();
    expect(
      (element(fixture).querySelector('[data-testid="save"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(text(fixture, 'save-reason')).toContain('--no-save');
  });

  it('asks to be opened from the server URL when there is no token and the server rejects it', async () => {
    sessionStorage.clear();
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http
      .expectOne('api/app')
      .flush(
        { error: { code: 'unauthorized', message: 'missing token', detail: null } },
        { status: 401, statusText: 'Unauthorized' },
      );
    http
      .expectOne('api/configs')
      .flush(
        { error: { code: 'unauthorized', message: 'missing token', detail: null } },
        { status: 401, statusText: 'Unauthorized' },
      );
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
    expect(element(fixture).querySelector('[data-testid="no-token"]')).toBeNull();
    http.expectOne((r) => r.url.startsWith('api/config?')).flush(response('config'));
    await settle();
  });

  it('filters out simulation: false YAMLs and shows a hint without auto-selecting when none are simulation configs', async () => {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http.expectOne('api/app').flush({ ...response('app'), initial_file: null });
    http.expectOne('api/configs').flush({
      root: '/path/to/root',
      files: [
        {
          path: 'vehicle-sil.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 100,
          simulation: false,
        },
        { path: 'notes.yaml', modified: '2026-01-01T00:00:00Z', size: 80, simulation: false },
      ],
      truncated: false,
    });
    await settle();
    expect(text(fixture, 'no-simulation-configs')).toContain('vehicle_sil_simulation');
    http.expectNone((r) => r.url.startsWith('api/config?'));
  });

  it('selects the first simulation: true config and skips simulation: false entries', async () => {
    const fixture = TestBed.createComponent(DesignPage);
    TestBed.tick();
    http.expectOne('api/app').flush({ ...response('app'), initial_file: null });
    http.expectOne('api/configs').flush({
      root: '/path/to/root',
      files: [
        {
          path: 'aaa-non-sim.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 100,
          simulation: false,
        },
        { path: 'simulation.yaml', modified: '2026-01-01T00:00:00Z', size: 500, simulation: true },
      ],
      truncated: false,
    });
    await settle();
    const req = http.expectOne((r) => r.url.startsWith('api/config?'));
    expect(req.request.url).toContain('file=simulation.yaml');
    req.flush(response('config'));
    await settle();
    expect(element(fixture).querySelector('[data-testid="no-simulation-configs"]')).toBeNull();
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

    const first = http.expectOne((r) => r.url.startsWith('api/config?'));
    expect(first.request.url).toContain('file=simulation.yaml');
    first.flush({ ...(response('config') as object), file: 'simulation.yaml' });
    await settle();
    await advance(DESIGN_CHECK_DELAY_MS);
    http.expectOne('api/check').flush(response('check-text'));
    await settle();

    // Unedited DesignPage follows a subsequent activeFile update from Run
    commands.setActiveFile('forever.yaml');
    await settle();
    const second = http.expectOne((r) => r.url.startsWith('api/config?'));
    expect(second.request.url).toContain('file=forever.yaml');
    second.flush({
      ...(response('config') as object),
      file: 'forever.yaml',
      text: 'vehicle_sil_simulation: 2\n# forever\n',
    });
    await settle();
    expect(
      (element(fixture).querySelector('[data-testid="design-text"]') as HTMLTextAreaElement).value,
    ).toContain('# forever');

    // Unedited DesignPage also follows a newly started session from the server
    fake.last().send(messages[3]);
    await advance(BATCH_MS);
    await settle();
    const third = http.expectOne((r) => r.url.startsWith('api/config?'));
    expect(third.request.url).toContain('file=simulation.yaml');
    third.flush({
      ...(response('config') as object),
      file: 'simulation.yaml',
      text: 'vehicle_sil_simulation: 2\n# running session\n',
    });
    await settle();
    expect(
      (element(fixture).querySelector('[data-testid="design-text"]') as HTMLTextAreaElement).value,
    ).toContain('# running session');
  });

  it('never overwrites unsaved edits when the active Run config or running session changes', async () => {
    const commands = TestBed.inject(RunCommands);
    const fixture = await openWith();
    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    const edited = 'vehicle_sil_simulation: 2\n# unsaved user edit\n';
    area.value = edited;
    area.dispatchEvent(new Event('input'));
    TestBed.tick();
    await advance(DESIGN_CHECK_DELAY_MS);
    http.expectOne('api/check').flush(response('check-text'));
    await settle();

    // Changing Run's activeFile must not switch away or clobber dirty draft
    commands.setActiveFile('simulation.yaml');
    await settle();
    http.expectNone((r) => r.url.startsWith('api/config?'));
    expect(area.value).toBe(edited);

    // Starting a running session for another config must also not clobber dirty draft
    const messages = server('ws-pass');
    fake.last().send(messages[3]);
    await advance(BATCH_MS);
    await settle();
    http.expectNone((r) => r.url.startsWith('api/config?'));
    expect(area.value).toBe(edited);

    // Saving the dirty file keeps the user on their edited file instead of jumping away
    (element(fixture).querySelector('[data-testid="save"]') as HTMLButtonElement).click();
    TestBed.tick();
    const saved = http.expectOne((r) => r.method === 'POST' && r.url === 'api/config');
    expect(saved.request.body).toMatchObject({ file: 'bad-lines.yaml', text: edited });
    saved.flush({ file: 'bad-lines.yaml', stamp: 'a'.repeat(64) });
    await settle();
    http.expectNone((r) => r.method === 'GET' && r.url.startsWith('api/config?'));
    expect(area.value).toBe(edited);
  });

  it('updates RunCommands.activeFile when choosing a configuration file on DesignPage', async () => {
    const commands = TestBed.inject(RunCommands);
    const fixture = await openWith();
    const page = fixture.componentInstance as unknown as {
      selectFile: (change: { value: string; source: { value: string | null } }) => void;
    };
    const source = { value: 'simulation.yaml' as string | null };
    page.selectFile({ value: 'simulation.yaml', source });
    await settle();

    expect(commands.activeFile()).toBe('simulation.yaml');
    const req = http.expectOne((r) => r.url.startsWith('api/config?'));
    expect(req.request.url).toContain('file=simulation.yaml');
  });

  it('keeps launcher execution findings separate from saving a readable draft, and quotes tricky network names', async () => {
    const failCheck = (check: Record<string, unknown>) => {
      check['result'] = 'failed';
      check['errors'] = 1;
      check['findings'] = [
        {
          severity: 'error',
          code: 'unknown-network',
          file: 'bad-lines.yaml',
          line: 9,
          participant: null,
          network: '0b1010',
          message: 'network 0b1010 has no connected executable',
          detail: null,
        },
      ];
    };
    const fixture = await openWith(failCheck);

    // Add a network whose name is a forbidden bare numeric token under the YAML contract
    const nameInput = element(fixture).querySelector(
      '[data-testid="network-name"]',
    ) as HTMLInputElement;
    nameInput.value = '0b1010';
    nameInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    (element(fixture).querySelector('[data-testid="network-add"]') as HTMLButtonElement).click();
    TestBed.tick();
    await settle();

    const area = element(fixture).querySelector(
      '[data-testid="design-text"]',
    ) as HTMLTextAreaElement;
    expect(area.value).toContain('name: "0b1010"');

    // Saving the readable draft succeeds even while check reports execution errors
    (element(fixture).querySelector('[data-testid="save"]') as HTMLButtonElement).click();
    TestBed.tick();
    const saved = http.expectOne((r) => r.method === 'POST' && r.url === 'api/config');
    expect((saved.request.body as { text: string }).text).toContain('name: "0b1010"');
    saved.flush({ file: 'bad-lines.yaml', stamp: 'e'.repeat(64) });
    await advance(DESIGN_CHECK_DELAY_MS);
    const recheck = response('check-text') as { check: Record<string, unknown> };
    failCheck(recheck.check);
    http.expectOne('api/check').flush(recheck);
    await settle();

    expect(text(fixture, 'saved')).not.toBe('');
    expect(text(fixture, 'save-problem')).toBe('');
    expect(
      element(fixture).querySelector('[data-testid="design-outcome"]')?.getAttribute('data-result'),
    ).toBe('failed');
    expect(element(fixture).querySelectorAll('[data-testid="finding"]').length).toBe(1);
  });

  it('shows MAC only on Ethernet channels (or channels with a MAC) and hides it on CAN/J1939/LIN channels', async () => {
    let participantName = '';
    const fixture = await openWith((check) => {
      const participants = check['participants'] as Record<string, unknown>[];
      const first = participants[0];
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
      const networks = check['networks'] as Record<string, unknown>[];
      networks[0]['codecs'] = [
        { file: 'codecs/engine.yaml', dbc_mode: 'auto', line: 6 },
        { file: 'codecs/j1939.dbc', dbc_mode: 'j1939', line: 7 },
      ];
      const participants = check['participants'] as Record<string, unknown>[];
      const first = participants[0];
      participantName = first['name'] as string;
      first['status'] = 'described';
      first['reported'] = {
        networks: [
          {
            name: 'J1939_CAN',
            kind: 'can',
            use: 'j1939',
            nodes: [
              {
                address: 0,
                j1939_name: '0x8000000000000001',
                arbitrary_address_capable: true,
              },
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
          {
            name: 'DOOR_LIN',
            kind: 'lin',
            use: 'lin_slave',
            nodes: [],
            mac: null,
          },
        ],
      };
    });

    const netRow = element(fixture).querySelector('[data-testid="network-J1939_CAN"]')!;
    const codecChips = [...netRow.querySelectorAll('[data-testid="network-codec-chip"]')].map(
      (el) => el.textContent?.replace(/\s+/g, ' ').trim(),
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
