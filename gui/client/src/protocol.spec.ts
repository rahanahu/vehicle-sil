import { HttpError, errorMessage } from './http';
import { alreadyRunning, defaultRuntime, serverAllowed } from './testing/front-harness';
import { httpExamples, webSocketExamples } from './testing/protocol-examples';
import { buildProtocolExample } from './testing/protocol-fixtures';
import {
  ProtocolError,
  Unreadable,
  readAppInfo,
  readCheckResponse,
  readConfigList,
  readConfigText,
  readConnections,
  readDashboardResponse,
  readLauncherEvent,
  readOperationReport,
  readPrepareResponse,
  readRecording,
  readRetainedTimelineSummary,
  readRunResponse,
  readRuntimeStatus,
  readSavedConfig,
  readScenarioList,
  readServerAllowed,
  readServerMessage,
  readSessionResponse,
  readSessionRuntime,
  readSessionTimelines,
  readTimeResponse,
  readVariablesReport,
  readVariablesSummary,
  readWriteResponse,
} from './protocol';

/** Per request path, the function that reads the successful answer. */
const READERS: Record<string, (value: unknown) => unknown> = {
  'GET api/app': readAppInfo,
  'GET api/configs': readConfigList,
  'GET api/config': readConfigText,
  'POST api/check': readCheckResponse,
  'POST api/describe': readCheckResponse,
  'POST api/config': readSavedConfig,
  'POST api/connections': readConnections,
  'POST api/prepare': readPrepareResponse,
  'POST api/run': readRunResponse,
  'POST api/stop-session': readRunResponse,
  'POST api/time': readTimeResponse,
  'GET api/session': readSessionResponse,
  'POST api/write': readWriteResponse,
  'GET api/dashboard': readDashboardResponse,
  'GET api/scenarios': readScenarioList,
  'GET api/recording': readRecording,
};

const SAMPLE_ALLOWED = serverAllowed(1, alreadyRunning);
const makeMinimalSummary = <T extends Record<string, unknown> = Record<string, unknown>>(
  overrides: T = {} as T,
) => ({
  id: '1',
  state: 'running',
  launcher: {
    running: true,
    mode: 'cold',
    process_alive: true,
    exit_code: null,
    signal: null,
    silent_s: null,
  },
  stop: 'none',
  file: 'sim.yaml',
  speed: 1,
  intent: {},
  phase: 'running',
  last_seq: 1,
  last_t_ms: 10,
  time: null,
  last_command: null,
  launcher_state: null,
  allowed: SAMPLE_ALLOWED,
  check: null,
  participants: [],
  findings: [],
  result: null,
  log: {},
  problems: [],
  problems_omitted: 0,
  timeline_url: null,
  ...overrides,
});

