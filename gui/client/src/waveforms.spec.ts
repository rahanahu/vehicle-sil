import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { ActionError, createFront } from './index';
import { createWaveforms } from './ui';
import type { Front, VariableRef } from './index';
import type { GuiClient } from './low';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  createStreamDeliver,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

const SCHEMA = [
  makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
  makeVarDef('engine.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
];
const variablesSummary = (state = 'ready') =>
  makeVariablesSummary([{ name: 'Engine', connected: true, variables: SCHEMA }], state, {
    operations_from_seq: 1,
    operations_open_omitted: 0,
  });
const hello = (runId = 1) =>
  makeVarHello(makeVarSession(runId, { variables: variablesSummary('ready') }));
const synced = (runId = 1) => makeSynced(runId);
const values = (sampleMs: number, map: Record<string, number | boolean>, runId = 1) =>
  makeValuesMsg(1, sampleMs, false, { Engine: { sample_ms: sampleMs, values: map } }, runId);

describe('createWaveforms', () => {
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let client: GuiClient;
  let deliver: (...messages: Record<string, unknown>[]) => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers();
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFrontWithTransport({
      baseUrl: 'http://localhost:8080',
      http: http.transport,
      socket: sockets.factory,
      onError: (error) => {
        throw error;
      },
    });
    client = getLowClient(front);
    client.connect();
    sockets.last().open();
    deliver = createStreamDeliver(() => sockets.last());
  });

  afterEach(() => {
    front.close();
    vi.useRealTimers();
  });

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
