import { getLowClient, registerFrontLow } from './front-low';
import { BATCH_MS } from './connection';
import { connectWithTransport } from './front';
import { ActionError, type AbortSignalLike } from './front-types';
import { HttpError } from './http';
import {
  createLaunchDraft,
  type LaunchDraft,
  type LaunchDraftSnapshot,
  type LaunchDraftStartOptions,
} from './launch-draft';
import { createSpeedPreference } from './speed-preference';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  ANSWER_MS,
  alreadyRunning,
  defaultRuntime,
  helloMsg,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
} from './testing/front-harness';

function makeConfigsResponse(files: readonly string[], truncated = false) {
  return {
    files: files.map((path) => ({ path, simulation: true })),
    truncated,
  };
}

function makeScenariosResponse(file: string, paths: readonly string[], truncated = false) {
  return {
    file,
    directory: 'scenarios',
    found: true,
    scenarios: paths.map((path) => ({ path, name: path, title: null })),
    truncated,
  };
}

function makeCheckResponse(
  file: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    check: {
      vehicle_sil_check: 2,
      result: 'passed',
      file,
      variant: null,
      variants: [],
      errors: 0,
      warnings: 0,
      notes: 0,
      stop_at_ms: null,
      participants: [],
      networks: [],
      findings: [],
      scenario: null,
      ...overrides,
    },
  };
}

function endedSession(id = '1', file = 'sim-a.yaml') {
  return summary(
    {
      file,
      state: 'ended',
      launcher: {
        pid: 1,
        running: false,
        mode: 'cold',
        process_alive: false,
        exit_code: 0,
        signal: null,
        silent_s: null,
      },
      result: {
        result: 'stopped',
        end: 'stopped',
        ok: true,
        message: 'stopped',
        scenario: null,
      },
    },
    id,
  );
}