describe('the readers accept every example of gui/protocol', () => {
  it('requires the simulation marker on every configuration listing entry', () => {
    const files = [
      { path: 'simulation.yaml', simulation: true },
      { path: 'scenarios/drive.yaml', simulation: false },
    ];
    expect(readConfigList({ files, truncated: false }).files).toEqual(files);
    expect(() => readConfigList({ files: [{ path: 'older.yaml' }], truncated: false })).toThrow(
      ProtocolError,
    );
  });

  it('reads the HTTP answers, and the message of every error', async () => {
    const examples = await httpExamples();
    expect(examples.length).toBeGreaterThan(10);
    for (const example of examples) {
      const key = `${example.request.method} ${example.request.path.split('?')[0]}`;
      if (example.status >= 400) {
        const error = HttpError.from(example.status, '', example.response);
        const message = (example.response as { error: { message: string } }).error.message;
        expect(errorMessage(error), example.name).toBe(message);
        continue;
      }
      if (key.startsWith('GET api/timeline/')) {
        expect((example.response as Record<string, unknown>)['vehicle_sil_timeline']).toBe(4);
        continue;
      }
      const read = READERS[key];
      expect(read, `${example.name}: no reader for ${key}`).toBeDefined();
      expect(() => read(example.response), example.name).not.toThrow();
    }
  });

  it('reads the lines the server skipped in the standard error, and the fields it left out', async () => {
    const examples = await webSocketExamples();
    const stderr = examples
      .flatMap((example) => example.server)
      .map((message) => readServerMessage(message))
      .filter((message) => message?.type === 'error' && message.code === 'launcher-stderr');
    expect(stderr.length).toBeGreaterThan(0);
    expect(
      stderr.every((message) => message?.type === 'error' && message.skipped === undefined),
    ).toBe(true);
    // Notice of lines dropped in between (a shape the examples lack: a launcher writing more than 50 lines to stderr)
    const gap = readServerMessage({
      type: 'error',
      run_id: '1',
      code: 'launcher-stderr',
      message: 'the launcher wrote 7 more lines to its standard error here',
      detail: { skipped: 7 },
    });
    expect(gap).toMatchObject({ type: 'error', code: 'launcher-stderr', skipped: 7 });
    expect(
      readServerMessage({
        type: 'error',
        run_id: '1',
        code: 'x',
        message: 'm',
        detail: { skipped: -1 },
      }),
    ).not.toHaveProperty('skipped');

    const running = buildProtocolExample('session-running') as {
      response: { session: Record<string, unknown> };
    };
    const raw = running.response.session;
    const participants = raw['participants'] as Record<string, unknown>[];
    expect(participants.length).toBeGreaterThan(0);
    const summary = readSessionResponse({
      session: {
        ...raw,
        time: { sim_ms: 250, omitted_fields: ['wall_clock'] },
        participants: [{ ...participants[0], omitted_fields: ['environment'] }],
      },
    });
    expect(summary?.time?.omitted_fields).toEqual(['wall_clock']);
    expect(summary?.participants[0].omitted_fields).toEqual(['environment']);
    expect(readSessionResponse(running.response)?.participants[0].omitted_fields).toEqual([]);
  });

  it('reads the launcher state and the stop request of a summary, and the run acknowledgement', () => {
    const ack = readRunResponse((buildProtocolExample('run') as { response: unknown }).response);
    expect(ack).toEqual({ instance: '0123456789abcdef', run_id: '1' });
    const summary = readSessionResponse(
      (buildProtocolExample('session-running') as { response: unknown }).response,
    );
    expect(summary?.launcher.running).toBe(true);
    expect(summary?.stop).toBe('none');
  });

  it('reads what the server and the launcher accept now', async () => {
    const examples = await webSocketExamples();
    const messages = examples.flatMap((example) => example.server.map((m) => readServerMessage(m)));
    // hello carries what the server accepts, also when there is no run
    const hello = messages.find((m) => m?.type === 'hello' && m.session === null);
    expect(hello?.type === 'hello' && hello.allowed?.start).toEqual({
      ok: true,
      reason: null,
      message: null,
    });
    // and whether it saves a configuration file (save has a caution besides)
    expect(hello?.type === 'hello' && hello.allowed?.save).toEqual({
      ok: true,
      reason: null,
      message: null,
      caution: null,
    });
    // the allowed message carries the same shape, ordered by stream_seq
    const own = examples
      .find((example) => example.name === 'ws-allowed')
      ?.server.map((m) => readServerMessage(m));
    const seqs = (own ?? []).flatMap((m) =>
      m?.type === 'hello' || m?.type === 'allowed' ? [m.stream_seq ?? 0] : [],
    );
    expect(seqs.length).toBe(3);
    expect(seqs.every((seq, i) => i === 0 || seq > (seqs[i - 1] ?? 0))).toBe(true);
    const states = messages.flatMap((m) =>
      m?.type === 'event' && m.event.event === 'state' ? [m.event] : [],
    );
    expect(states.length).toBeGreaterThan(0);
    for (const state of states) {
      expect(Object.keys(state.allowed)).toEqual(
        expect.arrayContaining(['pause', 'resume', 'step', 'speed', 'run_until', 'stop', 'write']),
      );
      expect(state.allowed['step']?.raw?.['max_ms'], 'the range stays in raw').toBeDefined();
    }
    // the summary keeps the last state with its seq, and says what the server accepts
    const summaries = messages.flatMap((m) => (m?.type === 'session' ? [m.session] : []));
    const kept = summaries.find((s) => s.launcher_state !== null);
    expect(kept?.launcher_state?.rev).toBeGreaterThan(0);
    expect(kept?.launcher_state?.seq).not.toBeNull();
    expect(summaries.every((s) => s.allowed !== null)).toBe(true);
    const running = summaries.find((s) => s.state === 'running');
    expect(running?.allowed?.start).toMatchObject({ ok: false, reason: 'already-running' });
    expect(running?.allowed?.start.message).toEqual(expect.any(String));
    const ended = summaries.find((s) => s.state === 'ended');
    expect(ended?.allowed?.start.ok).toBe(true);
    expect(ended?.allowed?.stop).toMatchObject({ ok: false, reason: 'not-running' });
  });

  it('reads the id and the reason of a command answer, and the id of a time command', async () => {
    const examples = await webSocketExamples();
    const commands = examples
      .flatMap((example) => example.server.map((m) => readServerMessage(m)))
      .flatMap((m) => (m?.type === 'event' && m.event.event === 'command' ? [m.event] : []));
    expect(
      commands.some((c) => c.reason !== null),
      'a refused command has its reason',
    ).toBe(true);
    expect(commands.every((c) => c.id === null || Number.isInteger(c.id))).toBe(true);
    const answer = (buildProtocolExample('time') as { response: unknown }).response;
    expect(readTimeResponse(answer).id).toBeNull();
    expect(readTimeResponse({ run_id: '1', command: { command: 'pause', id: 7 } }).id).toBe(7);
  });

  it('reads the participants and states of an availability notification', async () => {
    const examples = await webSocketExamples();
    const told = examples
      .flatMap((example) => example.server.map((m) => readServerMessage(m)))
      .flatMap((m) => (m?.type === 'availability' ? [m] : []));
    expect(told.length).toBeGreaterThan(0);
    for (const m of told) {
      const states = Object.values(m.peers).flatMap((peer) => Object.values(peer));
      expect(states.length).toBeGreaterThan(0);
      expect(states.every((s) => ['unknown', 'active', 'inactive'].includes(s))).toBe(true);
    }
    expect(
      readServerMessage({
        type: 'availability',
        stream_seq: 5,
        run_id: '3',
        peers: { Engine: { a: 'inactive', b: 'active', c: 'unknown' } },
      }),
    ).toEqual({
      type: 'availability',
      stream_seq: 5,
      run_id: '3',
      peers: { Engine: { a: 'inactive', b: 'active', c: 'unknown' } },
    });
    expect(() =>
      readServerMessage({
        type: 'availability',
        stream_seq: 5,
        run_id: '3',
        peers: { Engine: { a: 'inactive', b: 'sometimes' } },
      }),
    ).toThrow(ProtocolError);
  });

  it('reads every WebSocket message, passing over what it does not know', async () => {
    const examples = await webSocketExamples();
    expect(examples.map((example) => example.name)).toContain('ws-pass');
    for (const example of examples) {
      for (const [i, message] of example.server.entries()) {
        const read = (() => {
          try {
            return readServerMessage(message);
          } catch (error) {
            throw new Error(`${example.name} server[${i}]: ${String(error)}`, { cause: error });
          }
        })();
        const raw = message as { type: string; event?: { event: string } };
        // A launcher event the parser does not know is skipped: a made-up one
        const skipped = raw.event?.event === 'mystery';
        if (raw.type === 'event' && skipped) {
          expect(read, `${example.name} server[${i}]`).toBeNull();
        } else {
          expect(read?.type, `${example.name} server[${i}]`).toBe(raw.type);
        }
      }
    }
  });

  it('reads the time, the commands and the timing of a run with time commands', () => {
    const read = (name: string) =>
      ((buildProtocolExample(name) as { server: unknown[] }).server ?? []).map((message) =>
        readServerMessage(message),
      );
    const time = read('ws-time');
    const events = time.flatMap((m) => (m?.type === 'event' ? [m.event] : []));
    expect(events.filter((e) => e.event === 'command').map((e) => e.unreadable)).not.toContain(
      expect.anything(),
    );
    const step = events.find((e) => e.event === 'command' && e.command === 'step');
    expect(step).toMatchObject({ accepted: true, ms: 25, message: null });
    const refused = events.filter((e) => e.event === 'command' && !e.accepted);
    expect(refused.length).toBe(1);
    const times = events.flatMap((e) => (e.event === 'time' ? [e] : []));
    expect(times[0]).toMatchObject({ sim_ms: 0, late_steps: 0 });
    // Whether it stands still and the speed set are the state's to say
    expect(times.some((t) => 'paused' in t || 'speed' in t)).toBe(false);
    const states = events.flatMap((e) => (e.event === 'state' ? [e] : []));
    expect(states.some((s) => s.speed === 1 && s.paused === false)).toBe(true);
    const end = time.at(-1);
    expect(end?.type === 'session' && end.session.result?.timing).toMatchObject({
      speed: 1,
      time_step_ms: 5,
    });
    expect(end?.type === 'session' && end.session.launcher_state?.paused).toBe(false);

    const late = read('ws-late').flatMap((m) => (m?.type === 'event' ? [m.event] : []));
    expect(late.find((e) => e.event === 'time' && (e.late_ms ?? 0) > 0) as unknown).toMatchObject({
      late_ms: 200,
      late_steps: 1,
      slipped_ms: 200,
    });
    expect(late.some((e) => e.event === 'finding' && e.finding.code === 'behind-real-time')).toBe(
      true,
    );
  });

  it('reads the control links of the participants, in the check, the events and the summary', () => {
    const example = buildProtocolExample('ws-control-trouble') as { server: unknown[] };
    const read = example.server.map((m) => readServerMessage(m));
    const links = read.flatMap((m) =>
      m?.type === 'event' && m.event.event === 'control_link' ? [[m.event.name, m.event.link]] : [],
    );
    const link = (state: string, extra = {}) => ({
      state,
      variables: null,
      version: null,
      late_messages: null,
      ...extra,
    });
    expect(links).toEqual([
      ['Engine', link('no_hello')],
      ['Dashboard', link('version_mismatch', { version: 1 })],
      ['Gauge', link('not_offered')],
      ['Logger', link('none')],
    ]);
    const check = read.flatMap((m) =>
      m?.type === 'event' && m.event.event === 'check' ? [m.event.check] : [],
    )[0];
    expect(check?.participants.map((p) => p.control)).toEqual([
      { transport: 'silkit', wire_version: 2, wire_revision: 1 },
      { transport: 'silkit', wire_version: 2, wire_revision: 1 },
      null,
      null,
    ]);
    expect(check?.findings.map((f) => f.code)).toContain('control-link-not-offered');
    const end = read.at(-1);
    const states = ['no_hello', 'version_mismatch', 'not_offered', 'none'];
    expect(
      end?.type === 'session' && end.session.participants.map((p) => p.control_link?.state),
    ).toEqual(states);
    expect(
      end?.type === 'session' && end.session.result?.participants.map((p) => p.control_link?.state),
    ).toEqual(states);
    expect(
      end?.type === 'session' && end.session.result?.participants[0].control_link?.late_messages,
    ).toBe(0);
  });

  it('reads a time event that has only sim_ms', () => {
    const read = readLauncherEvent({ event: 'time', seq: 3, t_ms: 0, sim_ms: 1000 }, 'e', true);
    expect(read).toMatchObject({ sim_ms: 1000, actual_speed: null, late_steps: null });
    expect(read?.unreadable).toBeUndefined();
  });

  it('reads the summary in the hello of a replay', () => {
    const replay = buildProtocolExample('ws-replay') as { server: unknown[] };
    const hello = readServerMessage(replay.server[0]);
    expect(hello?.type).toBe('hello');
    if (hello?.type !== 'hello') return;
    expect(hello.session?.state).toBe('ended');
    expect(hello.session?.result?.result).toBe('passed');
    expect(hello.replay?.after_stream_seq).toBeNull();
  });
});

