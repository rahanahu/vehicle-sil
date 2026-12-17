import { ActionError } from './front-types';
import { createLaunchDraft } from './launch-draft';
import type { RealTimeLockInfo } from './launch-draft-rules';
import { createSpeedPreference } from './speed-preference';
import {
  alreadyRunning,
  defaultRuntime,
  helloMsg,
  launcherAllowed,
  ok,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
} from './testing/front-harness';
import { Writable } from './values';

describe('createSpeedPreference', () => {
  const harness = useFrontHarness();

  it('uses the first received speed even if the run ends in that same batch', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const pref = createSpeedPreference(rig.front, { initialPreferred: 2 });
    await rig.deliver(
      { type: 'session', session: summary({ launcher_state: stateEvent(1, { speed: 3 }) }) },
      {
        type: 'session',
        session: summary({
          state: 'ended',
          result: {
            result: 'stopped',
            end: 'stopped',
            ok: true,
            message: 'stopped',
            scenario: null,
          },
        }),
        allowed: serverAllowed(3, startOk),
      },
    );
    expect(pref.preferred.get()).toBe(3);
    pref.dispose();
  });

  it('retains the target speed across runs independently of observed speed', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const pref = createSpeedPreference(rig.front);
    expect(pref.get().preferred).toBeNull();
    expect(pref.get().effective).toBe(1);
    expect(pref.get().realTimeLock).toBeNull();

    // Confirmed target and observed progress describe different quantities.
    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(1, { speed: 3 }), time: timeEvent(12, 100) }),
      allowed: serverAllowed(2, alreadyRunning),
    });
    expect(pref.get()).toMatchObject({ preferred: 3, effective: 3, actual: 1 });

    await rig.deliver({
      type: 'session',
      session: summary({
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
      }),
      allowed: serverAllowed(3, startOk),
    });
    expect(rig.front.status.get().run).toBe('ended');
    expect(pref.get()).toMatchObject({ preferred: 3, effective: 3, actual: null });

    // Setting preferred while idle sends 0 POST api/time and updates effective
    await pref.set(2);
    expect(rig.http.requests.length).toBe(0);
    expect(pref.get().preferred).toBe(2);
    expect(pref.get().effective).toBe(2);
    expect(pref.preferred.get()).toBe(2);

    pref.dispose();
  });

  it.each([null, 2])(
    'retains the final target in an end batch (previous speed %s) without replaying it',
    async (speed) => {
      const rig = await harness.running(stateEvent(1, { speed }));
      const pref = createSpeedPreference(rig.front, { initialPreferred: 2 });
      await rig.deliver(harness.event(stateEvent(2, { speed: 1e9 })));
      expect(pref.get()).toMatchObject({ preferred: 2, effective: speed });
      await rig.deliver(harness.event(stateEvent(3, { speed: 3 })), {
        type: 'session',
        session: summary({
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
        }),
        allowed: serverAllowed(3, startOk),
      });
      expect(pref.get()).toMatchObject({ preferred: 3, effective: 3, actual: null });
      await pref.set(5);
      await rig.deliver(harness.event(stateEvent(4, { speed: 9 })));
      expect(pref.get().preferred).toBe(5);
      pref.dispose();
    },
  );

  it('validates speed against limits before sending and forwards setSpeed when active', async () => {
    const rig = await harness.running(stateEvent(1, { speed: 1 }));
    const pref = createSpeedPreference(rig.front);

    // Active launcherAllowed in front-harness has min: 0.5, max: 100
    await expect(pref.set(0.1)).rejects.toMatchObject({
      code: 'invalid-speed',
      outcome: 'refused',
    });
    await expect(pref.set(1000)).rejects.toMatchObject({
      code: 'invalid-speed',
      outcome: 'refused',
    });
    await expect(pref.set(-1)).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    expect(rig.http.requests.length).toBe(0);
    expect(pref.get().preferred).toBe(1);

    // Only a confirmed state updates the displayed and retained target.
    const pending = pref.set(5);
    const req = rig.http.expectOne('api/time');
    expect(req.request.body).toMatchObject({ command: 'speed', value: 5 });
    expect(pref.get()).toMatchObject({ preferred: 1, effective: 1 });
    req.flush({
      run_id: '1',
      command: { command: 'speed' },
      decision: {
        accepted: true,
        command: 'speed',
        id: 1,
        seq: 60,
        reason: null,
        message: null,
      },
    });
    await pending;
    expect(pref.get()).toMatchObject({ preferred: 1, effective: 1 });
    await rig.deliver(harness.event(stateEvent(2, { speed: 5 })));
    expect(pref.get()).toMatchObject({ preferred: 5, effective: 5 });

    pref.setPreferred(null);
    expect(pref.get().preferred).toBe(5);
    pref.dispose();
  });

  it('tracks a paused run’s observed target and ignores older and replaced run states', async () => {
    const rig = await harness.running(stateEvent(1, { speed: 3 }));
    const pref = createSpeedPreference(rig.front);
    await rig.deliver(harness.event(stateEvent(3, { paused: true, speed: 'max' })));
    expect(pref.get()).toMatchObject({ preferred: 'max', effective: 'max', actual: null });
    await rig.deliver(harness.event(stateEvent(2, { paused: true, speed: 4 })));
    expect(pref.get()).toMatchObject({ preferred: 'max', effective: 'max', actual: null });

    await rig.deliver(
      { type: 'session', session: summary({ launcher_state: null }, '2') },
      harness.event(stateEvent(4, { speed: 5 }), '1'),
    );
    expect(pref.get()).toMatchObject({ preferred: 'max', effective: null, actual: null });
    await rig.deliver(harness.event(stateEvent(5, { speed: 2.75 }), '2'));
    expect(pref.get()).toMatchObject({ preferred: 2.75, effective: 2.75 });
    pref.dispose();
  });

  it('surfaces realTimeLock when idle via bindIdleCheck and when active via controls.speed without cycling LaunchDraft', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const pref = createSpeedPreference(rig.front, { initialPreferred: 4 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: pref.preferred,
    });
    const unbind = pref.bindIdleCheck(draft);

    // Initially unlocked: startRequest carries speed: 4
    expect(pref.get().preferred).toBe(4);
    expect(pref.get().effective).toBe(4);
    expect(pref.get().realTimeLock).toBeNull();
    expect(draft.get().startRequest?.intent.speed).toBe(4);

    // Connect external bus -> draft derives realTimeLock -> SpeedPreference shows effective: 1 & reason,
    // preserves preferred: 4, and draft omits speed without any cycle!
    draft.setConnect('CAN1', 'vcan0');
    expect(draft.get().check.timeLock).toEqual({ locked: true, because: ['CAN1'] });
    expect(draft.get().checkRequest?.intent.speed).toBeUndefined();
    expect(draft.get().startRequest?.intent.speed).toBeUndefined();
    expect(pref.get().preferred).toBe(4);
    expect(pref.get().effective).toBe(1);
    expect(pref.get().realTimeLock).toEqual({
      locked: true,
      because: ['CAN1'],
      reason: { code: 'outside-real-time', message: 'real-time lock active (CAN1)' },
    });

    // Changing preferred while locked preserves preference and triggers 0 extra draft revisions
    const revBefore = draft.get().revision;
    await pref.set(8);
    expect(pref.get().preferred).toBe(8);
    expect(pref.get().effective).toBe(1);
    expect(draft.get().revision).toBe(revBefore);
    expect(draft.get().startRequest?.intent.speed).toBeUndefined();

    // Removing connect restores preferred (8) into startRequest immediately
    draft.setConnect('CAN1', 'none');
    expect(pref.get().effective).toBe(8);
    expect(pref.get().realTimeLock).toBeNull();
    expect(draft.get().startRequest?.intent.speed).toBe(8);

    // Unbind clears idle lock binding
    const lockCell = new Writable<RealTimeLockInfo | null>({ locked: true, because: ['Bridge'] });
    const unbindCell = pref.bindIdleCheck(lockCell);
    expect(pref.get().effective).toBe(1);
    expect(pref.get().realTimeLock?.locked).toBe(true);
    unbind(); // stale unbind for draft must not clear lockCell
    expect(pref.get().realTimeLock?.locked).toBe(true);
    unbindCell();
    expect(pref.get().effective).toBe(8);
    expect(pref.get().realTimeLock).toBeNull();

    // Active run with outside-real-time launcher refusal surfaces active realTimeLock
    await rig.deliver({
      type: 'session',
      session: summary({
        launcher_state: stateEvent(
          2,
          { speed: 1 },
          {
            speed: {
              ...refusal('outside-real-time', 'locked to real time'),
              min: 1,
              max: 1,
            },
          },
        ),
      }),
      allowed: serverAllowed(4, alreadyRunning),
    });
    expect(pref.get().effective).toBe(1);
    expect(pref.get().preferred).toBe(1);
    expect(pref.get().realTimeLock).toEqual({
      locked: true,
      because: [],
      reason: { code: 'outside-real-time', message: 'locked to real time' },
    });
    // Active limits min===max===1 -> fastest=false -> rejecting 'max'
    await expect(pref.set('max')).rejects.toMatchObject({
      code: 'invalid-speed',
      outcome: 'refused',
    });

    draft.dispose();
    pref.dispose();
  });

  it('rejects set() with closed and no-ops mutators after dispose without closing front', async () => {
    const rig = await harness.open();
    await rig.deliver(
      helloMsg({
        session: null,
        allowed: serverAllowed(1, startOk),
        runtime: defaultRuntime,
      }),
      { type: 'synced', run_id: null, last_seq: 0 },
    );

    const pref = createSpeedPreference(rig.front, { initialPreferred: 2 });
    pref.dispose();
    expect(pref.get().disposed).toBe(true);

    // Mutators no-op after dispose
    pref.setPreferred(null);
    expect(pref.get().preferred).toBe(2);
    const unbind = pref.bindIdleCheck(
      new Writable<RealTimeLockInfo | null>({ locked: true, because: ['X'] }),
    );
    unbind();

    // Async set rejects with ActionError('closed', ..., 'refused')
    await expect(pref.set(3)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionError && err.code === 'closed' && err.outcome === 'refused',
    );

    // Front remains online and functional
    expect(rig.front.status.get().link).toBe('online');
    expect(launcherAllowed().speed).toMatchObject(ok);
  });

  it.each(['refusal', 'ended before confirmation'])(
    'retains the last target through %s without publishing the requested speed',
    async (outcome) => {
      const rig = await harness.running(stateEvent(1, { speed: 2 }));
      const pref = createSpeedPreference(rig.front);
      const changes: unknown[] = [];
      pref.preferred.subscribe((speed) => changes.push(speed));

      const request = pref.set(5);
      const http = rig.http.expectOne('api/time');
      http.flush({
        run_id: '1',
        command: { command: 'speed' },
        decision: {
          accepted: outcome !== 'refusal',
          command: 'speed',
          id: 1,
          seq: 60,
          reason: outcome === 'refusal' ? 'refused' : null,
          message: null,
        },
      });
      if (outcome === 'refusal')
        await expect(request).rejects.toMatchObject({ outcome: 'refused' });
      else await request;
      await rig.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: { ...summary().launcher, running: false, process_alive: false, exit_code: 0 },
          allowed: serverAllowed(4, startOk),
          result: {
            result: 'stopped',
            end: 'stopped',
            ok: true,
            message: 'stopped',
            scenario: null,
          },
        }),
        allowed: serverAllowed(3, startOk),
      });
      expect(rig.front.status.get().run).toBe('ended');
      expect(pref.get()).toMatchObject({ preferred: 2, effective: 2, actual: null });
      expect(changes).toEqual([]);
      rig.http.expectNone('api/time');
      pref.dispose();
    },
  );

  it('surfaces active real-time lock when speed.ok=true (min=max=1) and pause/step/run_until are refused outside-real-time, and clears on time_policy free or ended', async () => {
    const locked = refusal('outside-real-time', 'this run keeps to real time');
    const rig = await harness.running(
      stateEvent(
        1,
        { speed: 1 },
        {
          pause: locked,
          step: { ...locked, min_ms: 10, max_ms: 5000 },
          run_until: locked,
          speed: { ok: true, reason: null, message: null, caution: null, min: 1, max: 1 },
        },
      ),
    );
    const pref = createSpeedPreference(rig.front, { initialPreferred: 4 });
    expect(pref.get().realTimeLock).toEqual({
      locked: true,
      because: [],
      reason: { code: 'outside-real-time', message: 'this run keeps to real time' },
    });
    expect(pref.get().effective).toBe(1);
    expect(pref.get().preferred).toBe(1);

    // Free time policy caution (outside-not-real-time) is NOT reported as locked
    const caution = { code: 'outside-not-real-time', message: 'free time with external bridge' };
    await rig.deliver(
      harness.event(
        stateEvent(
          2,
          { speed: 2 },
          {
            pause: { ok: true, reason: null, message: null, caution },
            step: { ok: true, reason: null, message: null, caution, min_ms: 1, max_ms: 5000 },
            run_until: { ok: true, reason: null, message: null, caution },
            speed: { ok: true, reason: null, message: null, caution, min: 0.5, max: 100 },
          },
        ),
      ),
    );
    expect(pref.get().realTimeLock).toBeNull();
    expect(pref.get().effective).toBe(2);

    // The most recent confirmed target survives the end of the run.
    await rig.deliver({
      type: 'session',
      session: summary({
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
        result: { result: 'stopped', end: 'stopped', ok: true, message: 'stopped', scenario: null },
      }),
      allowed: serverAllowed(3, startOk),
    });
    expect(pref.get().realTimeLock).toBeNull();
    expect(pref.get().effective).toBe(2);
    pref.dispose();
  });

  it('ignores stale unbind from an earlier bindIdleCheck() on the same source without leaking subscriptions', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const pref = createSpeedPreference(rig.front, { initialPreferred: 4 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'a.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: pref.preferred,
    });
    draft.setConnect('CAN1', 'vcan0');

    const unbindA = pref.bindIdleCheck(draft);
    const unbindB = pref.bindIdleCheck(draft);
    expect(pref.get().effective).toBe(1);
    expect(pref.get().realTimeLock?.locked).toBe(true);

    // Calling stale unbindA must NOT detach binding B or drop the lock display
    unbindA();
    expect(pref.get().effective).toBe(1);
    expect(pref.get().realTimeLock?.locked).toBe(true);

    // Binding B still reacts to draft updates
    draft.setConnect('CAN1', 'none');
    expect(pref.get().effective).toBe(4);
    expect(pref.get().realTimeLock).toBeNull();
    draft.setConnect('CAN1', 'vcan0');
    expect(pref.get().effective).toBe(1);

    // Calling active unbindB cleanly unsubscribes and clears lock display
    unbindB();
    expect(pref.get().effective).toBe(4);
    expect(pref.get().realTimeLock).toBeNull();

    draft.dispose();
    pref.dispose();
  });

  it('keeps the confirmed real-time target after ending and unlocking', async () => {
    const locked = refusal('outside-real-time', 'only 1x');
    const rig = await harness.running(
      stateEvent(
        1,
        { speed: 1 },
        {
          pause: locked,
          step: { ...locked, min_ms: 10, max_ms: 5000 },
          run_until: locked,
          speed: { ok: true, reason: null, message: null, caution: null, min: 1, max: 1 },
        },
      ),
    );
    const pref = createSpeedPreference(rig.front);

    // Idle-only changes cannot replace the confirmed target of an active run.
    pref.setPreferred(5);
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);
    expect(pref.get().preferred).toBe(1);
    expect(pref.preferred.get()).toBe(1);
    expect(pref.get().effective).toBe(1);

    pref.setPreferred(null);
    expect(pref.get().preferred).toBe(1);
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);

    await rig.deliver({
      type: 'session',
      session: summary({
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
        result: { result: 'stopped', end: 'stopped', ok: true, message: 'stopped', scenario: null },
      }),
      allowed: serverAllowed(3, startOk),
    });
    expect(pref.get().effective).toBe(1);
    await pref.set(2.75);
    expect(pref.get().effective).toBe(2.75);
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);

    pref.dispose();
  });
});
