import {
  CheckResult,
  LauncherEvent,
  RunResult,
  SessionSummary,
  readLauncherEvent,
} from './protocol';
import {
  MAX_LOG_LINES,
  MAX_LOG_LINES_PER_SOURCE,
  MAX_PROBLEMS,
  addProblem,
  applyEvents,
  applySummary,
  addDropped,
  isLauncherAlive,
  isLauncherFinishing,
  isRunActive,
  isScenarioHandedOver,
  isScenarioRunning,
  isSessionRunning,
  runOutcome,
  sessionFromSummary,
} from './session-state';

const defaultAllowed = {
  start: { ok: false, reason: 'already-running', message: 'running' },
  stop: { ok: true, reason: null, message: null },
  force: { ok: false, reason: 'not-stopping', message: 'not stopping' },
  save: { ok: true, reason: null, message: null, caution: null },
};

function summary(extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: '1',
    run_t0_ms: 0,
    file: 'sim.yaml',
    speed: null,
    intent: {},
    state: 'running',
    phase: null,
    stop: 'none',
    last_seq: null,
    last_t_ms: null,
    time: null,
    last_command: null,
    launcher_state: null,
    allowed: defaultAllowed,
    check: null,
    participants: [],
    findings: [],
    result: null,
    launcher: {
      running: true,
      mode: 'cold',
      process_alive: true,
      exit_code: null,
      signal: null,
      silent_s: null,
    },
    log: {},
    problems: [],
    problems_omitted: 0,
    scenario: null,
    timeline_url: null,
    unreadable: [],
    ...extra,
  };
}

const emptySession = () => sessionFromSummary(summary());

/** Builds test events. seq counts from from, in the order given. */
function eventsFrom(from: number, items: Record<string, unknown>[]): LauncherEvent[] {
  return items.map(
    (item, i) => ({ seq: from + i, t_ms: (from + i) * 10, ...item }) as unknown as LauncherEvent,
  );
}

function events(...items: Record<string, unknown>[]): LauncherEvent[] {
  return eventsFrom(0, items);
}

function logs(source: string, count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => ({
    event: 'log',
    source,
    line: `${source} ${i}`,
  }));
}

function check(
  participants: { name: string; enabled?: boolean; required?: boolean; manual?: boolean }[],
) {
  return {
    file: 'sim.yaml',
    result: 'passed',
    errors: 0,
    warnings: 0,
    notes: 0,
    stop_at_ms: 1000,
    participants: participants.map((p) => ({
      name: p.name,
      line: 1,
      required: p.required ?? true,
      enabled: p.enabled ?? true,
      manual: p.manual ?? false,
      step_ms: 10,
      status: p.enabled === false ? 'disabled' : 'described',
      variables: null,
      control: null,
    })),
    networks: [],
    findings: [],
    scenario: null,
  } satisfies CheckResult;
}

const finding = {
  severity: 'error',
  code: 'participant-failed',
  file: 'sim.yaml',
  line: 3,
  participant: 'B',
  network: null,
  message: "participant 'B' failed",
  detail: null,
};