describe('the readers read summaries and events part by part', () => {
  it('keeps own keys named __proto__ in a session and its partial records', () => {
    const name = '__proto__';
    const selection = { physical: 'eth0', virtual: 'tap:host0' };
    const counts = { kept: 3, dropped: 1 };
    const summary = readSessionResponse({
      session: makeMinimalSummary({
        intent: { connect: { [name]: selection } },
        log: { [name]: counts, unreadable: null },
      }),
    });
    expect(Object.entries(summary?.intent.connect ?? {})).toEqual([[name, selection]]);
    expect(Object.entries(summary?.log ?? {})).toEqual([[name, counts]]);
    expect(summary?.unreadable).toContain('log.unreadable');
  });

  it('keeps what it can read of a summary, and names the parts it cannot read', () => {
    const ended = buildProtocolExample('session-ended') as {
      response: { session: Record<string, unknown> };
    };
    const raw = structuredClone(ended.response.session);
    raw['findings'] = [{ severity: 'error', message: 'm', code: 5 }, 'junk'];
    raw['participants'] = [{ name: 'A', state: 'ended', signal: 9 }];
    (raw['result'] as Record<string, unknown>)['vehicle_sil_run'] = 4;
    const summary = readSessionResponse({ session: raw });
    expect(summary?.findings).toEqual([expect.objectContaining({ code: '', message: 'm' })]);
    expect(summary?.participants[0]).toMatchObject({ name: 'A', state: 'ended', signal: null });
    expect(summary?.result?.result).toBe('passed');
    expect([...(summary?.unreadable ?? [])].sort()).toEqual([
      'findings',
      'findings.code',
      'participants.signal',
      'result.vehicle_sil_run',
    ]);
    // If the core (id, state, launcher, stop) cannot be read, the summary cannot be read
    expect(() => readSessionResponse({ session: { ...raw, launcher: null } })).toThrow(
      /response\.session\.launcher: expected an object/,
    );
  });

  it('reads an event whose loose fields are missing or of other types, and names them', () => {
    const read = readServerMessage({
      type: 'event',
      stream_seq: 4,
      run_id: '1',
      event: { event: 'participant', seq: 4, name: 'A', state: 'joined', signal: 9 },
    });
    expect(read).toMatchObject({
      type: 'event',
      stream_seq: 4,
      event: { name: 'A', state: 'joined', signal: null, t_ms: null },
    });
    expect(read?.type === 'event' && read.event.unreadable).toEqual(['participant.signal']);
  });
});

