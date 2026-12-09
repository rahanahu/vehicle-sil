import type { RetainedTimelineSummary } from './index';
import {
  alreadyRunning,
  defaultRuntime,
  serverAllowed,
  startOk,
  summary,
  useFrontHarness,
} from './testing/front-harness';

function makeTimeline(
  runId: string,
  overrides: Partial<RetainedTimelineSummary> = {},
): RetainedTimelineSummary {
  return {
    run_id: runId,
    timeline_url: `api/timeline/${runId}`,
    file: 'sim.yaml',
    variant: null,
    scenario: 'scenarios/a.yaml',
    scenario_name: 'Scenario A',
    case: null,
    params: null,
    status: 'passed',
    started_at: '2026-01-01T00:00:00.000Z',
    ended_at: '2026-01-01T00:00:01.000Z',
    ended_sim_ms: 500,
    has_can_log: false,
    ...overrides,
  };
}

describe('front.timelines and low.session.timelines', () => {
  const harness = useFrontHarness();

  it('exposes low.session.timelines directly, populates from hello, and preserves across intermediate session frames', async () => {
    const rig = await harness.open();
    expect(rig.front.timelines).toBe(rig.front.low.session.timelines);
    expect(rig.front.timelines.get()).toEqual([]);

    const t1 = makeTimeline('1', { status: 'failed', has_can_log: true });
    await rig.deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'inst-a',
        session: null,
        allowed: serverAllowed(1, startOk),
        replay: null,
        runtime: defaultRuntime,
        timelines: [t1],
      },
      { type: 'synced', run_id: null, last_seq: null },
    );
    expect(rig.front.timelines.get()).toEqual([t1]);

    // Intermediate running `session` frame omits `timelines` -> must preserve [t1] without notifying.
    const seen: (readonly RetainedTimelineSummary[])[] = [];
    const unsub = rig.front.timelines.subscribe((list) => seen.push(list));
    await rig.deliver({
      type: 'session',
      session: summary({ state: 'running', allowed: serverAllowed(2, alreadyRunning) }, '2'),
    });
    expect(rig.front.timelines.get()).toEqual([t1]);
    expect(seen).toEqual([]);

    // Reconnect / instance switch hello with empty timelines replaces the list.
    await rig.deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'inst-b',
        session: null,
        allowed: serverAllowed(3, startOk),
        replay: null,
        runtime: defaultRuntime,
        timelines: [],
      },
      { type: 'synced', run_id: null, last_seq: null },
    );
    expect(rig.front.timelines.get()).toEqual([]);
    expect(seen).toEqual([[]]);
    unsub();
  });

  it('notifies timelines before session/status on ended frames so run.done() and status subscribers see updated timelines atomically', async () => {
    const rig = await harness.running();
    const t1 = makeTimeline('1', {
      status: 'passed',
      ended_sim_ms: 0,
      params: { gain: 2 },
    });

    const order: string[] = [];
    let timelinesAtSession: readonly RetainedTimelineSummary[] = [];
    let timelinesAtStatus: readonly RetainedTimelineSummary[] = [];
    const unsubTl = rig.front.timelines.subscribe(() => {
      order.push('timelines');
    });
    const unsubSess = rig.front.low.session.session.subscribe((s) => {
      if (s?.state === 'ended') {
        order.push('session');
        timelinesAtSession = rig.front.timelines.get();
      }
    });
    const unsubStatus = rig.front.status.subscribe((st) => {
      if (st.run === 'ended') {
        order.push('status');
        timelinesAtStatus = rig.front.timelines.get();
      }
    });

    const donePromise = rig.front.run.done();
    await rig.deliver({
      type: 'session',
      session: summary(
        {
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
          allowed: serverAllowed(4, startOk),
          timeline_url: 'api/timeline/1',
          result: {
            vehicle_sil_run: 1,
            ok: true,
            result: 'passed',
            end: 'completed',
            message: 'ok',
            participants: [],
          },
        },
        '1',
      ),
      timelines: [t1],
    });

    const result = await donePromise;
    expect(result.ok).toBe(true);
    // `notifyTimelines()` fires strictly before `notifySession()` (which triggers `front.status` then later session listeners).
    expect(order).toEqual(['timelines', 'status', 'session']);
    expect(timelinesAtSession).toEqual([t1]);
    expect(timelinesAtStatus).toEqual([t1]);
    expect(rig.front.timelines.get()).toEqual([t1]);

    // Ended session frame with explicit empty list clears retained timelines.
    await rig.deliver({
      type: 'session',
      session: summary({ state: 'ended', allowed: serverAllowed(5, startOk) }, '2'),
      timelines: [],
    });
    expect(rig.front.timelines.get()).toEqual([]);

    unsubTl();
    unsubSess();
    unsubStatus();
  });

  it('softly skips malformed timeline entries without closing or restarting the WebSocket', async () => {
    const rig = await harness.open();
    const valid = makeTimeline('2', { status: 'ended', scenario: null, scenario_name: null });
    await rig.deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'inst-a',
        session: null,
        allowed: serverAllowed(1, startOk),
        replay: null,
        runtime: defaultRuntime,
        timelines: [{ run_id: '' }, valid, 'junk'],
      },
      { type: 'synced', run_id: null, last_seq: null },
    );
    expect(rig.front.status.get().link).toBe('online');
    expect(rig.front.timelines.get()).toEqual([valid]);
  });
});