describe('createLaunchDraft', () => {
  const harness = useFrontHarness();

  const fixedDraft = { mode: 'fixed', file: 'sim.yaml', loadScenarios: 'on-demand' } as const;

  it('settles the sent start even if the external speed getter becomes unavailable', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    let unreadable = false;
    const draft = createLaunchDraft(rig.front, {
      ...fixedDraft,
      preferredSpeed: {
        get: () => {
          if (unreadable) throw new Error('speed source is unavailable');
          return 2;
        },
        subscribe: () => () => undefined,
      },
    });
    const stopWatch = getLowClient(rig.front).run.starting.subscribe((starting) => {
      if (starting) unreadable = true;
    });
    const start = draft.start();
    const sent = rig.http.expectOne('api/run');
    expect(sent.request.body).toMatchObject({ speed: 2 });
    sent.flush({ instance: 'x', run_id: '2' });
    await rig.deliver({ type: 'session', session: summary({}, '2') });
    await expect(start).resolves.toMatchObject({ run_id: '2' });
    await rig.deliver({
      type: 'session',
      session: { ...endedSession('2'), allowed: serverAllowed(4, startOk) },
    });
    expect(draft.get().canStart).toBe(true);
    unreadable = false;
    stopWatch();
    await acceptRetry(rig, draft, false);
    draft.dispose();
  });

  it.each([
    { paused: false },
    { paused: true },
    { paused: false, connect: { ETH1: { physical: 'eth0', virtual: 'tap:host0' }, ETH2: {} } },
    { paused: false, connect: { ['__proto__']: { virtual: 'tap:host0' } } },
  ])(
    'resets the same run after a fresh check and observed end (%j)',
    async ({ paused, connect }) => {
      const rig = await harness.open();
      await rig.deliver(
        helloMsg({
          session: summary({
            file: 'registered.yaml',
            intent: {
              variant: 'registered',
              speed: 4,
              start_paused: !paused,
              ...(connect ? { connect } : {}),
            },
            launcher_state: stateEvent(1, { speed: 3 }),
          }),
          allowed: serverAllowed(1, alreadyRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 11 },
      );
      const pref = createSpeedPreference(rig.front);
      const draft = createLaunchDraft(rig.front, { ...fixedDraft, preferredSpeed: pref.preferred });
      expect(draft.get().canEdit).toBe(false);
      draft.update({ variant: 'unrelated', start_paused: paused });
      const reset = draft.resetRun({ instance: 'x', run_id: '1' });
      const expected = {
        file: 'registered.yaml',
        variant: 'registered',
        ...(connect ? { connect } : { speed: 3 }),
        ...(paused ? { start_paused: true } : {}),
      };
      const check = rig.http.expectOne('api/check');
      expect(check.request.body).toMatchObject(expected);
      if (connect) expect(check.request.body).not.toHaveProperty('speed');
      if (!paused) expect(check.request.body).not.toHaveProperty('start_paused');
      rig.http.expectNone('api/stop-session');
      check.flush(makeCheckResponse('registered.yaml'));
      await rig.turn();

      const stop = rig.http.expectOne('api/stop-session');
      expect(stop.request.body).toMatchObject({ instance: 'x', run_id: '1' });
      stop.flush({ instance: 'x', run_id: '1' });
      await rig.turn();
      rig.http.expectNone('api/run');
      await rig.deliver({
        type: 'session',
        session: { ...endedSession('1', 'registered.yaml'), allowed: serverAllowed(4, startOk) },
      });
      const started = rig.http.expectOne('api/run');
      expect(started.request.body).toMatchObject({
        ...expected,
        reset_from_current: true,
        if_current: { instance: 'x', run_id: '1' },
      });
      if (!paused) expect(started.request.body).not.toHaveProperty('start_paused');
      started.flush({ instance: 'x', run_id: '2' });
      await rig.deliver({ type: 'session', session: summary({ file: 'registered.yaml' }, '2') });
      await expect(reset).resolves.toMatchObject({ run_id: '2' });
      expect(draft.get().selection).toMatchObject({ variant: 'unrelated', start_paused: paused });
      draft.dispose();
      pref.dispose();
    },
  );

  it.each(['ethernet', 'can'] as const)(
    'reconciles a refused Check after a network changes from %s and preserves other selections',
    async (oldKind) => {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
      const file = 'sim-a.yaml';
      const name = '__proto__';
      const draft = createLaunchDraft(rig.front, { mode: 'fixed', file, checkMode: 'on-demand' });
      const target = oldKind === 'can' ? 'can0' : { physical: 'eth0', virtual: 'tap:host0' };
      const retained = { OTHER: 'can1' };
      const initial = { ...retained, [name]: target };
      draft.update({ connect: initial });

      const report = (kind: string) =>
        makeCheckResponse(file, {
          networks: [
            { name, kind, participants: [] },
            { name: 'OTHER', kind: 'can', participants: [] },
          ],
        });
      const before = draft.check();
      rig.http.expectOne('api/check').flush(report(oldKind));
      await before;

      const current = report(oldKind === 'can' ? 'ethernet' : 'can');
      const refusal = (network: string) =>
        new HttpError(400, 'Bad Request', {
          code: 'target-not-listed',
          message: 'list the target again',
          detail: { network, check: current['check'] },
        });
      const oldCheck = draft.check({ fresh: true }).catch((error: unknown) => error);
      const older = rig.http.expectOne('api/check');
      const after = draft.check({ fresh: true }).catch((error: unknown) => error);
      older.fail(refusal(name));
      await expect(oldCheck).resolves.toMatchObject({ code: 'aborted' });
      await rig.turn();
      expect(draft.get().selection.connect).toEqual(initial);
      expect(draft.get().check.result?.networks[0]?.kind).toBe(oldKind);

      const stale = rig.http.expectOne('api/check');
      expect(stale.request.body).toMatchObject({ connect: initial });
      stale.fail(refusal(name));
      await rig.turn();
      expect(draft.get().selection.connect).toEqual(retained);
      expect(draft.get().check.result?.networks[0]?.kind).toBe(
        oldKind === 'can' ? 'ethernet' : 'can',
      );
      expect(draft.get().check.matchesCurrent).toBe(false);

      const recheck = rig.http.expectOne('api/check');
      expect((recheck.request.body as { connect: unknown }).connect).toEqual(retained);
      // A same-kind target refusal on the follow-up preserves its selection and remains a refusal.
      recheck.fail(refusal('OTHER'));
      await expect(after).resolves.toMatchObject({ code: 'target-not-listed' });
      expect(draft.get().selection.connect).toEqual(retained);
      expect(draft.get().check.status).toBe('error');
      expect(draft.get().check.matchesCurrent).toBe(false);
      await expect(draft.start({ requirePassingCheck: true })).rejects.toMatchObject({
        code: 'check-stale',
      });
      rig.http.expectNone('api/check');
      rig.http.expectNone('api/run');
      draft.dispose();
    },
  );

  it('refuses to reset a run whose Ethernet selection could only be read in part', async () => {
    const rig = await harness.open();
    await rig.deliver(
      helloMsg({
        session: summary({ intent: { connect: { ETH1: { physical: 'eth0', virtual: null } } } }),
        allowed: serverAllowed(1, alreadyRunning),
      }),
      { type: 'synced', run_id: '1', last_seq: 11 },
    );
    const draft = createLaunchDraft(rig.front, fixedDraft);
    await expect(draft.resetRun({ instance: 'x', run_id: '1' })).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    rig.http.expectNone('api/check');
    rig.http.expectNone('api/stop-session');
    rig.http.expectNone('api/run');
    draft.dispose();
  });

  it('reads the speed at reset entry and aborts if limits change before Stop transport', async () => {
    const rig = await harness.running(stateEvent(1, { speed: 2 }));
    const pref = createSpeedPreference(rig.front);
    const reload = getLowClient(rig.front).loadApp();
    const response = rig.http.expectOne('api/app');
    const app = harness.app() as { limits: Record<string, unknown> };
    const unsub = getLowClient(rig.front).run.currentStopping.subscribe((stopping) => {
      if (stopping) response.flush({ ...app, limits: { ...app.limits, speed_max: 1.5 } });
    });
    let reset: Promise<unknown> | undefined;
    pref.preferred.subscribe((speed) => {
      if (speed === 3) reset = draft.resetRun({ instance: 'x', run_id: '1' });
    });
    const draft = createLaunchDraft(rig.front, { ...fixedDraft, preferredSpeed: pref.preferred });
    await rig.deliver(harness.event(stateEvent(2, { paused: true, speed: 3 })));
    expect(draft.get().launchPhase).toBe('resetting');
    const check = rig.http.expectOne('api/check');
    expect(check.request.body).toMatchObject({ speed: 3 });
    const refusal = expect(reset).rejects.toMatchObject({ code: 'invalid-speed' });
    check.flush(makeCheckResponse('sim-a.yaml'));
    await refusal;
    await reload;
    rig.http.expectNone('api/stop-session');
    rig.http.expectNone('api/run');
    expect(draft.get().launchPhase).toBe('idle');
    unsub();
    draft.dispose();
    pref.dispose();
  });

  it('refuses a registered scenario and start-paused without stopping the current run', async () => {
    const rig = await harness.open();
    await rig.deliver(
      helloMsg({
        session: summary({ intent: { scenario: 'scenarios/static.yaml' } }),
        allowed: serverAllowed(1, alreadyRunning),
      }),
      { type: 'synced', run_id: '1', last_seq: 11 },
    );
    const draft = createLaunchDraft(rig.front, { ...fixedDraft, initial: { start_paused: true } });
    const reset = draft.resetRun({ instance: 'x', run_id: '1' });
    const refused = expect(reset).rejects.toMatchObject({
      code: 'start-paused-with-scenario',
      outcome: 'refused',
    });
    const check = rig.http.expectOne('api/check');
    expect(check.request.body).toMatchObject({
      start_paused: true,
      scenario: 'scenarios/static.yaml',
    });
    check.flush(makeCheckResponse('sim-a.yaml'));
    await refused;
    rig.http.expectNone('api/stop-session');
    rig.http.expectNone('api/run');
    draft.dispose();
  });

  it('abandons reset when a replacement run starts and finishes before the stop response', async () => {
    const rig = await harness.running();
    const draft = createLaunchDraft(rig.front, fixedDraft);
    const reset = draft.resetRun({ instance: 'x', run_id: '1' });
    const refused = expect(reset).rejects.toMatchObject({
      code: 'session-changed',
      outcome: 'unknown',
    });
    rig.http.expectOne('api/check').flush(makeCheckResponse('sim-a.yaml'));
    await rig.turn();
    const stop = rig.http.expectOne('api/stop-session');
    expect(stop.request.body).toMatchObject({ instance: 'x', run_id: '1' });
    await rig.deliver(
      { type: 'session', session: summary({}, '2') },
      { type: 'session', session: { ...endedSession('2'), allowed: serverAllowed(4, startOk) } },
    );
    await refused;
    rig.http.expectNone('api/run');
    rig.http.expectNone('api/stop-session');
    expect(rig.front.status.get()).toMatchObject({ run: 'ended', run_id: '2' });
    expect(draft.get().canStart).toBe(true);

    const next = draft.resetRun({ instance: 'x', run_id: '2' });
    rig.http.expectOne('api/check').flush(makeCheckResponse('sim-a.yaml'));
    await rig.turn();
    rig.http.expectNone('api/stop-session');
    const start = rig.http.expectOne('api/run');
    expect(start.request.body).toMatchObject({ if_current: { instance: 'x', run_id: '2' } });
    start.flush({ instance: 'x', run_id: '3' });
    await rig.deliver({ type: 'session', session: summary({}, '3') });
    await expect(next).resolves.toMatchObject({ run_id: '3' });
    draft.dispose();
  });

  const acceptRetry = async (
    rig: Awaited<ReturnType<typeof harness.open>>,
    draft: LaunchDraft,
    paused: boolean,
    options?: LaunchDraftStartOptions,
  ) => {
    const attempt = draft.start(options);
    const sent = rig.http.expectOne('api/run');
    expect(sent.request.body).toMatchObject({ file: 'sim.yaml' });
    expect(Boolean((sent.request.body as { start_paused?: boolean }).start_paused)).toBe(paused);
    sent.flush({ instance: 'x', run_id: '55' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '55') });
    await expect(attempt).resolves.toMatchObject({ run_id: '55' });
    rig.http.expectNone('api/run');
  };

  it('forwards AbortSignal through configs, scenarios, and connections on front and getLowClient(front)', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const ac1 = new AbortController();
    const p1 = rig.front.configs({ signal: ac1.signal });
    const req1 = rig.http.expectOne('api/configs');
    expect(req1.request.signal).toBe(ac1.signal);
    req1.flush(makeConfigsResponse(['sim-a.yaml']));
    await expect(p1).resolves.toMatchObject({ truncated: false });

    const ac2 = new AbortController();
    const p2 = rig.front.scenarios({ file: 'sim-a.yaml', signal: ac2.signal });
    const req2 = rig.http.expectOne('api/scenarios?file=sim-a.yaml');
    expect(req2.request.signal).toBe(ac2.signal);
    req2.flush(makeScenariosResponse('sim-a.yaml', ['scenarios/brake.yaml']));
    await expect(p2).resolves.toHaveLength(1);

    const ac3 = new AbortController();
    const p3 = rig.front.connections(
      { network: 'CAN1' },
      { file: 'sim-a.yaml', signal: ac3.signal },
    );
    const req3 = rig.http.expectOne('api/connections');
    expect(req3.request.signal).toBe(ac3.signal);
    req3.flush({
      file: 'sim-a.yaml',
      network: 'CAN1',
      exit_code: 0,
      connections: { networks: [] },
    });
    await expect(p3).resolves.toEqual([]);
  });

  it('keeps two LaunchDraft instances on the same Front completely independent', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draftA = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });
    const draftB = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-b.yaml',
      loadScenarios: 'on-demand',
    });

    draftA.update({ variant: 'v1', start_paused: true });
    expect(draftA.get().selection.variant).toBe('v1');
    expect(draftB.get().selection.variant).toBeNull();
    expect(draftB.get().selection.start_paused).toBe(false);

    draftA.dispose();
    expect(draftA.get().disposed).toBe(true);
    expect(draftB.get().disposed).toBe(false);
    draftB.update({ record_can: true });
    expect(draftB.get().selection.record_can).toBe(true);
    draftB.dispose();
  });

  it('refuses all 7 unconfirmed selector states with 0 POST /api/run even when status.file and initial_file are set', async () => {
    const appWithInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: 'sim-default.yaml',
    };
    const rig = await harness.open(appWithInitial);
    await rig.deliver(
      helloMsg({
        session: endedSession('0', 'sim-default.yaml'),
        allowed: serverAllowed(1, startOk),
      }),
      { type: 'synced', run_id: '0', last_seq: 0 },
    );

    const draft = createLaunchDraft(rig.front, { mode: 'selector', initialFilePolicy: 'none' });
    const runPosts = () => rig.http.requests.filter((p) => p.request.path === 'api/run').length;

    // 1. loading
    expect(draft.get().fileStatus).toBe('loading');
    expect(draft.get().canStart).toBe(false);
    await expect(draft.start()).rejects.toMatchObject({
      code: 'configs-loading',
      outcome: 'refused',
    });
    expect(runPosts()).toBe(0);

    // 2. error
    rig.http.expectOne('api/configs').fail(new HttpError(500, 'Internal Server Error', null));
    await rig.turn();
    expect(draft.get().fileStatus).toBe('error');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'configs-error',
      outcome: 'refused',
    });
    expect(runPosts()).toBe(0);

    // 3. empty
    const emptyReload = draft.reloadConfigs();
    rig.http.expectOne('api/configs').flush(makeConfigsResponse([], false));
    await emptyReload;
    expect(draft.get().fileStatus).toBe('empty');
    await expect(draft.start()).rejects.toMatchObject({ code: 'no-configs', outcome: 'refused' });
    expect(runPosts()).toBe(0);

    // 4. unselected (initialFilePolicy: 'none')
    const listReload = draft.reloadConfigs();
    rig.http
      .expectOne('api/configs')
      .flush(makeConfigsResponse(['sim-a.yaml', 'sim-default.yaml'], false));
    await listReload;
    expect(draft.get().fileStatus).toBe('unselected');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'file-unselected',
      outcome: 'refused',
    });
    expect(runPosts()).toBe(0);

    // 5. cleared
    draft.setFile('sim-a.yaml');
    rig.http
      .expectOne('api/scenarios?file=sim-a.yaml')
      .flush(makeScenariosResponse('sim-a.yaml', []));
    await rig.turn();
    draft.clearFile();
    expect(draft.get().fileStatus).toBe('cleared');
    await expect(draft.start()).rejects.toMatchObject({ code: 'file-cleared', outcome: 'refused' });
    expect(runPosts()).toBe(0);

    // 6. out-of-list
    draft.setFile('missing.yaml');
    expect(draft.get().fileStatus).toBe('out-of-list');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'file-not-listed',
      outcome: 'refused',
    });
    expect(runPosts()).toBe(0);

    // 7. unconfirmed (truncated: true)
    const truncReload = draft.reloadConfigs();
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['sim-a.yaml'], true));
    await truncReload;
    expect(draft.get().fileStatus).toBe('unconfirmed');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'file-unconfirmed',
      outcome: 'refused',
    });
    expect(runPosts()).toBe(0);

    // One step beyond: reloadConfigs confirming sim-default.yaml + resetToDefault() enables start() (1 POST /api/run)
    const okReload = draft.reloadConfigs();
    rig.http
      .expectOne('api/configs')
      .flush(makeConfigsResponse(['sim-a.yaml', 'sim-default.yaml'], false));
    await okReload;
    expect(draft.resetToDefault()).toBe(true);
    expect(draft.get().fileStatus).toBe('confirmed');
    expect(draft.get().file).toBe('sim-default.yaml');
    rig.http
      .expectOne('api/scenarios?file=sim-default.yaml')
      .flush(makeScenariosResponse('sim-default.yaml', []));
    await rig.turn();

    const startPromise = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ file: 'sim-default.yaml' });
    runReq.flush({ instance: 'x', run_id: '2' });
    await rig.deliver({
      type: 'session',
      session: summary({ file: 'sim-default.yaml' }, '2'),
      allowed: serverAllowed(2, alreadyRunning),
    });
    const handle = await startPromise;
    expect(handle.run_id).toBe('2');

    draft.dispose();
  });

  it.each(['untouched', 'staged', 'selected'])(
    'resolves a provisional file on first sync even when a speed arrives (%s)',
    async (action) => {
      const rig = await harness.open({ ...(harness.app() as object), initial_file: null });
      const speed = createSpeedPreference(rig.front);
      const draft = createLaunchDraft(rig.front, {
        mode: 'selector',
        initialFilePolicy: 'default',
        loadScenarios: 'on-demand',
        preferredSpeed: speed.preferred,
      });
      rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml']));
      await rig.turn();
      expect(draft.get().file).toBe('a.yaml');
      if (action === 'staged') draft.stageParameters({ 'Engine.gain': 2 });
      if (action === 'selected') draft.setFile('a.yaml');
      await rig.deliver(
        helloMsg({
          session: summary({ file: 'b.yaml', launcher_state: stateEvent(1, { speed: 3 }) }),
        }),
        { type: 'synced', run_id: '1', last_seq: 11 },
      );
      expect(speed.preferred.get()).toBe(3);
      await rig.deliver({ type: 'session', session: endedSession('1', 'b.yaml') });
      const expectedFile = action === 'untouched' ? 'b.yaml' : 'a.yaml';
      expect(draft.get().file).toBe(expectedFile);
      expect(draft.get().selection.parameters).toHaveLength(action === 'staged' ? 1 : 0);
      draft.stageParameters({ 'Engine.gain': 4 });
      expect(draft.get().startRequest).toMatchObject({
        file: expectedFile,
        parameters: [{ peer: 'Engine', name: 'gain', value: 4 }],
      });
      rig.http.expectNone('api/run');
      rig.http.expectNone('api/write');
      draft.dispose();
      speed.dispose();
    },
  );

  it('handles truncated config lists with initialFilePolicy default without ever falling back to files[0]', async () => {
    // Case A: status.file/initial_file is non-null and absent from truncated list -> explicit(candidate) + unconfirmed
    const appWithInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: 'absent.yaml',
    };
    const rig = await harness.open(appWithInitial);
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draftA = createLaunchDraft(rig.front, {
      mode: 'selector',
      initialFilePolicy: 'default',
    });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['first.yaml'], true));
    await rig.turn();
    expect(draftA.get().selection.file).toEqual({ kind: 'explicit', file: 'absent.yaml' });
    expect(draftA.get().file).toBeNull();
    expect(draftA.get().fileStatus).toBe('unconfirmed');
    await expect(draftA.start()).rejects.toMatchObject({
      code: 'file-unconfirmed',
      outcome: 'refused',
    });
    draftA.dispose();

    // Case B: candidate is null and list is truncated -> NEVER auto-pick files[0]
    const appNoInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: null,
    };
    const rig2 = await harness.open(appNoInitial);
    await rig2.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draftB = createLaunchDraft(rig2.front, {
      mode: 'selector',
      initialFilePolicy: 'default',
    });
    rig2.http.expectOne('api/configs').flush(makeConfigsResponse(['first.yaml'], true));
    await rig2.turn();
    expect(draftB.get().selection.file).toEqual({ kind: 'unset' });
    expect(draftB.get().file).toBeNull();
    expect(draftB.get().fileStatus).toBe('unselected');
    expect(draftB.resetToDefault()).toBe(false);
    expect(draftB.get().fileStatus).toBe('unselected');
    draftB.dispose();
  });

  it('performs 0 GET /api/configs in fixed mode and promotes server-default irreversibly via enableSelectorMode', async () => {
    const appWithInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: 'sim-a.yaml',
    };
    const rig = await harness.open(appWithInitial);
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const fixed = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'fixed-sim.yaml',
      loadScenarios: 'on-demand',
    });
    expect(rig.http.requests.filter((p) => p.request.path === 'api/configs')).toHaveLength(0);
    expect(fixed.get().file).toBe('fixed-sim.yaml');
    expect(fixed.get().fileStatus).toBe('confirmed');
    // setFile / clearFile / resetToDefault / reloadConfigs do 0 GET /api/configs in fixed mode
    fixed.setFile('other.yaml');
    fixed.clearFile();
    expect(fixed.resetToDefault()).toBe(false);
    await expect(fixed.reloadConfigs()).resolves.toEqual([]);
    expect(rig.http.requests.filter((p) => p.request.path === 'api/configs')).toHaveLength(0);
    expect(fixed.get().file).toBe('fixed-sim.yaml');
    fixed.update({ start_paused: true });
    fixed.reset();
    expect(fixed.get().file).toBe('fixed-sim.yaml');
    expect(fixed.get().selection.start_paused).toBe(false);
    fixed.dispose();

    const serverDef = createLaunchDraft(rig.front, {
      mode: 'server-default',
      loadScenarios: 'on-demand',
    });
    expect(serverDef.get().file).toBe('sim-a.yaml');
    expect(rig.http.requests.filter((p) => p.request.path === 'api/configs')).toHaveLength(0);

    serverDef.enableSelectorMode({ initialFilePolicy: 'default' });
    expect(serverDef.get().mode).toBe('selector');
    expect(serverDef.get().fileStatus).toBe('loading');
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['sim-a.yaml'], false));
    await rig.turn();
    expect(serverDef.get().fileStatus).toBe('confirmed');
    expect(serverDef.get().file).toBe('sim-a.yaml');
    serverDef.dispose();
  });

  it('commits atomically before notifying and drops superseded outer notifications on synchronous re-entry', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, {
      mode: 'selector',
      loadScenarios: 'on-demand',
    });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml', 'c.yaml']));
    await rig.turn();

    draft.setFile('a.yaml');
    const seenByListener2: (string | null)[] = [];

    draft.subscribe((snap) => {
      if (snap.file === 'b.yaml') {
        // Re-entrant mutation inside listener 1 supersedes b.yaml before listener 2 sees it
        draft.setFile('c.yaml');
      }
    });
    draft.subscribe((snap) => {
      seenByListener2.push(snap.file);
    });

    draft.setFile('b.yaml');
    expect(draft.get().file).toBe('c.yaml');
    expect(seenByListener2).toEqual(['c.yaml']);

    draft.dispose();
  });

  it('ignores late A#1/B#1 responses and slow errors in an A -> B -> A race and allows subsequent start on A#2', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, { mode: 'selector' });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml']));
    await rig.turn();

    // A#1
    draft.setFile('a.yaml');
    const scenA1 = rig.http.expectOne('api/scenarios?file=a.yaml');
    // B#1
    draft.setFile('b.yaml');
    const scenB1 = rig.http.expectOne('api/scenarios?file=b.yaml');
    expect(scenA1.request.signal?.aborted).toBe(true);
    // A#2
    draft.setFile('a.yaml');
    const scenA2 = rig.http.expectOne('api/scenarios?file=a.yaml');
    expect(scenB1.request.signal?.aborted).toBe(true);

    // Late A#1 resolves with stale list, late B#1 fails with slow 500 error
    scenA1.flush(makeScenariosResponse('a.yaml', ['scenarios/stale.yaml']));
    scenB1.fail(new HttpError(500, 'Slow Error', null));
    await rig.turn();
    expect(draft.get().scenarios.status).toBe('loading');

    // A#2 resolves cleanly
    scenA2.flush(makeScenariosResponse('a.yaml', ['scenarios/fresh.yaml']));
    await rig.turn();
    expect(draft.get().scenarios.status).toBe('loaded');
    expect(draft.get().scenarios.items.map((s) => s.path)).toEqual(['scenarios/fresh.yaml']);

    // One step beyond: select valid scenario on A#2 and start() succeeds with 1 POST /api/run
    draft.update({ scenario: 'scenarios/fresh.yaml' });
    expect(draft.get().scenarioStatus).toBe('confirmed');
    const startPromise = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ file: 'a.yaml', scenario: 'scenarios/fresh.yaml' });
    runReq.flush({ instance: 'x', run_id: '5' });
    await rig.deliver({
      type: 'session',
      session: summary({ file: 'a.yaml' }, '5'),
      allowed: serverAllowed(2, alreadyRunning),
    });
    const handle = await startPromise;
    expect(handle.run_id).toBe('5');

    draft.dispose();
  });

  it('preserves scenario across FreeRun toggle, refuses missing/truncated/error on restore, and handles Step-0 parameters', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, { mode: 'selector' });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml']));
    await rig.turn();

    draft.setFile('a.yaml');
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', ['scenarios/s1.yaml']));
    await rig.turn();

    draft.update({
      scenario: 'scenarios/s1.yaml',
      case: 'nominal',
      params: { k: 1 },
      start_paused: true,
      stop_at_ms: 5000,
    });
    draft.stageParameters([{ peer: 'ecu.a', name: 'gain', value: 2 }]);

    // Toggle FreeRun ON: scenario stripped, start_paused & dotted-peer Step-0 parameters enabled
    draft.setFreeRun(true);
    expect(draft.get().scenario).toBeNull();
    expect(draft.get().startRefusal).toBeNull();
    expect(draft.get().startRequest?.intent.scenario).toBeUndefined();
    expect(draft.get().startRequest?.intent.start_paused).toBe(true);
    expect(draft.get().startRequest?.parameters).toEqual([
      { peer: 'ecu.a', name: 'gain', value: 2 },
    ]);

    // Toggle FreeRun OFF: s1 restores -> BOTH start_paused and staged Step-0 parameters refuse start
    draft.setFreeRun(false);
    expect(draft.get().scenario).toBe('scenarios/s1.yaml');
    expect(draft.get().scenarioStatus).toBe('confirmed');
    expect(draft.get().blockingReasons.map((r) => r.code)).toEqual([
      'start-paused-with-scenario',
      'staged-parameters-with-scenario',
    ]);
    expect(draft.get().startRefusal?.code).toBe('start-paused-with-scenario');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'start-paused-with-scenario',
      outcome: 'refused',
    });

    // Clear staged parameter by VariableRef -> start_paused still refuses start until explicitly turned off
    draft.clearStagedParameters([{ peer: 'ecu.a', name: 'gain' }]);
    expect(draft.get().startRefusal?.code).toBe('start-paused-with-scenario');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'start-paused-with-scenario',
      outcome: 'refused',
    });

    // Explicitly turn start_paused OFF -> start now allowed
    draft.update({ start_paused: false });
    expect(draft.get().startRefusal).toBeNull();

    // FreeRun ON -> reloadScenarios drops s1 -> FreeRun OFF reports out-of-list & NEVER silently clears into free-run
    draft.setFreeRun(true);
    const reload1 = draft.reloadScenarios();
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', ['scenarios/other.yaml'], false));
    await reload1;
    draft.setFreeRun(false);
    expect(draft.get().selection.scenario).toBe('scenarios/s1.yaml');
    expect(draft.get().scenarioStatus).toBe('out-of-list');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'scenario-not-listed',
      outcome: 'refused',
    });

    // Truncated reload -> unconfirmed refusal
    const reload2 = draft.reloadScenarios();
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', ['scenarios/other.yaml'], true));
    await reload2;
    expect(draft.get().scenarioStatus).toBe('unconfirmed');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'scenario-unconfirmed',
      outcome: 'refused',
    });

    // Error reload -> error refusal
    const reload3 = draft.reloadScenarios();
    rig.http.expectOne('api/scenarios?file=a.yaml').fail(new HttpError(500, 'Boom', null));
    await expect(reload3).rejects.toBeInstanceOf(ActionError);
    expect(draft.get().scenarioStatus).toBe('error');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'scenarios-error',
      outcome: 'refused',
    });

    // FreeRun ON + file change clears old scenario so FreeRun OFF does NOT resurrect old scenario
    draft.setFreeRun(true);
    draft.setFile('b.yaml');
    rig.http
      .expectOne('api/scenarios?file=b.yaml')
      .flush(makeScenariosResponse('b.yaml', ['scenarios/s1.yaml']));
    await rig.turn();
    draft.setFreeRun(false);
    expect(draft.get().selection.scenario).toBeNull();
    expect(draft.get().scenarioStatus).toBe('none');

    draft.dispose();
  });

  it('defers auto-check while running, still fetches scenarios on file switch while running, and gates idle recheck on link === online', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const connectP = connectWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      waitForSync: false,
      http: http.transport,
      socket: fake.factory,
      answerTimeoutMs: ANSWER_MS,
      onError: (error) => {
        throw error;
      },
    });
    http.expectOne('api/app').flush(harness.app());
    const front = await connectP;
    let streamSeq = 0;
    const sendOn = async (
      sock: ReturnType<FakeWebSockets['last']>,
      ...messages: Record<string, unknown>[]
    ) => {
      for (const m of messages) {
        sock.send({ ...m, stream_seq: ++streamSeq });
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);
    };

    const sock1 = fake.last();
    sock1.open();
    await sendOn(
      sock1,
      helloMsg({
        session: summary(),
        allowed: serverAllowed(3, alreadyRunning),
        runtime: defaultRuntime,
      }),
      { type: 'event', run_id: '1', event: { ...stateEvent(1), seq: 1 } },
      { type: 'synced', run_id: '1', last_seq: 1 },
    );
    expect(front.status.get().link).toBe('online');
    expect(front.status.get().run).toBe('running');

    const draft = createLaunchDraft(front, {
      mode: 'selector',
      checkMode: 'auto',
      checkDelayMs: 100,
      deferCheckWhileRunning: true,
    });

    http.expectOne('api/configs').flush(makeConfigsResponse(['sim-a.yaml', 'sim-b.yaml']));
    await vi.advanceTimersByTimeAsync(0);

    // Select sim-a.yaml while running -> scenarios fetch runs, POST /api/check is deferred (0 sent)
    draft.setFile('sim-a.yaml');
    http
      .expectOne('api/scenarios?file=sim-a.yaml')
      .flush(makeScenariosResponse('sim-a.yaml', ['scenarios/a.yaml']));
    await vi.advanceTimersByTimeAsync(200);
    expect(http.requests.filter((p) => p.request.path === 'api/check')).toHaveLength(0);
    expect(http.requests.filter((p) => p.request.path === 'api/time')).toHaveLength(0);
    expect(draft.get().check.status).toBe('deferred');
    expect(draft.get().check.reason?.code).toBe('check-deferred-while-running');

    // Switch sim-a.yaml -> sim-b.yaml while running -> STILL fetches GET /api/scenarios?file=sim-b.yaml!
    draft.setFile('sim-b.yaml');
    http
      .expectOne('api/scenarios?file=sim-b.yaml')
      .flush(makeScenariosResponse('sim-b.yaml', ['scenarios/b.yaml']));
    await vi.advanceTimersByTimeAsync(0);
    expect(draft.get().scenarios.file).toBe('sim-b.yaml');
    expect(draft.get().scenarios.status).toBe('loaded');
    expect(draft.get().check.status).toBe('deferred');
    expect(http.requests.filter((p) => p.request.path === 'api/check')).toHaveLength(0);

    // Drop WebSocket offline -> MUST NOT fire POST /api/check while offline
    sock1.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(front.status.get().link).toBe('offline');
    expect(http.requests.filter((p) => p.request.path === 'api/check')).toHaveLength(0);

    // Advance reconnect backoff so a fresh WebSocket opens, then deliver ended session + synced
    await vi.advanceTimersByTimeAsync(2000);
    const sock2 = fake.last();
    expect(sock2).not.toBe(sock1);
    sock2.open();
    // Auto-connect may refresh /api/app on reconnect
    for (const req of http.requests.filter((r) => r.request.path === 'api/app')) {
      http.expectOne('api/app').flush(harness.app());
      void req;
    }
    await sendOn(
      sock2,
      helloMsg({
        session: endedSession('1', 'sim-a.yaml'),
        allowed: serverAllowed(5, startOk),
        runtime: defaultRuntime,
      }),
      { type: 'synced', run_id: '1', last_seq: 10 },
    );
    expect(front.status.get().link).toBe('online');
    expect(front.status.get().run).toBe('ended');

    await vi.advanceTimersByTimeAsync(100);
    const checkReq = http.expectOne('api/check');
    expect(checkReq.request.body).toMatchObject({ file: 'sim-b.yaml' });
    checkReq.flush(makeCheckResponse('sim-b.yaml'));
    await vi.advanceTimersByTimeAsync(0);
    expect(draft.get().check.status).toBe('ready');
    expect(draft.get().check.matchesCurrent).toBe(true);
    expect(http.requests.filter((p) => p.request.path === 'api/run')).toHaveLength(0);

    // Only the effective request may use the existing successful check.
    expect(draft.previewStart({}).check.matchesCurrent).toBe(true);
    await expect(
      draft.start({ override: { start_paused: true }, requirePassingCheck: true }),
    ).rejects.toMatchObject({ code: 'check-stale' });
    http.expectNone('api/run');
    expect(draft.get().check.matchesCurrent).toBe(true);

    // Same-file edit retains check.result with matchesCurrent: false; requirePassingCheck refuses stale start
    draft.update({ start_paused: true });
    expect(draft.get().check.result).not.toBeNull();
    expect(draft.get().check.matchesCurrent).toBe(false);
    expect(draft.get().check.status).toBe('stale');
    await expect(draft.start({ requirePassingCheck: true })).rejects.toMatchObject({
      code: 'check-stale',
      outcome: 'refused',
    });

    // Let auto-check finish -> start({ requirePassingCheck: true }) succeeds
    await vi.advanceTimersByTimeAsync(100);
    http.expectOne('api/check').flush(makeCheckResponse('sim-b.yaml'));
    await vi.advanceTimersByTimeAsync(0);
    expect(draft.get().check.matchesCurrent).toBe(true);

    const startP = draft.start({ requirePassingCheck: true });
    const runReq = http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ file: 'sim-b.yaml', start_paused: true });
    runReq.flush({ instance: 'x', run_id: '2' });
    await sendOn(sock2, {
      type: 'session',
      session: summary({ file: 'sim-b.yaml' }, '2'),
      allowed: serverAllowed(6, alreadyRunning),
    });
    const handle = await startP;
    expect(handle.run_id).toBe('2');

    draft.dispose();
    front.close();
  });

  it('derives temporary requests from preferred speed and checked connections, without editing the draft', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const pref = createSpeedPreference(rig.front, { initialPreferred: 2 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: pref.preferred,
    });
    draft.setConnect('CAN1', 'vcan0');
    const check = draft.check();
    rig.http
      .expectOne('api/check')
      .flush(makeCheckResponse('sim.yaml', { time_lock: { locked: true, because: ['CAN1'] } }));
    await check;
    const locked = draft.get();
    expect(draft.previewStart({ record_can: true }).startRequest?.intent.speed).toBeUndefined();
    expect(draft.previewStart({ connect: {} }).startRequest?.intent.speed).toBe(2);
    expect(draft.get()).toBe(locked);
    draft.setConnect('CAN1', 'none');
    await expect(
      draft.start({
        override: {
          get speed() {
            draft.update({ variant: 'new' });
            return 3;
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'draft-changed' });
    rig.http.expectNone('api/run');
    draft.update({ variant: null });
    const unlocked = draft.get();
    expect(draft.previewStart({}).startRequest).toEqual(unlocked.startRequest);
    expect(draft.previewStart({ speed: 3 }).startRequest?.intent.speed).toBe(3);
    const start = draft.start({ override: { record_can: true } });
    const sent = rig.http.expectOne('api/run');
    expect(sent.request.body).toMatchObject({ file: 'sim.yaml', speed: 2, record_can: true });
    await expect(draft.start()).rejects.toMatchObject({ code: 'busy' });
    rig.http.expectNone('api/run');
    expect(draft.get().selection).toEqual(unlocked.selection);
    expect(pref.get().preferred).toBe(2);
    sent.flush(refusal('busy', 'already running'), { status: 409, statusText: 'Conflict' });
    await expect(start).rejects.toBeDefined();
    expect(draft.previewStart().canStart).toBe(true);
    await expect(
      draft.start({
        override: { record_can: true },
        get waitUntil() {
          draft.dispose();
          return undefined;
        },
      }),
    ).rejects.toMatchObject({ code: 'closed' });
    rig.http.expectNone('api/run');
    pref.dispose();
  });

  it.each([
    { interruption: 'edit', code: 'draft-changed' },
    { interruption: 'dispose', code: 'closed' },
    { interruption: 'abort', code: 'aborted' },
    { interruption: 'throw', code: 'failed' },
  ])(
    'refuses a temporary start when reading base speed causes $interruption',
    async ({ interruption, code }) => {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
      let onRead: (() => void) | undefined;
      const preferredSpeed = {
        get: () => {
          const callback = onRead;
          onRead = undefined;
          callback?.();
          return 1;
        },
        subscribe: () => () => undefined,
      };
      const createDraft = () =>
        createLaunchDraft(rig.front, {
          mode: 'fixed',
          file: 'sim.yaml',
          loadScenarios: 'on-demand',
          preferredSpeed,
        });
      const draft = createDraft();
      const abort = new AbortController();
      onRead = () => {
        if (interruption === 'edit') draft.update({ start_paused: true });
        if (interruption === 'dispose') draft.dispose();
        if (interruption === 'abort') abort.abort();
        if (interruption === 'throw') throw new Error('unavailable setting');
      };

      const attempt = draft.start({ signal: abort.signal, override: { speed: 2 } });
      rig.http.expectNone('api/run');
      await expect(attempt).rejects.toMatchObject({ code });

      if (interruption === 'dispose') {
        expect(draft.get()).toMatchObject({ disposed: true, canStart: false });
        await expect(draft.start()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
        rig.http.expectNone('api/run');
      }
      const active = interruption === 'dispose' ? createDraft() : draft;
      expect(active.get().canStart).toBe(true);
      const retry = active.start({ override: {} });
      const sent = rig.http.expectOne('api/run');
      expect(sent.request.body).toMatchObject({ file: 'sim.yaml', speed: 1 });
      expect(Boolean((sent.request.body as { start_paused?: boolean }).start_paused)).toBe(
        interruption === 'edit',
      );
      sent.flush({ instance: 'x', run_id: '55' });
      await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '55') });
      await expect(retry).resolves.toMatchObject({ run_id: '55' });
      rig.http.expectNone('api/run');
      active.dispose();
    },
  );

  it('sends only the nested start when preferred speed reenters while preparing a temporary start', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    let nested: ReturnType<LaunchDraft['start']> | undefined;
    let reenter = false;
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: {
        get: () => {
          if (reenter) {
            reenter = false;
            nested = draft.start({ override: { speed: 3 } });
          }
          return 1;
        },
        subscribe: () => () => undefined,
      },
    });
    reenter = true;
    await expect(draft.start({ override: { speed: 2 } })).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });
    const sent = rig.http.expectOne('api/run');
    expect(sent.request.body).toMatchObject({ file: 'sim.yaml', speed: 3 });
    expect(nested).toBeDefined();
    sent.flush({ instance: 'x', run_id: '55' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '55') });
    await expect(nested).resolves.toMatchObject({ run_id: '55' });
    rig.http.expectNone('api/run');
    draft.dispose();
  });

  it.each(['edit', 'dispose'] as const)(
    'refuses start when low.run.starting triggers a pre-transport %s',
    async (interruption) => {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
      const draft = createLaunchDraft(rig.front, fixedDraft);
      const unsubscribe = getLowClient(rig.front).run.starting.subscribe((starting) => {
        if (!starting) return;
        unsubscribe();
        rig.http.expectNone('api/run');
        if (interruption === 'edit') draft.update({ start_paused: true });
        else draft.dispose();
      });
      const start = draft.start({ override: { speed: 2 } });
      rig.http.expectNone('api/run');
      await expect(start).rejects.toMatchObject({
        code: interruption === 'edit' ? 'draft-changed' : 'closed',
        outcome: 'refused',
      });
      expect(getLowClient(rig.front).run.starting.get()).toBe(false);
      const active = interruption === 'edit' ? draft : createLaunchDraft(rig.front, fixedDraft);
      expect(active.get().canStart).toBe(true);
      await acceptRetry(rig, active, interruption === 'edit');
      active.dispose();
    },
  );

  it('refuses start when registering the caller abort listener edits the draft', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, fixedDraft);
    const signal: AbortSignalLike = {
      aborted: false,
      addEventListener: () => draft.update({ start_paused: true }),
      removeEventListener: vi.fn(),
    };
    const start = draft.start({ signal, override: { speed: 2 } });
    rig.http.expectNone('api/run');
    await expect(start).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    expect(signal.removeEventListener).toHaveBeenCalledOnce();
    expect(draft.get().canStart).toBe(true);
    await acceptRetry(rig, draft, true);
    draft.dispose();
  });

  it.each(['before dispatch', 'inside low.run.starting'] as const)(
    'releases the Front lifecycle when a caller signal read throws %s',
    async (stage) => {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
      const draft = createLaunchDraft(rig.front, fixedDraft);
      let throwOnRead = false;
      if (stage === 'before dispatch') {
        const getStarting = getLowClient(rig.front).run.starting.get;
        // run.start acquires its lifecycle slot before reading low.run.starting.
        vi.spyOn(getLowClient(rig.front).run.starting, 'get').mockImplementationOnce(() => {
          throwOnRead = true;
          return getStarting();
        });
      } else {
        const unsubscribe = getLowClient(rig.front).run.starting.subscribe((starting) => {
          if (!starting) return;
          unsubscribe();
          throwOnRead = true;
        });
      }
      const signal: AbortSignalLike = {
        get aborted() {
          if (throwOnRead) {
            throwOnRead = false;
            throw new Error('unavailable caller signal');
          }
          return false;
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const start = draft.start({ signal });
      rig.http.expectNone('api/run');
      await expect(start).rejects.toThrow('unavailable caller signal');
      expect(signal.removeEventListener).toHaveBeenCalledTimes(stage === 'before dispatch' ? 0 : 1);
      expect(getLowClient(rig.front).run.starting.get()).toBe(false);
      expect(draft.get().canStart).toBe(true);
      await acceptRetry(rig, draft, false);
      draft.dispose();
    },
  );

  it('uses the preview speed and refusal for ordinary, empty and explicit overrides', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    let preferred = 1;
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: { get: () => preferred, subscribe: () => () => undefined },
    });

    for (const override of [undefined, {}, { speed: 2 }]) {
      const expectedSpeed = override?.speed ?? preferred;
      expect(draft.previewStart(override).startRequest?.intent.speed).toBe(expectedSpeed);
      const start = draft.start({ override });
      const sent = rig.http.expectOne('api/run');
      expect(sent.request.body).toMatchObject({ speed: expectedSpeed });
      expect(draft.get().startRequest?.intent.speed).toBe(preferred);
      sent.flush(null, { status: 409, statusText: 'Conflict' });
      await expect(start).rejects.toMatchObject({ code: 'http-409', outcome: 'refused' });
    }

    preferred = -1;
    for (const override of [undefined, {}, { speed: -1 }]) {
      const reason = draft.previewStart(override).startRefusal;
      expect(reason?.code).toBe('invalid-speed');
      await expect(draft.start({ override })).rejects.toMatchObject({
        ...reason,
        outcome: 'refused',
      });
      rig.http.expectNone('api/run');
    }
    draft.dispose();
  });

  it.each(['preferred', 'override'] as const)(
    'refuses the %s speed when advertised limits change before HTTP transport',
    async (kind) => {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
      const draft = createLaunchDraft(rig.front, {
        ...fixedDraft,
        preferredSpeed: {
          get: () => (kind === 'preferred' ? 2 : 1),
          subscribe: () => () => undefined,
        },
      });
      const options = kind === 'override' ? { override: { speed: 2 } } : undefined;
      expect(draft.previewStart(options?.override).startRequest?.intent.speed).toBe(2);
      const reload = getLowClient(rig.front).loadApp();
      const response = rig.http.expectOne('api/app');
      const app = harness.app() as { limits: Record<string, unknown> };
      const unsubscribe = getLowClient(rig.front).run.starting.subscribe((starting) => {
        if (!starting) return;
        unsubscribe();
        rig.http.expectNone('api/run');
        response.flush({ ...app, limits: { ...app.limits, speed_max: 1.5 } });
      });

      const start = draft.start(options);
      rig.http.expectNone('api/run');
      const reason = draft.previewStart(options?.override).startRefusal;
      expect(reason?.code).toBe('invalid-speed');
      await expect(start).rejects.toMatchObject({ ...reason, outcome: 'refused' });
      await expect(reload).resolves.toMatchObject({ limits: { speed_max: 1.5 } });
      await acceptRetry(rig, draft, false, { override: { speed: 1 } });
      draft.dispose();
    },
  );

  it('converges role: bridge time_lock with preferredSpeed without oscillation or hard-fail', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const speedPref = createSpeedPreference(rig.front, { initialPreferred: 2 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'bridge.yaml',
      checkMode: 'auto',
      checkDelayMs: 50,
      loadScenarios: 'on-demand',
      preferredSpeed: speedPref.preferred,
    });
    speedPref.bindIdleCheck(draft);

    // First auto-check includes speed: 2; server responds with time_lock: { locked: true, because: ['CanBridge'] }
    await vi.advanceTimersByTimeAsync(50);
    const check1 = rig.http.expectOne('api/check');
    expect(check1.request.body).toMatchObject({ file: 'bridge.yaml', speed: 2 });
    check1.flush(
      makeCheckResponse('bridge.yaml', {
        result: 'failed',
        errors: 1,
        findings: [{ severity: 'error', code: 'outside-real-time', message: 'locked' }],
        time_lock: { locked: true, because: ['CanBridge'] },
      }),
    );
    await rig.turn();

    // Draft omits speed now and auto-checks once without speed
    expect(draft.get().checkRequest?.intent.speed).toBeUndefined();
    expect(speedPref.get().preferred).toBe(2);
    expect(speedPref.get().effective).toBe(1);
    expect(speedPref.get().realTimeLock?.reason?.code).toBe('outside-real-time');

    await vi.advanceTimersByTimeAsync(50);
    const check2 = rig.http.expectOne('api/check');
    expect((check2.request.body as Record<string, unknown>)['speed']).toBeUndefined();
    check2.flush(
      makeCheckResponse('bridge.yaml', {
        result: 'passed',
        time_lock: { locked: true, because: ['CanBridge'] },
      }),
    );
    await rig.turn();

    // Fixed point reached: ready, matchesCurrent: true, NO further checks even after advancing timers
    expect(draft.get().check.status).toBe('ready');
    expect(draft.get().check.matchesCurrent).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(rig.http.requests.filter((p) => p.request.path === 'api/check')).toHaveLength(0);

    draft.dispose();
    speedPref.dispose();
  });

  it('enforces pre-send abort (0 POST /api/run) and post-send detach (no unknown abort) on start and disconnectMonitorAndStart', async () => {
    const rig = await harness.open();
    const monitorBlocked = refusal('can-monitor-active', 'external CAN monitor is active');
    await rig.deliver(
      helloMsg({
        allowed: serverAllowed(1, monitorBlocked),
      }),
      { type: 'synced', run_id: null, last_seq: 0 },
    );

    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });

    // 1. Pre-send mutation during stopCanMonitor() aborts with draft-changed/refused and 0 POST /api/run
    const p1 = draft.disconnectMonitorAndStart();
    expect(draft.get().launchPhase === 'disconnecting').toBe(true);
    expect(draft.previewStart({ record_can: true }).canStart).toBe(false);
    await expect(draft.start({ override: { record_can: true } })).rejects.toMatchObject({
      code: 'busy',
    });
    // Single-flight guard refuses concurrent start / disconnectMonitorAndStart
    await expect(draft.start()).rejects.toMatchObject({ code: 'busy', outcome: 'refused' });
    await expect(draft.disconnectMonitorAndStart()).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });

    const stopReq1 = rig.http.expectOne('api/can-monitor/stop');
    draft.update({ start_paused: true });
    await expect(p1).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    expect(draft.get().launchPhase === 'disconnecting').toBe(false);
    stopReq1.flush({ instance: 'x', monitor: null });
    await rig.turn();
    expect(rig.http.requests.filter((p) => p.request.path === 'api/run')).toHaveLength(0);

    // 2. Pre-send mutation during waitUntilMonitorCleared() aborts with draft-changed/refused and 0 POST /api/run
    const p2 = draft.disconnectMonitorAndStart({ monitorTimeoutMs: 1000 });
    rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
    await rig.turn();
    expect(draft.get().launchPhase === 'disconnecting').toBe(true);
    draft.update({ record_can: true });
    await expect(p2).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    expect(draft.get().launchPhase === 'disconnecting').toBe(false);
    expect(rig.http.requests.filter((p) => p.request.path === 'api/run')).toHaveLength(0);

    // 3. Pre-send dispose during stopCanMonitor() rejects closed/refused with 0 POST /api/run
    const draftDispose = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });
    const pDispose = draftDispose.disconnectMonitorAndStart({ monitorTimeoutMs: 1000 });
    const stopReqDispose = rig.http.expectOne('api/can-monitor/stop');
    draftDispose.dispose();
    await expect(pDispose).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    stopReqDispose.flush({ instance: 'x', monitor: null });
    await rig.turn();
    expect(rig.http.requests.filter((p) => p.request.path === 'api/run')).toHaveLength(0);

    // 4. Pre-send timeout waiting for monitor to clear rejects can-monitor-active/refused with 0 POST /api/run
    const pTimeout = draft
      .disconnectMonitorAndStart({ monitorTimeoutMs: 250 })
      .catch((err: unknown) => err);
    rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
    await vi.advanceTimersByTimeAsync(260);
    await expect(pTimeout).resolves.toMatchObject({
      code: 'can-monitor-active',
      outcome: 'refused',
    });
    expect(draft.get().launchPhase === 'disconnecting').toBe(false);
    expect(rig.http.requests.filter((p) => p.request.path === 'api/run')).toHaveLength(0);

    // 5. Post-send boundary: once front.run.start() is dispatched after monitor clears,
    // editing the draft for the next run (or even disposing draft) MUST NOT abort Run A!
    const p3 = draft.disconnectMonitorAndStart({ monitorTimeoutMs: 1000 });
    rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
    await rig.turn();
    await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) });
    await rig.turn();

    const runReq = rig.http.expectOne('api/run');
    expect(draft.get().launchPhase === 'disconnecting').toBe(false);
    expect(runReq.request.body).toMatchObject({
      file: 'sim-a.yaml',
      start_paused: true,
      record_can: true,
    });

    // Mutate draft AND dispose while Run A POST /api/run is still in flight!
    draft.update({ start_paused: false, record_events: true });
    draft.dispose();

    // Run A still completes cleanly (NOT aborted into outcome: 'unknown')!
    runReq.flush({ instance: 'x', run_id: '9' });
    await rig.deliver(
      {
        type: 'session',
        session: summary({ file: 'sim-a.yaml' }, '9'),
        allowed: serverAllowed(3, alreadyRunning),
      },
      harness.event(timeEvent(1, 0), '9'),
    );
    const handle = await p3;
    expect(handle.run_id).toBe('9');
  });

  it('aborts in-flight check on draft mutation and rejects all async methods with closed after dispose', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });

    const checkP = draft.check();
    const checkReq = rig.http.expectOne('api/check');
    draft.update({ strict: true });
    await expect(checkP).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    // Even if the superseded server check responds later, it must NOT overwrite newer draft state
    checkReq.flush(makeCheckResponse('sim-a.yaml'));
    await rig.turn();
    expect(draft.get().check.result).toBeNull();
    expect(draft.get().check.status).toBe('idle');

    // Dispose behavior: mutators no-op, async methods reject with ActionError('closed', ..., 'refused')
    const revBeforeDispose = draft.get().revision;
    draft.dispose();
    expect(draft.get().disposed).toBe(true);

    draft.setFile('other.yaml');
    draft.clearFile();
    expect(draft.resetToDefault()).toBe(false);
    draft.update({ start_paused: true });
    draft.setFreeRun(true);
    draft.setConnect('CAN1', 'vcan0');
    draft.stageParameters([{ peer: 'Engine', name: 'gain', value: 1 }]);
    draft.clearStagedParameters();
    draft.setValidation({ stopAtInvalid: true });
    draft.reset();
    expect(draft.get().revision).toBe(revBeforeDispose);

    for (const op of [
      () => draft.reloadConfigs(),
      () => draft.reloadScenarios(),
      () => draft.check(),
      () => draft.start(),
      () => draft.disconnectMonitorAndStart(),
    ]) {
      await expect(op()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ActionError && err.code === 'closed' && err.outcome === 'refused',
      );
    }

    // Front was NOT closed by draft.dispose()
    expect(rig.front.status.get().link).toBe('online');
  });

  it('refuses a mixed Step-0 batch atomically and accepts the next parameter for the checked file', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, fixedDraft);
    const check = draft.check();
    rig.http.expectOne('api/check').flush(
      makeCheckResponse('sim.yaml', {
        participants: [
          {
            name: 'ecu.a',
            required: true,
            enabled: true,
            step_ms: 10,
            status: 'described',
            variables: [
              { name: 'gain', type: 'real', causality: 'parameter', builtin: false },
              { name: 'demand', type: 'real', causality: 'input', builtin: false },
            ],
          },
        ],
      }),
    );
    await check;
    const gain = { peer: 'ecu.a', name: 'gain', value: 2 };
    const before = draft.get();
    expect(() => draft.stageParameters([gain, { ...gain, name: 'demand' }])).toThrowError(
      expect.objectContaining({ code: 'not-parameter', outcome: 'refused' }),
    );
    expect(draft.get()).toBe(before);
    draft.stageParameters([gain]);
    expect(draft.get().revision).toBe(before.revision + 1);
    expect(draft.get().startRequest?.parameters).toEqual([gain]);
    rig.http.expectNone('api/write');
    rig.http.expectNone('api/run');
    draft.dispose();
  });

  it('keeps checkMode on-demand silent, never leaks if_current/parameters into check, and handles scenarioStatus idle', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      checkMode: 'on-demand',
      loadScenarios: 'on-demand',
    });

    // Stage Step-0 parameters with dotted peer name and edit draft -> 0 automatic POST /api/check
    draft.stageParameters([{ peer: 'ecu.a', name: 'gain', value: 7 }]);
    draft.update({ start_paused: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(rig.http.requests.filter((p) => p.request.path === 'api/check')).toHaveLength(0);

    // Explicit check never leaks if_current or Step-0 parameters
    const checkP = draft.check();
    const checkReq = rig.http.expectOne('api/check');
    const body = checkReq.request.body as Record<string, unknown>;
    expect(body['if_current']).toBeUndefined();
    expect(body['parameters']).toBeUndefined();
    expect(body['start_paused']).toBe(true);
    checkReq.flush(makeCheckResponse('sim-a.yaml'));
    await expect(checkP).resolves.toMatchObject({ result: 'passed' });

    // Selecting a scenario while scenarios have not been loaded yet -> scenarioStatus === 'idle'
    draft.update({ scenario: 'scenarios/brake.yaml' });
    expect(draft.get().scenarioStatus).toBe('idle');
    await expect(draft.start()).rejects.toMatchObject({
      code: 'scenarios-not-loaded',
      outcome: 'refused',
    });

    // Post-send boundary on direct start(): mutating draft while start() is in flight does not abort Run A
    draft.clearStagedParameters();
    draft.update({ scenario: null });
    const startP = draft.start();
    const runReq = rig.http.expectOne('api/run');
    draft.update({ start_paused: false, record_can: true });
    draft.dispose();
    runReq.flush({ instance: 'x', run_id: '11' });
    await rig.deliver({
      type: 'session',
      session: summary({ file: 'sim-a.yaml' }, '11'),
      allowed: serverAllowed(4, alreadyRunning),
    });
    const handle = await startP;
    expect(handle.run_id).toBe('11');
  });

  it('preserves auto-check timer on synchronous re-entry inside setFile and clearFile subscribers', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, {
      mode: 'selector',
      checkMode: 'auto',
      checkDelayMs: 100,
      loadScenarios: 'on-demand',
    });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml']));
    await rig.turn();

    // Re-entrant setFile('b.yaml') inside subscriber of setFile('a.yaml') must auto-check b.yaml
    let redirected = false;
    draft.subscribe((snap) => {
      if (!redirected && snap.file === 'a.yaml') {
        redirected = true;
        draft.setFile('b.yaml');
      }
    });
    draft.setFile('a.yaml');
    await vi.advanceTimersByTimeAsync(150);
    const check1 = rig.http.expectOne('api/check');
    expect(check1.request.body).toMatchObject({ file: 'b.yaml' });
    check1.flush(makeCheckResponse('b.yaml'));
    await rig.turn();

    // Re-entrant setFile('a.yaml') inside subscriber of clearFile() must auto-check a.yaml
    let restoredOnClear = false;
    draft.subscribe((snap) => {
      if (!restoredOnClear && snap.fileStatus === 'cleared') {
        restoredOnClear = true;
        draft.setFile('a.yaml');
      }
    });
    draft.clearFile();
    await vi.advanceTimersByTimeAsync(150);
    const check2 = rig.http.expectOne('api/check');
    expect(check2.request.body).toMatchObject({ file: 'a.yaml' });
    check2.flush(makeCheckResponse('a.yaml'));
    await rig.turn();

    draft.dispose();
  });

  it('aborts pre-dispatch HTTP calls on synchronous re-entry inside commit() for check, configs, scenarios, and disconnectMonitorAndStart', async () => {
    const rig = await harness.open();
    const monitorBlocked = refusal('can-monitor-active', 'external CAN monitor is active');
    await rig.deliver(helloMsg({ allowed: serverAllowed(1, monitorBlocked) }), {
      type: 'synced',
      run_id: null,
      last_seq: 0,
    });

    // 1. disconnectMonitorAndStart: subscriber mutates on disconnecting phase -> 0 POST /api/can-monitor/stop
    const d1 = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'a.yaml',
      loadScenarios: 'on-demand',
    });
    let mutatedOnDisconnect = false;
    d1.subscribe((snap) => {
      if (!mutatedOnDisconnect && snap.launchPhase === 'disconnecting') {
        mutatedOnDisconnect = true;
        d1.update({ strict: true });
      }
    });
    await expect(d1.disconnectMonitorAndStart()).rejects.toMatchObject({
      code: 'draft-changed',
      outcome: 'refused',
    });
    expect(rig.http.requests.filter((r) => r.request.path === 'api/can-monitor/stop')).toHaveLength(
      0,
    );
    expect(d1.get().launchPhase === 'disconnecting').toBe(false);
    d1.dispose();

    // 2. check(): subscriber mutates on check.status === 'loading' -> 0 POST /api/check
    const d2 = createLaunchDraft(rig.front, {
      mode: 'selector',
      loadScenarios: 'on-demand',
    });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml']));
    await rig.turn();
    d2.setFile('a.yaml');
    let switchedOnCheck = false;
    d2.subscribe((snap) => {
      if (!switchedOnCheck && snap.check.status === 'loading') {
        switchedOnCheck = true;
        d2.setFile('b.yaml');
      }
    });
    await expect(d2.check()).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    expect(rig.http.requests.filter((r) => r.request.path === 'api/check')).toHaveLength(0);

    // 3. check(): subscriber aborts caller signal on check.status === 'loading' -> 0 POST /api/check
    const ac = new AbortController();
    d2.subscribe((snap) => {
      if (snap.check.status === 'loading' && !ac.signal.aborted) {
        ac.abort();
      }
    });
    await expect(d2.check({ signal: ac.signal })).rejects.toMatchObject({
      code: 'aborted',
      outcome: 'refused',
    });
    expect(rig.http.requests.filter((r) => r.request.path === 'api/check')).toHaveLength(0);

    // 4. reloadScenarios(): subscriber disposes on scenarios.status === 'loading' -> 0 GET /api/scenarios
    d2.subscribe((snap) => {
      if (snap.scenarios.status === 'loading') {
        d2.dispose();
      }
    });
    await expect(d2.reloadScenarios()).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
    expect(
      rig.http.requests.filter((r) => r.request.path.startsWith('api/scenarios')),
    ).toHaveLength(0);

    // 5. reloadConfigs(): subscriber disposes on configs.status === 'loading' -> 0 GET /api/configs
    const d3 = createLaunchDraft(rig.front, {
      mode: 'selector',
      loadScenarios: 'on-demand',
    });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml']));
    await rig.turn();
    d3.subscribe((snap) => {
      if (snap.configs.status === 'loading') {
        d3.dispose();
      }
    });
    await expect(d3.reloadConfigs()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    expect(rig.http.requests.filter((r) => r.request.path === 'api/configs')).toHaveLength(0);
  });

  it('rejects disconnectMonitorAndStart when server-default status.file changes during pre-send wait', async () => {
    const appWithInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: 'a.yaml',
    };
    const rig = await harness.open(appWithInitial);
    const monitorBlocked = refusal('can-monitor-active', 'external CAN monitor is active');
    await rig.deliver(helloMsg({ allowed: serverAllowed(1, monitorBlocked) }), {
      type: 'synced',
      run_id: null,
      last_seq: 0,
    });

    const draft = createLaunchDraft(rig.front, {
      mode: 'server-default',
      loadScenarios: 'on-demand',
    });
    expect(draft.get().file).toBe('a.yaml');

    const p = draft.disconnectMonitorAndStart({ monitorTimeoutMs: 1000 }).catch((e: unknown) => e);
    const stopReq = rig.http.expectOne('api/can-monitor/stop');

    // While awaiting stopCanMonitor, WS session changes status.file to b.yaml and clears monitor
    await rig.deliver({
      type: 'session',
      session: endedSession('7', 'b.yaml'),
      allowed: serverAllowed(2, startOk),
    });
    await expect(p).resolves.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    stopReq.flush({ instance: 'x', monitor: null });
    await rig.turn();
    expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);
    draft.dispose();
  });

  it('invalidates in-flight manual check when reloadScenarios drops the selected scenario', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, { mode: 'fixed', file: 'a.yaml' });
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', ['scenarios/s1.yaml']));
    await rig.turn();

    draft.update({ scenario: 'scenarios/s1.yaml' });
    const pCheck = draft.check();
    const checkReq = rig.http.expectOne('api/check');

    // While check is in flight, reloadScenarios returns empty list -> s1 becomes out-of-list
    const pReload = draft.reloadScenarios();
    rig.http.expectOne('api/scenarios?file=a.yaml').flush(makeScenariosResponse('a.yaml', []));
    await pReload;

    await expect(pCheck).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    // Even after stale check HTTP finishes, check.result MUST NOT be stored
    checkReq.flush(makeCheckResponse('a.yaml'));
    await rig.turn();
    expect(draft.get().check.result).toBeNull();
    expect(draft.get().check.key).toBeNull();
    draft.dispose();
  });

  it('enforces draft-level single-flight guard on start() even on an async Front and allows next start after settlement', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    // Wrap front.run.start with an async deferred gate without mutating front.controls synchronously
    let resolveStart!: (handle: never) => void;
    let startCalls = 0;
    const wrappedFront = {
      ...rig.front,
      run: {
        ...rig.front.run,
        start: () => {
          startCalls += 1;
          if (startCalls === 1) {
            expect(draft.get().canStart).toBe(false);
            draft.update({ start_paused: true });
          }
          return new Promise<never>((resolve) => {
            resolveStart = resolve;
          });
        },
      },
    };
    registerFrontLow(wrappedFront, getLowClient(rig.front));

    const speed = createSpeedPreference(wrappedFront, { initialPreferred: 1 });
    const draft = createLaunchDraft(wrappedFront, {
      mode: 'fixed',
      file: 'a.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: speed.preferred,
    });
    const notifiedPause: boolean[] = [];
    draft.subscribe((snap) => notifiedPause.push(snap.selection.start_paused));

    const p1 = draft.start();
    const p2 = draft.start();
    await expect(p2).rejects.toMatchObject({ code: 'busy', outcome: 'refused' });
    expect(startCalls).toBe(1);
    expect(notifiedPause).toEqual([true]);

    // Changes for the next start do not abort p1 or get lost at settlement.
    speed.setPreferred(2);
    resolveStart({ run_id: '42' } as never);
    await expect(p1).resolves.toMatchObject({ run_id: '42' });
    expect(draft.get().canStart).toBe(true);
    expect(draft.get().startRequest?.intent).toMatchObject({ start_paused: true, speed: 2 });

    // Next valid operation after settlement works cleanly
    const p3 = draft.start();
    expect(startCalls).toBe(2);
    resolveStart({ run_id: '43' } as never);
    await expect(p3).resolves.toMatchObject({ run_id: '43' });
    draft.dispose();
    speed.dispose();
  });

  it('aborts in-flight check on enableSelectorMode() and resets FILE_SCOPED_FIELDS when default resolves to another file', async () => {
    const appWithInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: 'a.yaml',
    };
    const rig = await harness.open(appWithInitial);
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, {
      mode: 'server-default',
      loadScenarios: 'on-demand',
    });
    expect(draft.get().file).toBe('a.yaml');
    draft.update({ variant: 'v1', disable: ['Body'], start_paused: true });
    draft.setConnect('CAN1', 'vcan0');
    draft.stageParameters([{ peer: 'ecu.a', name: 'gain', value: 2 }]);

    const pCheck = draft.check();
    const checkReq = rig.http.expectOne('api/check');

    // Promote to selector mode with initialFilePolicy: 'default' -> aborts in-flight check immediately
    draft.enableSelectorMode({ initialFilePolicy: 'default' });
    await expect(pCheck).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    checkReq.flush(makeCheckResponse('a.yaml'));

    // Server config list does not contain a.yaml, so non-truncated default falls back to b.yaml
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['b.yaml'], false));
    await rig.turn();

    expect(draft.get().file).toBe('b.yaml');
    expect(draft.get().fileStatus).toBe('confirmed');
    // FILE_SCOPED_FIELDS from a.yaml were reset; independent start_paused preserved
    expect(draft.get().selection.variant).toBeNull();
    expect(draft.get().selection.disable).toEqual([]);
    expect(draft.get().selection.connect).toEqual({});
    expect(draft.get().selection.parameters).toEqual([]);
    expect(draft.get().selection.start_paused).toBe(true);
    draft.dispose();
  });

  it('resets FILE_SCOPED_FIELDS after enableSelectorMode even across an intermediate WS update and failed config retry', async () => {
    const appWithInitial = {
      ...(harness.app() as Record<string, unknown>),
      initial_file: 'old.yaml',
    };
    const rig = await harness.open(appWithInitial);
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, {
      mode: 'server-default',
      loadScenarios: 'on-demand',
    });
    expect(draft.get().file).toBe('old.yaml');
    draft.update({ variant: 'v1', scenario: 'scenarios/old.yaml', start_paused: true });
    draft.setConnect('CAN1', 'vcan0');
    draft.stageParameters([{ peer: 'ecu.a', name: 'k', value: 1 }]);

    draft.enableSelectorMode({ initialFilePolicy: 'default' });
    const req1 = rig.http.expectOne('api/configs');

    // Intermediate WS update while configs are loading, followed by transient HTTP error on req1
    await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) });
    req1.fail(new HttpError(500, 'Transient Error', null));
    await rig.turn();
    expect(draft.get().fileStatus).toBe('error');

    // Retry reloadConfigs resolves to new.yaml -> old.yaml's FILE_SCOPED_FIELDS MUST be reset
    const retryP = draft.reloadConfigs();
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['new.yaml'], false));
    await retryP;

    expect(draft.get().file).toBe('new.yaml');
    expect(draft.get().fileStatus).toBe('confirmed');
    expect(draft.get().selection.variant).toBeNull();
    expect(draft.get().selection.scenario).toBeNull();
    expect(draft.get().selection.connect).toEqual({});
    expect(draft.get().selection.parameters).toEqual([]);
    expect(draft.get().selection.start_paused).toBe(true);
    draft.dispose();
  });

  it('restores canStart cleanly when front.run.start() throws synchronously inside disconnectMonitorAndStart()', async () => {
    const rig = await harness.open();
    const monitorBlocked = refusal('can-monitor-active', 'external CAN monitor is active');
    await rig.deliver(helloMsg({ allowed: serverAllowed(1, monitorBlocked) }), {
      type: 'synced',
      run_id: null,
      last_seq: 0,
    });

    let shouldThrow = true;
    const wrappedFront = {
      ...rig.front,
      run: {
        ...rig.front.run,
        start: () => {
          if (shouldThrow) {
            throw new ActionError('boom', 'sync start failure', 'refused');
          }
          return Promise.resolve({ run_id: '55' } as never);
        },
      },
    };
    registerFrontLow(wrappedFront, getLowClient(rig.front));

    const draft = createLaunchDraft(wrappedFront, {
      mode: 'fixed',
      file: 'a.yaml',
      loadScenarios: 'on-demand',
    });

    const p1 = draft.disconnectMonitorAndStart({ monitorTimeoutMs: 1000 }).catch((e: unknown) => e);
    rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
    await rig.turn();
    await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) });
    await expect(p1).resolves.toMatchObject({ code: 'boom', outcome: 'refused' });

    // Snapshot MUST recover canStart === true and idle phase
    expect(draft.get().launchPhase === 'disconnecting').toBe(false);
    expect(draft.get().canStart).toBe(true);

    // Next valid start() works immediately
    shouldThrow = false;
    await expect(draft.start()).resolves.toMatchObject({ run_id: '55' });
    draft.dispose();
  });

  it.each(['edit', 'throw'] as const)(
    'recovers when preferred speed triggers %s after monitor clearance and before start',
    async (interruption) => {
      const rig = await harness.open();
      const monitorBlocked = refusal('can-monitor-active', 'external CAN monitor is active');
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, monitorBlocked) }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });
      let onRead: (() => void) | undefined;
      const draft = createLaunchDraft(rig.front, {
        mode: 'fixed',
        file: 'sim.yaml',
        loadScenarios: 'on-demand',
        preferredSpeed: {
          get: () => {
            const callback = onRead;
            onRead = undefined;
            callback?.();
            return 1;
          },
          subscribe: () => () => undefined,
        },
      });
      // Arm the read after the draft has processed the controls notification,
      // so the interruption lands in the final start plan, after the wait.
      const stopWatching = rig.front.controls.subscribe((controls) => {
        if (!controls.start.ok) return;
        stopWatching();
        onRead = () => {
          if (interruption === 'throw') throw new Error('unavailable setting');
          draft.update({ start_paused: true });
        };
      });

      const start = draft.disconnectMonitorAndStart();
      const result =
        interruption === 'throw'
          ? expect(start).rejects.toThrow('unavailable setting')
          : expect(start).rejects.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
      rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
      await rig.turn();
      expect(draft.get().launchPhase === 'disconnecting').toBe(true);
      rig.http.expectNone('api/run');
      await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) });
      rig.http.expectNone('api/run');
      await result;
      expect(draft.get()).toMatchObject({ launchPhase: 'idle', canStart: true });

      const retry = draft.start();
      const sent = rig.http.expectOne('api/run');
      expect(sent.request.body).toMatchObject({ file: 'sim.yaml', speed: 1 });
      expect(Boolean((sent.request.body as { start_paused?: boolean }).start_paused)).toBe(
        interruption === 'edit',
      );
      sent.flush({ instance: 'x', run_id: '55' });
      await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '55') });
      await expect(retry).resolves.toMatchObject({ run_id: '55' });
      draft.dispose();
    },
  );

  it.each(['ordinary', 'monitor'] as const)(
    'refuses a pre-transport edit from a draft notification during a %s start',
    async (kind) => {
      const rig = await harness.open();
      const initial =
        kind === 'monitor' ? refusal('can-monitor-active', 'monitor active') : startOk;
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, initial) }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });
      const draft = createLaunchDraft(rig.front, fixedDraft);
      const unsubscribe = draft.subscribe((snap) => {
        if (
          snap.launchPhase === 'disconnecting' ||
          rig.front.controls.get().start.reason?.code !== 'busy'
        )
          return;
        unsubscribe();
        rig.http.expectNone('api/run');
        draft.update({ start_paused: true });
      });

      const start = kind === 'monitor' ? draft.disconnectMonitorAndStart() : draft.start();
      const result = expect(start).rejects.toMatchObject({
        code: 'draft-changed',
        outcome: 'refused',
      });
      if (kind === 'monitor') {
        rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
        await rig.turn();
        expect(draft.get().launchPhase === 'disconnecting').toBe(true);
        rig.http.expectNone('api/run');
        await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) });
      }
      rig.http.expectNone('api/run');
      await result;
      expect(draft.get()).toMatchObject({ canStart: true, launchPhase: 'idle' });
      await acceptRetry(rig, draft, true);
      draft.dispose();
    },
  );

  it('preserves a run start after the HTTP transport sees it and the draft is edited and disposed', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, fixedDraft);
    const result = draft.start({ override: { speed: 2 } });
    const sent = rig.http.expectOne('api/run');
    expect(sent.request.body).toMatchObject({ file: 'sim.yaml', speed: 2 });
    draft.update({ start_paused: true });
    draft.dispose();
    expect(sent.request.signal?.aborted).toBe(false);
    sent.flush({ instance: 'x', run_id: '55' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '55') });
    await expect(result).resolves.toMatchObject({ run_id: '55' });
    rig.http.expectNone('api/run');
  });

  it.each(['ordinary', 'monitor'] as const)(
    'refuses a checked %s start when a fresh check starts before transport',
    async (kind) => {
      const rig = await harness.open();
      const allowed =
        kind === 'monitor' ? refusal('can-monitor-active', 'monitor active') : startOk;
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, allowed) }), {
        type: 'synced',
        run_id: null,
        last_seq: 0,
      });
      const draft = createLaunchDraft(rig.front, fixedDraft);
      const initial = draft.check();
      rig.http.expectOne('api/check').flush(makeCheckResponse('sim.yaml'));
      await expect(initial).resolves.toMatchObject({ result: 'passed' });

      let fresh: ReturnType<LaunchDraft['check']> | undefined;
      const unsubscribe = getLowClient(rig.front).run.starting.subscribe((starting) => {
        if (!starting) return;
        unsubscribe();
        rig.http.expectNone('api/run');
        fresh = draft.check({ fresh: true });
      });
      const options = { requirePassingCheck: true };
      const attempt =
        kind === 'monitor' ? draft.disconnectMonitorAndStart(options) : draft.start(options);
      const refusalResult = expect(attempt).rejects.toMatchObject({
        code: 'check-stale',
        outcome: 'refused',
      });
      if (kind === 'monitor') {
        rig.http.expectOne('api/can-monitor/stop').flush({ instance: 'x', monitor: null });
        await rig.turn();
        await rig.deliver({ type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) });
      }
      rig.http.expectNone('api/run');
      await refusalResult;
      expect(draft.get().check.status).toBe('loading');

      await rig.turn();
      rig.http.expectOne('api/check').flush(makeCheckResponse('sim.yaml'));
      await expect(fresh).resolves.toMatchObject({ result: 'passed' });
      // A temporary override can still use the matching check after editing the base draft.
      draft.update({ start_paused: true });
      expect(draft.get().check.status).toBe('stale');
      await acceptRetry(rig, draft, false, { ...options, override: { start_paused: false } });
      draft.dispose();
    },
  );

  it('rejects a paused override after discovering an embedded scenario, then allows Free-Run', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'a.yaml',
      loadScenarios: 'on-demand',
    });
    const checked = draft.check();
    rig.http.expectOne('api/check').flush(
      makeCheckResponse('a.yaml', {
        scenario: { file: 'scenarios/embedded.yaml', name: 'Embedded', steps: 2, end_ms: null },
      }),
    );
    await checked;
    const override = { start_paused: true };
    expect(draft.previewStart(override).startRefusal?.code).toBe('start-paused-with-scenario');
    await expect(draft.start({ override })).rejects.toMatchObject({
      code: 'start-paused-with-scenario',
    });
    rig.http.expectNone('api/run');
    draft.setFreeRun(true);
    const started = draft.start({ override });
    const post = rig.http.expectOne('api/run');
    expect(post.request.body).toMatchObject({ file: 'a.yaml', start_paused: true });
    post.flush(refusal('busy', 'already running'), { status: 409, statusText: 'Conflict' });
    await expect(started).rejects.toBeDefined();
    draft.dispose();
  });

  it('refuses a temporary scenario while its list reloads before HTTP transport', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, fixedDraft);
    const scenario = 'scenarios/a.yaml';
    const options = { override: { scenario } };
    const scenarioPath = 'api/scenarios?file=sim.yaml';
    const response = makeScenariosResponse('sim.yaml', [scenario]);
    const initial = draft.reloadScenarios();
    rig.http.expectOne(scenarioPath).flush(response);
    await initial;
    let reload: ReturnType<LaunchDraft['reloadScenarios']> | undefined;
    const unsubscribe = getLowClient(rig.front).run.starting.subscribe((starting) => {
      if (!starting) return;
      unsubscribe();
      rig.http.expectNone('api/run');
      reload = draft.reloadScenarios();
    });

    const start = draft.start(options);
    rig.http.expectNone('api/run');
    const reason = draft.previewStart(options.override).startRefusal;
    expect(reason?.code).toBe('scenarios-loading');
    await expect(start).rejects.toMatchObject({ ...reason, outcome: 'refused' });
    rig.http.expectOne(scenarioPath).flush(response);
    await expect(reload).resolves.toMatchObject([{ path: scenario }]);

    const retry = draft.start(options);
    const sent = rig.http.expectOne('api/run');
    expect(sent.request.body).toMatchObject({ file: 'sim.yaml', scenario });
    sent.flush({ instance: 'x', run_id: '55' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '55') });
    await expect(retry).resolves.toMatchObject({ run_id: '55' });
    expect(draft.get().selection.scenario).toBeNull();
    rig.http.expectNone('api/run');
    draft.dispose();
  });

  it('refuses static scenario + start_paused with 0 POST /api/run and recovers when start_paused is cleared or FreeRun is enabled', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, { mode: 'fixed', file: 'a.yaml' });
    const scenario = 'scenarios/modes.yaml';
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', [scenario]));
    await rig.turn();

    // Selecting scenario + start_paused refuses start cleanly without stripping start_paused or clearing selections
    draft.update({ scenario, start_paused: true });
    expect(draft.get().canStart).toBe(false);
    expect(draft.get().startRequest).toBeNull();
    expect(draft.get().startRefusal?.code).toBe('start-paused-with-scenario');
    expect(draft.get().checkRequest?.intent.start_paused).toBe(true);
    await expect(draft.start()).rejects.toMatchObject({
      code: 'start-paused-with-scenario',
      outcome: 'refused',
    });
    expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);

    // Even if a check response arrives, canStart remains false while conflict stands
    const chkP = draft.check();
    rig.http.expectOne('api/check').flush(makeCheckResponse('a.yaml'));
    await chkP;
    expect(draft.get().canStart).toBe(false);
    expect(draft.get().startRefusal?.code).toBe('start-paused-with-scenario');

    // Resolution path A: FreeRun ON keeps scenario stored, strips scenario fields, starts paused
    draft.setFreeRun(true);
    expect(draft.get().canStart).toBe(true);
    expect(draft.get().startRequest?.intent).toMatchObject({ start_paused: true });
    expect(draft.get().startRequest?.intent.scenario).toBeUndefined();
    draft.setFreeRun(false);
    expect(draft.get().canStart).toBe(false);
    expect(draft.get().selection.scenario).toBe(scenario);
    expect(draft.get().selection.start_paused).toBe(true);

    // Resolution path B: turn start_paused OFF -> next start() sends 1 POST /api/run with scenario
    draft.update({ start_paused: false });
    expect(draft.get().canStart).toBe(true);
    const startP = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ file: 'a.yaml', scenario });
    expect((runReq.request.body as Record<string, unknown>)['start_paused']).toBeUndefined();
    runReq.flush({ instance: 'x', run_id: '21' });
    await rig.deliver({
      type: 'session',
      session: summary({ file: 'a.yaml' }, '21'),
      allowed: serverAllowed(2, alreadyRunning),
    });
    expect((await startP).run_id).toBe('21');
    draft.dispose();
  });

  it('atomically clears FILE_SCOPED_FIELDS in server-default mode on A -> B while preserving same-file A -> A', async () => {
    const rig = await harness.open({ ...(harness.app() as object), initial_file: 'a.yaml' });
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, { mode: 'server-default' });
    const scenario = 'scenarios/modes.yaml';
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', [scenario]));
    await rig.turn();

    draft.update({
      variant: 'v1',
      scenario,
      case: 'old',
      params: { gain: 42 },
      after_scenario: 'pause',
      connect: { CAN1: 'vcan0' },
      record_after_fail_ms: 21,
      strict: true,
    });
    draft.stageParameters([{ peer: 'ecu.a', name: 'gain', value: 3 }]);

    // Same-file session update (A -> A): preserves all selections
    await rig.deliver(
      {
        type: 'session',
        session: summary(
          {
            file: 'a.yaml',
            state: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              scenario: null,
            },
          },
          '6',
        ),
      },
      { type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) },
    );
    expect(draft.get().file).toBe('a.yaml');
    expect(draft.get().selection.scenario).toBe(scenario);
    expect(draft.get().selection.case).toBe('old');
    expect(draft.get().selection.params).toEqual({ gain: 42 });
    expect(draft.get().selection.connect).toEqual({ CAN1: 'vcan0' });

    // Capture every subscriber snapshot during A -> B: NEVER observe file='b.yaml' with stale A fields
    const observedOnB: {
      file: string | null;
      scenario: string | null;
      variant: string | null;
      connect: LaunchDraftSnapshot['selection']['connect'];
    }[] = [];
    let startedInSub = false;
    let immediateStartPromise: Promise<unknown> | null = null;
    draft.subscribe((snap) => {
      if (snap.file === 'b.yaml') {
        observedOnB.push({
          file: snap.file,
          scenario: snap.selection.scenario,
          variant: snap.selection.variant,
          connect: snap.selection.connect,
        });
        if (!startedInSub) {
          startedInSub = true;
          // Even an immediate start() inside the A -> B subscriber notification must send clean B without A's fields
          immediateStartPromise = draft.start();
        }
      }
    });

    // External session shifts effective file A -> B (even though B also has scenarios/modes.yaml)
    await rig.deliver(
      {
        type: 'session',
        session: summary(
          {
            file: 'b.yaml',
            state: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              scenario: null,
            },
          },
          '7',
        ),
      },
      { type: 'allowed', run_id: null, allowed: serverAllowed(3, startOk) },
    );
    expect(observedOnB.length).toBeGreaterThan(0);
    for (const obs of observedOnB) {
      expect(obs).toEqual({ file: 'b.yaml', scenario: null, variant: null, connect: {} });
    }
    rig.http
      .expectOne('api/scenarios?file=b.yaml')
      .flush(makeScenariosResponse('b.yaml', [scenario]));
    await rig.turn();

    // Independent fields preserved; all FILE_SCOPED_FIELDS cleared; immediate start() sent clean B request
    expect(draft.get().selection.strict).toBe(true);
    expect(draft.get().selection.record_after_fail_ms).toBe(21);
    expect(draft.get().selection.parameters).toEqual([]);
    const runB = rig.http.expectOne('api/run');
    const bodyB = runB.request.body as Record<string, unknown>;
    expect(bodyB['file']).toBe('b.yaml');
    expect(bodyB['strict']).toBe(true);
    for (const leaked of ['variant', 'scenario', 'case', 'params', 'after_scenario', 'connect']) {
      expect(bodyB[leaked]).toBeUndefined();
    }
    runB.flush({ instance: 'x', run_id: '8' });
    await rig.deliver({
      type: 'session',
      session: summary({ file: 'b.yaml' }, '8'),
      allowed: serverAllowed(4, alreadyRunning),
    });
    await expect(immediateStartPromise).resolves.toMatchObject({ run_id: '8' });
    draft.dispose();
  });

  it('prevents A -> B -> A check from re-joining invalidated A#1 (passed or failed) while preserving same-generation coalescing', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const draft = createLaunchDraft(rig.front, { mode: 'selector', loadScenarios: 'on-demand' });
    rig.http.expectOne('api/configs').flush(makeConfigsResponse(['a.yaml', 'b.yaml']));
    await rig.turn();

    for (const lateResult of ['passed', 'failed'] as const) {
      draft.setFile('a.yaml');
      const first = draft.check().catch((e: unknown) => (e as ActionError).code);
      const oldReq = rig.http.expectOne('api/check');

      // Switch A -> B -> A while A#1 is still in flight
      draft.setFile('b.yaml');
      draft.setFile('a.yaml');
      const second = draft.check(); // fresh: false (default)

      // Flush stale A#1 response: must NOT satisfy A#2 or flip matchesCurrent to true
      oldReq.flush(makeCheckResponse('a.yaml', { result: lateResult, notes: 99 }));
      expect(await first).toBe('draft-changed');
      await rig.turn();

      expect(draft.get().check.status).toBe('loading');
      expect(draft.get().check.matchesCurrent).toBe(false);
      expect(draft.get().check.result).toBeNull();
      await expect(draft.start({ requirePassingCheck: true })).rejects.toMatchObject({
        code: 'check-stale',
        outcome: 'refused',
      });

      // A brand-new POST /api/check is dispatched for A#2
      const freshReq = rig.http.expectOne('api/check');
      freshReq.flush(makeCheckResponse('a.yaml', { result: 'passed', notes: 1 }));
      const resolved = await second;
      expect(resolved.notes).toBe(1);
      expect(draft.get().check.status).toBe('ready');
      expect(draft.get().check.matchesCurrent).toBe(true);
      expect(draft.get().check.result?.notes).toBe(1);
    }

    // Legitimate same-generation coalescing between two live callers on the same Front still shares 1 HTTP check
    const c1 = rig.front.check({}, { file: 'b.yaml' });
    const c2 = rig.front.check({}, { file: 'b.yaml' });
    const sharedReq = rig.http.expectOne('api/check');
    expect(rig.http.requests.filter((r) => r.request.path === 'api/check')).toHaveLength(0);
    sharedReq.flush(makeCheckResponse('b.yaml', { notes: 7 }));
    expect((await c1).notes).toBe(7);
    expect((await c2).notes).toBe(7);

    draft.dispose();
  });

  it('aborts disconnectMonitorAndStart with draft-changed if another Run on the same file drifts if_current (null -> 7), then recovers on fresh start', async () => {
    const rig = await harness.open();
    const monitorBlocked = refusal('can-monitor-active', 'external CAN monitor is active');
    await rig.deliver(helloMsg({ allowed: serverAllowed(1, monitorBlocked) }), {
      type: 'synced',
      run_id: null,
      last_seq: 0,
    });

    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });

    const p = draft.disconnectMonitorAndStart({ monitorTimeoutMs: 1000 }).catch((e: unknown) => e);
    const stopReq = rig.http.expectOne('api/can-monitor/stop');

    // While awaiting stopCanMonitor(), another Run ('7') on the SAME file finishes (if_current drifts null -> '7')
    await rig.deliver(
      {
        type: 'session',
        session: summary(
          {
            file: 'sim-a.yaml',
            state: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              scenario: null,
            },
          },
          '7',
        ),
      },
      { type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) },
    );

    await expect(p).resolves.toMatchObject({ code: 'draft-changed', outcome: 'refused' });
    stopReq.flush({ instance: 'x', monitor: null });
    await rig.turn();
    expect(draft.get().launchPhase === 'disconnecting').toBe(false);
    expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);

    // Next fresh start() recovers cleanly and carries the updated if_current { instance: 'x', run_id: '7' }
    const freshStart = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      file: 'sim-a.yaml',
      if_current: { instance: 'x', run_id: '7' },
    });
    runReq.flush({ instance: 'x', run_id: '8' });
    await rig.deliver({
      type: 'session',
      session: summary({ file: 'sim-a.yaml' }, '8'),
      allowed: serverAllowed(3, alreadyRunning),
    });
    expect((await freshStart).run_id).toBe('8');
    draft.dispose();
  });

  it('syncs server-default A -> B before start() or update() called from a front.status listener registered BEFORE createLaunchDraft()', async () => {
    const rig = await harness.open({ ...(harness.app() as object), initial_file: 'a.yaml' });
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const scenario = 'scenarios/modes.yaml';
    let draftRef: ReturnType<typeof createLaunchDraft> | null = null;
    let startedEarly = false;
    let updatedEarly = false;
    let earlyStartP: Promise<unknown> | null = null;

    // Register a front.status listener BEFORE createLaunchDraft() so it runs ahead of draft's onExternalUpdate
    const stopEarlyStatus = rig.front.status.subscribe((st) => {
      if (draftRef && st.file === 'b.yaml' && !startedEarly) {
        startedEarly = true;
        earlyStartP = draftRef.start();
      } else if (draftRef && st.file === 'c.yaml' && !updatedEarly) {
        updatedEarly = true;
        draftRef.update({ variant: 'v2-for-c' });
      }
    });

    const draft = createLaunchDraft(rig.front, { mode: 'server-default' });
    draftRef = draft;
    rig.http
      .expectOne('api/scenarios?file=a.yaml')
      .flush(makeScenariosResponse('a.yaml', [scenario]));
    await rig.turn();

    draft.update({
      variant: 'v1',
      scenario,
      case: 'old',
      params: { gain: 42 },
      connect: { CAN1: 'vcan0' },
      strict: true,
    });
    draft.stageParameters([{ peer: 'ecu.a', name: 'gain', value: 5 }]);

    // Shift effective file A -> B: pre-registered listener calls draft.start() synchronously BEFORE draft's listener runs
    await rig.deliver(
      {
        type: 'session',
        session: summary(
          {
            file: 'b.yaml',
            state: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              scenario: null,
            },
          },
          '7',
        ),
      },
      { type: 'allowed', run_id: null, allowed: serverAllowed(2, startOk) },
    );

    const runReq = rig.http.expectOne('api/run');
    const body = runReq.request.body as Record<string, unknown>;
    expect(body['file']).toBe('b.yaml');
    expect(body['strict']).toBe(true);
    for (const leaked of ['variant', 'scenario', 'case', 'params', 'connect']) {
      expect(body[leaked]).toBeUndefined();
    }
    expect(draft.get().selection.parameters).toEqual([]);
    runReq.flush({ instance: 'x', run_id: '8' });
    await rig.deliver(
      {
        type: 'session',
        session: summary({ file: 'b.yaml' }, '8'),
      },
      { type: 'allowed', run_id: '8', allowed: serverAllowed(3, alreadyRunning) },
    );
    await expect(earlyStartP).resolves.toMatchObject({ run_id: '8' });

    // Adjacent path: pre-registered listener calls draft.update({ variant: 'v2-for-c' }) on B -> C:
    // B's FILE_SCOPED_FIELDS are cleared first and only C's new variant survives.
    rig.http
      .expectOne('api/scenarios?file=b.yaml')
      .flush(makeScenariosResponse('b.yaml', [scenario]));
    await rig.turn();
    draft.update({ scenario, connect: { CAN2: 'vcan1' } });
    await rig.deliver(
      {
        type: 'session',
        session: summary(
          {
            file: 'c.yaml',
            state: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            result: {
              result: 'stopped',
              end: 'stopped',
              ok: true,
              message: 'stopped',
              scenario: null,
            },
          },
          '9',
        ),
      },
      { type: 'allowed', run_id: null, allowed: serverAllowed(4, startOk) },
    );
    expect(updatedEarly).toBe(true);
    expect(draft.get().file).toBe('c.yaml');
    expect(draft.get().selection.variant).toBe('v2-for-c');
    expect(draft.get().selection.scenario).toBeNull();
    expect(draft.get().selection.connect).toEqual({});

    stopEarlyStatus();
    draft.dispose();
  });

  it('suppresses auto-check, explicit check(), and start() with 0 HTTP while scenario paramInvalid is true, and recovers cleanly (U07)', async () => {
    const scenario = 'scenarios/u07.yaml';
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'selector',
      initialFilePolicy: 'default',
      checkMode: 'auto',
      checkDelayMs: 300,
    });
    const configsReq = rig.http.expectOne('api/configs');
    configsReq.flush(makeConfigsResponse(['sim.yaml']));
    await rig.turn();
    draft.setFile('sim.yaml');
    const scenReq = rig.http.expectOne('api/scenarios?file=sim.yaml');
    scenReq.flush(makeScenariosResponse('sim.yaml', [scenario]));
    await rig.turn();
    await vi.advanceTimersByTimeAsync(300);
    rig.http.expectOne('api/check').flush(makeCheckResponse('sim.yaml'));
    await rig.turn();

    draft.update({ scenario });
    await vi.advanceTimersByTimeAsync(300);
    const initialCheck = rig.http.expectOne('api/check');
    initialCheck.flush(
      makeCheckResponse('sim.yaml', {
        scenario: {
          file: scenario,
          name: 'u07',
          steps: 1,
          params: [{ name: 'count', value: 1, from: 'default' }],
        },
      }),
    );
    await rig.turn();

    // Update to a valid override, then mark paramInvalid BEFORE debounce completes
    draft.update({ params: { count: 900719925474099 } });
    draft.setValidation({ paramInvalid: true });
    await vi.advanceTimersByTimeAsync(600);
    await rig.turn();
    rig.http.expectNone('api/check');

    // Explicit check() and start() both refuse with invalid-scenario-param and 0 HTTP
    await expect(draft.check({ fresh: true })).rejects.toMatchObject({
      code: 'invalid-scenario-param',
      outcome: 'refused',
    });
    await expect(draft.start()).rejects.toMatchObject({
      code: 'invalid-scenario-param',
      outcome: 'refused',
    });
    rig.http.expectNone('api/check');
    rig.http.expectNone('api/run');

    // Recover to valid bound -> auto-check fires with exact value and start succeeds
    draft.update({ params: { count: 9007199254740991 } });
    draft.setValidation({ paramInvalid: false });
    await vi.advanceTimersByTimeAsync(300);
    const recoveredCheck = rig.http.expectOne('api/check');
    expect(recoveredCheck.request.body).toMatchObject({
      file: 'sim.yaml',
      scenario,
      params: { count: 9007199254740991 },
    });
    recoveredCheck.flush(
      makeCheckResponse('sim.yaml', {
        scenario: {
          file: scenario,
          name: 'u07',
          steps: 1,
          params: [{ name: 'count', value: 9007199254740991, from: 'request' }],
        },
      }),
    );
    await rig.turn();

    const startP = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      file: 'sim.yaml',
      scenario,
      params: { count: 9007199254740991 },
    });
    runReq.flush({ instance: 'x', run_id: 'r1' });
    await rig.deliver({ type: 'session', session: summary({}, 'r1') });
    await expect(startP).resolves.toMatchObject({ run_id: 'r1' });

    draft.dispose();
  });

  it('U08 Draft A-plan: separates check-then-edit vs edit-then-check and recovers after fresh check', async () => {
    // 1. Check then edit: stale input refuses stageParameters atomically; fresh check enables re-edit.
    {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const draft = createLaunchDraft(rig.front, {
        mode: 'fixed',
        file: 'sim.yaml',
        checkMode: 'on-demand',
        loadScenarios: 'on-demand',
      });
      const c1 = draft.check();
      rig.http.expectOne('api/check').flush(
        makeCheckResponse('sim.yaml', {
          participants: [
            {
              name: 'Engine',
              required: true,
              enabled: true,
              step_ms: 10,
              status: 'ok',
              variables: [
                { name: 'gain', type: 'integer', causality: 'parameter', builtin: false },
                { name: 'throttle', type: 'real', causality: 'input', builtin: false },
              ],
            },
          ],
        }),
      );
      await c1;

      const before = draft.get();
      expect(() => draft.stageParameters({ 'Engine.gain': 7, 'Engine.throttle': 42 })).toThrowError(
        expect.objectContaining({ code: 'not-parameter', outcome: 'refused' }),
      );
      expect(draft.get()).toBe(before);

      // External ECU definition changed throttle -> parameter; fresh check unlocks re-edit.
      const c2 = draft.check({ fresh: true });
      rig.http.expectOne('api/check').flush(
        makeCheckResponse('sim.yaml', {
          participants: [
            {
              name: 'Engine',
              required: true,
              enabled: true,
              step_ms: 10,
              status: 'ok',
              variables: [
                { name: 'gain', type: 'integer', causality: 'parameter', builtin: false },
                { name: 'throttle', type: 'real', causality: 'parameter', builtin: false },
              ],
            },
          ],
        }),
      );
      await c2;

      draft.stageParameters({ 'Engine.gain': 7, 'Engine.throttle': 42 });
      expect(draft.get().startRequest?.parameters).toEqual([
        { peer: 'Engine', name: 'gain', value: 7 },
        { peer: 'Engine', name: 'throttle', value: 42 },
      ]);
      draft.dispose();
    }

    // 2. Edit first, then stale check (input), then live run has parameter -> start succeeds.
    {
      const rig = await harness.open();
      await rig.deliver(helloMsg(), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });
      const draft = createLaunchDraft(rig.front, {
        mode: 'fixed',
        file: 'sim.yaml',
        checkMode: 'on-demand',
        loadScenarios: 'on-demand',
      });
      draft.update({ start_paused: true });
      draft.stageParameters({ 'Engine.throttle': 42 });

      const c1 = draft.check();
      rig.http.expectOne('api/check').flush(
        makeCheckResponse('sim.yaml', {
          participants: [
            {
              name: 'Engine',
              required: true,
              enabled: true,
              step_ms: 10,
              status: 'ok',
              variables: [{ name: 'throttle', type: 'real', causality: 'input', builtin: false }],
            },
          ],
        }),
      );
      await c1;

      const startP = draft.start({ requirePassingCheck: true });
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: 'r-draft' });
      await rig.deliver({ type: 'session', session: summary({ phase: 'waiting' }, 'r-draft') });
      await rig.deliver(
        harness.event(
          stateEvent(1, {
            phase: 'waiting',
            paused: true,
            holding: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
            time_epoch: 1,
          }),
          'r-draft',
        ),
        {
          type: 'variables',
          run_id: 'r-draft',
          variables: {
            state: 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'Engine',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-Engine',
                connection_id: 1,
                variables: [
                  {
                    name: 'throttle',
                    type: 'real',
                    role: 'parameter',
                    writable: true,
                    builtin: false,
                    unit: '',
                    min: null,
                    max: null,
                    step: null,
                    description: '',
                    enum: null,
                    availability: 'active',
                  },
                ],
              },
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
            operations_open_omitted: 0,
          },
        },
      );
      await rig.turn();
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toMatchObject({ writes: { Engine: { throttle: 42 } } });
      writeReq.flush({ run_id: 'r-draft', operation: 1, all_queued: true });
      expect((await startP).run_id).toBe('r-draft');
      draft.dispose();
    }
  });

  it('U09 Draft: validates start_paused in initial, update, start override, previewStart, and resetRun with 0 premature side effects', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), {
      type: 'synced',
      run_id: null,
      last_seq: null,
    });

    // Initial options: inherited / non-enumerable / self-deleting getter rejected synchronously.
    const inheritedBad = Object.create({ start_paused: 'false' }) as Record<string, unknown>;
    expect(() =>
      createLaunchDraft(rig.front, { mode: 'fixed', file: 'sim.yaml', initial: inheritedBad }),
    ).toThrowError(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));

    const nonEnumBad: Record<string, unknown> = {};
    Object.defineProperty(nonEnumBad, 'start_paused', { value: null, enumerable: false });
    expect(() =>
      createLaunchDraft(rig.front, { mode: 'fixed', file: 'sim.yaml', initial: nonEnumBad }),
    ).toThrowError(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));

    let initReads = 0;
    const selfDelInit: Record<string, unknown> = {};
    Object.defineProperty(selfDelInit, 'start_paused', {
      configurable: true,
      enumerable: true,
      get() {
        initReads += 1;
        delete selfDelInit['start_paused'];
        return 'false';
      },
    });
    expect(() =>
      createLaunchDraft(rig.front, { mode: 'fixed', file: 'sim.yaml', initial: selfDelInit }),
    ).toThrowError(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
    expect(initReads).toBe(1);

    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      checkMode: 'on-demand',
      loadScenarios: 'on-demand',
      initial: { start_paused: true },
    });
    expect(draft.get().selection.start_paused).toBe(true);

    // update: undefined inherits current selection; non-boolean throws and leaves state unchanged.
    draft.update({ start_paused: undefined });
    expect(draft.get().selection.start_paused).toBe(true);
    const snapBefore = draft.get();
    for (const bad of ['false', 'true', null, 0, 1, [], {}]) {
      expect(() => draft.update({ start_paused: bad as boolean })).toThrowError(
        expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }),
      );
      expect(draft.get()).toBe(snapBefore);
    }

    // previewStart & start override: absent inherits true; explicit undefined resets to false; null/'false' rejected.
    expect(draft.previewStart({}).selection.start_paused).toBe(true);
    expect(draft.previewStart({ start_paused: undefined }).selection.start_paused).toBe(false);
    for (const bad of [null, 'false', 1, [], {}]) {
      const prev = draft.previewStart({ start_paused: bad as boolean });
      expect(prev.canStart).toBe(false);
      expect(prev.startRefusal?.code).toBe('invalid-argument');
      await expect(
        draft.start({ override: { start_paused: bad as boolean } }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    }
    rig.http.expectNone('api/run');
    rig.http.expectNone('api/check');

    // Start a real run so resetRun can be tested.
    const startedP = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect((runReq.request.body as Record<string, unknown>)['start_paused']).toBe(true);
    runReq.flush({ instance: 'x', run_id: 'r-reset' });
    await rig.deliver({ type: 'session', session: summary({ phase: 'running' }, 'r-reset') });
    await startedP;

    // resetRun rejects invalid start_paused BEFORE check, stop, or start (0 HTTP).
    for (const bad of ['false', null, 1, [], {}]) {
      await expect(
        draft.resetRun({ instance: 'x', run_id: 'r-reset' }, { start_paused: bad as boolean }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    }
    rig.http.expectNone('api/check');
    rig.http.expectNone('api/stop');
    rig.http.expectNone('api/run');
    draft.dispose();
  });
});