describe('applyEvents', () => {
  it('follows the phases, the participants and the time', () => {
    const session = applyEvents(
      emptySession(),
      events(
        {
          event: 'hello',
          vehicle_sil_events: 2,
          vehicle_sil: '1',
          pid: 1,
          file: 'sim.yaml',
          arguments: [],
        },
        { event: 'phase', phase: 'checking' },
        { event: 'check', check: check([{ name: 'A' }, { name: 'B', enabled: false }]) },
        { event: 'phase', phase: 'starting' },
        {
          event: 'participant',
          name: 'A',
          state: 'started',
          pid: 42,
          exit_code: null,
          signal: null,
        },
        { event: 'phase', phase: 'running' },
        {
          event: 'participant',
          name: 'A',
          state: 'joined',
          pid: null,
          exit_code: null,
          signal: null,
        },
        { event: 'time', sim_ms: 300 },
      ),
    );
    expect(session.file).toBe('sim.yaml');
    expect(session.phase).toBe('running');
    expect(session.lastSeq).toBe(7);
    expect(session.elapsedMs).toBe(70);
    expect(session.time?.simMs).toBe(300);
    expect(session.participants).toEqual([
      {
        name: 'A',
        state: 'joined',
        required: true,
        pid: 42,
        exitCode: null,
        signal: null,
        failure: null,
        message: null,
        stopRequested: false,
        omittedFields: [],
        controlLink: null,
        manual: false,
        commandLine: null,
        workingDirectory: null,
        environment: {},
      },
      {
        name: 'B',
        state: 'disabled',
        required: true,
        pid: null,
        exitCode: null,
        signal: null,
        failure: null,
        message: null,
        stopRequested: false,
        omittedFields: [],
        controlLink: null,
        manual: false,
        commandLine: null,
        workingDirectory: null,
        environment: {},
      },
    ]);
    expect(runOutcome(session)).toBe('running');
  });

  it('ignores events it already has (a replay that overlaps)', () => {
    const all = events(
      { event: 'log', source: 'A', line: 'one' },
      { event: 'log', source: 'A', line: 'two' },
      { event: 'log', source: 'B', line: 'three' },
    );
    const first = applyEvents(emptySession(), all.slice(0, 2));
    const again = applyEvents(first, all);
    expect(again.logs.map((l) => l.line)).toEqual(['one', 'two', 'three']);
    expect(applyEvents(again, all.slice(0, 2))).toBe(again);
  });

  it('preserves t_ms (including 0) on log and log_dropped lines, and sets null when absent', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'log', source: 'A', line: 'at zero', t_ms: 0 },
        { event: 'log', source: 'A', line: 'with time', t_ms: 42 },
        { event: 'log', source: 'A', line: 'without time', t_ms: null },
        { event: 'log_dropped', count: 2, sources: { A: 2 }, t_ms: 0 },
        { event: 'log_dropped', count: 3, sources: { A: 3 }, t_ms: 75 },
        { event: 'log_dropped', count: 1, sources: { B: 1 }, t_ms: null },
      ),
    );
    expect(session.logs.map((l) => [l.source, l.line, l.tMs, !!l.gap])).toEqual([
      ['A', 'at zero', 0, false],
      ['A', 'with time', 42, false],
      ['A', 'without time', null, false],
      ['A', '', 0, true],
      ['A', '', 75, true],
      ['B', '', null, true],
    ]);
  });

  it('keeps the newest lines of each source, and the lines of a quiet source', () => {
    const quiet = applyEvents(emptySession(), events(...logs('Quiet', 3)));
    const loud = applyEvents(quiet, eventsFrom(3, logs('Loud', MAX_LOG_LINES_PER_SOURCE + 5)));
    expect(loud.logs.filter((l) => l.source === 'Quiet').map((l) => l.line)).toEqual([
      'Quiet 0',
      'Quiet 1',
      'Quiet 2',
    ]);
    const kept = loud.logs.filter((l) => l.source === 'Loud');
    expect(kept).toHaveLength(MAX_LOG_LINES_PER_SOURCE);
    expect(kept[0].line).toBe('Loud 5');
    expect(loud.logSources).toEqual({
      Quiet: { lines: 3, dropped: 0 },
      Loud: { lines: MAX_LOG_LINES_PER_SOURCE, dropped: 5 },
    });
  });

  it('over the whole limit, drops from the source that has the most lines', () => {
    const sources = Math.ceil(MAX_LOG_LINES / MAX_LOG_LINES_PER_SOURCE) + 1;
    let session = emptySession();
    let seq = 0;
    for (let n = 0; n < sources; n++) {
      // Only a few for the last source
      const count = n === sources - 1 ? 10 : MAX_LOG_LINES_PER_SOURCE;
      session = applyEvents(session, eventsFrom(seq, logs(`S${n}`, count)));
      seq += count;
    }
    expect(session.logs).toHaveLength(MAX_LOG_LINES);
    expect(session.logSources[`S${sources - 1}`]).toEqual({ lines: 10, dropped: 0 });
    const dropped = Object.values(session.logSources).reduce((sum, s) => sum + s.dropped, 0);
    expect(dropped).toBe(seq - MAX_LOG_LINES);
  });

  it('does not carry a failure into a clean stop after restart', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'check', check: check([{ name: 'A', required: false }]) },
        { event: 'participant', name: 'A', state: 'started', pid: 7 },
        {
          event: 'participant',
          name: 'A',
          state: 'failed',
          reason: 'process_ended',
          message: 'gen1 crash',
        },
        { event: 'participant', name: 'A', state: 'ended', exit_code: 1, signal: null },
        { event: 'participant', name: 'A', state: 'started', pid: 8 },
        { event: 'participant', name: 'A', state: 'joined', pid: null },
        { event: 'participant', name: 'A', state: 'stop_requested', pid: null },
        { event: 'participant', name: 'A', state: 'ended', pid: null, exit_code: 0, signal: null },
      ),
    );
    expect(session.participants[0]).toMatchObject({
      state: 'ended',
      required: false,
      pid: 8,
      exitCode: 0,
      failure: null,
      message: null,
      stopRequested: true,
    });
  });

  it('does not treat a kill after restart as a requested stop', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'participant', name: 'A', state: 'stop_requested', pid: 7 },
        { event: 'participant', name: 'A', state: 'ended', pid: null, exit_code: 0, signal: null },
        { event: 'participant', name: 'A', state: 'started', pid: 8 },
        {
          event: 'participant',
          name: 'A',
          state: 'killed',
          pid: null,
          exit_code: null,
          signal: 'SIGKILL',
        },
      ),
    );
    expect(session.participants[0]).toMatchObject({
      state: 'killed',
      pid: 8,
      signal: 'SIGKILL',
      stopRequested: false,
    });
  });

  for (const state of ['failed', 'ended', 'killed', 'disabled', 'not_started']) {
    it(`drops a connected link on ${state} even if another link event arrives late`, () => {
      const link = { event: 'control_link', name: 'A', link: { state: 'connected', variables: 2 } };
      const session = applyEvents(
        emptySession(),
        events({ event: 'participant', name: 'A', state: 'started', pid: 7 }, link, {
          event: 'participant',
          name: 'A',
          state,
          pid: null,
        }),
      );
      expect(session.participants[0].controlLink).toBeNull();
      expect(applyEvents(session, eventsFrom(3, [link])).participants[0].controlLink).toBeNull();
    });
  }

  for (const [link, restart] of [
    ['version_mismatch', 'started'],
    ['not_offered', 'joined'],
  ]) {
    it(`keeps ${link} after exit and clears it on ${restart}`, () => {
      const previous = applyEvents(
        emptySession(),
        events(
          { event: 'participant', name: 'A', state: 'started', pid: 7 },
          { event: 'control_link', name: 'A', link: { state: link } },
          {
            event: 'participant',
            name: 'A',
            state: 'ended',
            pid: null,
            exit_code: 1,
            signal: 'SIGTERM',
          },
        ),
      );
      expect(previous.participants[0].controlLink?.state).toBe(link);
      const next = applyEvents(
        previous,
        eventsFrom(3, [{ event: 'participant', name: 'A', state: restart, pid: null }]),
      );
      expect(next.participants[0]).toMatchObject({
        pid: null,
        exitCode: null,
        signal: null,
        controlLink: null,
      });
    });
  }

  it('keeps how each participant is linked to its variables, from the events and from the result', () => {
    const session = applyEvents(
      emptySession(),
      events(
        {
          event: 'participant',
          name: 'A',
          state: 'joined',
          pid: null,
          exit_code: null,
          signal: null,
        },
        {
          event: 'control_link',
          name: 'A',
          link: { state: 'connected', variables: 17, version: null, late_messages: null },
        },
        {
          event: 'control_link',
          name: 'B',
          link: { state: 'no_hello', variables: null, version: null, late_messages: null },
        },
      ),
    );
    expect(session.participants.map((p) => [p.name, p.state, p.controlLink?.state])).toEqual([
      ['A', 'joined', 'connected'],
      ['B', null, 'no_hello'],
    ]);
    // The result is newer (it has the count of messages that arrived late)
    const ended = applyEvents(
      session,
      eventsFrom(3, [
        {
          event: 'result',
          result: {
            result: 'passed',
            findings: [],
            check: null,
            participants: [
              {
                name: 'A',
                required: true,
                enabled: true,
                manual: false,
                ended: 'exited',
                exit_code: 0,
                signal: null,
                control_link: {
                  state: 'connected',
                  variables: 17,
                  version: null,
                  late_messages: 0,
                },
              },
              {
                name: 'C',
                required: true,
                enabled: true,
                manual: false,
                ended: 'exited',
                exit_code: 0,
                signal: null,
                control_link: { state: 'none', variables: null, version: null, late_messages: 0 },
              },
            ],
          },
        },
      ]),
    );
    expect(ended.participants.find((p) => p.name === 'A')?.controlLink).toBeNull();
    expect(ended.result?.participants.find((p) => p.name === 'A')?.control_link).toEqual({
      state: 'connected',
      variables: 17,
      version: null,
      late_messages: 0,
    });
    expect(ended.participants.find((p) => p.name === 'C')?.controlLink?.state).toBe('none');
  });

  it('keeps the command of a participant the user starts, and that it is one, after it joins', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'check', check: check([{ name: 'A' }, { name: 'B', manual: true }]) },
        {
          event: 'participant',
          name: 'B',
          state: 'manual',
          command_line: '/b --name B',
          working_directory: '/root',
        },
        { event: 'participant', name: 'B', state: 'joined' },
      ),
    );
    expect(
      session.participants.map((p) => [
        p.name,
        p.state,
        p.manual,
        p.commandLine,
        p.workingDirectory,
      ]),
    ).toEqual([
      ['A', null, false, null, null],
      ['B', 'joined', true, '/b --name B', '/root'],
    ]);
    // A screen that reconnected: from the participants of the summary
    const again = sessionFromSummary(
      summary({
        participants: [
          {
            name: 'B',
            state: 'manual',
            pid: null,
            exit_code: null,
            signal: null,
            reason: null,
            message: null,
            omitted_fields: [],
            stop_requested: false,
            command_line: '/b --name B',
            working_directory: '/root',
            environment: null,
            control_link: null,
          },
        ],
      }),
    );
    expect(again.participants[0]).toMatchObject({ manual: true, commandLine: '/b --name B' });
  });

  it('keeps the environment to start a participant with, and has none when the launcher names none', () => {
    const environment = { VEHICLE_SIL_LISTEN_ON_NETWORK: '1' };
    const session = applyEvents(
      emptySession(),
      events(
        {
          event: 'check',
          check: check([
            { name: 'A', manual: true },
            { name: 'B', manual: true },
          ]),
        },
        {
          event: 'participant',
          name: 'A',
          state: 'manual',
          command_line: '/a --name A',
          working_directory: '/root',
          environment,
        },
        {
          event: 'participant',
          name: 'B',
          state: 'manual',
          command_line: '/b --name B',
          working_directory: '/root',
        },
        { event: 'participant', name: 'A', state: 'joined' },
      ),
    );
    expect(session.participants.map((p) => [p.name, p.state, p.environment])).toEqual([
      ['A', 'joined', environment],
      ['B', 'manual', {}],
    ]);
    // A screen that reconnected: from the participants of the summary (like the other fields, the server holds the
    // event fields laid over each other)
    const again = sessionFromSummary(
      summary({
        participants: [
          {
            name: 'A',
            state: 'manual',
            pid: null,
            exit_code: null,
            signal: null,
            reason: null,
            message: null,
            omitted_fields: [],
            stop_requested: false,
            command_line: '/a --name A',
            working_directory: '/root',
            environment,
            control_link: null,
          },
        ],
      }),
    );
    expect(again.participants[0]?.environment).toEqual(environment);
  });

  it('keeps the last command and whether the launcher took it', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'command', command: 'step', accepted: true, message: null, ms: 30 },
        {
          event: 'command',
          command: 'jump',
          accepted: false,
          message: 'unknown command',
          ms: null,
        },
      ),
    );
    expect(session.lastCommand).toEqual({
      name: 'jump',
      accepted: false,
      message: 'unknown command',
      ms: null,
      seq: 1,
    });
  });

  it('follows the time: from the events, and from a summary for a screen opened later', () => {
    const time = {
      event: 'time',
      sim_ms: 300,
      actual_speed: null,
      late_steps: 1,
      max_late_ms: 200,
      slipped_ms: 200,
      late_ms: 0,
    };
    const session = applyEvents(emptySession(), events(time));
    expect(session.time).toEqual({
      simMs: 300,
      actualSpeed: null,
      lateSteps: 1,
      maxLateMs: 200,
      slippedMs: 200,
      lateMs: 0,
      omittedFields: [],
    });
    const later = sessionFromSummary(
      summary({
        last_seq: 9,
        time: {
          ...time,
          omitted_fields: [],
          event: undefined,
        } as unknown as SessionSummary['time'],
        intent: { start_paused: true },
        last_command: {
          seq: 8,
          command: 'pause',
          source: 'stdin',
          accepted: true,
          message: null,
          ms: null,
          reason: null,
          id: null,
          at_ms: null,
        },
      }),
    );
    expect(later.time).toEqual(session.time);
    expect(later.intent.start_paused).toBe(true);
    expect(later.lastCommand).toEqual({
      name: 'pause',
      source: 'stdin',
      accepted: true,
      message: null,
      ms: null,
      atMs: null,
      id: null,
      seq: 8,
    });
  });

  it('ends with the result, which alone tells how the participants ended', () => {
    const result = {
      file: 'sim.yaml',
      result: 'failed',
      end: 'completed',
      ok: false,
      message: 'The run failed: m',
      errors: 1,
      warnings: 0,
      notes: 0,
      simulation: 'aborted',
      interrupted_by: null,
      timing: null,
      participants: [
        {
          name: 'A',
          required: true,
          enabled: true,
          manual: false,
          ended: 'exited',
          exit_code: 0,
          signal: null,
          left_processes: false,
          control_link: null,
        },
        {
          name: 'B',
          required: true,
          enabled: true,
          manual: false,
          ended: 'exited',
          exit_code: 3,
          signal: null,
          left_processes: false,
          control_link: null,
        },
        {
          name: 'C',
          required: false,
          enabled: false,
          manual: false,
          ended: 'not_started',
          exit_code: null,
          signal: null,
          left_processes: false,
          control_link: null,
        },
      ],
      findings: [finding],
      // The check of a run result has no participants and networks (the check event has them)
      check: {
        file: 'sim.yaml',
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: 1000,
        findings: [],
        scenario: null,
      },
      scenario: null,
    } satisfies RunResult;
    const session = applyEvents(
      emptySession(),
      events({ event: 'finding', finding }, { event: 'result', result }),
    );
    expect(session.phase).toBe('ended');
    expect(session.findings).toEqual([finding]);
    // Without a check event, the check is the result's, with no participants and networks
    expect(session.check).toEqual({ ...result.check, participants: [], networks: [] });
    expect(session.participants.map((p) => [p.name, p.state, p.exitCode])).toEqual([
      ['A', 'ended', 0],
      ['B', 'ended', 3],
      ['C', 'disabled', null],
    ]);
  });

  it('computes elapsedMs relative to run_t0_ms from run_start and summary', () => {
    let session = sessionFromSummary(summary({ run_t0_ms: 5000, last_t_ms: 5150, last_seq: 1 }));
    expect(session.runT0Ms).toBe(5000);
    expect(session.elapsedMs).toBe(150);

    session = applyEvents(emptySession(), [
      { event: 'run_start', seq: 1, t_ms: 10000, id: 1, run: 'inst-2' },
      { event: 'phase', seq: 2, t_ms: 10250, phase: 'running' },
    ]);
    expect(session.runT0Ms).toBe(10000);
    expect(session.elapsedMs).toBe(250);
  });

  it('follows the steps of a scenario, then takes them all from the result', () => {
    const step = (index: number, status: string, extra: Record<string, unknown> = {}) => ({
      index,
      line: index + 5,
      kind: 'expect',
      text: `step ${index}`,
      status,
      start_ms: 0,
      at_ms: null,
      end_ms: null,
      code: null,
      message: null,
      ...extra,
    });
    const scenario = {
      file: 'scenarios/a.yaml',
      name: null,
      step_count: null,
      steps: [],
      steps_omitted: 0,
      status: null,
      over_at_ms: null,
    };
    // No scenario: its steps are not applied
    expect(
      applyEvents(emptySession(), events({ event: 'scenario_step', step: step(1, 'running') }))
        .scenario,
    ).toBeNull();
    let session = sessionFromSummary(summary({ scenario }));
    session = applyEvents(
      session,
      events(
        {
          event: 'check',
          check: {
            ...check([{ name: 'A' }]),
            scenario: { file: 'scenarios/a.yaml', name: 'A', steps: 3 },
          },
        },
        { event: 'scenario_step', step: step(2, 'running') },
        { event: 'scenario_step', step: step(1, 'passed', { at_ms: 0 }) },
        {
          event: 'scenario_step',
          step: step(2, 'failed', { at_ms: 50, code: 'scenario-failed', message: 'no' }),
        },
      ),
    );
    expect(session.scenario).toMatchObject({ name: 'A', stepCount: 3, status: null });
    expect(session.scenario?.steps.map((s) => `${s.index} ${s.status}`)).toEqual([
      '1 passed',
      '2 failed',
    ]);
    const steps = [step(1, 'passed'), step(2, 'failed'), step(3, 'not_run')];
    const result = {
      ...(summary().result ?? {}),
      vehicle_sil_run: 3,
      result: 'failed',
      end: 'completed',
      ok: false,
      message: 'The run failed: a step failed',
      errors: 1,
      warnings: 0,
      notes: 0,
      simulation: 'ended',
      interrupted_by: null,
      timing: null,
      participants: [],
      findings: [],
      check: null,
      scenario: { file: 'scenarios/a.yaml', name: 'A', status: 'failed', over_at_ms: 55, steps },
    };
    session = applyEvents(session, eventsFrom(10, [{ event: 'result', result }]));
    expect(session.scenario).toMatchObject({ status: 'failed', overAtMs: 55 });
    expect(session.scenario?.steps).toHaveLength(3);
  });

  it('passes over events it does not know', () => {
    const session = applyEvents(
      emptySession(),
      events({ event: 'registry', uri: 'silkit://x' }, { event: 'phase', phase: 'paused' }),
    );
    expect(session.phase).toBe('paused');
    expect(session.lastSeq).toBe(1);
  });

  it('does not go back after a phase it does not know', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'phase', phase: 'running' },
        { event: 'phase', phase: 'paused' },
        { event: 'phase', phase: 'checking' },
      ),
    );
    expect(session.phase).toBe('paused');
    expect(applyEvents(session, eventsFrom(3, [{ event: 'phase', phase: 'stopping' }])).phase).toBe(
      'stopping',
    );
  });

  it('does not go back to an earlier phase when a replay follows the summary', () => {
    const session = sessionFromSummary(summary({ phase: 'running', last_seq: 9 }));
    const replayed = applyEvents(session, events({ event: 'phase', phase: 'checking' }));
    expect(replayed.phase).toBe('running');
  });
});

