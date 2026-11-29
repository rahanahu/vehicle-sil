import { TestBed } from '@angular/core/testing';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { RunPage } from './run-page';
import { createRunPageHarness } from './run-page-test-harness';

describe('RunPage: stop-at lifecycle', () => {
  const harness = createRunPageHarness(() => new FakeWebSockets(), {
    useFakeTimers: () => vi.useFakeTimers(),
    useRealTimers: () => vi.useRealTimers(),
    advanceTimersByTimeAsync: (ms) => vi.advanceTimersByTimeAsync(ms),
  });
  const { response, server, advance, settle, checkRequest, openWithFiles } = harness;

  beforeAll(async () => {
    harness.setExamples(await protocolExamples());
  });

  beforeEach(async () => {
    await harness.setup();
  });

  afterEach(() => {
    harness.teardown();
  });

  it('does not carry a stop time to another configuration and restores the session value', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();
    const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    input.value = '123';
    input.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(pageIntent.get().stop_at_ms).toBe(123);
    const page = fixture.componentInstance as unknown as { selectFile(file: string): void };
    page.selectFile('forever.yaml');
    TestBed.tick();
    expect(input.value).toBe('');
    expect(pageIntent.get().stop_at_ms).toBeUndefined();
    input.value = '321';
    input.dispatchEvent(new Event('input'));
    TestBed.tick();

    // A summary and its check arrive from another session; its stop belongs only to that file.
    for (const message of server('ws-pass').slice(2)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.value).toBe('321');
    const otherSession = structuredClone(server('ws-pass').at(-1)) as {
      stream_seq?: number;
      session: { id: string };
    };
    otherSession.stream_seq = 100;
    otherSession.session.id = '2';
    harness.fake.last().send(otherSession);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.value).toBe('321');
    expect(pageIntent.get().stop_at_ms).toBe(321);
    page.selectFile('simulation.yaml');
    TestBed.tick();
    expect(input.value).toBe('1000');
    expect(pageIntent.get().stop_at_ms).toBe(1000);
  });

  it('disables the stop time until the first hello and replay have synchronized', async () => {
    const fixture = TestBed.createComponent(RunPage);
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    TestBed.tick();
    const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    expect(input.disabled).toBe(true);
    const messages = server('ws-replay');
    harness.fake.last().send(messages[0]);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.disabled).toBe(true);
    for (const message of messages.slice(1)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('1000');
  });

  it('keeps an edited stop time through a reconnect to the same session', async () => {
    const fixture = await openWithFiles();
    for (const message of server('ws-pass').slice(2)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    expect(input.value).toBe('1000');
    input.value = '123';
    input.dispatchEvent(new Event('input'));
    TestBed.tick();
    const before = harness.fake.last();
    before.fail();
    TestBed.tick();
    expect(input.disabled).toBe(true);
    await advance(600);
    const after = harness.fake.last();
    expect(after).not.toBe(before);
    after.open();
    for (const message of server('ws-replay')) after.send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('123');
    expect(pageIntent.get().stop_at_ms).toBe(123);
  });

  it('restores an edited stop time for a selected file different from the last session', async () => {
    sessionStorage.setItem(
      'vehicle-sil-gui-carry',
      JSON.stringify({
        run: {
          session: '1',
          chosen: 'forever.yaml',
          file: 'forever.yaml',
          disable: [],
          manual: [],
          speed: 1,
          stopAt: '321',
          stopAtEdited: true,
          stopSession: null,
          logSource: '',
        },
      }),
    );
    const fixture = await openWithFiles();
    for (const message of server('ws-pass').slice(2)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    expect(input.value).toBe('321');
  });

  for (const mode of ['untouched', 'carried-edit', 'edit-now'] as const) {
    it(`restores a delayed session check after a language change (${mode})`, async () => {
      sessionStorage.setItem(
        'vehicle-sil-gui-carry',
        JSON.stringify({
          run: {
            session: '1',
            chosen: 'simulation.yaml',
            file: 'simulation.yaml',
            disable: [],
            manual: [],
            speed: 1,
            stopAt: '',
            stopAtEdited: mode === 'carried-edit',
            logSource: '',
          },
        }),
      );
      const fixture = await openWithFiles();
      const summary = structuredClone(server('ws-pass')[3]) as {
        session: { state: string; ended_at: string; launcher: { running: boolean } };
      };
      summary.session.state = 'ended';
      summary.session.ended_at = '2026-01-01T00:00:01Z';
      summary.session.launcher.running = false;
      harness.fake.last().send(summary);
      await advance(BATCH_MS);
      TestBed.tick();
      const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
        '[data-testid="stop-at-ms"]',
      )!;
      expect(input.value).toBe('');
      if (mode === 'edit-now') {
        input.value = '250';
        input.dispatchEvent(new Event('input'));
        TestBed.tick();
      }
      const passCheckEvent = server('ws-pass').find(
        (m) => (m as { type?: string; event?: { event?: string } }).event?.event === 'check',
      );
      harness.fake.last().send(passCheckEvent);
      await advance(BATCH_MS);
      TestBed.tick();
      expect(input.value).toBe(mode === 'untouched' ? '1000' : mode === 'edit-now' ? '250' : '');
    });
  }

  it('clears the prior stop time when another session starts for the same configuration', async () => {
    const fixture = await openWithFiles();
    for (const message of server('ws-pass').slice(2)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    expect(input.value).toBe('1000');
    const summary = structuredClone(server('ws-pass')[3]) as {
      stream_seq?: number;
      session: { id: string };
    };
    summary.stream_seq = 100;
    summary.session.id = '2';
    harness.fake.last().send(summary);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.value).toBe('');
    const check = structuredClone(
      server('ws-pass').find(
        (m) => (m as { type?: string; event?: { event?: string } }).event?.event === 'check',
      ),
    ) as {
      stream_seq?: number;
      run_id: string;
      event: { check: { stop_at_ms: number } };
    };
    check.stream_seq = 101;
    check.run_id = '2';
    check.event.check.stop_at_ms = 2000;
    harness.fake.last().send(check);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(input.value).toBe('2000');
  });
});
