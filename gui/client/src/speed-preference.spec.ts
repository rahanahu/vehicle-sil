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

  it('computes idle effective speed from preferred/default/realTimeLock and NEVER reads front.clock.speed while idle', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const pref = createSpeedPreference(rig.front);
    expect(pref.get().preferred).toBeNull();
    expect(pref.get().effective).toBe(1);
    expect(pref.get().realTimeLock).toBeNull();

    // Start a run at speed 4, then end it — front.clock may retain last speed, idle effective must NOT leak it
    await rig.deliver(
      {
        type: 'session',
        session: summary({ launcher_state: stateEvent(1, { speed: 4 }) }),
        allowed: serverAllowed(2, alreadyRunning),
      },
      harness.event(timeEvent(2, 100)),
    );
    expect(pref.get().preferred).toBeNull();
    expect(pref.get().effective).toBe(4);

    // Run ends (idle again) -> effective drops back to default (1), NOT clock.speed (4), and preferred stays null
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
    expect(pref.get().effective).toBe(1);
    expect(pref.get().preferred).toBeNull();

    // Setting preferred while idle sends 0 POST api/time and updates effective
    await pref.set(2);
    expect(rig.http.requests.length).toBe(0);
    expect(pref.get().preferred).toBe(2);
    expect(pref.get().effective).toBe(2);
    expect(pref.preferred.get()).toBe(2);

    pref.dispose();
  });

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
    expect(pref.get().preferred).toBeNull();

    // Valid active set updates preferred AND sends POST api/time
    const pending = pref.set(5);
    const req = rig.http.expectOne('api/time');
    expect(req.request.body).toMatchObject({ command: 'speed', value: 5 });
    expect(pref.get().preferred).toBe(5);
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

    // Preserved across clear-less transitions; clear() explicitly resets preferred
    pref.clear();
    expect(pref.get().preferred).toBeNull();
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
    expect(pref.get().preferred).toBe(8);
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
    pref.clear();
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

  it('does not dispatch POST api/time if a subscriber disposes or supersedes during commitAll() in set()', async () => {
    const rig = await harness.running(stateEvent(1, { speed: 1 }));
    const pref = createSpeedPreference(rig.front);
    pref.subscribe((view) => {
      if (view.preferred === 2) {
        pref.dispose();
      }
    });

    await expect(pref.set(2)).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);

    // Supersede inside subscriber: inner set(4) dispatches value 4, outer set(2) sends 0 stale requests
    const pref2 = createSpeedPreference(rig.front);
    let innerPromise: Promise<void> | null = null;
    pref2.subscribe((view) => {
      if (view.preferred === 2 && innerPromise === null) {
        innerPromise = pref2.set(4);
      }
    });
    const outerPromise = pref2.set(2);
    await expect(outerPromise).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
    const req = rig.http.expectOne('api/time');
    expect(req.request.body).toMatchObject({ command: 'speed', value: 4 });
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
    await innerPromise;
    pref2.dispose();
  });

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
    expect(pref.get().preferred).toBe(4);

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

    // Run ends -> active lock cleared, idle effective restores preferred (4)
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
    expect(pref.get().effective).toBe(4);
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

  it('separates setPreferred() persistence (0 POST /api/time even while active or locked) from explicit live set()', async () => {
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

    // Restoring or saving next-run preferred speed while a locked run is active sends 0 POST /api/time
    // and preserves live effective speed (1)
    pref.setPreferred(5);
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);
    expect(pref.get().preferred).toBe(5);
    expect(pref.preferred.get()).toBe(5);
    expect(pref.get().effective).toBe(1);

    pref.setPreferred(null);
    expect(pref.get().preferred).toBeNull();
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);

    expect(() => pref.setPreferred(-2)).toThrow(ActionError);

    // Setting preferred=2, then run ends -> idle effective reflects saved preference (2) with 0 POST /api/time
    pref.setPreferred(2);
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
    expect(pref.get().effective).toBe(2);
    expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);

    pref.dispose();
  });
});