describe('applySummary', () => {
  it('ends the session when the server says so, even without a result', () => {
    const session = applyEvents(emptySession(), events({ event: 'phase', phase: 'running' }));
    expect(runOutcome(session)).toBe('running');
    const ended = applySummary(
      session,
      summary({
        state: 'ended',
        phase: 'running',
        last_seq: 0,
        stop: 'requested',
        launcher: {
          running: false,
          mode: 'cold',
          process_alive: false,
          exit_code: 70,
          signal: null,
          silent_s: null,
        },
        problems: [{ code: 'no-result', message: 'no result' }],
      }),
    );
    expect(runOutcome(ended)).toBe('crashed');
    expect(ended.launcher.exitCode).toBe(70);
    expect(ended.stopRequests).toBe(1);
    expect(ended.problems.map((p) => p.code)).toEqual(['no-result']);
  });

  it('takes the participants from a summary newer than the events it has, with the check', () => {
    const participant = {
      name: 'A',
      state: 'joined',
      pid: 7,
      exit_code: null,
      signal: null,
      reason: null,
      message: null,
      omitted_fields: [],
      stop_requested: false,
      control_link: null,
      command_line: null,
      working_directory: null,
      environment: null,
    };
    const session = applySummary(
      emptySession(),
      summary({
        last_seq: 12,
        participants: [participant],
        check: check([
          { name: 'B', enabled: false },
          { name: 'A', required: false },
        ]),
      }),
    );
    expect(session.participants.map((p) => [p.name, p.state, p.required])).toEqual([
      ['B', 'disabled', true],
      ['A', 'joined', false],
    ]);
  });

  it('keeps the names of the fields the server left out, until an event brings them', () => {
    const session = sessionFromSummary(
      summary({
        last_seq: 4,
        time: {
          sim_ms: 300,
          actual_speed: null,
          late_steps: null,
          max_late_ms: null,
          slipped_ms: null,
          late_ms: null,
          omitted_fields: ['wall_clock'],
        },
        participants: [
          {
            name: 'A',
            state: 'joined',
            pid: 7,
            exit_code: null,
            signal: null,
            reason: null,
            message: null,
            omitted_fields: ['command', 'environment'],
            stop_requested: false,
            control_link: null,
            command_line: null,
            working_directory: null,
            environment: null,
          },
        ],
      }),
    );
    expect(session.participants[0].omittedFields).toEqual(['command', 'environment']);
    expect(session.time?.omittedFields).toEqual(['wall_clock']);

    const later = applyEvents(
      session,
      eventsFrom(5, [
        { event: 'participant', name: 'A', state: 'ended', pid: 7, exit_code: 0, signal: null },
        { event: 'time', sim_ms: 400 },
      ]),
    );
    expect(later.participants[0].omittedFields).toEqual([]);
    expect(later.time?.omittedFields).toEqual([]);
  });

  it('does not restore cleared participant fields when reconnecting across a restart', () => {
    const previous = applyEvents(
      emptySession(),
      events(
        {
          event: 'participant',
          name: 'A',
          state: 'failed',
          pid: 7,
          reason: 'process_ended',
          message: 'gen1 crash',
        },
        { event: 'participant', name: 'A', state: 'stop_requested', pid: null },
        { event: 'participant', name: 'A', state: 'ended', pid: null, exit_code: 1, signal: null },
        { event: 'control_link', name: 'A', link: { state: 'not_offered' } },
      ),
    );
    for (const [state, pid] of [
      ['started', 7],
      ['joined', 8],
      ['killed', 8],
      ['killed', 7],
    ] as const) {
      const next = applySummary(
        previous,
        summary({
          last_seq: 12,
          participants: [
            {
              name: 'A',
              state,
              pid,
              exit_code: null,
              signal: state === 'killed' ? 'SIGKILL' : null,
              reason: null,
              message: null,
              omitted_fields: [],
              stop_requested: false,
              control_link: null,
              command_line: null,
              working_directory: null,
              environment: null,
            },
          ],
        }),
      );
      expect(next.participants[0]).toMatchObject({
        state,
        pid,
        message: null,
        failure: null,
        stopRequested: false,
        controlLink: null,
      });
    }
  });

  it('keeps a participant that was asked to stop out of the failure colour, also from a later summary', () => {
    const asked = applyEvents(
      emptySession(),
      events({ event: 'participant', name: 'A', state: 'stop_requested', pid: 7 }),
    );
    const participant = {
      name: 'A',
      state: 'ended',
      pid: 7,
      exit_code: 130,
      signal: null,
      reason: null,
      message: null,
      omitted_fields: [],
      control_link: null,
      command_line: null,
      working_directory: null,
      environment: null,
    };
    // Kept if known locally, even without the server's flag
    const later = applySummary(
      asked,
      summary({ last_seq: 5, participants: [{ ...participant, stop_requested: false }] }),
    );
    expect(later.participants[0].stopRequested).toBe(true);
    // After a reload (nothing held locally), from the server's flag
    const fresh = sessionFromSummary(
      summary({ last_seq: 5, participants: [{ ...participant, stop_requested: true }] }),
    );
    expect(fresh.participants[0].stopRequested).toBe(true);
  });

  it('keeps a later identical live finding after an initial summary', () => {
    let session = sessionFromSummary(summary({ last_seq: 5, findings: [finding] }));
    session = applyEvents(session, eventsFrom(6, [{ event: 'finding', finding }]));
    expect(session.findings).toHaveLength(2);
    expect(session.findings.map((item) => item.message)).toEqual([
      finding.message,
      finding.message,
    ]);
  });

  it('applies a large scenario result from a summary', () => {
    const steps = Array.from({ length: 12000 }, (_, index) => ({
      index: index + 1,
      line: null,
      kind: 'wait_until',
      text: '',
      status: 'passed',
      start_ms: 0,
      at_ms: 1,
      end_ms: 1,
      code: null,
      message: null,
    }));
    const scenario = {
      file: 's.yaml',
      name: 'large',
      step_count: steps.length,
      steps: steps.slice(0, 1000),
      steps_omitted: steps.length - 1000,
      status: 'passed',
      over_at_ms: 1,
      timeline_url: null,
    };
    const result = {
      result: 'passed',
      findings: [],
      participants: [],
      check: null,
      scenario: { file: 's.yaml', name: 'large', status: 'passed', over_at_ms: 1, steps },
    } as unknown as RunResult;
    let session = sessionFromSummary(summary({ scenario }));
    session = applyEvents(
      session,
      eventsFrom(1, [{ event: 'scenario_step', step: { ...steps[1000], status: 'running' } }]),
    );
    session = applySummary(session, summary({ scenario, result, last_seq: 2 }));
    expect(session.scenario?.steps).toHaveLength(12000);
    expect(session.scenario?.steps[1000].status).toBe('passed');
  });

  it('collects the parts it could not read, from summaries and events', () => {
    const session = sessionFromSummary(summary({ unreadable: ['result.participants'] }));
    const next = applyEvents(
      session,
      events({ event: 'log', source: 'A', line: 'x', unreadable: ['log.level'], t_ms: null }),
    );
    expect(next.unreadable).toEqual(['result.participants', 'log.level']);
    expect(next.elapsedMs).toBe(0);
    // Replaced by the summary, which is correct at the time it arrives
    expect(applySummary(next, summary({ last_seq: 2 })).unreadable).toEqual([]);
  });

  it('counts the events whose seq is not after the last one', () => {
    const session = applyEvents(emptySession(), events(...logs('A', 3)));
    // Overlap with the resend is not counted. A seq that went back outside a resend is
    expect(applyEvents(session, eventsFrom(1, logs('A', 2)))).toBe(session);
    const again = applyEvents(session, eventsFrom(1, logs('A', 2)), true);
    expect(again.staleEvents).toBe(2);
    expect(again.logs).toHaveLength(3);
  });

  it('lists the log sources of the summary, even without lines', () => {
    const session = sessionFromSummary(summary({ log: { Engine: { kept: 0, dropped: 4 } } }));
    expect(session.logSources).toEqual({ Engine: { lines: 0, dropped: 0 } });
  });
});

