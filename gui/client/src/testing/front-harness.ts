import { BATCH_MS } from '../connection';
import { connectWithTransport } from '../front';
import type { Front } from '../front-types';
import { FakeHttp } from './fake-http';
import { FakeSocket, FakeWebSockets } from './fake-web-socket';
import { buildProtocolExample } from './protocol-fixtures';

// Shared fixtures and fake-server harness for the front-* unit test suites.

export const ANSWER_MS = 1000;

export const ok = { ok: true, reason: null, message: null, caution: null };

export const refusal = (reason: string, message: string) => ({
  ok: false,
  reason,
  message,
  caution: null,
});

/** The launcher's `allowed`, with some entries changed. */
export const launcherAllowed = (more: Record<string, object> = {}) => ({
  pause: ok,
  resume: refusal('not-paused', 'resume works while the simulation is paused'),
  step: {
    ...refusal('not-paused', 'step works while the simulation is paused'),
    min_ms: 10,
    max_ms: 5000,
  },
  speed: { ...ok, min: 0.5, max: 100 },
  run_until: ok,
  stop: ok,
  write: ok,
  ...more,
});

/** A `state` event of the launcher. */
export const stateEvent = (
  rev: number,
  more: Record<string, unknown> = {},
  allowed: Record<string, object> = {},
) => ({
  event: 'state',
  seq: 10 + rev,
  t_ms: 100 * rev,
  rev,
  phase: 'running',
  paused: false,
  paused_at_ms: null,
  holding: false,
  speed: 1,
  pacing: 'on-time',
  stop: { requests: 0, by: null },
  scenario: false,
  allowed: launcherAllowed(allowed),
  outside: [],
  ...more,
});

