import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { repoSchemas } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { RunCommands } from '../core/session/run-commands';
import { TimelineCompareStore } from '../core/timeline-compare-store';
import {
  CHECK_DELAY_MS,
  MANUAL_STAYS,
  RECORD_AFTER_FAIL_MS_MAX,
  RunPage,
  STOP_AT_MS_MAX,
  readRunChoices,
} from './run-page';
import { useRunPageHarness } from './run-page-test-harness';

describe('RunPage', () => {
  const harness = useRunPageHarness();
  const {
    response,
    server,
    text,
    button,
    disabled,
    element,
    type,
    advance,
    settle,
    answerScenarios,
    checkRequest,
    passCheck,
    flushChecks,
    startRun,
    toggle,
    openWithFiles,
  } = harness;

  it('does not run a check until the server protocol is accepted', async () => {
    const fixture = await openWithFiles({
      app: { ...response('app'), vehicle_sil_gui: 2 },
      ws: [{ ...(server('ws-pass')[0] as object), vehicle_sil_gui: 2 }],
    });
    await advance(CHECK_DELAY_MS);
    TestBed.tick();
    expect(text(fixture, 'incompatible')).toContain('server speaks version 2');
    harness.http.expectNone('api/check');
    harness.http.expectNone('api/run');
  });

  it('asks to be opened from the server URL when there is no token and the server rejects it', async () => {
    sessionStorage.clear();
    const fixture = harness.createFixture();
    TestBed.tick();
    const appReq = harness.http.expectOne('api/app');
    expect(appReq.request.headers.has('Authorization')).toBe(false);
    appReq.flush(
      { error: { code: 'unauthorized', message: 'missing token', detail: null } },
      { status: 401, statusText: 'Unauthorized' },
    );
    const configsReq = harness.http.expectOne('api/configs');
    configsReq.flush(
      { error: { code: 'unauthorized', message: 'missing token', detail: null } },
      { status: 401, statusText: 'Unauthorized' },
    );
    await settle();
    expect(text(fixture, 'no-token')).toContain('#token=');
  });

  it('works without a token when the server allows --no-auth', async () => {
    sessionStorage.clear();
    const fixture = harness.createFixture();
    TestBed.tick();
    const appReq = harness.http.expectOne('api/app');
    expect(appReq.request.headers.has('Authorization')).toBe(false);
    appReq.flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    const check = await checkRequest();
    expect(check.request.headers.has('Authorization')).toBe(false);
    check.flush(response('check-passed'));
    await settle();
    expect(fixture.nativeElement.querySelector('[data-testid="no-token"]')).toBeNull();
    expect(text(fixture, 'check-outcome')).toContain('通った');
    expect(disabled(button(fixture, 'start'))).toBe(false);
  });

  it('shows limits and --root guidance and refuses Start without auto-pick when the config list is truncated (D4)', async () => {
    const fixture = await openWithFiles({
      configs: { ...(response('configs') as object), truncated: true },
    });
    await advance(CHECK_DELAY_MS);
    TestBed.tick();

    // Truncated list with no candidate file must NOT auto-pick or send check/run (D4)
    harness.http.expectNone('api/check');
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(text(fixture, 'config-file-status')).toContain('構成ファイルを選んでください');

    const hint = text(fixture, 'configs-truncated');
    expect(hint).toContain('1000');
    expect(hint).toContain('50,000');
    expect(hint).toContain('6');
    expect(hint).toContain('--root <dir>');

    // Explicitly selecting a listed config confirms it and allows check + start
    harness.runPage<{ selectFile(file: string): void }>(fixture).selectFile('bad-lines.yaml');
    await passCheck();
    expect(disabled(button(fixture, 'start'))).toBe(false);
  });

  it('checks the chosen file, and checks again without a participant that is switched off', async () => {
    const fixture = await openWithFiles();
    // 起動のときのファイルがないので、一覧の最初のファイル
    const first = await checkRequest();
    expect(first.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
    });
    expect(first.request.headers.get('Authorization')).toBe('Bearer secret');
    first.flush(response('check-passed'));
    await settle();

    expect(text(fixture, 'check-outcome')).toContain('通った');
    expect(disabled(button(fixture, 'start'))).toBe(false);

    toggle(fixture, 'Dashboard');
    const again = await checkRequest();
    expect(again.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: ['Dashboard'],
    });
    again.flush(response('check-disabled'));
    await settle();
    expect(text(fixture, 'check-participant-Dashboard')).toContain('外した');

    // 自分で起動する
    element(fixture, 'manual-Engine', 'button[role="switch"]').click();
    TestBed.tick();
    const manual = await checkRequest();
    expect(manual.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: ['Dashboard'],
      manual: ['Engine'],
    });
    manual.flush(response('check-passed'));
    await settle();

    // 外すと「自分で起動する」も外れる（check-panel）。ランチャーは両方に入った名前を照合で断る
    toggle(fixture, 'Engine');
    const left = await checkRequest();
    expect(left.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: ['Dashboard', 'Engine'],
    });
  });

  it('does not start while the check finds errors, and says why', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-failed'));
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(text(fixture, 'blocked')).toContain('誤り 1 件');
    expect(text(fixture, 'check-card')).toContain('step-mismatch');
  });

  it('starts with the chosen settings', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    expect(button(fixture, 'start').textContent).toContain('開始');
    const run = await startRun(fixture);
    expect(run.request.method).toBe('POST');
    expect(run.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    // 応答の後に WS session が届くまでは開始・停止とも押せず、session 到達で停止が押せる
    const runRes = response('run') as { run_id: string };
    run.flush(runRes);
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(disabled(button(fixture, 'stop'))).toBe(true);
    const running = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const runningLauncher = running['launcher'] as Record<string, unknown>;
    await harness.sendSession(
      {
        ...running,
        id: runRes.run_id,
        file: 'bad-lines.yaml',
        state: 'running',
        launcher: { ...runningLauncher, running: true, exit_code: null, signal: null },
        result: null,
      },
      1,
    );
    expect(disabled(button(fixture, 'stop'))).toBe(false);
    expect(disabled(button(fixture, 'start'))).toBe(true);
  });

  it('checks and starts with the same optional stop time, and rejects invalid input', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    const input = element<HTMLInputElement>(fixture, 'stop-at-ms');
    const described = () =>
      (input.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter(Boolean)
        .map(
          (id) =>
            (fixture.nativeElement as HTMLElement).querySelector(`[id="${id}"]`)?.textContent ?? '',
        );
    expect(described().some((t) => t.includes('空欄なら自動停止しません'))).toBe(true);
    type(input, '0', true);
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(described().some((t) => t.includes('空欄なら自動停止しません'))).toBe(true);
    expect(described().some((t) => t.includes('停止時刻は 1 から'))).toBe(true);
    expect(text(fixture, 'blocked')).toContain('停止時刻');
    type(input, '1003');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(described().some((text) => text.includes('空欄なら自動停止しません'))).toBe(true);
    expect(described().some((text) => text.includes('停止時刻は 1 から'))).toBe(false);
    const checked = await checkRequest();
    expect(checked.request.body).toMatchObject({ stop_at_ms: 1003 });
    expect(TestBed.inject(RunCommands).draftSnapshot().checkRequest?.intent.stop_at_ms).toBe(1003);
    checked.flush(response('check-passed'));
    await settle();
    expect((await startRun(fixture)).request.body).toMatchObject({
      stop_at_ms: 1003,
    });
  });

  it('shows under the status bar why the server refused the start (the problem of the front door)', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    expect(text(fixture, 'action-error')).toBe('');
    (await startRun(fixture)).flush(
      { error: { code: 'shutting-down', message: 'the server is shutting down', detail: null } },
      { status: 503, statusText: 'Service Unavailable' },
    );
    await advance(0);
    await settle();
    expect(text(fixture, 'action-error')).toContain('操作を受け付けられませんでした');
    const english = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="action-error"] [lang="en"]',
    );
    expect(english?.textContent).toBe('the server is shutting down');
  });

  it('starts paused when asked to, and shows the pause and resume buttons', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    // 実行がない間は、一時停止と再開は押せない状態（aria-disabled="true"）で並ぶ
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('[data-testid="pause"]')?.getAttribute('aria-disabled')).toBe(
      'true',
    );
    expect(element.querySelector('[data-testid="resume"]')?.getAttribute('aria-disabled')).toBe(
      'true',
    );
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLInputElement>('[data-testid="start-paused"] input')
      ?.click();
    TestBed.tick();
    // 止めて始めるも照合の意図にある: 照合し直してから始める
    const paused = await checkRequest();
    expect(paused.request.body).toMatchObject({ start_paused: true });
    paused.flush(response('check-passed'));
    await settle();
    expect((await startRun(fixture)).request.body).toMatchObject({ start_paused: true });
    // 開始を頼んだら、停止の後に一時停止と再開（動き出すまでは押せない）
    await settle();
    const actions = [
      ...element.querySelectorAll(
        'app-control-bar [data-testid="start"], app-control-bar [data-testid="stop"], app-control-bar [data-testid="pause"], app-control-bar [data-testid="resume"]',
      ),
    ].map((b) => b.getAttribute('data-testid'));
    expect(actions).toEqual(['start', 'stop', 'pause', 'resume']);
    expect(disabled(button(fixture, 'pause'))).toBe(true);
    expect(disabled(button(fixture, 'resume'))).toBe(true);
  });

  it('does not start between a change of the settings and the answer of the check that follows, and says why', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    expect(disabled(button(fixture, 'start'))).toBe(false);
    // The check of the new settings is not sent yet (it waits CHECK_DELAY_MS), and the answer of
    // the old settings must not start the run.
    toggle(fixture, 'Dashboard');
    TestBed.tick();
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(text(fixture, 'blocked')).toBe('照合の結果を待っています。');
    const next = await checkRequest();
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(text(fixture, 'blocked')).toBe('照合しています。');
    next.flush(response('check-passed'));
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(false);
  });

  it('checks once after quick switches and aborts superseded in-flight checks', async () => {
    const fixture = await openWithFiles();
    const first = await checkRequest();
    first.flush(response('check-passed'));
    await settle();
    // 続けて 2 回切り替える: 最後の組み合わせで 1 回だけ
    toggle(fixture, 'Dashboard');
    toggle(fixture, 'Engine');
    const once = await checkRequest();
    expect(once.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: ['Dashboard', 'Engine'],
    });
    // 応答の前に切り替える: LaunchDraft が進行中の照合を失効させ、前の応答は無視して新しい条件で照合する
    toggle(fixture, 'Engine');
    // front.check() はサーバー照合キューを直列化するため、前の応答が返っても stale として破棄し、
    // CHECK_DELAY_MS 後に新しい条件で 1 回だけ照合する
    once.flush(response('check-passed'));
    const next = await checkRequest();
    expect(next.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: ['Dashboard'],
    });
    next.flush(response('check-disabled'));
    await settle();
    // 古い応答（Engine も外したもの）は使わず、最後の組み合わせの結果を出す
    expect(text(fixture, 'check-participant-Dashboard')).toContain('外した');
    expect(disabled(button(fixture, 'start'))).toBe(false);
  });

  it('does not start without the scenario it has chosen while the list cannot be read', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    commands.draft.update({ scenario: 'scenarios/fails.yaml' });
    TestBed.tick();
    expect(text(fixture, 'blocked')).toBe('シナリオの一覧を読んでいます。');
    for (const request of harness.http.match((r) => r.url.startsWith('api/scenarios'))) {
      request.flush('', { status: 500, statusText: 'Internal Server Error' });
    }
    await advance(CHECK_DELAY_MS);
    TestBed.tick();
    expect(text(fixture, 'blocked')).toBe(
      'シナリオの一覧を読めないので、選んだシナリオで始められません。',
    );
    expect(disabled(button(fixture, 'start'))).toBe(true);
  });

  it('shows the result and the reason of a failed run, and offers to run again', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    for (const message of server('ws-participant-crash').slice(2))
      harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    // 終わったので、選んだファイル（セッションのもの）を照合し直す
    await flushChecks();

    expect(text(fixture, 'result')).toContain('失敗');
    expect(text(fixture, 'result-card')).toContain('participant-failed');
    expect(text(fixture, 'status-Dashboard')).toContain('終了コード 3');
    expect(button(fixture, 'start').textContent).toContain('開始');
    expect(text(fixture, 'outcome')).toContain('失敗');
    expect(text(fixture, 'first-error')).toContain('participant-failed');
  });

  it('checks and starts with the networks the parts chose to connect outside, and says so by the start button', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    // 照合の can のネットワークに選択がある。最初は「つながない」
    const part = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="connect-J1939_CAN"] vsil-connect',
    );
    expect(part?.getAttribute('data-chosen')).toBe('none');
    expect(text(fixture, 'connect-summary')).toBe('');

    // LaunchDraft.setConnect writes connect directly into the shared draft (bound to <vsil-connect .draft>)
    const commands = TestBed.inject(RunCommands);
    commands.draft.setConnect('ETH_EXT', 'fake0');
    const again = await checkRequest();
    expect(again.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      connect: { ETH_EXT: 'fake0' },
    });
    again.flush(response('check-passed'));
    await settle();
    expect(text(fixture, 'connect-summary')).toContain('ETH_EXT → fake0');
    expect((await startRun(fixture)).request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      connect: { ETH_EXT: 'fake0' },
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
  });

  it('shares LaunchDraft directly with <vsil-connect .draft> and checks the unified intent in one check', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    await passCheck();
    expect(commands.draftSnapshot().checkRequest?.intent).toEqual({});
    commands.draft.setConnect('J1939_CAN', 'can0');
    TestBed.tick();
    toggle(fixture, 'Dashboard');
    expect(commands.draftSnapshot().checkRequest?.intent).toEqual({
      connect: { J1939_CAN: 'can0' },
      disable: ['Dashboard'],
    });
    const part = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="connect-J1939_CAN"] vsil-connect',
    );
    expect(part?.getAttribute('data-chosen')).toBe('can0');
    expect(part?.hasAttribute('file')).toBe(false);
    await advance(CHECK_DELAY_MS);
    answerScenarios();
    const once = harness.http.expectOne('api/check');
    expect(once.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: ['Dashboard'],
      connect: { J1939_CAN: 'can0' },
    });
    once.flush(response('check-disabled'));
    await settle();
    expect(text(fixture, 'check-participant-Dashboard')).toContain('外した');
    harness.http.expectNone('api/check');
  });

  it('locks the launch panel during Run A, defers check and rechecks once after exit', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    await passCheck();
    const page = harness.runPage<{
      running(): boolean;
    }>(fixture);

    // Start active Run A
    const messages = server('ws-participant-crash');
    for (const message of messages.slice(2, 6)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(page.running()).toBe(true);

    // The panel stays locked, and a received target must not trigger a live check or start.
    expect(commands.draftSnapshot().canEdit).toBe(false);
    const file = commands.draftSnapshot().file;
    // Start paused is the one launch toggle available for Reset during this run.
    commands.draft.update({ start_paused: true });
    await advance(CHECK_DELAY_MS);
    TestBed.tick();
    harness.http.expectNone('api/check');
    harness.http.expectNone('api/run');
    harness.http.expectNone('api/time');
    harness.http.expectNone('api/stop-session');
    expect(commands.draftSnapshot().check.status).toBe('deferred');
    expect(commands.draftSnapshot().check.reason?.code).toBe('check-deferred-while-running');
    expect(text(fixture, 'check-deferred-notice')).toContain('実行中のため照合を保留');

    // Recheck the original file with the last received speed, without auto-starting.
    for (const message of messages.slice(6)) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    expect(page.running()).toBe(false);
    const autoCheck = await checkRequest();
    expect(commands.draftSnapshot().canEdit).toBe(true);
    expect(autoCheck.request.body).toEqual({ file, disable: [], speed: 'max', start_paused: true });
    autoCheck.flush(response('check-passed'));
    await settle();
    harness.http.expectNone('api/run');
    expect(disabled(button(fixture, 'start'))).toBe(false);
  });

  it('checks the speed and the paused start with the rest, omits speed when real-time locked, and refuses on failed check', async () => {
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    await passCheck();
    const element = fixture.nativeElement as HTMLElement;
    commands.draft.setConnect('ETH_EXT', 'fake0');
    button(fixture, 'header-speed-2').click();
    TestBed.tick();
    element.querySelector<HTMLInputElement>('[data-testid="start-paused"] input')?.click();
    TestBed.tick();
    const checked = await checkRequest();
    // Outside connect locks real-time -> canonical intent omits speed while preserving preferredSpeed=2
    expect(checked.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      start_paused: true,
      connect: { ETH_EXT: 'fake0' },
    });
    expect(commands.speedView().preferred).toBe(2);
    expect(commands.speedView().realTimeLock?.locked).toBe(true);
    expect(text(fixture, 'header-realtime-lock')).toContain('ETH_EXT');

    // 実時間を保つ実行は、止めて始めるを照合で断る: 始める前に所見が出て、開始は止まる
    const refused = structuredClone(response('check-failed')) as {
      check: { findings: { code: string; message: string }[] };
    };
    refused.check.findings[0]!.code = 'outside-real-time';
    refused.check.findings[0]!.message = 'the run keeps real time: leave start_paused out.';
    checked.flush(refused);
    await settle();
    expect(text(fixture, 'check-card')).toContain('outside-real-time');
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(text(fixture, 'blocked')).not.toBe('');
  });

  it('takes the initial effective idle speed from limits.speed_default of api/app rather than hardcoding 1', async () => {
    const customApp = structuredClone(response('app')) as { limits: { speed_default: number } };
    customApp.limits.speed_default = 2;
    const fixture = await openWithFiles({ app: customApp });
    const commands = TestBed.inject(RunCommands);
    const first = await checkRequest();
    expect(first.request.body).toEqual({ file: 'bad-lines.yaml', disable: [] });
    expect(commands.speedView().effective).toBe(2);
    expect(button(fixture, 'header-speed-2').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows in the result why a run connected outside failed, in the launcher words', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    const lost = {
      code: 'connect-lost',
      message: 'the bridge of ETH_EXT ended while the simulation was running',
    };
    // 参加者の失敗を、外につないだブリッジの失敗に置き換えた実行（事象と要約の結果の両方）
    const failed = 'participant-failed';
    const messages = server('ws-participant-crash')
      .slice(2)
      .map(
        (message) =>
          JSON.parse(
            JSON.stringify(message).replace(
              /"code":"participant-failed"(.*?)"message":"[^"]*"/g,
              `"code":"${lost.code}"$1"message":"${lost.message}"`,
            ),
          ) as unknown,
      );
    expect(JSON.stringify(messages)).not.toContain(failed);
    for (const message of messages) harness.fake.last().send(message);
    await advance(BATCH_MS);
    TestBed.tick();
    await flushChecks();
    expect(text(fixture, 'result-card')).toContain('connect-lost');
    expect(text(fixture, 'result-card')).toContain(lost.message);
  });

  it('filters out simulation: false configs, never auto-selects them, and refreshes lists without losing selections', async () => {
    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush({ ...response('app'), initial_file: null });
    harness.http.expectOne('api/configs').flush({
      root: '/path/to/root',
      files: [
        {
          path: 'vehicle-sil.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 120,
          simulation: false,
        },
      ],
      truncated: false,
    });
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    await settle();

    expect(text(fixture, 'no-simulation-configs')).toContain('vehicle_sil_simulation');
    harness.http.expectNone('api/check');

    // Explicit refresh reloads configs and discovers newly added simulation.yaml;
    // selector mode stays unselected until the operator explicitly chooses or clicks reset-default-config (D4)
    button(fixture, 'refresh-lists').click();
    TestBed.tick();
    harness.http.expectOne('api/configs').flush({
      root: '/path/to/root',
      files: [
        {
          path: 'vehicle-sil.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 120,
          simulation: false,
        },
        { path: 'simulation.yaml', modified: '2026-01-01T00:00:00Z', size: 500, simulation: true },
      ],
      truncated: false,
    });
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(true);
    button(fixture, 'reset-default-config').click();
    await settle();
    await passCheck();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="no-simulation-configs"]'),
    ).toBeNull();

    // Selecting a scenario + recordAfterFailMs, then refreshing when a new config sorts alphabetically before it,
    // preserves selected, scenarioChoice, and recordAfterFailMs
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const page = harness.runPage<{
      selected: () => string | null;
      scenarioChoice: () => string | null;
      selectScenario: (s: string | null) => void;
      onRecordAfterFailInput: (v: string) => void;
      recordAfterFailMs: () => string;
      recheck: () => void;
    }>(fixture);
    page.selectScenario(firstScenario);
    page.onRecordAfterFailInput('500');
    TestBed.tick();
    await passCheck();

    button(fixture, 'refresh-lists').click();
    TestBed.tick();
    harness.http.expectOne('api/configs').flush({
      root: '/path/to/root',
      files: [
        { path: 'aaa-new.yaml', modified: '2026-01-01T00:00:00Z', size: 400, simulation: true },
        {
          path: 'vehicle-sil.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 120,
          simulation: false,
        },
        { path: 'simulation.yaml', modified: '2026-01-01T00:00:00Z', size: 500, simulation: true },
      ],
      truncated: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    harness.http.expectOne((r) => r.url.startsWith('api/scenarios')).flush(response('scenarios'));
    await settle();
    expect(page.selected()).toBe('simulation.yaml');
    expect(page.scenarioChoice()).toBe(firstScenario);
    expect(page.recordAfterFailMs()).toBe('500');

    // Transient api/configs reload error refuses Start (D4) while preserving user selections for retry
    button(fixture, 'refresh-lists').click();
    TestBed.tick();
    harness.http
      .expectOne('api/configs')
      .flush(
        { error: { code: 'internal', message: 'disk busy', detail: null } },
        { status: 500, statusText: 'Server Error' },
      );
    for (const req of harness.http.match((r) => r.url.startsWith('api/scenarios'))) {
      if (!req.cancelled) req.flush(response('scenarios'));
    }
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(true);
    expect(text(fixture, 'configs-error')).toContain('取得できませんでした');
    expect(page.scenarioChoice()).toBe(firstScenario);
    expect(page.recordAfterFailMs()).toBe('500');
  });

  it('publishes selected config file to RunCommands.activeFile and restores it on remount', async () => {
    const commands = TestBed.inject(RunCommands);
    const fixture = await openWithFiles();
    const page = harness.runPage<{
      selected: () => string | null;
      selectFile: (file: string) => void;
    }>(fixture);
    expect(commands.activeFile()).toBe('bad-lines.yaml');

    page.selectFile('simulation.yaml');
    TestBed.tick();
    expect(commands.activeFile()).toBe('simulation.yaml');
    expect(page.selected()).toBe('simulation.yaml');

    // Remounting RunPage (e.g. after navigating to Design and back) preserves the shared active file
    fixture.destroy();
    commands.setActiveFile('forever.yaml');
    const remounted = TestBed.createComponent(RunPage);
    TestBed.tick();
    const remountedPage = remounted.componentInstance as unknown as {
      selected: () => string | null;
    };
    expect(remountedPage.selected()).toBe('forever.yaml');
    remounted.destroy();
  });

  it('inserts a space between running-session labels and values such as Scenario: None', async () => {
    const fixture = await openWithFiles();
    const messages = server('ws-pass') as Record<string, unknown>[];
    const runningSession = structuredClone(messages[3]) as {
      session: {
        intent: Record<string, unknown>;
        scenario: null;
      };
    };
    runningSession.session.intent = {
      ...runningSession.session.intent,
      variant: 'fast',
      record: ['Engine.engine.speed'],
      record_after_fail_ms: 250,
    };
    harness.fake.last().send(runningSession);
    await advance(BATCH_MS);
    await settle();

    expect(text(fixture, 'session-scenario')).toBe('シナリオ: なし');
    expect(text(fixture, 'session-variant')).toBe('バリアント: fast');
    expect(text(fixture, 'session-record')).toBe('追加で記録する信号: Engine.engine.speed');
    expect(text(fixture, 'session-record-after-fail')).toBe('失敗後の追加記録 (ms): 250');
  });

  it('renders dedicated compare card independent of session, preserves compare & ?at on 409 and external sweep, and clears only on self-start success', async () => {
    const initialMap = convertToParamMap({
      timeline: 'api/timeline/after-2',
      compare: 'api/timeline/before-1',
      at: '50',
    });
    const queryParams$ = new BehaviorSubject(initialMap);
    const routeMock = {
      snapshot: { queryParamMap: initialMap },
      queryParamMap: queryParams$.asObservable(),
    };
    await harness.reconfigure([{ provide: ActivatedRoute, useValue: routeMock }]);
    const router = TestBed.inject(Router);
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const store = TestBed.inject(TimelineCompareStore);

    const makeTimeline = (speedAt50: number) => ({
      vehicle_sil_timeline: 3,
      recorded_to_ms: 100,
      scenario: { name: 'cmp', file: 'scenarios/cmp.yaml', status: 'passed', over_at_ms: 100 },
      variables: [
        {
          name: 'Engine.engine.speed',
          participant: 'Engine',
          type: 'real',
          causality: 'output',
          unit: 'rpm',
          written: false,
          watched: true,
          recorded: true,
        },
      ],
      steps: [],
      series: [
        {
          variable: 'Engine.engine.speed',
          source: 'sampled',
          points: [
            [0, 1000],
            [50, speedAt50],
            [100, speedAt50],
          ],
        },
      ],
    });
    // Seed a local slot to verify 409 does not wipe it, while self-start success clears it
    store.setLocalText('local:before', makeTimeline(900), 'local.timeline.json');

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    // Exactly one GET per server timeline (no duplicate fetch from <vehicle-sil-timeline>)
    harness.http.expectOne('api/timeline/after-2').flush(makeTimeline(1500));
    harness.http.expectOne('api/timeline/before-1').flush(makeTimeline(1200));

    // WS hello with session: null — compare card still renders cleanly
    harness.fake.last().open();
    harness.fake.last().send({ ...(server('ws-pass')[0] as object), session: null });
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    await settle();

    expect(
      fixture.nativeElement.querySelector('[data-testid="timeline-compare-card"]'),
    ).not.toBeNull();
    expect(text(fixture, 'compare-earliest-divergence')).toContain('50 ms');
    harness.http.expectNone('api/timeline/after-2');
    harness.http.expectNone('api/timeline/before-1');

    const page = harness.runPage<{ initialTimelineCursor: () => number | null }>(fixture);
    expect(page.initialTimelineCursor()).toBe(50);

    // Ready for start check
    await passCheck();
    await advance(1);
    await settle();

    // 1. Self-tab start rejected with HTTP 409 must NOT clear compare query, ?at, or local slots
    navSpy.mockClear();
    button(fixture, 'start').click();
    TestBed.tick();
    harness.http
      .expectOne('api/run')
      .flush(
        { error: { code: 'already-running', message: 'busy', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
    await settle();
    expect(page.initialTimelineCursor()).toBe(50);
    expect(store.localBefore()).not.toBeNull();
    expect(navSpy).not.toHaveBeenCalled();

    // 2. External / sweep session transition preserves compare card & ?at, and shows live-run banner
    const baseEnded = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const baseLauncher = baseEnded['launcher'] as Record<string, unknown>;
    harness.fake.last().send({
      type: 'session',
      stream_seq: 10,
      session: {
        ...baseEnded,
        id: 'sweep-77',
        state: 'running',
        launcher: { ...baseLauncher, running: true, exit_code: null, signal: null },
        result: null,
      },
    });
    await advance(BATCH_MS);
    await settle();
    expect(page.initialTimelineCursor()).toBe(50);
    expect(text(fixture, 'compare-live-run-banner')).toContain('sweep-77');
    expect(navSpy).not.toHaveBeenCalled();

    // End external run so start button becomes enabled again
    const ok = { ok: true, reason: null, message: null };
    harness.fake.last().send({
      type: 'session',
      stream_seq: 11,
      session: {
        ...baseEnded,
        id: 'sweep-77',
        state: 'ended',
        allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      },
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 12, run_id: 'sweep-77', last_seq: 1 });
    await advance(BATCH_MS);
    await settle();
    await flushChecks();

    // 3. Self-tab start succeeding (Ack + WS session registration) clears local slots and strips ?timeline, ?compare, ?at
    const runAck = response('run') as { run_id: string };
    (await startRun(fixture)).flush(runAck);
    harness.fake.last().send({
      type: 'session',
      stream_seq: 13,
      session: {
        ...baseEnded,
        id: runAck.run_id,
        state: 'running',
        launcher: { ...baseLauncher, running: true, exit_code: null, signal: null },
        result: null,
      },
    });
    await advance(BATCH_MS);
    await settle();
    expect(store.localBefore()).toBeNull();
    expect(page.initialTimelineCursor()).toBeNull();
    expect(navSpy).toHaveBeenCalledWith([], {
      relativeTo: routeMock as unknown as ActivatedRoute,
      queryParams: { timeline: null, compare: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('resets paused log follow and clears previous run lines on the next run', async () => {
    const fixture = await openWithFiles();
    await passCheck();

    const run1 = await startRun(fixture);
    const run1Res = response('run') as { run_id: string };
    run1.flush(run1Res);
    await harness.sendSession(
      harness.endedSession({
        id: run1Res.run_id,
        state: 'running',
        result: null,
        launcher: {
          mode: 'cold',
          running: true,
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
      }),
      10,
    );
    await settle();

    await harness.feed([
      {
        type: 'event',
        stream_seq: 12,
        run_id: run1Res.run_id,
        event: {
          event: 'log',
          seq: 1,
          t_ms: 10,
          source: 'Dashboard',
          line: 'error: something went wrong',
        },
      },
    ]);
    await settle();

    const filterInput = element<HTMLInputElement>(fixture, 'log-filter');
    type(filterInput, 'went wrong');
    expect(text(fixture, 'log-count')).toMatch(/^\s*1 行/);

    const followSwitch = element<HTMLElement>(
      fixture,
      'log-follow',
    ).querySelector<HTMLButtonElement>('button[role="switch"]')!;
    followSwitch.click();
    await settle();
    expect(followSwitch.getAttribute('aria-checked')).toBe('false');

    await harness.sendSession(harness.endedSession({ id: run1Res.run_id }), 13);
    await settle();
    await flushChecks();

    const run2 = await startRun(fixture);
    const run2Res = { ...run1Res, run_id: `${run1Res.run_id}-next` };
    run2.flush(run2Res);
    await harness.sendSession(
      harness.endedSession({
        id: run2Res.run_id,
        state: 'running',
        result: null,
        launcher: {
          mode: 'cold',
          running: true,
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
      }),
      15,
    );
    await settle();

    await harness.feed([
      {
        type: 'event',
        stream_seq: 17,
        run_id: run2Res.run_id,
        event: {
          event: 'log',
          seq: 1,
          t_ms: 10,
          source: 'Engine',
          line: 'simulation completed',
        },
      },
    ]);
    await settle();

    const nextFollowSwitch = element<HTMLElement>(
      fixture,
      'log-follow',
    ).querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(nextFollowSwitch.getAttribute('aria-checked')).toBe('true');
    expect(text(fixture, 'log-count')).toMatch(/^\s*0 行/);
    expect(text(fixture, 'log-count')).toContain('全 1 行');
  });

  it('shows and clears finishing notice while launcher stays running after result', async () => {
    const fixture = await openWithFiles();
    await passCheck();

    const run = await startRun(fixture);
    const runRes = response('run') as { run_id: string };
    run.flush(runRes);
    const finalMsg = server('ws-pass').at(-1) as { session: Record<string, unknown> };
    const finalSession = finalMsg.session;
    const finalAllowed = finalSession['allowed'] as Record<string, unknown>;
    await harness.sendSession(
      {
        ...finalSession,
        id: runRes.run_id,
        state: 'running',
        launcher: {
          mode: 'cold',
          running: true,
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
        allowed: {
          ...finalAllowed,
          start: { ok: false, reason: 'already-running', message: 'running' },
          stop: { ok: true, reason: null, message: null },
        },
      },
      10,
    );
    await settle();

    expect(fixture.nativeElement.querySelector('[data-testid="finishing"]')).not.toBeNull();
    expect(text(fixture, 'finishing')).toContain('ランチャーはまだ終わっていません');

    await harness.sendSession({ ...finalSession, id: runRes.run_id }, 12);
    await settle();
    expect(fixture.nativeElement.querySelector('[data-testid="finishing"]')).toBeNull();
  });
});

describe('readRunChoices', () => {
  const choices = {
    session: '3',
    chosen: 'a.yaml',
    file: 'a.yaml',
    disable: ['Logger'],
    speed: 'max',
    logSource: '',
  };

  it('reads the choices carried over a change of language', () => {
    expect(readRunChoices(choices)).toEqual(choices);
    expect(readRunChoices({ ...choices, session: null, chosen: null, speed: 2.5 })).not.toBeNull();
    expect(readRunChoices({ ...choices, startPaused: true })?.startPaused).toBe(true);
    expect(readRunChoices({ ...choices, afterScenario: 'pause' })?.afterScenario).toBe('pause');
    expect(readRunChoices({ ...choices, record: ['Engine.engine.mode'] })?.record).toEqual([
      'Engine.engine.mode',
    ]);
    expect(readRunChoices({ ...choices, recordAfterFailMs: '300' })?.recordAfterFailMs).toBe('300');
    expect(readRunChoices({ ...choices, recordAfterFailMs: '' })?.recordAfterFailMs).toBe('');
    expect(readRunChoices({ ...choices, recordEvents: true })?.recordEvents).toBe(true);
    expect(readRunChoices({ ...choices, recordEvents: false })?.recordEvents).toBe(false);
    expect(readRunChoices({ ...choices, recordCan: true })?.recordCan).toBe(true);
    expect(readRunChoices({ ...choices, recordCan: false })?.recordCan).toBe(false);
    expect(readRunChoices({ ...choices, scenario: 'scenarios/a.yaml' })?.scenario).toBe(
      'scenarios/a.yaml',
    );
    expect(
      readRunChoices({
        ...choices,
        variant: 'small',
        case: 'c1',
        params: { code: '0123', throttle: 50, ok: true },
      }),
    ).toMatchObject({
      variant: 'small',
      case: 'c1',
      params: { code: '0123', throttle: 50, ok: true },
    });
  });

  it('carries nothing when the shape is wrong', () => {
    const invalid: unknown[] = [
      undefined,
      { ...choices, disable: [1] },
      { ...choices, speed: 'fast' },
      { ...choices, logSource: undefined },
      { ...choices, startPaused: 'yes' },
      { ...choices, afterScenario: 'resume' },
      { ...choices, scenario: 123 },
      { ...choices, variant: 123 },
      { ...choices, case: 123 },
      { ...choices, params: { a: null } },
      { ...choices, manual: ['A', 1] },
      { ...choices, record: ['A', 1] },
      { ...choices, recordAfterFailMs: 300 },
      { ...choices, recordEvents: 'yes' },
      { ...choices, recordCan: 'yes' },
      { ...choices, stopAtEdited: true },
      { ...choices, stopAtEdited: 'yes' },
    ];
    for (const shape of invalid) expect(readRunChoices(shape)).toBeNull();
  });

  it('keeps shared numeric bounds and manual-stays line in sync with repository schemas', async () => {
    const { runRequest, sharedConstants } = await repoSchemas();
    expect(RECORD_AFTER_FAIL_MS_MAX).toBe(runRequest.properties.record_after_fail_ms.maximum);
    expect(STOP_AT_MS_MAX).toBe(runRequest.properties.stop_at_ms.maximum);
    expect(MANUAL_STAYS).toBe(sharedConstants.manual_stays_line);
  });
});