describe('runOutcome', () => {
  it('can still be stopped after the result while the launcher runs', () => {
    const result = { result: 'passed', findings: [], participants: [] } as unknown as RunResult;
    const session = applyEvents(emptySession(), events({ event: 'result', result }));
    expect(session.result).toBe(result);
    expect(session.launcher.running).toBe(true);
    expect(runOutcome(session)).toBe('finishing');
    const ended = applySummary(
      session,
      summary({
        state: 'ended',
        launcher: {
          running: false,
          mode: 'cold',
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
      }),
    );
    expect(runOutcome(ended)).toBe('ended');
  });

  it('tells stopping from stopping without waiting', () => {
    expect(runOutcome(applySummary(emptySession(), summary({ stop: 'requested' })))).toBe(
      'stopping',
    );
    expect(runOutcome(applySummary(emptySession(), summary({ stop: 'forced' })))).toBe('forcing');
  });
});

describe('addDropped', () => {
  it('counts the lines that were not sent, and marks the place in the log', () => {
    const session = applyEvents(emptySession(), events(...logs('A', 2)));
    const dropped = addDropped(session, {
      type: 'dropped',
      run_id: '1',
      reason: 'not-kept',
      log: { A: 4, B: 1 },
      at_least: ['B'],
      events: 0,
    });
    // Markers do not count as lines
    expect(dropped.logSources).toEqual({
      A: { lines: 2, dropped: 4 },
      B: { lines: 0, dropped: 1 },
    });
    const next = applyEvents(dropped, eventsFrom(2, logs('A', 1)));
    expect(next.logs.map((l) => (l.gap ? `gap ${l.source} ${l.gap.count}` : l.line))).toEqual([
      'A 0',
      'A 1',
      'gap A 4',
      'gap B 1',
      'A 0',
    ]);
    expect(next.logs.find((l) => l.source === 'B')?.gap?.atLeast).toBe(true);
    expect(dropped.logs.filter((l) => l.gap).map((l) => l.tMs)).toEqual([null, null]);
  });

  it('gives each mark its own key, also two marks at the same place', () => {
    const dropped = (session: ReturnType<typeof emptySession>) =>
      addDropped(session, {
        type: 'dropped',
        run_id: '1',
        reason: 'slow-client',
        log: { A: 2 },
        at_least: [],
        events: 0,
      });
    const twice = dropped(dropped(applyEvents(emptySession(), events(...logs('A', 1)))));
    const keys = twice.logs.map((line) => line.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(twice.logSources['A']).toEqual({ lines: 1, dropped: 4 });
  });

  it('drops the marks before the lines it drops over the limit, and does not count them as lines', () => {
    let session = applyEvents(emptySession(), events(...logs('A', 3)));
    session = addDropped(session, {
      type: 'dropped',
      run_id: '1',
      reason: 'slow-client',
      log: { A: 7 },
      at_least: [],
      events: 0,
    });
    session = applyEvents(session, eventsFrom(3, logs('A', MAX_LOG_LINES_PER_SOURCE - 3)));
    // Exactly at the limit (markers not counted): the marker stays
    expect(session.logSources['A'].lines).toBe(MAX_LOG_LINES_PER_SOURCE);
    expect(session.logs.filter((l) => l.gap)).toHaveLength(1);
    session = applyEvents(session, eventsFrom(MAX_LOG_LINES_PER_SOURCE, logs('A', 4)));
    // The 4 lines around the marker (seq 0 to 3) were dropped, so the marker goes too
    expect(session.logs.filter((l) => l.gap)).toHaveLength(0);
    expect(session.logs[0].seq).toBe(4);
    expect(session.logSources['A']).toEqual({ lines: MAX_LOG_LINES_PER_SOURCE, dropped: 11 });
  });
});

describe('withStep provenance merging', () => {
  it('preserves file, name, and call_stack across partial scenario_step updates in the same run', () => {
    const baseSummary = summary({
      scenario: {
        file: 'scenarios/main.yaml',
        name: 'load',
        case: '定格',
        step_count: 1,
        steps: [],
        steps_omitted: 0,
        status: null,
        over_at_ms: null,
        handed_over: false,
      },
    });
    const initial = sessionFromSummary(baseSummary);
    const withRunning = applyEvents(
      initial,
      eventsFrom(1, [
        {
          event: 'scenario_step',
          step: {
            index: 1,
            file: 'scenarios/templates/init.yaml',
            line: 8,
            kind: 'set',
            name: 'power on',
            text: 'set Power.on = true',
            status: 'running',
            start_ms: 0,
            at_ms: null,
            end_ms: null,
            code: null,
            message: null,
            call_stack: [
              {
                file: 'scenarios/main.yaml',
                line: 5,
                name: 'boot',
                params: { ms: 100 },
              },
            ],
          },
        },
      ]),
    );
    const withPassedPartial = applyEvents(
      withRunning,
      eventsFrom(2, [
        {
          event: 'scenario_step',
          step: {
            index: 1,
            line: 8,
            kind: 'set',
            text: 'set Power.on = true',
            status: 'passed',
            start_ms: 0,
            at_ms: 0,
            end_ms: 0,
            code: null,
            message: null,
          },
        },
      ]),
    );
    const step = withPassedPartial.scenario?.steps[0];
    expect(step?.status).toBe('passed');
    expect(step?.at_ms).toBe(0);
    expect(step?.file).toBe('scenarios/templates/init.yaml');
    expect(step?.name).toBe('power on');
    expect(step?.call_stack).toEqual([
      { file: 'scenarios/main.yaml', line: 5, name: 'boot', params: { ms: 100 } },
    ]);

    // Partial failed scenario_step update preserves distinct failed_line.
    const withFailedLine = applyEvents(
      withPassedPartial,
      eventsFrom(3, [
        {
          event: 'scenario_step',
          step: {
            index: 2,
            file: 'scenarios/templates/inner.yaml',
            line: 5,
            failed_line: 9,
            kind: 'expect',
            name: 'check pair',
            text: 'expect speed',
            status: 'failed',
            start_ms: 20,
            at_ms: 20,
            end_ms: null,
            code: 'scenario-failed',
            message: 'clause failed',
            call_stack: [
              { file: 'scenarios/test (cold).yaml', line: 4, name: 'call outer', params: {} },
            ],
          },
        },
        {
          event: 'scenario_step',
          step: {
            index: 2,
            line: 5,
            kind: 'expect',
            text: 'expect speed',
            status: 'failed',
            start_ms: 20,
            at_ms: 20,
            end_ms: null,
            code: 'scenario-failed',
            message: 'clause failed',
          },
        },
      ]),
    );
    expect(withFailedLine.scenario?.steps[1]?.line).toBe(5);
    expect(withFailedLine.scenario?.steps[1]?.failed_line).toBe(9);
    expect(withFailedLine.scenario?.steps[1]?.call_stack?.[0]?.file).toBe(
      'scenarios/test (cold).yaml',
    );

    // A fresh summary clears prior run steps cleanly.
    const nextRun = applySummary(
      withPassedPartial,
      summary({
        last_seq: 0,
        scenario: {
          file: 'scenarios/other.yaml',
          name: 'other',
          step_count: 1,
          steps: [],
          steps_omitted: 0,
          status: null,
          over_at_ms: null,
          handed_over: false,
        },
      }),
    );
    expect(nextRun.scenario?.steps).toEqual([]);
  });
});

describe('addProblem', () => {
  it('appends diagnostics in stream order', () => {
    let session = sessionFromSummary(
      summary({ problems: [{ code: 'x', message: 'first' }], problems_omitted: 0 }),
    );
    session = addProblem(session, { code: 'x', message: 'second' });
    expect(session.problems.map((problem) => problem.message)).toEqual(['first', 'second']);
    expect(session.problemsOmitted).toBe(0);
  });

  it('counts the notes over the limit instead of keeping them', () => {
    let session = emptySession();
    for (let i = 0; i < MAX_PROBLEMS + 3; i++) {
      session = addProblem(session, { code: 'launcher-output', message: `line ${i}` });
    }
    expect(session.problems).toHaveLength(MAX_PROBLEMS);
    expect(session.problemsOmitted).toBe(3);
  });

  it('marks where the launcher could not write log lines, and counts them per source', () => {
    const session = applyEvents(
      emptySession(),
      events(
        ...logs('Engine', 2),
        { event: 'log_dropped', count: 125, sources: { Engine: 120, vehicle_sil_launch: 5 } },
        ...logs('Engine', 1),
      ),
    );
    const gaps = session.logs.filter((line) => line.gap);
    expect(gaps.map((g) => [g.source, g.seq, g.tMs, g.gap?.count, g.gap?.launcher])).toEqual([
      ['Engine', 2, 20, 120, true],
      ['vehicle_sil_launch', 2, 20, 5, true],
    ]);
    expect(session.logs.filter((l) => l.source === 'Engine').map((l) => l.seq)).toEqual([
      0, 1, 2, 3,
    ]);
    expect(session.logSources['Engine'].dropped).toBe(120);
    expect(session.logSources['vehicle_sil_launch'].dropped).toBe(5);
  });

  it('shows a participant as failed as soon as the launcher says so, and keeps it after it ends', () => {
    let session = applyEvents(
      emptySession(),
      events(
        { event: 'participant', name: 'Engine', state: 'started', pid: 7 },
        { event: 'participant', name: 'Engine', state: 'failed', reason: 'left_simulation' },
      ),
    );
    expect(session.participants[0].failure).toBe('left_simulation');
    session = applyEvents(
      session,
      eventsFrom(2, [
        { event: 'participant', name: 'Engine', state: 'ended', exit_code: 1, signal: null },
      ]),
    );
    expect(session.participants[0]).toMatchObject({
      state: 'ended',
      failure: 'left_simulation',
      exitCode: 1,
    });
    // A screen that reconnected learns the same from the summary's reason
    const again = sessionFromSummary(
      summary({
        last_seq: 2,
        participants: [
          {
            name: 'Engine',
            state: 'ended',
            pid: 7,
            exit_code: 1,
            signal: null,
            reason: 'left_simulation',
            message: null,
            omitted_fields: [],
            stop_requested: false,
            control_link: null,
            command_line: null,
            working_directory: null,
            environment: null,
          },
        ],
      }),
    );
    expect(again.participants[0].failure).toBe('left_simulation');
  });

  it('remembers that the launcher asked a participant to stop', () => {
    const session = applyEvents(
      emptySession(),
      events(
        { event: 'participant', name: 'Engine', state: 'stop_requested' },
        { event: 'participant', name: 'Engine', state: 'ended', exit_code: 130, signal: null },
        {
          event: 'participant',
          name: 'Logger',
          state: 'ended',
          exit_code: null,
          signal: 'SIGTERM',
        },
        {
          event: 'result',
          result: {
            result: 'failed',
            findings: [],
            participants: [
              {
                name: 'Engine',
                required: true,
                enabled: true,
                manual: false,
                ended: 'stopped',
                exit_code: 130,
                signal: null,
              },
              {
                name: 'Logger',
                required: true,
                enabled: true,
                manual: false,
                ended: 'stopped',
                exit_code: null,
                signal: 'SIGTERM',
              },
            ],
          },
        },
      ),
    );
    expect(session.participants.map((p) => p.stopRequested)).toEqual([true, true]);
  });

  it('knows when the launcher has been silent', () => {
    const session = sessionFromSummary(
      summary({
        launcher: {
          running: true,
          mode: 'cold',
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: 10,
        },
      }),
    );
    expect(session.launcher.silentSeconds).toBe(10);
  });

  it('takes from the result of a summary that the launcher stopped a participant', () => {
    const result = {
      result: 'failed',
      findings: [],
      participants: [
        {
          name: 'Engine',
          required: true,
          enabled: true,
          manual: false,
          ended: 'stopped',
          exit_code: 130,
          signal: null,
        },
      ],
    } as unknown as RunResult;
    const session = sessionFromSummary(
      summary({
        state: 'ended',
        last_seq: 9,
        result,
        participants: [
          {
            name: 'Engine',
            state: 'ended',
            pid: 7,
            exit_code: 130,
            signal: null,
            reason: null,
            message: null,
            omitted_fields: [],
            stop_requested: false,
            control_link: null,
            command_line: null,
            working_directory: null,
            environment: null,
          },
        ],
      }),
    );
    expect(session.participants[0]).toMatchObject({ state: 'ended', stopRequested: true });
  });

  it('distinguishes run activity from resident launcher liveness', () => {
    const hotEnded = sessionFromSummary(
      summary({
        state: 'ended',
        result: { result: 'passed', findings: [], participants: [] } as unknown as RunResult,
        launcher: {
          running: false,
          mode: 'hot',
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
      }),
    );
    expect(isSessionRunning(hotEnded)).toBe(false);
    expect(isRunActive(hotEnded)).toBe(false);
    expect(isLauncherFinishing(hotEnded)).toBe(false);
    expect(isLauncherAlive(hotEnded)).toBe(true);
    expect(runOutcome(hotEnded)).toBe('ended');

    const coldFinishing = sessionFromSummary(
      summary({
        state: 'running',
        result: { result: 'passed', findings: [], participants: [] } as unknown as RunResult,
        launcher: {
          running: true,
          mode: 'cold',
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
      }),
    );
    expect(isSessionRunning(coldFinishing)).toBe(true);
    expect(isRunActive(coldFinishing)).toBe(true);
    expect(isLauncherFinishing(coldFinishing)).toBe(true);
    expect(isLauncherAlive(coldFinishing)).toBe(true);
    expect(runOutcome(coldFinishing)).toBe('finishing');

    // Cold launcher that exited has processAlive === false
    const coldEnded = sessionFromSummary(
      summary({
        state: 'ended',
        launcher: {
          running: false,
          mode: 'cold',
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
      }),
    );
    expect(isLauncherAlive(coldEnded)).toBe(false);
    expect(isRunActive(coldEnded)).toBe(false);
  });

  it('tracks scenario handover across state, result, and summary, and excludes non-handover outcomes', () => {
    const scenarioSummary = {
      file: 'scenarios/a.yaml',
      name: 'a',
      step_count: 2,
      steps: [],
      steps_omitted: 0,
      status: null,
      over_at_ms: null,
    };
    const stateBase = {
      event: 'state',
      rev: 1,
      phase: 'running',
      paused: false,
      paused_at_ms: null,
      holding: false,
      speed: 1,
      pacing: 'on-time',
      stop: { requests: 0, by: null },
      scenario: true,
      handed_over: false,
      scenario_over_at_ms: null,
      allowed: {
        write: { ok: false, reason: 'scenario-running', message: 'playing' },
      },
      outside: [],
    };
    let session = sessionFromSummary(summary({ scenario: scenarioSummary }));
    session = applyEvents(session, eventsFrom(1, [stateBase]));
    expect(session.scenario?.handedOver).toBe(false);
    expect(isScenarioRunning(session)).toBe(true);
    expect(isScenarioHandedOver(session)).toBe(false);
    expect(isRunActive(session)).toBe(true);

    // Handover state arrives
    session = applyEvents(
      session,
      eventsFrom(2, [
        {
          ...stateBase,
          rev: 2,
          paused: true,
          paused_at_ms: 500,
          pacing: 'not-paced',
          handed_over: true,
          scenario_over_at_ms: 500,
          allowed: { write: { ok: true, reason: null, message: null } },
        },
      ]),
    );
    expect(session.scenario).toMatchObject({
      handedOver: true,
      status: 'passed',
      overAtMs: 500,
    });
    expect(isScenarioRunning(session)).toBe(false);
    expect(isScenarioHandedOver(session)).toBe(true);
    expect(isRunActive(session)).toBe(true);

    // Post-handover result preserves handedOver: true
    session = applyEvents(
      session,
      eventsFrom(3, [
        {
          event: 'result',
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'stopped',
            ok: true,
            message: 'stopped',
            errors: 0,
            warnings: 0,
            notes: 0,
            simulation: 'ended',
            interrupted_by: 'operator',
            timing: { sim_ms: 600 },
            participants: [],
            findings: [],
            check: null,
            scenario: {
              file: 'scenarios/a.yaml',
              name: 'a',
              status: 'passed',
              over_at_ms: 500,
              end_ms: 500,
              steps: [],
            },
          },
        },
      ]),
    );
    expect(session.scenario?.handedOver).toBe(true);
    expect(isScenarioHandedOver(session)).toBe(true);

    // Reconnect from summary derives handedOver from scenario.handed_over ?? launcher_state.handed_over
    const reconnectedFromLauncher = sessionFromSummary(
      summary({
        scenario: scenarioSummary,
        launcher_state: {
          rev: 2,
          seq: 2,
          phase: 'running',
          paused: true,
          paused_at_ms: 500,
          holding: false,
          speed: 1,
          pacing: 'not-paced',
          stop: { requests: 0, by: null },
          scenario: true,
          handed_over: true,
          scenario_over_at_ms: 500,
          allowed: {},
        },
      }),
    );
    expect(reconnectedFromLauncher.scenario).toMatchObject({
      handedOver: true,
      status: 'passed',
      overAtMs: 500,
    });

    // Non-handover outcomes keep handedOver === false
    for (const outcomeStatus of ['passed', 'failed', 'incomplete', 'not_run'] as const) {
      const nonHandover = sessionFromSummary(
        summary({
          state: 'ended',
          launcher: {
            running: false,
            mode: 'cold',
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          scenario: {
            ...scenarioSummary,
            status: outcomeStatus,
            over_at_ms: 400,
            handed_over: false,
          },
        }),
      );
      expect(nonHandover.scenario?.handedOver).toBe(false);
      expect(isScenarioHandedOver(nonHandover)).toBe(false);
      expect(isScenarioRunning(nonHandover)).toBe(false);
    }

    // Crashed session (no result, launcher not running) never counts as handed over
    const crashed = sessionFromSummary(
      summary({
        state: 'ended',
        launcher: {
          running: false,
          mode: 'cold',
          process_alive: false,
          exit_code: 1,
          signal: null,
          silent_s: null,
        },
        scenario: scenarioSummary,
      }),
    );
    expect(crashed.scenario?.handedOver).toBe(false);
    expect(isScenarioHandedOver(crashed)).toBe(false);
    expect(isScenarioRunning(crashed)).toBe(false);
  });

  it('preserves handover when scenario.handed_over is false alongside launcher_state.handed_over true or stale summary, and clears overAtMs on non-passed result', () => {
    const scenarioSummary = {
      file: 'scenarios/a.yaml',
      name: 'a',
      step_count: 2,
      steps: [],
      steps_omitted: 0,
      status: null,
      over_at_ms: null,
      handed_over: false,
    };
    const launcherHandedOver = {
      rev: 2,
      seq: 2,
      phase: 'running',
      paused: true,
      paused_at_ms: 500,
      holding: false,
      speed: 'max' as const,
      pacing: 'not-paced',
      stop: { requests: 0, by: null },
      scenario: true,
      handed_over: true,
      scenario_over_at_ms: 500,
      allowed: { write: { ok: true, reason: null, message: null, caution: null } },
      outside: [],
    };
    const fromSummary = sessionFromSummary(
      summary({ scenario: scenarioSummary, launcher_state: launcherHandedOver }),
    );
    expect(fromSummary.scenario).toMatchObject({
      handedOver: true,
      status: 'passed',
      overAtMs: 500,
    });
    expect(isScenarioHandedOver(fromSummary)).toBe(true);
    expect(isScenarioRunning(fromSummary)).toBe(false);

    // Live handover state followed by stale session summary (older rev, handed_over: false)
    let live = sessionFromSummary(summary({ scenario: scenarioSummary }));
    live = applyEvents(
      live,
      eventsFrom(1, [
        {
          event: 'state',
          rev: 2,
          phase: 'running',
          paused: true,
          paused_at_ms: 500,
          holding: false,
          speed: 'max',
          pacing: 'not-paced',
          stop: { requests: 0, by: null },
          scenario: true,
          handed_over: true,
          scenario_over_at_ms: 500,
          allowed: { write: { ok: true, reason: null, message: null } },
          outside: [],
        },
      ]),
    );
    const afterStaleSummary = applySummary(
      live,
      summary({
        scenario: scenarioSummary,
        launcher_state: {
          ...launcherHandedOver,
          rev: 1,
          handed_over: false,
          scenario_over_at_ms: null,
        },
      }),
    );
    expect(afterStaleSummary.scenario).toMatchObject({
      handedOver: true,
      status: 'passed',
      overAtMs: 500,
    });
    expect(isScenarioHandedOver(afterStaleSummary)).toBe(true);
    expect(isScenarioRunning(afterStaleSummary)).toBe(false);

    // Post-handover incomplete result with over_at_ms: null clears overAtMs and handedOver
    const incompleteResult = applyEvents(
      afterStaleSummary,
      eventsFrom(2, [
        {
          event: 'result',
          result: {
            vehicle_sil_run: 3,
            result: 'incomplete',
            end: 'stopped',
            ok: false,
            message: 'crashed',
            errors: 1,
            warnings: 0,
            notes: 0,
            simulation: 'ended',
            interrupted_by: null,
            timing: { sim_ms: 600 },
            participants: [],
            findings: [],
            check: null,
            scenario: {
              file: 'scenarios/a.yaml',
              name: 'a',
              status: 'incomplete',
              over_at_ms: null,
              end_ms: null,
              steps: [],
            },
          },
        },
      ]),
    );
    expect(incompleteResult.scenario).toMatchObject({
      status: 'incomplete',
      handedOver: false,
      overAtMs: null,
    });
    expect(isScenarioHandedOver(incompleteResult)).toBe(false);
  });

  it('preserves step provenance (file, name, call_stack) and case across events and summary', () => {
    const callStack = [
      {
        file: 'scenarios/cases.yaml',
        line: 31,
        name: 'run check',
        params: { throttle: 50, label: '定格' },
      },
    ];
    const tplStep = {
      index: 1,
      file: 'scenarios/templates/check.yaml',
      line: 22,
      kind: 'set',
      name: '定格: apply',
      text: 'set Engine.engine.throttle = 50',
      status: 'passed' as const,
      start_ms: 0,
      at_ms: 0,
      end_ms: 0,
      code: null,
      message: null,
      call_stack: callStack,
    };
    const initial = sessionFromSummary(
      summary({
        scenario: {
          file: 'scenarios/cases.yaml',
          name: 'load cases',
          case: '定格',
          step_count: 1,
          steps: [],
          steps_omitted: 0,
          status: null,
          over_at_ms: null,
        },
      }),
    );
    expect(initial.scenario?.case).toBe('定格');

    const withEvents = applyEvents(
      initial,
      events(
        {
          event: 'check',
          check: {
            ...check([{ name: 'A' }]),
            scenario: { file: 'scenarios/cases.yaml', name: 'load cases', case: '定格', steps: 1 },
          },
        },
        { event: 'scenario_step', step: tplStep },
      ),
    );
    expect(withEvents.scenario?.case).toBe('定格');
    expect(withEvents.scenario?.steps[0]).toMatchObject({
      file: 'scenarios/templates/check.yaml',
      name: '定格: apply',
      call_stack: callStack,
    });

    const ended = applyEvents(
      withEvents,
      eventsFrom(3, [
        {
          event: 'result',
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'ok',
            errors: 0,
            warnings: 0,
            notes: 0,
            simulation: 'ended',
            interrupted_by: null,
            timing: null,
            participants: [],
            findings: [],
            check: null,
            scenario: {
              file: 'scenarios/cases.yaml',
              name: 'load cases',
              case: '定格',
              status: 'passed',
              over_at_ms: 50,
              steps: [tplStep],
            },
          },
        },
      ]),
    );
    expect(ended.scenario?.case).toBe('定格');
    expect(ended.scenario?.steps[0]?.call_stack).toEqual(callStack);
  });

  it('preserves session.intent and tracks scenario.params across check and result', () => {
    const initial = sessionFromSummary(
      summary({
        file: 'sub/simulation.yaml',
        intent: {
          scenario: 'sub/scenarios/cases.yaml',
          case: 'idle',
          after_scenario: 'pause',
          variant: 'sil',
          params: { target_rpm: 1200 },
        },
        scenario: {
          file: 'sub/scenarios/cases.yaml',
          name: null,
          case: 'idle',
          step_count: null,
          steps: [],
          steps_omitted: 0,
          status: null,
          over_at_ms: null,
        },
      }),
    );
    expect(initial.intent).toEqual({
      scenario: 'sub/scenarios/cases.yaml',
      case: 'idle',
      after_scenario: 'pause',
      variant: 'sil',
      params: { target_rpm: 1200 },
    });
    expect(initial.timelineUrl).toBeNull();

    // Top-level timeline_url works on both manual runs (scenario === null) and scenario runs
    const manualWithTimeline = sessionFromSummary(
      summary({
        id: 'manual-1',
        scenario: null,
        timeline_url: 'api/timeline/manual-1',
      }),
    );
    expect(manualWithTimeline.scenario).toBeNull();
    expect(manualWithTimeline.timelineUrl).toBe('api/timeline/manual-1');

    const scenarioWithTimeline = sessionFromSummary(
      summary({
        id: 'scenario-1',
        timeline_url: 'api/timeline/scenario-1',
        scenario: {
          file: 'scenarios/a.yaml',
          name: 'a',
          step_count: 1,
          steps: [],
          steps_omitted: 0,
          status: 'passed',
          over_at_ms: 100,
        },
      }),
    );
    expect(scenarioWithTimeline.timelineUrl).toBe('api/timeline/scenario-1');

    const checked = applyEvents(
      initial,
      events({
        event: 'check',
        check: {
          ...check([{ name: 'A' }]),
          scenario: {
            file: 'sub/scenarios/cases.yaml',
            name: 'cases',
            case: 'idle',
            steps: 1,
            params: [
              {
                name: 'target_rpm',
                value: 1200,
                from: 'cli',
              },
              {
                name: 'mode',
                value: 'eco',
                from: 'default',
              },
            ],
            param_meta: [
              {
                name: 'target_rpm',
                type: 'integer',
                values: null,
                description: 'target rpm',
              },
              {
                name: 'mode',
                type: 'enum',
                values: ['eco', 'sport'],
                description: null,
              },
            ],
          },
        },
      }),
    );
    expect(checked.scenario?.params).toEqual([
      {
        name: 'target_rpm',
        value: 1200,
        from: 'cli',
      },
      {
        name: 'mode',
        value: 'eco',
        from: 'default',
      },
    ]);

    const ended = applyEvents(
      checked,
      eventsFrom(1, [
        {
          event: 'result',
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'ok',
            errors: 0,
            warnings: 0,
            notes: 0,
            simulation: 'ended',
            interrupted_by: null,
            timing: null,
            participants: [],
            findings: [],
            check: null,
            scenario: {
              file: 'sub/scenarios/cases.yaml',
              name: 'cases',
              case: 'idle',
              params: [
                {
                  name: 'target_rpm',
                  value: 1200,
                  from: 'cli',
                },
                {
                  name: 'mode',
                  value: 'eco',
                  from: 'default',
                },
              ],
              status: 'passed',
              over_at_ms: 100,
              steps: [],
            },
          },
        },
      ]),
    );
    expect(ended.scenario?.params).toEqual([
      {
        name: 'target_rpm',
        value: 1200,
        from: 'cli',
      },
      {
        name: 'mode',
        value: 'eco',
        from: 'default',
      },
    ]);

    const updated = applySummary(
      ended,
      summary({
        id: '1',
        file: 'sub/simulation.yaml',
        intent: { scenario: 'sub/scenarios/cases.yaml', case: 'load' },
      }),
    );
    expect(updated.intent).toEqual({ scenario: 'sub/scenarios/cases.yaml', case: 'load' });
  });

  it('merges step failure and can_evidence across live scenario_step, result, applySummary, and clears failure on non-failed', () => {
    const canEvZero = {
      network: 'CAN1',
      kind: 'raw' as const,
      can_id: 0x123,
      extended: false,
      matched_count: 0,
      signals: [],
    };
    const failureDetail = {
      at_ms: 150,
      code: 'scenario-failed',
      conditions: [
        {
          variable: 'Dashboard.speed',
          expected: [{ op: 'ge' as const, value: 1500, tolerance: null }],
          actual: 1200,
          sample_ms: 150,
        },
      ],
      writes: [],
    };
    const base = sessionFromSummary(
      summary({
        scenario: {
          file: 'scenarios/can_check.yaml',
          name: 'can_check',
          step_count: 2,
          steps: [],
          steps_omitted: 0,
          status: null,
          over_at_ms: null,
        },
      }),
    );

    // 1. Live scenario_step with can_evidence (no failure yet)
    const afterLive = applyEvents(
      base,
      eventsFrom(1, [
        {
          event: 'scenario_step',
          step: {
            index: 1,
            file: 'scenarios/can_check.yaml',
            line: 5,
            kind: 'expect_can',
            name: null,
            text: 'expect_can CAN1 0x123',
            status: 'failed',
            start_ms: 0,
            at_ms: 150,
            end_ms: 150,
            code: 'scenario-failed',
            message: 'no match',
            call_stack: null,
            can_evidence: canEvZero,
          },
        },
      ]),
    );
    expect(afterLive.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);
    expect('failure' in (afterLive.scenario?.steps[0] ?? {})).toBe(false);

    // 2. Partial failed update carries forward can_evidence and adds failure; subsequent partial failed carries forward both.
    const afterFailure = applyEvents(
      afterLive,
      eventsFrom(2, [
        {
          event: 'scenario_step',
          step: {
            index: 1,
            file: null,
            line: 5,
            kind: 'expect_can',
            name: null,
            text: 'expect_can CAN1 0x123',
            status: 'failed',
            start_ms: 0,
            at_ms: 150,
            end_ms: 150,
            code: 'scenario-failed',
            message: 'no match',
            call_stack: null,
            failure: failureDetail,
          },
        },
        {
          event: 'scenario_step',
          step: {
            index: 1,
            file: null,
            line: 5,
            kind: 'expect_can',
            name: null,
            text: 'expect_can CAN1 0x123',
            status: 'failed',
            start_ms: 0,
            at_ms: 150,
            end_ms: 150,
            code: 'scenario-failed',
            message: 'no match',
            call_stack: null,
          },
        },
      ]),
    );
    expect(afterFailure.scenario?.steps[0]?.failure).toEqual(failureDetail);
    expect(afterFailure.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);

    // 3. Transition from failed -> passed clears failure (key omitted) while keeping can_evidence.
    const afterCleared = applyEvents(
      afterFailure,
      eventsFrom(4, [
        {
          event: 'scenario_step',
          step: {
            index: 1,
            file: null,
            line: 5,
            kind: 'expect_can',
            name: null,
            text: 'expect_can CAN1 0x123',
            status: 'passed',
            start_ms: 0,
            at_ms: 160,
            end_ms: 160,
            code: null,
            message: null,
            call_stack: null,
          },
        },
      ]),
    );
    expect('failure' in (afterCleared.scenario?.steps[0] ?? {})).toBe(false);
    expect(afterCleared.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);

    // 4. Final result delivers both failure and can_evidence, and applySummary reconnect preserves them.
    const finalStep = {
      index: 1,
      file: 'scenarios/can_check.yaml',
      line: 5,
      kind: 'expect_can' as const,
      name: null,
      text: 'expect_can CAN1 0x123',
      status: 'failed' as const,
      start_ms: 0,
      at_ms: 150,
      end_ms: 150,
      code: 'scenario-failed',
      message: 'no match',
      call_stack: null,
      failure: failureDetail,
      can_evidence: canEvZero,
    };
    const afterResult = applyEvents(
      afterLive,
      eventsFrom(5, [
        {
          event: 'result',
          result: {
            file: 'sim.yaml',
            result: 'failed',
            end: 'completed',
            ok: false,
            message: 'failed',
            errors: 1,
            warnings: 0,
            notes: 0,
            simulation: 'ran',
            interrupted_by: null,
            timing: null,
            participants: [],
            findings: [],
            check: null,
            scenario: {
              file: 'scenarios/can_check.yaml',
              name: 'can_check',
              status: 'failed',
              over_at_ms: 150,
              steps: [finalStep],
            },
          } as unknown as RunResult,
        },
      ]),
    );
    expect(afterResult.scenario?.steps[0]?.failure).toEqual(failureDetail);
    expect(afterResult.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);

    const reconnected = applySummary(
      emptySession(),
      summary({
        state: 'ended',
        scenario: {
          file: 'scenarios/can_check.yaml',
          name: 'can_check',
          step_count: 1,
          steps: [finalStep],
          steps_omitted: 0,
          status: 'failed',
          over_at_ms: 150,
        },
      }),
    );
    expect(reconnected.scenario?.steps[0]?.failure).toEqual(failureDetail);
    expect(reconnected.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);

    // 5. Malformed failure: {} or can_evidence missing signals does NOT overwrite previously valid values.
    const malformedEv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 10,
        t_ms: 200,
        index: 1,
        line: 5,
        kind: 'expect_can',
        text: 'expect_can CAN1 0x123',
        status: 'failed',
        start_ms: 0,
        at_ms: 150,
        end_ms: 150,
        code: 'scenario-failed',
        message: 'no match',
        failure: {},
        can_evidence: { network: 'CAN1', kind: 'raw', matched_count: 0 },
      },
      'event',
      true,
    );
    expect(malformedEv).not.toBeNull();
    const afterMalformed = applyEvents(afterFailure, malformedEv ? [malformedEv] : []);
    expect(afterMalformed.scenario?.steps[0]?.failure).toEqual(failureDetail);
    expect(afterMalformed.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);

    // 6. Explicit null on partial update preserves prior valid failure/can_evidence on failed steps
    //    (matching Python sanitize_scenario_step parity), while failed -> passed clears failure.
    const nullFailedEv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 11,
        t_ms: 210,
        index: 1,
        line: 5,
        kind: 'expect_can',
        text: 'expect_can CAN1 0x123',
        status: 'failed',
        start_ms: 0,
        at_ms: 150,
        end_ms: 150,
        code: 'scenario-failed',
        message: 'no match',
        failure: null,
        can_evidence: null,
      },
      'event',
      true,
    );
    const afterNullFailed = applyEvents(afterFailure, nullFailedEv ? [nullFailedEv] : []);
    expect(afterNullFailed.scenario?.steps[0]?.failure).toEqual(failureDetail);
    expect(afterNullFailed.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);

    const nullPassedEv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 12,
        t_ms: 220,
        index: 1,
        line: 5,
        kind: 'expect_can',
        text: 'expect_can CAN1 0x123',
        status: 'passed',
        start_ms: 0,
        at_ms: 160,
        end_ms: 160,
        code: null,
        message: null,
        failure: null,
        can_evidence: null,
      },
      'event',
      true,
    );
    const afterNullPassed = applyEvents(afterNullFailed, nullPassedEv ? [nullPassedEv] : []);
    expect('failure' in (afterNullPassed.scenario?.steps[0] ?? {})).toBe(false);
    expect(afterNullPassed.scenario?.steps[0]?.can_evidence).toEqual(canEvZero);
  });
});