/** A state that says paused; `at`: where (`paused_at_ms`; null: the simulation has not come to a stand yet). */
export const pausedState = (rev: number, at: number | null = null) =>
  stateEvent(
    rev,
    { paused: true, paused_at_ms: at },
    { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
  );

/** A `time` event: where virtual time is (whether it stands still is the state's to say). */
export const timeEvent = (seq: number, simMs: number) => ({
  event: 'time',
  seq,
  t_ms: seq,
  sim_ms: simMs,
  actual_speed: 1,
});

export const commandEvent = (
  seq: number,
  command: string,
  id: number | null,
  more: Record<string, unknown> = {},
) => ({
  event: 'command',
  seq,
  t_ms: seq,
  command,
  source: 'stdin',
  accepted: true,
  message: null,
  reason: null,
  ms: null,
  id,
  ...more,
});

export const serverAllowed = (
  _rev: number,
  start: object,
  stop: object = ok,
  force: object = stop,
) => ({
  start,
  stop,
  force,
  save: { ok: true, reason: null, message: null, caution: null },
});

export const startOk = { ok: true, reason: null, message: null };

export const notRunning = {
  ok: false,
  reason: 'not-running',
  message: 'no simulation is running: there is nothing to stop',
};

export const alreadyRunning = {
  ok: false,
  reason: 'already-running',
  message: 'a simulation is running: stop it before starting another',
};

export const defaultRuntime = {
  mode: 'cold',
  state: 'idle',
  config: null,
  reason: null,
  message: null,
};

/** Builds a WS `hello` frame with sensible defaults for front-* suites. */
export function helloMsg<T extends Record<string, unknown> = Record<string, never>>(
  more: T = {} as T,
) {
  return {
    type: 'hello' as const,
    vehicle_sil_gui: 7,
    version: '0.1.0',
    instance: 'x',
    session: null as unknown,
    allowed: serverAllowed(1, startOk) as unknown,
    replay: null as unknown,
    runtime: defaultRuntime as unknown,
    features: ['sample-provenance-v1'] as unknown,
    ...more,
  };
}

export const summary = (more: Record<string, unknown> = {}, id: string | number = '1') => ({
  id: String(id),
  file: 'sim.yaml',
  state: 'running',
  launcher: {
    pid: 1,
    running: true,
    mode: 'cold',
    process_alive: true,
    exit_code: null,
    signal: null,
    silent_s: null,
  },
  stop: 'none',
  phase: 'running',
  launcher_state: null,
  allowed: serverAllowed(3, alreadyRunning),
  timeline_url: null,
  intent: {},
  ...more,
});

export interface Rig {
  front: Front;
  http: FakeHttp;
  socket: FakeSocket;
  /** Delivers notifications as one batch. */
  deliver(...messages: unknown[]): Promise<void>;
  /** Takes the one unanswered api/time and returns its body. */
  timeBody(): { command: string; id: number; [key: string]: unknown };
  turn(): Promise<void>;
}

export interface FrontHarness {
  /** Default `api/app` protocol fixture loaded in `beforeAll`. */
  app(): unknown;
  /** Wraps a launcher event with a monotonically rising `seq` for the current test. */
  event(e: unknown, session?: string | number): Record<string, unknown>;
  /** Registers a manually-created rig so `afterEach` closes its `front`. */
  track(rig: Rig): Rig;
  /** Connects a front against a fake HTTP transport and fake WebSocket. */
  open(appAnswer?: unknown): Promise<Rig>;
  /** A run that is going: connected, in sync, the launcher's state is `state`. */
  running(state?: unknown): Promise<Rig>;
}

/**
 * Registers Vitest lifecycle hooks (`beforeAll` / `beforeEach` / `afterEach`) for a front-door
 * test suite and returns bound harness helpers with isolated per-suite state.
 */
export function useFrontHarness(): FrontHarness {
  let rigs: Rig[] = [];
  let appAnswerDefault: unknown;
  let lastSeq = 0;
  let lastStreamSeq = 0;

  beforeAll(() => {
    appAnswerDefault = (buildProtocolExample('app') as { response: unknown }).response;
  });

  beforeEach(() => {
    vi.useFakeTimers();
    rigs = [];
    lastSeq = 0;
    lastStreamSeq = 0;
  });

  afterEach(() => {
    for (const rig of rigs) rig.front.close();
    vi.useRealTimers();
  });

  const event = (e: unknown, session: string | number = '1') => ({
    type: 'event',
    stream_seq: ++lastStreamSeq,
    run_id: String(session),
    event: { ...(e as object), seq: ++lastSeq },
  });

  const track = (rig: Rig): Rig => {
    rigs.push(rig);
    return rig;
  };

  const open = async (appAnswer: unknown = appAnswerDefault): Promise<Rig> => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const promise = connectWithTransport({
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
    http.expectOne('api/app').flush(appAnswer);
    const front = await promise;
    const socket = fake.last();
    socket.open();
    const rig: Rig = {
      front,
      http,
      socket,
      deliver: async (...messages) => {
        for (const message of messages) {
          if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
            const m = message as Record<string, unknown>;
            const type = m['type'];
            const needsSeq =
              type === 'hello' ||
              type === 'runtime' ||
              type === 'allowed' ||
              type === 'event' ||
              type === 'synced' ||
              type === 'session' ||
              type === 'variables' ||
              type === 'operation' ||
              type === 'availability';
            if (needsSeq && m['stream_seq'] === undefined) {
              socket.send({ ...m, stream_seq: ++lastStreamSeq });
              continue;
            }
          }
          socket.send(message);
        }
        await vi.advanceTimersByTimeAsync(BATCH_MS);
      },
      timeBody: () => http.expectOne('api/time').request.body as ReturnType<Rig['timeBody']>,
      turn: async () => {
        await vi.advanceTimersByTimeAsync(0);
      },
    };
    rigs.push(rig);
    return rig;
  };

  const running = async (state: unknown = stateEvent(1)): Promise<Rig> => {
    const rig = await open();
    await rig.deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        version: '0.1.0',
        instance: 'x',
        stream_seq: ++lastStreamSeq,
        session: summary(),
        allowed: serverAllowed(3, alreadyRunning),
        replay: null,
        runtime: defaultRuntime,
        features: ['sample-provenance-v1'],
      },
      event(state),
      event(timeEvent(30, 500)),
      { type: 'synced', stream_seq: ++lastStreamSeq, run_id: '1', last_seq: 40 },
    );
    return rig;
  };

  return {
    app: () => appAnswerDefault,
    event,
    track,
    open,
    running,
  };
}
