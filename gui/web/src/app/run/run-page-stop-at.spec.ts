import { ComponentFixture, TestBed } from '@angular/core/testing';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { useRunPageHarness } from './run-page-test-harness';

describe('RunPage: stop-at lifecycle', () => {
  const harness = useRunPageHarness();
  const { response, server, element, type, advance, feed, passCheck, openWithFiles } = harness;
  const stopAtInput = (fixture: ComponentFixture<unknown>) =>
    element<HTMLInputElement>(fixture, 'stop-at-ms');

  /** 言語の切り替えで持ち越された、実行の選び方。 */
  const carry = (run: Record<string, unknown>) =>
    sessionStorage.setItem(
      'vehicle-sil-gui-carry',
      JSON.stringify({
        run: { session: '1', disable: [], manual: [], speed: 1, logSource: '', ...run },
      }),
    );

  it('does not carry a stop time to another configuration and restores the session value', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    const input = stopAtInput(fixture);
    type(input, '123');
    expect(pageIntent.get().stop_at_ms).toBe(123);
    const page = harness.runPage<{ selectFile(file: string): void }>(fixture);
    page.selectFile('forever.yaml');
    TestBed.tick();
    expect(input.value).toBe('');
    expect(pageIntent.get().stop_at_ms).toBeUndefined();
    type(input, '321');

    // A summary and its check arrive from another session; its stop belongs only to that file.
    await feed(server('ws-pass').slice(2));
    expect(input.value).toBe('321');
    const otherSession = structuredClone(server('ws-pass').at(-1)) as {
      stream_seq?: number;
      session: { id: string };
    };
    otherSession.stream_seq = 100;
    otherSession.session.id = '2';
    await feed([otherSession]);
    expect(input.value).toBe('321');
    expect(pageIntent.get().stop_at_ms).toBe(321);
    page.selectFile('simulation.yaml');
    TestBed.tick();
    expect(input.value).toBe('1000');
    expect(pageIntent.get().stop_at_ms).toBe(1000);
  });

  it('disables the stop time until the first hello and replay have synchronized', async () => {
    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    TestBed.tick();
    const input = stopAtInput(fixture);
    expect(input.disabled).toBe(true);
    const messages = server('ws-replay');
    await feed(messages.slice(0, 1));
    expect(input.disabled).toBe(true);
    await feed(messages.slice(1));
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('1000');
  });

  it('keeps an edited stop time through a reconnect to the same session', async () => {
    const fixture = await openWithFiles();
    await feed(server('ws-pass').slice(2));
    const input = stopAtInput(fixture);
    expect(input.value).toBe('1000');
    type(input, '123');
    const before = harness.fake.last();
    before.fail();
    TestBed.tick();
    expect(input.disabled).toBe(true);
    await advance(600);
    const after = harness.fake.last();
    expect(after).not.toBe(before);
    after.open();
    await feed(server('ws-replay'));
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('123');
    expect(pageIntent.get().stop_at_ms).toBe(123);
  });

  it('restores an edited stop time for a selected file different from the last session', async () => {
    carry({
      chosen: 'forever.yaml',
      file: 'forever.yaml',
      stopAt: '321',
      stopAtEdited: true,
      stopSession: null,
    });
    const fixture = await openWithFiles();
    await feed(server('ws-pass').slice(2));
    expect(stopAtInput(fixture).value).toBe('321');
  });

  for (const mode of ['untouched', 'carried-edit', 'edit-now'] as const) {
    it(`restores a delayed session check after a language change (${mode})`, async () => {
      carry({
        chosen: 'simulation.yaml',
        file: 'simulation.yaml',
        stopAt: '',
        stopAtEdited: mode === 'carried-edit',
      });
      const fixture = await openWithFiles();
      const summary = structuredClone(server('ws-pass')[3]) as {
        session: { state: string; ended_at: string; launcher: { running: boolean } };
      };
      summary.session.state = 'ended';
      summary.session.ended_at = '2026-01-01T00:00:01Z';
      summary.session.launcher.running = false;
      await feed([summary]);
      const input = stopAtInput(fixture);
      expect(input.value).toBe('');
      if (mode === 'edit-now') type(input, '250');
      const passCheckEvent = server('ws-pass').find(
        (m) => (m as { type?: string; event?: { event?: string } }).event?.event === 'check',
      );
      await feed([passCheckEvent]);
      expect(input.value).toBe(mode === 'untouched' ? '1000' : mode === 'edit-now' ? '250' : '');
    });
  }

  it('clears the prior stop time when another session starts for the same configuration', async () => {
    const fixture = await openWithFiles();
    await feed(server('ws-pass').slice(2));
    const input = stopAtInput(fixture);
    expect(input.value).toBe('1000');
    const summary = structuredClone(server('ws-pass')[3]) as {
      stream_seq?: number;
      session: { id: string };
    };
    summary.stream_seq = 100;
    summary.session.id = '2';
    await feed([summary]);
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
    await feed([check]);
    expect(input.value).toBe('2000');
  });
});
