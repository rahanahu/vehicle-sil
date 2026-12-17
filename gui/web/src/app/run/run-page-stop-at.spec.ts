import { ComponentFixture, TestBed } from '@angular/core/testing';
import { RunCommands } from '../core/session/run-commands';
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

  it('preserves independent stop_at_ms in LaunchDraft across file switches and incoming sessions', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    await passCheck();
    const input = stopAtInput(fixture);
    type(input, '123');
    expect(commands.draftSnapshot().checkRequest?.intent.stop_at_ms).toBe(123);

    const page = harness.runPage<{ selectFile(file: string): void }>(fixture);
    page.selectFile('forever.yaml');
    TestBed.tick();
    // stop_at_ms is an independent field preserved across config switches (LaunchDraft contract)
    expect(input.value).toBe('123');
    expect(commands.draftSnapshot().checkRequest?.intent.stop_at_ms).toBe(123);
    type(input, '321');

    // Incoming sessions from server must never overwrite the operator's LaunchDraft stop_at_ms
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
    expect(commands.draftSnapshot().checkRequest?.intent.stop_at_ms).toBe(321);

    // Clearing stop_at_ms removes it cleanly from the canonical check/start request
    type(input, '');
    expect(commands.draftSnapshot().checkRequest?.intent.stop_at_ms).toBeUndefined();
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
    expect(input.value).toBe('');
  });

  it('keeps an edited stop time through a reconnect', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    await feed(server('ws-pass').slice(2));
    const input = stopAtInput(fixture);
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
    expect(commands.draftSnapshot().selection.stop_at_ms).toBe(123);
  });

  it('restores a carried stop time across language switch without clobbering from incoming session', async () => {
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

  it('keeps carried empty or edited stop time even when delayed session check events arrive', async () => {
    carry({
      chosen: 'simulation.yaml',
      file: 'simulation.yaml',
      stopAt: '',
      stopAtEdited: false,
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
    type(input, '250');
    const passCheckEvent = server('ws-pass').find(
      (m) => (m as { type?: string; event?: { event?: string } }).event?.event === 'check',
    );
    await feed([passCheckEvent]);
    expect(input.value).toBe('250');
  });

  it('keeps stop-at error visible across file switch while stopAtInvalid holds, and clears raw text on draft.reset()', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    const page = harness.runPage<{ selectFile: (f: string) => void }>(fixture);
    const input = stopAtInput(fixture);

    // Type invalid '0' and blur -> stop-at error visible
    input.value = '0';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('blur'));
    TestBed.tick();
    expect(commands.draftSnapshot().validation.stopAtInvalid).toBe(true);
    expect(fixture.nativeElement.querySelector('#stop-at-error')?.textContent).toContain(
      '停止時刻は 1 から',
    );

    // Switching config file preserves stop_at_ms / stopAtInvalid -> #stop-at-error MUST remain visible
    page.selectFile(harness.configPath(1));
    TestBed.tick();
    expect(commands.draftSnapshot().validation.stopAtInvalid).toBe(true);
    expect(input.value).toBe('0');
    expect(fixture.nativeElement.querySelector('#stop-at-error')?.textContent).toContain(
      '停止時刻は 1 から',
    );

    // External draft.reset() clears stopAtInvalid & stop_at_ms -> input syncs back to ''
    commands.draft.reset();
    TestBed.tick();
    expect(commands.draftSnapshot().validation.stopAtInvalid).toBe(false);
    expect(input.value).toBe('');
    expect(fixture.nativeElement.querySelector('#stop-at-error')).toBeNull();
  });
});
