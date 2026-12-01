import { BATCH_MS } from './connection';
import {
  ActionError,
  createFront,
  createWaveforms,
  type Front,
  type GuiClient,
  type VariableRef,
} from './index';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { alreadyRunning, defaultRuntime, serverAllowed } from './testing/front-harness';

const variable = (name: string, fields: object = {}) => ({
  name,
  type: 'real',
  role: 'input',
  writable: true,
  builtin: false,
  availability: 'active',
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

const SCHEMA = [
  variable('engine.demand', { unit: '%', min: 0, max: 100 }),
  variable('engine.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
];

const variablesSummary = (state = 'ready') => ({
  state,
  reason: null,
  peers: [{ name: 'Engine', connected: true, variables: SCHEMA }],
  peers_omitted: 0,
  variables_omitted: 0,
  operations: [],
  operations_from_seq: 1,
  operations_open_omitted: 0,
});

const hello = (runId = 1) => ({
  type: 'hello',
  vehicle_sil_gui: 5,
  version: '0.1.0',
  instance: 'x',
  runtime: defaultRuntime,
  allowed: serverAllowed(runId, alreadyRunning),
  session: {
    id: String(runId),
    state: 'running',
    launcher: {
      mode: 'cold',
      pid: runId,
      running: true,
      process_alive: true,
      exit_code: null,
      signal: null,
      silent_s: null,
    },
    stop: 'none',
    allowed: serverAllowed(runId, alreadyRunning),
    timeline_url: null,
    intent: {},
    variables: variablesSummary('ready'),
  },
  replay: null,
});

const synced = (runId = 1) => ({ type: 'synced', run_id: String(runId), last_seq: null });

const values = (sampleMs: number, map: Record<string, number | boolean>, runId = 1) => ({
  type: 'values',
  watch_id: 1,
  run_id: String(runId),
  sim_ms: sampleMs,
  paused: false,
  peers: { Engine: { sample_ms: sampleMs, values: map } },
});

describe('createWaveforms', () => {
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let client: GuiClient;
  let nextStreamSeq = 1;

  beforeEach(() => {
    vi.useFakeTimers();
    nextStreamSeq = 1;
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFront({
      baseUrl: 'http://localhost:8080',
      http: http.transport,
      socket: sockets.factory,
      onError: (error) => {
        throw error;
      },
    });
    client = front.low;
    client.connect();
    sockets.last().open();
  });

  afterEach(() => {
    front.close();
    vi.useRealTimers();
  });

  const deliver = async (...messages: Record<string, unknown>[]) => {
    for (const message of messages) {
      const t = message['type'];
      if (t === 'hello' || t === 'synced' || t === 'session' || t === 'variables') {
        sockets.last().send({ ...message, stream_seq: nextStreamSeq++ });
      } else {
        sockets.last().send(message);
      }
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
  };

  it('accepts either a Front or a GuiClient and rejects invalid targets', async () => {
    expect(() => createWaveforms(null as unknown as GuiClient)).toThrowError(ActionError);
    expect(() => createWaveforms('invalid' as unknown as GuiClient)).toThrowError(ActionError);
    try {
      createWaveforms(null as unknown as GuiClient);
    } catch (error) {
      expect(error).toBeInstanceOf(ActionError);
      expect((error as ActionError).code).toBe('invalid-argument');
      expect((error as ActionError).outcome).toBe('refused');
    }

    await deliver(hello(1), synced(1));
    const fromFront = createWaveforms(front, { history: 3 });
    const fromClient = createWaveforms(client, { history: 3 });
    fromFront.setSignals(['Engine.engine.demand']);
    fromClient.setSignals([{ peer: 'Engine', name: 'engine.demand' }]);

    await deliver(values(10, { 'engine.demand': 42 }));
    expect(fromFront.series.get()).toEqual([
      { ref: { peer: 'Engine', name: 'engine.demand' }, points: [{ sampleMs: 10, value: 42 }] },
    ]);
    expect(fromClient.series.get()).toEqual(fromFront.series.get());

    fromFront.close();
    fromClient.close();
  });

  it('normalizes string and VariableRef signals, deduplicates across forms, and preserves history', async () => {
    await deliver(hello(1), synced(1));
    const waves = createWaveforms(front, { history: 5 });
    const demandRef: VariableRef = { peer: 'Engine', name: 'engine.demand' };

    waves.setSignals(['Engine.engine.demand']);
    await deliver(values(10, { 'engine.demand': 15 }));

    // Mixed string + object refs deduplicate to a single entry while keeping demand history
    waves.setSignals(['Engine.engine.speed', demandRef, 'Engine.engine.demand']);
    expect(waves.series.get()).toEqual([
      { ref: { peer: 'Engine', name: 'engine.speed' }, points: [] },
      { ref: demandRef, points: [{ sampleMs: 10, value: 15 }] },
    ]);

    // Invalid string ref throws ActionError('invalid-argument') without disturbing active signals
    let caught: unknown;
    try {
      waves.setSignals(['Engine.engine.speed', 'bad']);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionError);
    expect((caught as ActionError).code).toBe('invalid-argument');
    expect((caught as ActionError).outcome).toBe('refused');
    expect(waves.series.get()).toEqual([
      { ref: { peer: 'Engine', name: 'engine.speed' }, points: [] },
      { ref: demandRef, points: [{ sampleMs: 10, value: 15 }] },
    ]);

    waves.close();
    expect(waves.series.get()).toEqual([]);
  });
});