describe('the readers refuse what they cannot read', () => {
  const finding = {
    event: 'finding',
    seq: 3,
    t_ms: 30,
    severity: 'error',
    code: 'x',
    file: null,
    line: null,
    participant: null,
    network: null,
    message: 'm',
    detail: null,
  };

  it('refuses an allowed without save, or a save without caution', () => {
    const item = { ok: true, reason: null, message: null };
    const allowed = { rev: 1, start: item, stop: item, force: item };
    expect(() =>
      readServerAllowed({ ...allowed, save: { ...item, caution: null } }, 'a'),
    ).not.toThrow();
    expect(() => readServerAllowed(allowed, 'a')).toThrow(ProtocolError);
    expect(() => readServerAllowed({ ...allowed, save: item }, 'a')).toThrow(ProtocolError);
  });

  it('ignores unknown fields and unknown events', () => {
    expect(readLauncherEvent({ ...finding, colour: 'blue' }, 'e')).toMatchObject({
      event: 'finding',
      finding: { code: 'x', message: 'm' },
    });
    expect(readLauncherEvent({ event: 'mystery', seq: 1, t_ms: 0 }, 'e')).toBeNull();
    expect(readServerMessage({ type: 'later', anything: 1 })).toBeNull();
  });

  it('reads a run with a scenario: its steps, the check, the result and the summary', () => {
    const run = buildProtocolExample('ws-scenario') as { server: unknown[] };
    const messages = run.server.map((m) => readServerMessage(m));
    const steps = messages.flatMap((m) =>
      m?.type === 'event' && m.event.event === 'scenario_step' ? [m.event.step] : [],
    );
    expect(steps.map((step) => `${step.index} ${step.status}`)).toEqual([
      '1 running',
      '1 passed',
      '2 running',
      '2 failed',
    ]);
    expect(steps[3]).toMatchObject({ line: 7, code: 'scenario-failed', kind: 'expect' });
    const ended = messages.filter((m) => m?.type === 'session').at(-1);
    expect(ended?.type === 'session' && ended.session?.scenario).toMatchObject({
      file: 'scenarios/fails.yaml',
      name: 'speed too high',
      step_count: 3,
      status: 'failed',
    });
    const result = messages.find((m) => m?.type === 'event' && m.event.event === 'result');
    expect(
      result?.type === 'event' && result.event.event === 'result' && result.event.result.scenario,
    ).toMatchObject({ status: 'failed', steps: [{}, {}, { status: 'not_run' }] });
    // A step whose index or status cannot be read is not a step
    expect(() =>
      readLauncherEvent({ event: 'scenario_step', seq: 7, t_ms: 0, index: 'x', status: 'ok' }, 'e'),
    ).toThrow(ProtocolError);
  });

  it('names the place of a missing or wrong field', () => {
    expect(() => readLauncherEvent({ ...finding, message: 5 }, 'e')).toThrow(
      new ProtocolError('e.message', 'a string'),
    );
    expect(() => readLauncherEvent({ event: 'log', seq: 1, t_ms: 0, source: 'A' }, 'e')).toThrow(
      /e\.line: expected a string/,
    );
  });

  it('refuses a format version it does not know', () => {
    expect(() => readServerMessage({ type: 'hello', vehicle_sil_gui: 99 })).toThrow(
      /vehicle_sil_gui: expected format version 7/,
    );
    // Protocol 6 and older servers are refused with zero partial operation
    expect(() => readServerMessage({ type: 'hello', vehicle_sil_gui: 6 })).toThrow(
      /vehicle_sil_gui: expected format version 7/,
    );
    expect(() => readServerMessage({ type: 'hello', vehicle_sil_gui: 5 })).toThrow(
      /vehicle_sil_gui: expected format version 7/,
    );
  });

  it('falls back to the status when an error is not in the server form', () => {
    const error = HttpError.from(502, 'Bad Gateway', 'down');
    expect(errorMessage(error)).toBe('HTTP 502 Bad Gateway');
    expect(error.problem).toBeNull();
    expect(errorMessage(new HttpError(0, '', null))).toBe('HTTP 0');
  });

  it('reads the variables of every summary that has them', async () => {
    const summaries = (await webSocketExamples())
      .flatMap((example) => example.server)
      .flatMap((message) => {
        const m = message as {
          type: string;
          session?: { variables?: unknown };
          variables?: unknown;
        };
        return m.type === 'hello' && m.session
          ? [m.session.variables]
          : m.type === 'variables'
            ? [m.variables]
            : [];
      });
    const read = summaries.map((summary) => readVariablesSummary(summary));
    expect(read.length).toBeGreaterThan(10);
    expect(new Set(read.map((v) => v.state))).toEqual(
      new Set(['connecting', 'ready', 'failed', 'ended']),
    );
    const ready = read.find((v) => v.state === 'ready');
    const variable = (name: string) => ready?.peers[0].variables.find((v) => v.name === name);
    expect(variable('ecu.connected')).toMatchObject({
      type: 'bool',
      writable: true,
      builtin: true,
    });
    expect(variable('engine.demand')).toMatchObject({
      name: 'engine.demand',
      type: 'real',
      writable: true,
      builtin: false,
    });
    expect(variable('engine.mode')?.enum).toEqual([
      { name: 'off', value: 0 },
      { name: 'on', value: 1 },
    ]);
  });

  it('reads additive runtime status, prepare responses, and 2-axis launcher fields', () => {
    const rt = readRuntimeStatus(
      {
        mode: 'hot',
        state: 'ready',
        config: 'a.yaml',
        reason: null,
        message: null,
      },
      'runtime',
    );
    expect(rt).toEqual({
      mode: 'hot',
      state: 'ready',
      config: 'a.yaml',
      reason: null,
      message: null,
    });

    const prep = readPrepareResponse({
      instance: 'inst-1',
    });
    expect(prep).toEqual({ instance: 'inst-1' });

    const allowed = {
      start: { ok: true, reason: null, message: null },
      stop: { ok: false, reason: 'not-running', message: 'not running' },
      force: { ok: false, reason: 'not-running', message: 'not running' },
      save: { ok: true, reason: null, message: null, caution: null },
    };
    expect(() => readSessionRuntime({ instance: 'inst-1', session: null, allowed })).toThrow(
      ProtocolError,
    );
    expect(readSessionRuntime({ instance: 'inst-1', session: null, allowed, runtime: rt })).toEqual(
      rt,
    );

    const rtMsg = readServerMessage({ type: 'runtime', stream_seq: 1, runtime: rt });
    expect(rtMsg).toEqual({ type: 'runtime', stream_seq: 1, runtime: rt });

    const helloMsg = readServerMessage({
      type: 'hello',
      vehicle_sil_gui: 7,
      stream_seq: 0,
      instance: 'inst-1',
      session: null,
      allowed,
      replay: null,
      runtime: rt,
    });
    expect(helloMsg?.type === 'hello' && helloMsg.runtime).toEqual(rt);
  });

  it('reads variables summaries and operation reports strictly or leniently with Unreadable', () => {
    const rawVars = {
      state: 123,
      reason: 45,
      initial: { state: 'pending' },
      peers: [
        {
          name: 'Engine',
          connected: 'yes',
          step0_eligible: true,
          variables: [
            {
              name: 'mode',
              type: 9,
              role: 7,
              writable: 'true',
              builtin: 'true',
              unit: null,
              min: '0',
              max: Infinity,
              step: 0.5,
              description: false,
              enum: [{ name: 'bad' }, { name: 'ok', value: 1 }],
              availability: 'inactive',
            },
            { name: 42 },
          ],
        },
        { connected: true, step0_eligible: false },
      ],
      peers_omitted: -2,
      variables_omitted: 3,
      operations_from_seq: null,
      operations_open_omitted: 'none',
    };
    expect(() => readVariablesSummary(rawVars)).toThrow(ProtocolError);
    // Dropping broken members and combining with initial.state === 'ready' MUST throw ProtocolError even with u!
    expect(() =>
      readVariablesReport(
        { ...rawVars, initial: { state: 'ready' } },
        'variables',
        new Unreadable('variables'),
      ),
    ).toThrow(ProtocolError);
    const uVars = new Unreadable('variables');
    const lenientVars = readVariablesReport(rawVars, 'variables', uVars);
    expect(lenientVars).toEqual({
      state: 'unknown',
      reason: null,
      initial: { state: 'pending' },
      peers: [
        {
          name: 'Engine',
          connected: false,
          step0_eligible: true,
          variables: [
            {
              name: 'mode',
              type: '',
              role: 'output',
              writable: false,
              builtin: false,
              unit: '',
              min: null,
              max: null,
              step: 0.5,
              description: '',
              enum: [{ name: 'ok', value: 1 }],
              availability: 'inactive',
            },
          ],
        },
      ],
      peers_omitted: 0,
      variables_omitted: 3,
      operations: [],
      operations_from_seq: 0,
      operations_open_omitted: 0,
    });
    expect(uVars.parts).toContain('peers.variables.builtin');
    expect(uVars.parts).toContain('operations_from_seq');

    const withBuiltin = (builtin: unknown) => ({
      state: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [
        {
          name: 'Engine',
          connected: true,
          step0_eligible: true,
          variables: [
            {
              name: 'ecu.connected',
              type: 'bool',
              role: 'input',
              writable: true,
              ...(builtin === undefined ? {} : { builtin }),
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
    });
    expect(readVariablesSummary(withBuiltin(true)).peers[0].variables[0].builtin).toBe(true);
    expect(readVariablesSummary(withBuiltin(false)).peers[0].variables[0].builtin).toBe(false);
    expect(readVariablesSummary(withBuiltin(undefined)).peers[0].variables[0].builtin).toBe(false);
    for (const invalid of [null, 1, 'true']) {
      expect(() => readVariablesSummary(withBuiltin(invalid))).toThrow(ProtocolError);
    }

    const rawOp = {
      seq: 7,
      state: 'rejected',
      done: 'yes',
      peers: {
        Engine: {
          state: 5,
          applied_at_ms: '10',
          late: 'no',
          reason: 99,
          applied_writes: -1,
          failed_write: 0,
        },
        Broken: 'not-an-object',
      },
    };
    expect(() => readOperationReport(rawOp, 'operation')).toThrow(ProtocolError);
    const uOp = new Unreadable('operation');
    expect(readOperationReport(rawOp, 'operation', uOp)).toEqual({
      seq: 7,
      state: 'rejected',
      done: false,
      peers: {
        Engine: {
          state: 'unknown',
          applied_at_ms: null,
          late: false,
          reason: null,
          applied_writes: null,
          failed_write: 0,
        },
      },
    });
  });

  it('reads Recording.end_ms and SummaryScenario.handed_over cleanly', () => {
    const baseRecording = {
      run_id: '1',
      file: 'sim.yaml',
      state: 'ended',
      available: true,
      reason: null,
      writes: 1,
      omitted: 0,
      steps: 1,
      yaml: 'vehicle_sil_scenario: 1\nend_ms: 1200\n',
    };
    expect(readRecording({ recording: { ...baseRecording, end_ms: 1200 } })?.end_ms).toBe(1200);
    expect(readRecording({ recording: { ...baseRecording, end_ms: null } })?.end_ms).toBeNull();
    expect(readRecording({ recording: baseRecording })?.end_ms).toBeNull();
    expect(() => readRecording({ recording: { ...baseRecording, end_ms: 12.5 } })).toThrow(
      ProtocolError,
    );
    expect(() => readRecording({ recording: { ...baseRecording, end_ms: -1 } })).toThrow(
      ProtocolError,
    );
    expect(() => readRecording({ recording: { ...baseRecording, writes: -1 } })).toThrow(
      ProtocolError,
    );

    const legacy = readRecording({ recording: baseRecording });
    expect(legacy?.kept_inputs).toBeUndefined();
    expect(legacy?.segments).toBeUndefined();
    expect('kept_inputs' in (legacy ?? {})).toBe(false);
    expect('segments' in (legacy ?? {})).toBe(false);

    const withGenerations = readRecording({
      recording: {
        ...baseRecording,
        writes: 2,
        steps: 2,
        end_ms: 1200,
        yaml: null,
        reason:
          'writes were applied across multiple peer launch generations: save each generation separately from segments',
        kept_inputs: {
          Engine: {
            'engine.throttle': { value: 50, seq: 3, incarnation: 'inc-2', connection_id: 2 },
          },
        },
        segments: [
          {
            index: 0,
            peers: { Engine: { generation: 1, incarnation: 'inc-1' } },
            writes: 1,
            omitted: 0,
            steps: 1,
            end_ms: null,
            yaml: 'vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 1010\n    set:\n      Engine.engine.throttle: 24\n',
          },
          {
            index: 1,
            peers: { Engine: { generation: 2, incarnation: 'inc-2' } },
            writes: 1,
            omitted: 0,
            steps: 1,
            end_ms: 1200,
            yaml: 'vehicle_sil_scenario: 2\nend_ms: 1200\nsteps:\n  - at_ms: 1010\n    set:\n      Engine.engine.throttle: 35\n',
          },
        ],
      },
    });
    expect(withGenerations?.yaml).toBeNull();
    expect(withGenerations?.kept_inputs).toEqual({
      Engine: {
        'engine.throttle': { value: 50, seq: 3, incarnation: 'inc-2', connection_id: 2 },
      },
    });
    expect(withGenerations?.segments).toHaveLength(2);
    expect(withGenerations?.segments?.[0].end_ms).toBeNull();
    expect(withGenerations?.segments?.[1].peers['Engine']).toEqual({
      generation: 2,
      incarnation: 'inc-2',
    });
    expect(() => readRecording({ recording: { ...baseRecording, kept_inputs: null } })).toThrow(
      ProtocolError,
    );
    expect(() => readRecording({ recording: { ...baseRecording, segments: null } })).toThrow(
      ProtocolError,
    );

    const runningSummary = makeMinimalSummary({
      scenario: {
        file: 'scenarios/a.yaml',
        name: 'a',
        step_count: 1,
        steps: [],
        steps_omitted: 0,
        status: 'passed',
        over_at_ms: 500,
      },
    });
    const withoutHandedOver = readSessionResponse({ session: runningSummary });
    expect(withoutHandedOver?.scenario?.handed_over).toBeUndefined();
    expect(withoutHandedOver?.unreadable).toEqual([]);

    const withHandedOver = readSessionResponse({
      session: { ...runningSummary, scenario: { ...runningSummary.scenario, handed_over: true } },
    });
    expect(withHandedOver?.scenario?.handed_over).toBe(true);
    expect(withHandedOver?.unreadable).toEqual([]);

    const badHandedOver = readSessionResponse({
      session: {
        ...runningSummary,
        scenario: { ...runningSummary.scenario, handed_over: 'yes' },
      },
    });
    expect(badHandedOver?.scenario?.handed_over).toBe(false);
    expect(badHandedOver?.unreadable).toContain('scenario.handed_over');
  });

  it('reads check scenario case metadata, param_meta, missing_params, and top-level variant/params', () => {
    const check = readCheckResponse({
      check: {
        vehicle_sil_check: 2,
        file: 'sub/simulation.yaml',
        result: 'usage',
        errors: 1,
        warnings: 0,
        notes: 0,
        variant: 'hil',
        variants: ['hil', 'sil'],
        params: [{ name: 'throttle', value: 50, from: 'default' }],
        participants: [
          {
            name: 'Engine',
            line: 4,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described',
            variables: null,
            control: null,
          },
        ],
        networks: [],
        findings: [
          {
            severity: 'error',
            code: 'scenario-case-required',
            file: 'sub/scenarios/cases.yaml',
            line: 1,
            participant: null,
            network: null,
            message: 'choose one case with --case',
            detail: null,
          },
        ],
        hot_eligibility: { eligible: true, reason: null },
        scenario: {
          file: 'sub/scenarios/cases.yaml',
          name: 'drive cases',
          case: null,
          cases: [
            { name: 'idle', only: null },
            { name: 'full_load', only: ['hil'] },
          ],
          steps: 0,
          params: [
            {
              name: 'mode',
              value: 'eco',
              from: 'default',
            },
          ],
          param_meta: [
            {
              name: 'mode',
              type: 'enum',
              values: ['eco', 'sport'],
              description: 'drive mode',
            },
            {
              name: 'target_rpm',
              type: 'integer',
              description: 'target engine rpm',
            },
          ],
          missing_params: ['target_rpm'],
        },
      },
    });

    expect(check.result).toBe('usage');
    expect(check.variant).toBe('hil');
    expect(check.variants).toEqual(['hil', 'sil']);
    expect(check.params).toEqual([{ name: 'throttle', value: 50, from: 'default' }]);
    expect(check.raw?.['hot_eligibility']).toEqual({ eligible: true, reason: null });
    expect(check.scenario).toMatchObject({
      file: 'sub/scenarios/cases.yaml',
      name: 'drive cases',
      case: null,
      cases: [
        { name: 'idle', only: null },
        { name: 'full_load', only: ['hil'] },
      ],
      params: [
        {
          name: 'mode',
          value: 'eco',
          from: 'default',
        },
      ],
      param_meta: [
        {
          name: 'mode',
          type: 'enum',
          values: ['eco', 'sport'],
          description: 'drive mode',
        },
        {
          name: 'target_rpm',
          type: 'integer',
          description: 'target engine rpm',
        },
      ],
      missing_params: ['target_rpm'],
    });
  });

  it('preserves scenario.case, scenario.params, step provenance, and session.intent in readSessionResponse', () => {
    const callStack = [
      {
        file: 'sub/scenarios/cases.yaml',
        line: 31,
        name: 'run load check',
        params: { throttle: 50, label: 'rated' },
      },
    ];
    const endedLauncher = {
      running: false,
      mode: 'cold',
      process_alive: false,
      exit_code: 0,
      signal: null,
      silent_s: null,
    };
    const summary = readSessionResponse({
      session: makeMinimalSummary({
        id: '7',
        state: 'ended',
        launcher: endedLauncher,
        file: 'sub/simulation.yaml',
        phase: 'done',
        last_seq: 12,
        last_t_ms: 400,
        intent: {
          scenario: 'sub/scenarios/cases.yaml',
          case: 'full_load',
          after_scenario: 'pause',
          record: ['Dashboard.dashboard.engine_speed', 'Engine.engine.mode'],
          record_after_fail_ms: 300,
          record_events: true,
          record_can: true,
          variant: 'hil',
          disable: ['Logger'],
          enable: ['Engine'],
          manual: ['Brake'],
          connect: { Engine: 'lab' },
          params: { target_rpm: 3000, mode: 'sport', dry_run: false },
          time_policy: 'realtime',
          speed: 2,
          start_paused: true,
          stop_at_ms: 5000,
        },
        scenario: {
          file: 'sub/scenarios/cases.yaml',
          name: 'drive cases',
          case: 'full_load',
          params: [{ name: 'target_rpm', value: 3000, from: 'cli' }],
          step_count: 1,
          steps: [
            {
              index: 1,
              file: 'sub/scenarios/templates/check.yaml',
              line: 22,
              kind: 'expect',
              name: 'rated: speed check',
              text: 'expect Engine.speed == 3000',
              status: 'failed',
              start_ms: 100,
              at_ms: 200,
              end_ms: 200,
              code: 'expect-failed',
              message: 'actual 2500',
              call_stack: callStack,
            },
          ],
          steps_omitted: 0,
          status: 'failed',
          over_at_ms: 200,
        },
        timeline_url: 'api/timeline/7',
      }),
    });

    expect(summary?.unreadable).toEqual([]);
    expect(summary?.timeline_url).toBe('api/timeline/7');
    expect(summary?.intent).toEqual({
      scenario: 'sub/scenarios/cases.yaml',
      case: 'full_load',
      after_scenario: 'pause',
      record: ['Dashboard.dashboard.engine_speed', 'Engine.engine.mode'],
      record_after_fail_ms: 300,
      record_events: true,
      record_can: true,
      variant: 'hil',
      disable: ['Logger'],
      enable: ['Engine'],
      manual: ['Brake'],
      connect: { Engine: 'lab' },
      params: { target_rpm: 3000, mode: 'sport', dry_run: false },
      time_policy: 'realtime',
      speed: 2,
      start_paused: true,
      stop_at_ms: 5000,
    });
    expect(summary?.scenario?.case).toBe('full_load');
    expect(summary?.scenario?.params).toEqual([{ name: 'target_rpm', value: 3000, from: 'cli' }]);
    expect(summary?.scenario?.steps[0]).toMatchObject({
      file: 'sub/scenarios/templates/check.yaml',
      line: 22,
      name: 'rated: speed check',
      call_stack: callStack,
    });

    const malformed = readSessionResponse({
      session: makeMinimalSummary({
        id: '8',
        state: 'ended',
        launcher: endedLauncher,
        file: 'sub/simulation.yaml',
        speed: null,
        phase: null,
        last_seq: null,
        last_t_ms: null,
        intent: { scenario: 123, case: '', params: { bad: { nested: true } } },
        scenario: null,
      }),
    });
    expect(malformed?.unreadable).toEqual(
      expect.arrayContaining(['intent.scenario', 'intent.case', 'intent.params.bad']),
    );
  });

  it('reads optional dashboard span on sections, variable items, and panel items', () => {
    const parsed = readDashboardResponse({
      file: 'simulation.yaml',
      path: 'simulation.dashboard.yaml',
      found: true,
      errors: [],
      dashboard: {
        title: 'Span Test',
        panels: [{ module: 'panels/rpm.js', url: 'panels/k/panels/rpm.js' }],
        sections: [
          {
            title: 'Wide Section',
            collapsed: false,
            span: 'wide',
            items: [
              {
                variable: { peer: 'Engine', name: 'throttle' },
                widget: 'slider',
                label: 'Throttle',
                span: 'normal',
                options: {},
              },
              {
                panel: 'rpm',
                label: 'RPM',
                span: 'full',
                options: {},
                variables: [{ peer: 'Engine', name: 'speed' }],
              },
              {
                variable: { peer: 'Engine', name: 'mode' },
                widget: null,
                label: null,
                options: {},
              },
            ],
          },
        ],
      },
    });
    const sec = parsed.dashboard?.sections[0];
    expect(sec?.span).toBe('wide');
    expect(sec?.items[0]).toMatchObject({ span: 'normal' });
    expect(sec?.items[1]).toMatchObject({ span: 'full' });
    expect('span' in (sec?.items[2] ?? {})).toBe(false);

    expect(() =>
      readDashboardResponse({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: true,
        errors: [],
        dashboard: {
          title: 'Bad Span',
          panels: [],
          sections: [{ title: 'Bad', collapsed: false, span: 'huge', items: [] }],
        },
      }),
    ).toThrow(ProtocolError);
  });

  it('reads retained timeline summaries, readSessionTimelines, and WS hello/session timelines softly', () => {
    const valid = {
      run_id: 'inst-1',
      timeline_url: 'api/timeline/inst-1',
      file: 'simulation.yaml',
      variant: 'fast',
      scenario: 'scenarios/a.yaml',
      scenario_name: 'Demo',
      case: 'idle',
      params: { gain: 1.5, strict: true, mode: 'eco' },
      status: 'passed',
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: '2026-01-01T00:00:01.000Z',
      ended_sim_ms: 0,
      has_can_log: true,
    };
    expect(readRetainedTimelineSummary(valid, 't')).toEqual(valid);

    // Optional fields default to null and future status strings pass through (Open<RetainedTimelineStatus>).
    expect(
      readRetainedTimelineSummary(
        {
          run_id: 'inst-2',
          timeline_url: 'api/timeline/inst-2',
          file: 'simulation.yaml',
          status: 'aborted',
          started_at: '2026-01-01T00:00:00.000Z',
          ended_at: '2026-01-01T00:00:02.000Z',
          has_can_log: false,
        },
        't',
      ),
    ).toEqual({
      run_id: 'inst-2',
      timeline_url: 'api/timeline/inst-2',
      file: 'simulation.yaml',
      variant: null,
      scenario: null,
      scenario_name: null,
      case: null,
      params: null,
      status: 'aborted',
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: '2026-01-01T00:00:02.000Z',
      ended_sim_ms: null,
      has_can_log: false,
    });

    // Strict reader rejects invalid core or boundary values.
    expect(() => readRetainedTimelineSummary({ ...valid, run_id: '' }, 't')).toThrow(ProtocolError);
    expect(() => readRetainedTimelineSummary({ ...valid, ended_sim_ms: -1 }, 't')).toThrow(
      ProtocolError,
    );
    expect(() => readRetainedTimelineSummary({ ...valid, has_can_log: 'yes' }, 't')).toThrow(
      ProtocolError,
    );

    // readSessionTimelines reads arrays softly without changing readSessionResponse.
    expect(readSessionTimelines({ session: null })).toEqual([]);
    expect(readSessionTimelines({ session: null, timelines: 'corrupt' })).toEqual([]);
    expect(
      readSessionTimelines({ session: null, timelines: [valid, { run_id: 123 }, null] }),
    ).toEqual([valid]);
    expect(readSessionResponse({ session: null, timelines: [valid] })).toBeNull();

    const baseHello = {
      type: 'hello',
      vehicle_sil_gui: 7,
      stream_seq: 1,
      instance: 'inst-1',
      session: null,
      allowed: SAMPLE_ALLOWED,
      replay: null,
      runtime: defaultRuntime,
    };

    // hello without timelines normalizes to [].
    const helloMissing = readServerMessage(baseHello);
    expect(helloMissing?.type === 'hello' && helloMissing.timelines).toEqual([]);

    // hello with malformed entry or non-array timelines never throws (prevents reconnect storm).
    const helloMixed = readServerMessage({
      ...baseHello,
      timelines: [{ run_id: '' }, valid, { ...valid, ended_sim_ms: -5 }],
    });
    expect(helloMixed?.type === 'hello' && helloMixed.timelines).toEqual([valid]);
    const helloBad = readServerMessage({ ...baseHello, timelines: 'not-an-array' });
    expect(helloBad?.type === 'hello' && helloBad.timelines).toEqual([]);

    // session without timelines keeps timelines omitted (undefined); with [] or list keeps array.
    const sessionSummary = makeMinimalSummary({ id: 'inst-1-1', file: 'simulation.yaml' });
    const sessionRunning = readServerMessage({
      type: 'session',
      stream_seq: 2,
      session: sessionSummary,
    });
    expect(sessionRunning?.type).toBe('session');
    expect(sessionRunning && 'timelines' in sessionRunning).toBe(false);

    const sessionEndedEmpty = readServerMessage({
      type: 'session',
      stream_seq: 3,
      session: { ...sessionSummary, state: 'ended' },
      timelines: [],
    });
    expect(sessionEndedEmpty?.type === 'session' && sessionEndedEmpty.timelines).toEqual([]);

    const sessionEndedMixed = readServerMessage({
      type: 'session',
      stream_seq: 4,
      session: { ...sessionSummary, state: 'ended' },
      timelines: [valid, { bad: true }],
    });
    expect(sessionEndedMixed?.type === 'session' && sessionEndedMixed.timelines).toEqual([valid]);
  });

  it('decodes optional operation_record on POST api/write responses and rejects malformed ones', () => {
    // Omitted operation_record (e.g., evicted from server history)
    const omitted = readWriteResponse({ run_id: 'r1', operation: 5, all_queued: true });
    expect(omitted).toEqual({ run_id: 'r1', operation: 5, all_queued: true });
    expect('operation_record' in omitted).toBe(false);

    // Present operation_record with full per-ECU fields
    const opRecord = {
      seq: 5,
      state: 'queued',
      done: false,
      peers: {
        Engine: {
          state: 'queued',
          applied_at_ms: null,
          late: false,
          reason: null,
          applied_writes: null,
          failed_write: null,
        },
        Receiver: {
          state: 'rejected',
          applied_at_ms: null,
          late: false,
          reason: 'queue full',
          applied_writes: 0,
          failed_write: 0,
        },
      },
    };
    const present = readWriteResponse({
      run_id: 'r1',
      operation: 5,
      all_queued: false,
      operation_record: opRecord,
    });
    expect(present).toEqual({
      run_id: 'r1',
      operation: 5,
      all_queued: false,
      operation_record: opRecord,
    });

    // Malformed operation_record throws ProtocolError
    for (const bad of [
      null,
      'queued',
      42,
      {},
      { seq: '5', state: 'queued', done: false, peers: {} },
      { seq: 5, state: 123, done: false, peers: {} },
      { seq: 5, state: 'queued', done: 'false', peers: {} },
      { seq: 5, state: 'queued', done: false, peers: 'not-an-object' },
      { seq: 5, state: 'queued', done: false, peers: { Engine: { state: 99 } } },
    ]) {
      expect(() =>
        readWriteResponse({
          run_id: 'r1',
          operation: 5,
          all_queued: false,
          operation_record: bad,
        }),
      ).toThrow(ProtocolError);
    }
  });

  it('promotes structured ScenarioStep failure and can_evidence with strict absent vs empty/zero and adversarial bounds', () => {
    // 1. Absent or null omits failure / can_evidence keys completely (never parses step.message).
    const plainEv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 1,
        t_ms: 10,
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Engine.speed ge 1500',
        status: 'failed',
        start_ms: 0,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        message: 'actual 1200 (expected >= 1500)',
      },
      'e',
      true,
    );
    expect(plainEv?.event).toBe('scenario_step');
    if (plainEv?.event === 'scenario_step') {
      expect('failure' in plainEv.step).toBe(false);
      expect('can_evidence' in plainEv.step).toBe(false);
      expect(plainEv.step.failure).toBeUndefined();
      expect(plainEv.step.can_evidence).toBeUndefined();
    }

    const nullEv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 2,
        t_ms: 10,
        index: 1,
        line: 5,
        kind: 'expect_can',
        text: 'expect_can CAN1 0x123',
        status: 'failed',
        start_ms: 0,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        message: 'no match',
        failure: null,
        can_evidence: null,
      },
      'e',
      true,
    );
    if (nullEv?.event === 'scenario_step') {
      expect('failure' in nullEv.step).toBe(false);
      expect('can_evidence' in nullEv.step).toBe(false);
    }

    // 2. Empty arrays (conditions: [], writes: []) and zero matched_count / empty signals are strictly preserved.
    const emptyStruct = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 3,
        t_ms: 20,
        index: 2,
        line: 10,
        kind: 'expect_can',
        text: 'expect_can CAN1 0x123',
        status: 'failed',
        start_ms: 10,
        at_ms: 20,
        end_ms: 20,
        code: 'scenario-failed',
        message: 'no frame',
        failure: { at_ms: 20, code: 'scenario-failed', conditions: [], writes: [] },
        can_evidence: {
          network: 'CAN1',
          kind: 'raw',
          can_id: 0x123,
          extended: false,
          matched_count: 0,
          signals: [],
        },
      },
      'e',
      true,
    );
    expect(emptyStruct?.unreadable).toBeUndefined();
    if (emptyStruct?.event === 'scenario_step') {
      expect(emptyStruct.step.kind).toBe('expect_can');
      expect(emptyStruct.step.failure).toEqual({
        at_ms: 20,
        code: 'scenario-failed',
        conditions: [],
        writes: [],
      });
      expect(emptyStruct.step.can_evidence).toEqual({
        network: 'CAN1',
        kind: 'raw',
        can_id: 0x123,
        extended: false,
        matched_count: 0,
        signals: [],
      });
    }

    // 3. Full structured failure (conditions + compared + availability + transition + writes) & J1939 can_evidence.
    const rich = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 4,
        t_ms: 30,
        index: 3,
        line: 15,
        kind: 'expect',
        text: 'expect Dashboard.speed near Engine.speed',
        status: 'failed',
        start_ms: 10,
        at_ms: 150,
        end_ms: 150,
        code: 'scenario-failed',
        message: 'mismatch',
        failure: {
          at_ms: 150,
          code: 'scenario-failed',
          conditions: [
            {
              variable: 'Dashboard.speed',
              expected: [
                { op: 'near', value: null, variable: 'Engine.speed', tolerance: 50 },
                { op: 'eq', value: false, tolerance: null },
              ],
              actual: 0,
              sample_ms: 150,
              compared: [{ variable: 'Engine.speed', value: 1800, sample_ms: 150 }],
              expected_availability: 'active',
              actual_availability: 'inactive',
              availability_ms: 150,
              availability_since_ms: 100,
              availability_reason: 'mismatch',
              expected_transition: 'rising',
              previous: 1200,
              previous_sample_ms: 140,
              transition_reason: 'mismatch',
            },
          ],
          writes: [
            {
              variable: 'Engine.throttle',
              at_ms: 50,
              value: 50,
              applied: false,
              reason: 'late',
              expected_apply_ms: 50,
              actual_apply_ms: 60,
            },
          ],
        },
        can_evidence: {
          network: 'CAN1',
          kind: 'j1939',
          message: 'EEC1',
          pgn: 61444,
          sa: 0,
          da: 255,
          at_ms: 120,
          started_at_ms: 100,
          observable_at_ms: 120,
          ack_at_ms: 125,
          first_seq: 10,
          last_seq: 12,
          matched_count: 1,
          signals: [
            {
              name: 'EngineSpeed',
              expected: '>= 1500',
              actual: '1200',
              state: 'ok',
              matched: false,
            },
          ],
        },
      },
      'e',
      true,
    );
    expect(rich?.unreadable).toBeUndefined();
    if (rich?.event === 'scenario_step') {
      expect(rich.step.failure?.conditions[0]?.actual).toBe(0);
      expect(rich.step.failure?.conditions[0]?.expected[1]?.value).toBe(false);
      expect(rich.step.failure?.conditions[0]?.compared?.[0]?.variable).toBe('Engine.speed');
      expect(rich.step.failure?.conditions[0]?.expected_availability).toBe('active');
      expect(rich.step.failure?.conditions[0]?.expected_transition).toBe('rising');
      expect(rich.step.failure?.writes[0]?.expected_apply_ms).toBe(50);
      expect(rich.step.can_evidence?.pgn).toBe(61444);
      expect(rich.step.can_evidence?.signals[0]?.matched).toBe(false);
    }

    // 4. Adversarial inputs: NaN/Infinity, bool-as-number, non-object elements, 10,000-element arrays.
    const hugeConditions = [
      'junk',
      123,
      { variable: 99 },
      ...Array.from({ length: 10_000 }, (_, i) => ({
        variable: `V.x_${i}`,
        expected: [
          'bad',
          { op: 'ge', value: Number.NaN, tolerance: Number.POSITIVE_INFINITY },
          { op: 'eq', value: true, tolerance: true },
        ],
        actual: Number.NEGATIVE_INFINITY,
        sample_ms: true,
      })),
    ];
    const hugeWrites = [
      null,
      { variable: null },
      ...Array.from({ length: 10_000 }, (_, i) => ({
        variable: `W.y_${i}`,
        at_ms: Number.NaN,
        value: Number.POSITIVE_INFINITY,
        applied: 1,
        reason: 'late',
        expected_apply_ms: true,
        actual_apply_ms: Number.NEGATIVE_INFINITY,
      })),
    ];
    const hugeSignals = [
      'junk',
      { name: 'bad', matched: 1 },
      ...Array.from({ length: 10_000 }, (_, i) => ({
        name: `Sig_${i}`,
        expected: '1',
        actual: '0',
        state: 'ok',
        matched: i % 2 === 0,
      })),
    ];
    const adv = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 5,
        t_ms: 40,
        index: 4,
        line: 20,
        kind: 'expect_can',
        text: 'adv',
        status: 'failed',
        start_ms: 0,
        at_ms: 40,
        end_ms: 40,
        code: 'scenario-failed',
        message: 'adv',
        failure: {
          at_ms: Number.NaN,
          code: 'scenario-failed',
          conditions: hugeConditions,
          writes: hugeWrites,
        },
        can_evidence: {
          network: 'CAN1',
          kind: 'raw',
          can_id: true,
          extended: 1,
          at_ms: Number.POSITIVE_INFINITY,
          ack_at_ms: 12.5,
          matched_count: 0,
          signals: hugeSignals,
        },
      },
      'e',
      true,
    );
    if (adv?.event === 'scenario_step') {
      expect(adv.step.failure?.at_ms).toBeNull();
      expect(adv.step.failure?.conditions).toHaveLength(64);
      expect(adv.step.failure?.writes).toHaveLength(64);
      expect(adv.step.failure?.conditions[0]?.actual).toBeNull();
      expect(adv.step.failure?.conditions[0]?.sample_ms).toBeNull();
      expect(adv.step.failure?.conditions[0]?.expected[0]?.value).toBeNull();
      expect(adv.step.failure?.conditions[0]?.expected[0]?.tolerance).toBeNull();
      expect(adv.step.failure?.conditions[0]?.expected[1]?.value).toBe(true);
      expect(adv.step.failure?.conditions[0]?.expected[1]?.tolerance).toBeNull();
      expect(adv.step.failure?.writes[0]?.applied).toBeNull();
      expect(adv.step.can_evidence?.matched_count).toBe(0);
      expect(adv.step.can_evidence?.can_id).toBeUndefined();
      expect(adv.step.can_evidence?.extended).toBeUndefined();
      expect(adv.step.can_evidence?.at_ms).toBeUndefined();
      expect(adv.step.can_evidence?.ack_at_ms).toBe(12.5);
      expect(adv.step.can_evidence?.signals).toHaveLength(128);
    }

    // Bool matched_count or non-object failure/can_evidence is safely dropped.
    const badTypes = readLauncherEvent(
      {
        event: 'scenario_step',
        seq: 6,
        t_ms: 50,
        index: 5,
        line: 25,
        kind: 'expect_can',
        text: 'bad',
        status: 'failed',
        start_ms: 0,
        at_ms: 50,
        end_ms: 50,
        code: 'scenario-failed',
        message: 'bad',
        failure: 'not-an-object',
        can_evidence: { network: 'CAN1', kind: 'raw', matched_count: true, signals: [] },
      },
      'e',
      true,
    );
    if (badTypes?.event === 'scenario_step') {
      expect('failure' in badTypes.step).toBe(false);
      expect('can_evidence' in badTypes.step).toBe(false);
    }

    // 5. Malformed failure objects missing required arrays (conditions / writes) and malformed
    //    can_evidence missing required signals array are omitted (never fabricated as [] / null).
    for (const badFailure of [
      {},
      { bogus: 1 },
      { conditions: [] },
      { writes: [] },
      { conditions: 'bad', writes: 123 },
      { conditions: null, writes: [] },
    ]) {
      const parsed = readLauncherEvent(
        {
          event: 'scenario_step',
          seq: 7,
          t_ms: 60,
          index: 6,
          line: 30,
          kind: 'expect',
          text: 'expect x eq 1',
          status: 'failed',
          start_ms: 0,
          at_ms: 60,
          end_ms: 60,
          code: 'scenario-failed',
          message: 'failed',
          failure: badFailure,
        },
        'e',
        true,
      );
      expect(parsed?.unreadable).toEqual(expect.arrayContaining(['scenario_step.failure']));
      if (parsed?.event === 'scenario_step') {
        expect('failure' in parsed.step).toBe(false);
      }
    }

    for (const badCanEv of [
      { network: 'CAN1', kind: 'raw', matched_count: 0 },
      { network: 'CAN1', kind: 'raw', matched_count: 0, signals: null },
      { network: 'CAN1', kind: 'raw', matched_count: 0, signals: 'bad' },
      { network: 'CAN1', kind: 'raw', matched_count: 0, signals: {} },
    ]) {
      const parsed = readLauncherEvent(
        {
          event: 'scenario_step',
          seq: 8,
          t_ms: 70,
          index: 7,
          line: 35,
          kind: 'expect_can',
          text: 'expect_can CAN1 0x123',
          status: 'failed',
          start_ms: 0,
          at_ms: 70,
          end_ms: 70,
          code: 'scenario-failed',
          message: 'failed',
          can_evidence: badCanEv,
        },
        'e',
        true,
      );
      expect(parsed?.unreadable).toEqual(expect.arrayContaining(['scenario_step.can_evidence']));
      if (parsed?.event === 'scenario_step') {
        expect('can_evidence' in parsed.step).toBe(false);
      }
    }

    // 6. Non-failed step with a stray wire failure omits step.failure (matching Python & mergeStep).
    for (const nonFailedStatus of ['passed', 'running', 'skipped'] as const) {
      const parsed = readLauncherEvent(
        {
          event: 'scenario_step',
          seq: 9,
          t_ms: 80,
          index: 8,
          line: 40,
          kind: 'expect',
          text: 'expect x eq 1',
          status: nonFailedStatus,
          start_ms: 0,
          at_ms: 80,
          end_ms: 80,
          code: null,
          message: null,
          failure: { at_ms: 80, code: 'scenario-failed', conditions: [], writes: [] },
        },
        'e',
        true,
      );
      if (parsed?.event === 'scenario_step') {
        expect('failure' in parsed.step).toBe(false);
        expect(parsed.step.failure).toBeUndefined();
      }
    }
  });
});
