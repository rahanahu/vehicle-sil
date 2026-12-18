import { getLowClient } from './front-low';
import { normalizeSameOriginTimelinePath } from './front-artifacts';
import { ActionError } from './front-types';
import { type CloseWaitHook, withAbortSignal } from './front-wait';
import type { RetainedTimelineSummary } from './index';
import {
  alreadyRunning,
  helloMsg,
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

  it('reflects low.session.timelines, populates from hello, and preserves across intermediate session frames', async () => {
    const rig = await harness.open();
    expect(rig.front.timelines.get()).toBe(getLowClient(rig.front).session.timelines.get());
    expect(rig.front.timelines.get()).toEqual([]);

    const t1 = makeTimeline('1', { status: 'failed', has_can_log: true });
    await rig.deliver(
      helloMsg({ instance: 'inst-a', allowed: serverAllowed(1, startOk), timelines: [t1] }),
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
      helloMsg({ instance: 'inst-b', allowed: serverAllowed(3, startOk), timelines: [] }),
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
    const unsubSess = getLowClient(rig.front).session.session.subscribe((s) => {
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

    const run = rig.front.run.current();
    expect(run).not.toBeNull();
    const donePromise = run!.done();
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
      helloMsg({
        instance: 'inst-a',
        allowed: serverAllowed(1, startOk),
        timelines: [{ run_id: '' }, valid, 'junk'],
      }),
      { type: 'synced', run_id: null, last_seq: null },
    );
    expect(rig.front.status.get().link).toBe('online');
    expect(rig.front.timelines.get()).toEqual([valid]);
  });
});

describe('front-artifacts: normalizeSameOriginTimelinePath', () => {
  const baseUrl = 'http://127.0.0.1:8765/';

  it('normalizes valid relative and leading-slash timeline paths', () => {
    expect(normalizeSameOriginTimelinePath('api/timeline/run-1', baseUrl)).toBe(
      'api/timeline/run-1',
    );
    expect(normalizeSameOriginTimelinePath('/api/timeline/run-2?fmt=json', baseUrl)).toBe(
      'api/timeline/run-2?fmt=json',
    );
    expect(normalizeSameOriginTimelinePath('  api/timeline/run-3  ', baseUrl)).toBe(
      'api/timeline/run-3',
    );
  });

  it.each([
    '',
    '   ',
    '/',
    '//evil.example/api/timeline/1',
    '///evil.example/api/timeline/1',
    'https://evil.example/api/timeline/1',
    'http://127.0.0.1:8765/api/timeline/1',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '/ https://evil.example/api/timeline/1',
    '/http://evil.example/api/timeline/1',
    '\\\\evil.example\\share',
    'api/timeline/run-1\\..\\secret',
    'api/timeline/run-1\nX-Injected: 1',
    'api/timeline/run-1\r\n',
    'api/timeline/run-1\u0000',
    'api/timeline/run-1\u007f',
  ])('rejects cross-origin, scheme, control-char, or empty path %j', (raw) => {
    let caught: unknown;
    try {
      normalizeSameOriginTimelinePath(raw, baseUrl);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionError);
    expect(caught).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
  });

  it('rejects when baseUrl is not a valid URL', () => {
    expect(() => normalizeSameOriginTimelinePath('api/timeline/1', 'not-a-url')).toThrow(
      ActionError,
    );
  });
});

describe('front-wait: withAbortSignal with CloseWaitHook', () => {
  const makeHook = () => {
    let closed = false;
    const cancelers = new Set<() => void>();
    const hook: CloseWaitHook = {
      isClosed: () => closed,
      register: (cancel) => {
        cancelers.add(cancel);
        return () => cancelers.delete(cancel);
      },
      error: () => new ActionError('closed', 'closed while waiting', 'unknown'),
    };
    return {
      hook,
      cancelers,
      close: () => {
        closed = true;
        for (const cancel of [...cancelers]) cancel();
        cancelers.clear();
      },
    };
  };

  it('rejects immediately when CloseWaitHook is already closed and swallows late promise errors', async () => {
    const { hook, close } = makeHook();
    close();
    const lateReject = Promise.reject(new Error('late'));
    await expect(withAbortSignal(lateReject, undefined, hook)).rejects.toMatchObject({
      code: 'closed',
      outcome: 'unknown',
    });
  });

  it('cancels a pending promise when close() fires and unregisters on normal settlement', async () => {
    const first = makeHook();
    const neverSettled = new Promise<number>(() => undefined);
    const pending = withAbortSignal(neverSettled, undefined, first.hook);
    expect(first.cancelers.size).toBe(1);
    first.close();
    await expect(pending).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
    expect(first.cancelers.size).toBe(0);

    const second = makeHook();
    const resolved = await withAbortSignal(Promise.resolve(42), undefined, second.hook);
    expect(resolved).toBe(42);
    expect(second.cancelers.size).toBe(0);
  });
});
