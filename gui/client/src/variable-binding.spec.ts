import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { GuiClient, clientVariableBinder } from './client';
import { ActionError, until, watch } from './index';
import { createVariableEditor, createWaveforms } from './ui';
import type { Front } from './index';
import { isHolding } from './session-state';
import { FakeHttp, FakeRequest } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { alreadyRunning, defaultRuntime, serverAllowed } from './testing/front-harness';
import { httpExample } from './testing/protocol-examples';
import {
  HOLDING_STATE,
  createStreamDeliver,
  makeOperationMsg,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';
import {
  BoundVariable,
  DROPPED_MESSAGE,
  VariableBinder,
  VariableBinding,
} from './variable-binding';
import { Writable } from './values';
import { ON_SETTLED, VariableRef, WriteError } from './variables';

// client.variables.bind: the value state of one variable, whether it can be written and why not, watching only while
// visible, and binds of the same variable sharing the write status. The write status transitions themselves are tested
// in variable-writes.spec.ts.

const SCHEMA = [
  makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
  makeVarDef('engine.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
  makeVarDef('engine.enabled', { type: 'bool' }),
  makeVarDef('engine.mode', {
    type: 'enum',
    role: 'parameter',
    enum: [
      { name: 'off', value: 0 },
      { name: 'on', value: 1 },
    ],
  }),
  makeVarDef('engine.offset', { unit: 'rpm' }),
];

const variables = (state = 'ready', connected = true, more: object = {}) =>
  makeVariablesSummary([{ name: 'Engine', connected, variables: SCHEMA }], state, more);
const holdingState = HOLDING_STATE;
const runningState = { ...holdingState, phase: 'running', paused: false, holding: false };
const launcherEvent = (seq: number, state: object, session: string | number = '1') => ({
  type: 'event',
  run_id: String(session),
  event: { ...state, event: 'state', seq: 100 + seq, rev: 100 + seq, t_ms: seq },
});
const hello = (state = 'ready', id: string | number = '1', session: object = {}) =>
  makeVarHello(
    makeVarSession(id, { variables: variables(state), launcher_state: runningState, ...session }),
  );
const synced = (id: string | number = '1') => makeSynced(id);
const values = (
  sampleMs: number,
  paused: boolean,
  peerValues: Record<string, unknown>,
  session: string | number = '1',
  watchId = 1,
) =>
  makeValuesMsg(
    watchId,
    sampleMs,
    paused,
    { Engine: { sample_ms: sampleMs, values: peerValues } },
    session,
  );
const changed = (state = 'ready', connected = true, more: object = {}) => ({
  type: 'variables',
  run_id: '1',
  variables: variables(state, connected, more),
});
const operation = (seq: number, state: string, done: boolean) =>
  makeOperationMsg(seq, state, done, { applied_at_ms: 200 });
const ref = (name: string): VariableRef => ({ peer: 'Engine', name });

describe('client.variables.bind', () => {
  let fake: FakeWebSockets;
  let http: FakeHttp;
  let client: GuiClient;
  let front: Front;
  let deliver: (...messages: unknown[]) => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers();
    fake = new FakeWebSockets();
    http = new FakeHttp();
    front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'secret',
      autoConnect: false,
      socket: fake.factory,
      http: http.transport,
      onError: (error) => {
        throw error;
      },
    });
    client = getLowClient(front);
    client.connect();
    socket().open();
    deliver = createStreamDeliver(socket);
  });

  afterEach(() => {
    front.close();
    vi.useRealTimers();
  });

  const socket = () => fake.sockets[fake.sockets.length - 1];

  /** The watch and unwatch the client sent. */
  const watches = () =>
    socket().sent.filter((m) => (m as { type: string }).type !== 'auth') as {
      type: string;
      variables?: unknown;
      period_ms?: number;
    }[];

  /** Takes an api/write not answered yet. */
  const requests = (): FakeRequest[] => {
    const found = http.requests.filter((r) => r.request.path === 'api/write');
    for (const request of found) http.requests.splice(http.requests.indexOf(request), 1);
    return found;
  };

  it('preserves selected histories when signals change and clears them for another run', async () => {
    await deliver(hello(), synced());
    const waves = createWaveforms(client, { history: 3 });
    const demand = ref('engine.demand');
    const speed = ref('engine.speed');
    waves.setSignals([demand]);
    await deliver(values(10, false, { 'engine.demand': 11 }));
    waves.setSignals([speed, demand, speed]);
    expect(waves.series.get()).toEqual([
      { ref: speed, points: [] },
      { ref: demand, points: [{ sampleMs: 10, value: 11 }] },
    ]);
    waves.setSignals([demand]);
    expect(waves.series.get()[0].points).toHaveLength(1);
    const unsubscribe = client.session.session.subscribe((session) => {
      if (session?.id === '2') expect(waves.series.get()[0].points).toEqual([]);
    });
    await deliver(hello('ready', 2), synced(2));
    unsubscribe();
    expect(waves.series.get()[0].points).toEqual([]);
    waves.close();
    waves.setSignals([speed]);
    expect(waves.series.get()).toEqual([]);
  });

  it('waits for Boolean readback, rejects invalid edits, and forgets waits from earlier runs', async () => {
    await deliver(hello(), synced());
    const editor = createVariableEditor(front, ref('engine.enabled'));
    editor.setVisible(true);
    await deliver(values(10, false, { 'engine.enabled': false }));
    expect(editor.write(1)).toBe(false);
    http.expectNone('api/write');
    expect(editor.write(true)).toBe(true);
    expect(editor.state.get()).toMatchObject({ shown: true, waiting: true, canWrite: false });
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await deliver(operation(4, 'applied', true));
    expect(editor.state.get()).toMatchObject({ shown: false, waiting: true });
    await deliver(values(20, false, { 'engine.enabled': true }));
    expect(editor.state.get()).toMatchObject({ shown: true, waiting: false });
    client.close();
    client.connect();
    socket().open();
    expect(editor.write(false)).toBe(false);
    http.expectNone('api/write');
    await deliver(hello(), synced());
    expect(editor.write(false)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await deliver(operation(5, 'applied', true));
    expect(editor.state.get().waiting).toBe(true);
    await deliver(hello('ready', 2), synced(2));
    expect(editor.state.get().waiting).toBe(false);
    editor.close();
    expect(editor.write(true)).toBe(false);
  });

  it('cancels the edit if a sending subscriber closes the connection', async () => {
    await deliver(hello(), synced());
    const editor = createVariableEditor(front, ref('engine.demand'));
    editor.setVisible(true);
    const unsubscribe = editor.state.subscribe((state) => {
      if (!state.waiting) return;
      unsubscribe();
      client.close();
    });
    expect(editor.write(25)).toBe(true);
    http.expectNone('api/write');
    expect(editor.state.get()).toMatchObject({
      waiting: false,
      canWrite: false,
      view: { write_status: { kind: 'dropped' } },
    });
    editor.close();
  });

  it('tells a value that is waited for, live, of a stopped time, old, and the last of a run', async () => {
    const speed = client.variables.bind(ref('engine.speed'));
    const state = () => speed.state.get();
    expect(state().condition).toEqual({ kind: 'unavailable', status: 'unknown' });
    await deliver(hello(), synced());
    expect(state().condition).toEqual({ kind: 'waiting' });
    expect(state().info).toMatchObject({ name: 'engine.speed', unit: 'rpm' });
    expect(state().ref).toEqual(ref('engine.speed'));
    expect(watches()).toContainEqual({
      type: 'watch',
      id: 1,
      variables: [ref('engine.speed')],
      period_ms: 100,
    });
    await deliver(values(1200, false, { 'engine.speed': 1450 }));
    expect(state().reading).toEqual({
      value: 1450,
      sampleMs: 1200,
      simMs: 1200,
      paused: false,
      simNs: null,
      timeEpoch: null,
      holding: null,
      sampleNs: null,
      sampleSeq: null,
    });
    expect(state().condition).toEqual({ kind: 'live', reading: state().reading });
    await deliver(values(1300, true, { 'engine.speed': 1460 }));
    expect(state().condition.kind).toBe('paused');
    // The ECU disconnected: the value is kept, but stale
    await deliver(changed('ready', false));
    expect(state().condition).toMatchObject({ kind: 'stale', why: 'peer' });
    // Reading values keeps failing (a reason while still ready)
    await deliver(changed('ready', true, { reason: 'the values could not be read' }));
    expect(state().condition).toMatchObject({ kind: 'stale', why: 'reading' });
    await deliver(changed('ended', false));
    expect(state().condition).toMatchObject({ kind: 'ended', reading: { value: 1460 } });
    // The connection between the client and the server dropped
    socket().fail();
    expect(state().condition).toMatchObject({ kind: 'stale', why: 'connection' });
    expect(state().block).toBe('read-only');
    speed.close();
  });

  describe('availability', () => {
    const told = (peers: object, session: string | number = '1') => ({
      type: 'availability',
      run_id: String(session),
      peers,
    });
    const withAvailability = (given: Record<string, string>) => ({
      state: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: [
        {
          name: 'Engine',
          connected: true,
          step0_eligible: true,
          variables: SCHEMA.map((v) => ({
            ...v,
            ...(v.name in given ? { availability: given[v.name] } : {}),
          })),
        },
      ],
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
    });

    it('requires availability on variables frames and falls back to unknown (not active) in lenient reads', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      expect(demand.state.get().availability).toBe('unknown');
      await deliver(hello(), synced(), told({}));
      expect(demand.state.get().availability).toBe('active');
      // Standalone variables frame with an invalid availability is rejected by readServerMessage (no 'active' fallback)
      await deliver({
        type: 'variables',
        run_id: '1',
        variables: withAvailability({ 'engine.demand': 'sometimes' }),
      });
      expect(client.session.notices.get().length).toBeGreaterThan(0);
      // Reconnect after the rejected variables frame, then verify strict v7 hello.session.variables also rejects unknown availability
      await vi.advanceTimersByTimeAsync(1000);
      fake.last().open();
      const noticesBefore = client.session.notices.get().length;
      await deliver(
        {
          ...hello(),
          session: {
            ...hello().session,
            variables: withAvailability({ 'engine.demand': 'sometimes' }),
          },
        },
        synced(),
      );
      expect(client.session.notices.get().length).toBeGreaterThan(noticesBefore);
      expect(client.session.ready.get()).toBe(false);
      demand.close();
    });

    it('is replaced by the summary and, per participant, by the notification', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      const speed = client.variables.bind(ref('engine.speed'));
      await deliver(
        {
          ...hello(),
          session: {
            ...hello().session,
            variables: withAvailability({
              'engine.demand': 'unknown',
              'engine.speed': 'unknown',
            }),
          },
        },
        synced(),
      );
      expect([demand, speed].map((b) => b.state.get().availability)).toEqual([
        'unknown',
        'unknown',
      ]);
      await deliver(told({ Engine: { 'engine.demand': 'inactive', 'engine.speed': 'active' } }));
      expect([demand, speed].map((b) => b.state.get().availability)).toEqual([
        'inactive',
        'active',
      ]);
      // What the participant reports replaces its earlier states: a variable not listed is active again
      await deliver(told({ Engine: { 'engine.speed': 'inactive' } }));
      expect([demand, speed].map((b) => b.state.get().availability)).toEqual([
        'active',
        'inactive',
      ]);
      // A participant that is not listed, one that is not known, and another run's notification change nothing
      await deliver(told({ Other: { 'engine.demand': 'inactive' } }), told({ Engine: {} }, 2));
      expect([demand, speed].map((b) => b.state.get().availability)).toEqual([
        'active',
        'inactive',
      ]);
      // A new summary replaces them all
      await deliver(changed());
      expect([demand, speed].map((b) => b.state.get().availability)).toEqual(['active', 'active']);
      demand.close();
      speed.close();
    });

    it('stays what the ECU said when the connection or the ECU is lost', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello(), synced(), told({ Engine: { 'engine.demand': 'inactive' } }));
      // The ECU left the Control Server: the summary keeps the state
      const gone = withAvailability({ 'engine.demand': 'inactive' });
      gone.peers[0].connected = false;
      await deliver({ type: 'variables', run_id: '1', variables: gone });
      expect(demand.state.get().availability).toBe('inactive');
      // The connection between the client and the server dropped
      socket().fail();
      expect(demand.state.get().availability).toBe('inactive');
      demand.close();
    });

    it("goes back to unknown when another run starts, then follows that run's summary", async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello(), synced(), told({ Engine: { 'engine.demand': 'inactive' } }));
      expect(demand.state.get().availability).toBe('inactive');
      await deliver({ type: 'session', session: { ...hello().session, id: '2' } });
      expect(demand.state.get().availability).toBe('unknown');
      await deliver({
        type: 'variables',
        run_id: '2',
        variables: withAvailability({ 'engine.demand': 'inactive', 'engine.speed': 'active' }),
      });
      expect(demand.state.get().availability).toBe('inactive');
      demand.close();
    });

    it('leaves the list of variables as it is (a notification replaces only the states)', async () => {
      await deliver(hello(), synced());
      const peers = client.variables.state.get().peers;
      const first = peers[0]!.variables;
      await deliver(told({ Engine: { 'engine.demand': 'inactive' } }));
      const state = client.variables.state.get();
      expect(state.peers).toBe(peers);
      expect(state.peers[0]!.variables).toBe(first);
      expect(state.availability.get('Engine')?.get('engine.demand')).toBe('inactive');
    });

    it('does not change whether the variable can be written, or what it says of the value', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello(), synced(), values(100, false, { 'engine.demand': 30 }));
      const before = demand.state.get();
      expect(before.block).toBeNull();
      await deliver(told({ Engine: { 'engine.demand': 'inactive' } }));
      const after = demand.state.get();
      expect(after.availability).toBe('inactive');
      expect({ ...after, availability: before.availability }).toEqual(before);
      expect(after.block).toBeNull();
      demand.close();
    });
  });

  it('says that a variable is not in this run', async () => {
    const nothing = client.variables.bind(ref('engine.nothing'));
    await deliver(hello(), synced());
    expect(nothing.state.get()).toMatchObject({
      info: undefined,
      condition: { kind: 'missing' },
      block: 'missing',
    });
    // A name that matches a key of the prototype is still a missing variable
    const odd = client.variables.bind({ peer: 'constructor', name: 'toString' });
    expect(odd.state.get().condition).toEqual({ kind: 'missing' });
    nothing.close();
    odd.close();
  });

  it('watches only while it is visible, and stops when it is closed', async () => {
    await deliver(hello(), synced());
    const speed = client.variables.bind(ref('engine.speed'), { visible: false });
    await deliver(values(100, false, { 'engine.speed': 800 }));
    expect(watches()).toEqual([]);
    expect(speed.state.get().reading).toBeUndefined();
    speed.setVisible(true);
    speed.setVisible(true); // No change if the same
    await deliver(values(200, false, { 'engine.speed': 900 }));
    expect(watches().map((m) => m.type)).toEqual(['watch']);
    expect(speed.state.get().reading).toMatchObject({ value: 900 });
    speed.setVisible(false);
    expect(speed.state.get().reading).toBeUndefined();
    expect(speed.state.get().condition).toEqual({ kind: 'waiting' });
    await deliver();
    expect(watches().map((m) => m.type)).toEqual(['watch', 'unwatch']);
    speed.setVisible(true);
    await deliver(values(300, false, { 'engine.speed': 1000 }, '1', 2));
    expect(speed.state.get().reading).toMatchObject({ value: 1000 });
    speed.close();
    speed.close();
    speed.setVisible(true); // Does nothing after close
    await deliver();
    expect(watches().map((m) => m.type)).toEqual(['watch', 'unwatch', 'watch', 'unwatch']);
  });

  it('keeps the history it was asked for', async () => {
    await deliver(hello(), synced());
    const graph = client.variables.bind(ref('engine.speed'), { history: 10, periodMs: 50 });
    const plain = client.variables.bind(ref('engine.speed'));
    await deliver();
    expect(watches()[0]).toMatchObject({ type: 'watch', period_ms: 50 });
    const seen: number[] = [];
    graph.state.subscribe(() => seen.push(graph.history().length));
    for (const [ms, rpm] of [
      [100, 800],
      [200, 900],
      [300, 1000],
    ]) {
      await deliver(values(ms, false, { 'engine.speed': rpm }));
    }
    expect(graph.history()).toEqual([
      { sampleMs: 100, value: 800 },
      { sampleMs: 200, value: 900 },
      { sampleMs: 300, value: 1000 },
    ]);
    // state notifies whenever a point is added (a graph reads history() again on that notification)
    expect(seen).toEqual([1, 2, 3]);
    expect(plain.history()).toEqual([]);
    graph.setVisible(false);
    expect(graph.history()).toEqual([]);
    graph.close();
    plain.close();
  });

  it('says why a variable cannot be written, and does not write then', async () => {
    const enabled = client.variables.bind(ref('engine.enabled'));
    const block = () => enabled.state.get().block;
    expect(block()).toBe('disconnected');
    await deliver(hello(), synced());
    expect(block()).toBeNull();
    await deliver(changed('ready', false));
    expect(block()).toBe('peer-disconnected');
    enabled.write(true);
    await deliver(changed('ended'));
    expect(block()).toBe('ended');
    enabled.write(true);
    await deliver(changed('connecting'));
    expect(block()).toBe('not-ready');
    await deliver(changed());
    expect(block()).toBeNull();
    socket().fail();
    expect(block()).toBe('disconnected');
    enabled.write(true);
    expect(requests()).toEqual([]);
    expect(enabled.state.get().writeStatus).toEqual({ kind: 'idle' });
    enabled.close();
  });

  it('lets a parameter be written only before the first step of a run that started paused', async () => {
    const mode = client.variables.bind(ref('engine.mode'));
    await deliver(hello(), synced());
    expect(mode.state.get().block).toBe('parameter');
    await deliver(
      hello('ready', 2, { start_paused: true, phase: 'waiting', launcher_state: holdingState }),
      synced(2),
    );
    expect(isHolding(client.session.session.get())).toBe(true);
    expect(mode.state.get().block).toBeNull();
    mode.write('on');
    expect(requests().map((r) => r.request.body)).toEqual([
      {
        run_id: '2',
        instance: 'x',
        writes: { Engine: { 'engine.mode': 'on' } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    ]);
    mode.close();
  });

  it("blocks a write with the launcher's reason, and only while the launcher refuses it", async () => {
    const enabled = client.variables.bind(ref('engine.enabled'));
    const scenario = {
      file: 'scenarios/a.yaml',
      name: null,
      step_count: null,
      steps: [],
      steps_omitted: 0,
      status: null,
      over_at_ms: null,
    };
    const playing =
      'this run plays a scenario, and until it ends only the scenario writes variables';
    const launcherState = (write: object) => ({
      ...holdingState,
      phase: 'running',
      paused: false,
      holding: false,
      scenario: true,
      allowed: { write },
    });
    await deliver(
      hello('ready', 1, {
        scenario,
        launcher_state: launcherState({
          ok: false,
          reason: 'scenario-running',
          message: playing,
          caution: null,
        }),
      }),
      synced(1),
    );
    expect(enabled.state.get()).toMatchObject({
      block: 'launcher',
      launcherReason: { code: 'scenario-running', message: playing },
    });
    enabled.write(true);
    expect(requests()).toEqual([]);
    // The client keeps no rule of its own: a scenario that the launcher lets a client write to is writable
    await deliver(
      hello('ready', 1, {
        scenario,
        launcher_state: {
          ...launcherState({ ok: true, reason: null, message: null, caution: null }),
          rev: 6,
          seq: 6,
        },
      }),
      synced(1),
    );
    expect(client.session.session.get()?.scenario).not.toBeNull();
    expect(enabled.state.get()).toMatchObject({ block: null, launcherReason: null });
    enabled.write(true);
    expect(requests()).toHaveLength(1);
    // The variable's own reason comes before the launcher's
    const speed = client.variables.bind(ref('engine.speed'));
    await deliver(
      hello('ready', 1, {
        scenario,
        launcher_state: {
          ...launcherState({
            ok: false,
            reason: 'scenario-running',
            message: playing,
            caution: null,
          }),
          rev: 7,
          seq: 7,
        },
      }),
      synced(1),
    );
    expect(speed.state.get()).toMatchObject({ block: 'read-only', launcherReason: null });
    speed.close();
    enabled.close();
  });

  it('does not write until the launcher has said that it takes writes', async () => {
    const enabled = client.variables.bind(ref('engine.enabled'));
    await deliver(hello('ready', 1, { launcher_state: null }), synced(1));
    expect(enabled.state.get()).toMatchObject({
      block: 'launcher',
      launcherReason: {
        code: 'unsupported',
        message: 'the launcher has not said yet what it accepts',
      },
    });
    enabled.write(true);
    expect(requests()).toEqual([]);
    await deliver(launcherEvent(1, runningState));
    expect(enabled.state.get().block).toBeNull();
    enabled.write(true);
    expect(requests()).toHaveLength(1);
    enabled.close();
  });

  it("has the launcher's answer before the variables can be ready (a scenario run)", async () => {
    const enabled = client.variables.bind(ref('engine.enabled'));
    await deliver(hello('connecting', 1, { launcher_state: null }), synced(1));
    await deliver(
      launcherEvent(1, {
        ...runningState,
        scenario: true,
        allowed: {
          write: {
            ok: false,
            reason: 'scenario-running',
            message: 'this run plays a scenario',
            caution: null,
          },
        },
      }),
    );
    await deliver(changed('ready'));
    expect(enabled.state.get()).toMatchObject({
      block: 'launcher',
      launcherReason: { code: 'scenario-running' },
    });
    enabled.close();
  });

  it('does not send a value kept back once the launcher stops taking writes', async () => {
    const enabled = client.variables.bind(ref('engine.enabled'));
    await deliver(hello(), synced());
    enabled.write(true);
    enabled.write(false); // kept back while the first write is on its way
    const [request] = requests();
    await deliver(
      launcherEvent(9, {
        ...runningState,
        allowed: {
          write: {
            ok: false,
            reason: 'scenario-running',
            message: 'a scenario plays',
            caution: null,
          },
        },
      }),
    );
    request.flush({ run_id: '1', operation: 4 });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests()).toEqual([]);
    expect(enabled.state.get().writeStatus).toMatchObject({
      kind: 'dropped',
      message: DROPPED_MESSAGE,
    });
    expect(DROPPED_MESSAGE).toContain('the launcher does not take writes now');
    enabled.close();
  });

  it("shows the server's refusal of a write during a scenario as its code", async () => {
    const example = httpExample('error-scenario-running');
    const enabled = client.variables.bind(ref('engine.enabled'));
    await deliver(hello(), synced());
    enabled.write(true);
    const [request] = requests();
    expect(example?.status).toBe(409);
    request.flush(example?.response, { status: 409, statusText: 'Conflict' });
    await vi.advanceTimersByTimeAsync(0);
    expect(enabled.state.get().writeStatus).toMatchObject({
      kind: 'refused',
      code: 'scenario-running',
    });
    enabled.close();
  });

  it('does not let a part that needs a value or a range write without it', async () => {
    await deliver(hello(), synced());
    const slider = client.variables.bind(ref('engine.demand'), {
      needsRange: true,
      needsValue: true,
    });
    expect(slider.state.get().block).toBe('no-value');
    slider.write(40);
    expect(requests()).toEqual([]);
    await deliver(values(100, false, { 'engine.demand': 20 }));
    expect(slider.state.get().block).toBeNull();
    // Without a received value, a value sent is enough to move it
    const other = client.variables.bind(ref('engine.demand'));
    other.write(30);
    slider.setVisible(false);
    expect(slider.state.get()).toMatchObject({ reading: undefined, pending: 30, block: null });
    const unbounded = client.variables.bind(ref('engine.offset'), { needsRange: true });
    expect(unbounded.state.get().block).toBe('no-range');
    // Widget-independent reasons come first
    await deliver(changed('ended'));
    expect(unbounded.state.get().block).toBe('ended');
    for (const bound of [slider, other, unbounded]) bound.close();
  });

  it('keeps one write state per variable: shared by two bindings and kept when one is made again', async () => {
    await deliver(hello(), synced());
    const first = client.variables.bind(ref('engine.enabled'));
    const second = client.variables.bind(ref('engine.enabled'));
    const seen: BoundVariable[] = [];
    second.state.subscribe((state) => seen.push(state));
    first.write(true);
    // The subscribers of the other bind are notified too, before anyone reads
    expect(seen.map((s) => s.writeStatus.kind)).toEqual(['sending']);
    expect(second.state.get()).toMatchObject({ writeStatus: { kind: 'sending' }, pending: true });
    // A write from the other bind is not sent on top (once received, the last value is sent)
    second.write(false);
    const [request] = requests();
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.enabled': true } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    expect(first.state.get().pending).toBe(false);
    first.close();
    const again = client.variables.bind(ref('engine.enabled'), { visible: false });
    expect(again.state.get()).toMatchObject({ writeStatus: { kind: 'sending' }, pending: false });
    request.flush({ run_id: '1', operation: 4 });
    expect(requests().map((r) => r.request.body)).toEqual([
      {
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.enabled': false } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    ]);
    // A bind of another variable does not see this write
    const other = client.variables.bind(ref('engine.offset'), { visible: false });
    expect(other.state.get()).toMatchObject({ writeStatus: { kind: 'idle' }, pending: null });
    for (const bound of [second, again, other]) bound.close();
  });

  it('forgets the writes of a run when the next one starts', async () => {
    await deliver(hello(), synced());
    const enabled = client.variables.bind(ref('engine.enabled'));
    enabled.write(true);
    requests()[0].flush({ run_id: '1', operation: 4 });
    expect(enabled.state.get()).toMatchObject({
      writeStatus: { kind: 'queued', seq: 4, value: true },
      pending: true,
    });
    await deliver(hello('ready', 2), synced(2), values(0, false, { 'engine.enabled': false }, 2));
    expect(enabled.state.get()).toMatchObject({
      writeStatus: { kind: 'idle' },
      pending: null,
      reading: { value: false },
    });
    enabled.close();
  });

  it('does not send a value kept back once the variable cannot be written, and says so', async () => {
    await deliver(hello(), synced());
    const enabled = client.variables.bind(ref('engine.enabled'));
    enabled.write(true);
    enabled.write(false); // While waiting for the previous write: only held
    const [request] = requests();
    await deliver(changed('ended'));
    let told: BoundVariable | null = null;
    enabled.state.subscribe((state) => (told = state));
    request.flush({ run_id: '1', operation: 4 });
    expect(requests()).toEqual([]);
    // The subscribers got it too, before anyone reads
    expect(told).toMatchObject({ writeStatus: { kind: 'dropped' }, pending: null });
    expect(enabled.state.get()).toMatchObject({
      writeStatus: { kind: 'dropped', message: DROPPED_MESSAGE },
      pending: null,
    });
    // The result of a write that was received does not change the status field
    await deliver(operation(4, 'applied', true));
    expect(enabled.state.get().writeStatus.kind).toBe('dropped');
    enabled.close();
  });

  it('gives the state of now whoever asks first, and tells its subscribers only of changes', async () => {
    // A subscriber added before the bind reads the current status within the notification
    const inside: (string | null | undefined)[] = [];
    let enabled: VariableBinding | null = null;
    client.connection.state.subscribe(() => inside.push(enabled?.state.get().block));
    enabled = client.variables.bind(ref('engine.enabled'), { visible: false });
    const seen: BoundVariable[] = [];
    enabled.state.subscribe((state) => seen.push(state));
    await deliver(hello(), synced());
    expect(seen.map((s) => s.block)).toEqual(['disconnected', null]);
    const beforeLog = seen.length;
    // A change unrelated to variables (a log line) does not notify
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'log', seq: 0, t_ms: 5, source: 'Engine', line: 'x' },
    });
    expect(client.session.session.get()?.logs).toHaveLength(1);
    expect(seen).toHaveLength(beforeLog);
    socket().fail();
    expect(inside.at(-1)).toBe('disconnected');
    expect(seen.map((s) => s.block)).toEqual(['disconnected', null, 'disconnected']);
    const afterFail = seen.length;
    enabled.close();
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    await deliver(hello(), synced());
    // After close, no notifications and no writes
    expect(seen).toHaveLength(afterFail);
    enabled.write(true);
    enabled.reject('no');
    expect(requests()).toEqual([]);
  });

  describe('reconnect sync order', () => {
    it('stays blocked and stale after socket open and hello until synced arrives', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello(), synced(), values(100, false, { 'engine.demand': 25 }));
      expect(demand.state.get().block).toBeNull();
      expect(demand.state.get().condition.kind).toBe('live');

      const blocks: (string | null)[] = [];
      demand.state.subscribe((s) => blocks.push(s.block));

      socket().fail();
      expect(demand.state.get().block).toBe('disconnected');
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'connection' });

      await vi.advanceTimersByTimeAsync(500);
      socket().open();
      // Open socket alone is not synced yet: must remain disconnected and stale
      expect(client.connection.state.get()).toBe('open');
      expect(client.session.ready.get()).toBe(false);
      expect(demand.state.get().block).toBe('disconnected');
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'connection' });
      demand.write(40);
      expect(requests()).toEqual([]);

      // hello without synced yet still keeps the binding blocked
      await deliver(hello());
      expect(client.session.ready.get()).toBe(false);
      expect(demand.state.get().block).toBe('disconnected');
      demand.write(40);
      expect(requests()).toEqual([]);

      // synced flips ready to true and unblocks writes, while keeping the cached value stale until refreshed
      expect(blocks.every((b) => b === 'disconnected')).toBe(true);
      await deliver(synced());
      expect(client.session.ready.get()).toBe(true);
      expect(demand.state.get().block).toBeNull();
      expect(demand.state.get().condition).toMatchObject({
        kind: 'stale',
        why: 'connection',
        reading: { value: 25 },
      });
      expect(blocks.at(-1)).toBeNull();

      demand.write(40);
      expect(requests().map((r) => r.request.body)).toEqual([
        {
          run_id: '1',
          instance: 'x',
          writes: { Engine: { 'engine.demand': 40 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        },
      ]);

      // First post-reconnect values sample clears stale
      await deliver(values(200, false, { 'engine.demand': 30 }));
      expect(demand.state.get().condition).toMatchObject({
        kind: 'live',
        reading: { value: 30, sampleMs: 200 },
      });
      demand.close();
    });

    it('keeps cached values stale until a post-reconnect values sample arrives, even if paused with identical values', async () => {
      const demand = client.variables.bind(ref('engine.demand'), { history: 10 });
      const frontDemand = front.variable('Engine.engine.demand');
      const frontStates: { stale: boolean; canWrite: boolean; kind: string }[] = [];
      const stopFront = frontDemand.subscribe((v) =>
        frontStates.push({ stale: v.stale, canWrite: v.can_write, kind: v.condition.kind }),
      );

      await deliver(
        hello('ready', 1, { launcher_state: { ...runningState, paused: true, paused_at_ms: 100 } }),
        synced(1),
        values(100, true, { 'engine.demand': 25 }),
      );
      expect(demand.state.get().condition).toMatchObject({
        kind: 'paused',
        reading: { value: 25 },
      });
      expect(frontDemand.get()).toMatchObject({ stale: false, can_write: true });
      expect(demand.history()).toEqual([{ sampleMs: 100, value: 25 }]);

      socket().fail();
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'connection' });
      expect(frontDemand.get()).toMatchObject({ stale: true, can_write: false });

      await vi.advanceTimersByTimeAsync(500);
      socket().open();
      // Batch 1: hello + synced for the same paused run (no values yet)
      await deliver(
        hello('ready', 1, { launcher_state: { ...runningState, paused: true, paused_at_ms: 100 } }),
        synced(1),
      );
      expect(client.session.ready.get()).toBe(true);
      expect(demand.state.get().block).toBeNull();
      expect(demand.state.get().condition).toMatchObject({
        kind: 'stale',
        why: 'connection',
        reading: { value: 25, sampleMs: 100, paused: true },
      });
      expect(frontDemand.get()).toMatchObject({ stale: true, can_write: true, value: 25 });

      const refreshedConditions: string[] = [];
      const stopBind = demand.state.subscribe((s) => refreshedConditions.push(s.condition.kind));

      // Batch 2: post-reconnect values sample identical to the pre-disconnect paused reading
      await deliver(values(100, true, { 'engine.demand': 25 }));
      expect(refreshedConditions).toEqual(['paused']);
      expect(demand.state.get().condition).toMatchObject({
        kind: 'paused',
        reading: { value: 25, sampleMs: 100, paused: true },
      });
      expect(frontDemand.get()).toMatchObject({ stale: false, can_write: true, value: 25 });
      expect(frontStates.at(-1)).toEqual({ stale: false, canWrite: true, kind: 'paused' });
      expect(demand.history()).toEqual([{ sampleMs: 100, value: 25 }]);
      stopBind();
      stopFront();
      demand.close();
    });

    it('reports ended rather than stale when a same-run reconnect arrives after the run ended', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello('ready', 1), synced(1), values(100, false, { 'engine.demand': 25 }));
      expect(demand.state.get().condition.kind).toBe('live');

      socket().fail();
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'connection' });

      await vi.advanceTimersByTimeAsync(500);
      socket().open();
      await deliver(
        hello('ended', 1, {
          state: 'ended',
          phase: 'ended',
          launcher: {
            mode: 'cold',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          launcher_state: { ...runningState, phase: 'ended' },
        }),
        synced(1),
      );
      expect(client.session.ready.get()).toBe(true);
      expect(demand.state.get().condition).toMatchObject({
        kind: 'ended',
        reading: { value: 25 },
      });
      demand.close();
    });

    it('surfaces peer and reading faults ahead of reconnect refresh staleness and keeps isStale internal', async () => {
      expect('isStale' in client.variables).toBe(false);
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello('ready', 1), synced(1), values(100, false, { 'engine.demand': 25 }));
      expect(demand.state.get().condition.kind).toBe('live');

      socket().fail();
      await vi.advanceTimersByTimeAsync(500);
      socket().open();
      await deliver(hello('ready', 1, { variables: variables('ready', false) }), synced(1));
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'peer' });

      await deliver(changed('ready', true, { reason: 'read failed' }));
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'reading' });

      await deliver(changed('ready', true, { reason: null }));
      expect(demand.state.get().condition).toMatchObject({ kind: 'stale', why: 'connection' });

      await deliver(values(200, false, { 'engine.demand': 30 }));
      expect(demand.state.get().condition).toMatchObject({ kind: 'live', reading: { value: 30 } });
      demand.close();
    });

    it('updates VariablesFeed before notifying ready so immediate post-reconnect writes target the new run', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello('ready', 1), synced(1), values(100, false, { 'engine.demand': 10 }));
      expect(client.variables.state.get().run_id).toBe('1');

      socket().fail();
      await vi.advanceTimersByTimeAsync(500);
      socket().open();

      const observedOnSession: {
        sessionId: string | null;
        ready: boolean;
      }[] = [];
      const observedOnReady: {
        sessionId: string | null;
        varSession: string | null;
        block: string | null;
      }[] = [];
      const observedOnOnline: {
        run: string;
        varSession: string | null;
      }[] = [];
      const stopSession = client.session.session.subscribe((s) => {
        observedOnSession.push({
          sessionId: s?.id ?? null,
          ready: client.session.ready.get(),
        });
      });
      const stopReady = client.session.ready.subscribe((isReady) => {
        if (!isReady) return;
        observedOnReady.push({
          sessionId: client.session.session.get()?.id ?? null,
          varSession: client.variables.state.get().run_id,
          block: demand.state.get().block,
        });
        // Immediate write inside the ready notification must target run 2, not stale run 1
        demand.write(75);
      });
      const stopStatus = front.status.subscribe((status) => {
        if (status.link !== 'online') return;
        observedOnOnline.push({
          run: status.run,
          varSession: client.variables.state.get().run_id,
        });
      });

      await deliver(hello('ready', 2), synced(2));
      stopSession();
      stopReady();
      stopStatus();

      expect(observedOnSession).toEqual([{ sessionId: '2', ready: false }]);
      expect(observedOnReady).toEqual([{ sessionId: '2', varSession: '2', block: null }]);
      expect(observedOnOnline).toEqual([{ run: 'running', varSession: '2' }]);
      expect(requests().map((r) => r.request.body)).toEqual([
        {
          run_id: '2',
          instance: 'x',
          writes: { Engine: { 'engine.demand': 75 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        },
      ]);
      demand.close();
    });

    it('keeps front.status and front.clock coherent when event(state) and values coalesce in one batch', async () => {
      await deliver(hello('ready', 1), synced(1));
      const speed = front.variable('Engine.engine.speed');
      const seen: {
        varCond: string;
        frontRun: string;
        frontClockSimMs: number | null;
      }[] = [];
      const stop = speed.subscribe((v) => {
        seen.push({
          varCond: v.condition.kind,
          frontRun: front.status.get().run,
          frontClockSimMs: front.clock.get().sim_ms,
        });
      });

      await deliver(
        launcherEvent(1, { ...runningState, paused: true, paused_at_ms: 500 }),
        values(500, true, { 'engine.speed': 1234 }),
      );
      stop();

      expect(seen).toContainEqual({
        varCond: 'paused',
        frontRun: 'paused',
        frontClockSimMs: 500,
      });
      // front.variable must never report paused while front.status still reports running
      expect(seen.some((s) => s.varCond === 'paused' && s.frontRun !== 'paused')).toBe(false);
    });

    it('never emits a contradictory block/can_write state when session(Run 2) and variables(Run 2) coalesce', async () => {
      await deliver(
        hello('ended', 1, {
          state: 'ended',
          phase: 'ended',
          launcher: {
            mode: 'cold',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          launcher_state: { ...runningState, phase: 'ended' },
          result: {
            vehicle_sil_run: 3,
            file: 'sim.yaml',
            result: 'passed',
            end: 'completed',
            ok: true,
            message: 'completed',
            errors: 0,
            warnings: 0,
            notes: 0,
            participants: [],
            findings: [],
          },
        }),
        synced(1),
      );
      expect(front.status.get().run).toBe('ended');

      const demand = front.variable('Engine.engine.demand');
      const seen: {
        block: string | null;
        canWrite: boolean;
        why: string | null;
        frontRun: string;
      }[] = [];
      const stop = demand.subscribe((v) => {
        seen.push({
          block: v.block,
          canWrite: v.can_write,
          why: v.why?.code ?? null,
          frontRun: front.status.get().run,
        });
      });

      await deliver(
        {
          type: 'session',
          session: {
            id: '2',
            state: 'running',
            phase: 'running',
            launcher: {
              mode: 'cold',
              pid: 2,
              running: true,
              process_alive: true,
              exit_code: null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: serverAllowed(2, alreadyRunning),
            timeline_url: null,
            intent: {},
            launcher_state: runningState,
          },
        },
        {
          type: 'variables',
          run_id: '2',
          variables: variables('ready', true),
        },
      );
      stop();

      expect(seen.some((s) => s.block === null && !s.canWrite)).toBe(false);
      expect(seen.at(-1)).toEqual({
        block: null,
        canWrite: true,
        why: null,
        frontRun: 'running',
      });
    });

    it('drops ready before updating session and variables when resync, hello and synced coalesce', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello('ready', 1), synced(1));
      expect(client.session.ready.get()).toBe(true);

      const readyTransitions: {
        ready: boolean;
        sessionId: string | null;
        varSession: string | null;
      }[] = [];
      const stopReady = client.session.ready.subscribe((isReady) => {
        readyTransitions.push({
          ready: isReady,
          sessionId: client.session.session.get()?.id ?? null,
          varSession: client.variables.state.get().run_id,
        });
      });

      await deliver({ type: 'resync' }, hello('ready', 2), synced(2));
      stopReady();

      expect(readyTransitions).toEqual([
        { ready: false, sessionId: '2', varSession: '2' },
        { ready: true, sessionId: '2', varSession: '2' },
      ]);
      expect(demand.state.get().block).toBeNull();
      demand.close();
    });

    it('never exposes prior-run value, schema, or run_id write target when resync, hello(run 2), and synced(run 2) coalesce', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      const watch = client.variables.watch([ref('engine.demand')], { history: 5 });
      const fvar = front.variable('Engine.engine.demand');
      const stopFront = fvar.subscribe(() => undefined);

      await deliver(hello('ready', 1), synced(1), values(100, true, { 'engine.demand': 25 }));
      expect(watch.value(ref('engine.demand'))?.value).toBe(25);
      expect(fvar.get().value).toBe(25);
      expect(fvar.get().unit).toBe('%');

      const seenOnReadyFalse: {
        sessionId: string | null;
        varSession: string | null;
        varStatus: string;
        watchValue: unknown;
        historyLen: number;
        frontValue: unknown;
        frontUnit: string;
        frontCanWrite: boolean;
        boundBlock: string | null;
      }[] = [];
      const stopReady = client.session.ready.subscribe((isReady) => {
        if (isReady) return;
        const view = fvar.get();
        seenOnReadyFalse.push({
          sessionId: client.session.session.get()?.id ?? null,
          varSession: client.variables.state.get().run_id,
          varStatus: client.variables.state.get().status,
          watchValue: watch.value(ref('engine.demand'))?.value ?? null,
          historyLen: watch.history(ref('engine.demand')).length,
          frontValue: view.value,
          frontUnit: view.unit,
          frontCanWrite: view.can_write,
          boundBlock: demand.state.get().block,
        });
        demand.write(55);
        void client.variables
          .write(
            { Engine: { 'engine.demand': 77 } },
            { targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } } },
          )
          .catch(() => undefined);
      });

      const seenOnStatus: {
        link: string;
        varSession: string | null;
        frontValue: unknown;
      }[] = [];
      const stopStatus = front.status.subscribe((st) => {
        if (client.session.session.get()?.id !== '2') return;
        seenOnStatus.push({
          link: st.link,
          varSession: client.variables.state.get().run_id,
          frontValue: fvar.get().value,
        });
      });

      const sentBefore = socket().sent.length;
      await deliver({ type: 'resync' }, hello('ready', 2), synced(2));

      stopReady();
      stopStatus();

      expect(seenOnReadyFalse).toEqual([
        {
          sessionId: '2',
          varSession: '2',
          varStatus: 'unknown',
          watchValue: null,
          historyLen: 0,
          frontValue: null,
          frontUnit: '',
          frontCanWrite: false,
          boundBlock: 'disconnected',
        },
      ]);
      expect(seenOnStatus.every((e) => e.varSession === '2' && e.frontValue === null)).toBe(true);
      const postedRunIds = http.requests.map((r) => (r.request.body as { run_id?: string }).run_id);
      expect(postedRunIds).not.toContain('1');
      expect(postedRunIds).toEqual(['2']);
      expect(socket().sent.slice(sentBefore)).toContainEqual(
        expect.objectContaining({ type: 'watch' }),
      );
      expect(client.session.ready.get()).toBe(true);
      expect(fvar.get().can_write).toBe(true);

      stopFront();
      watch.close();
      demand.close();
    });

    it('clears prior-run state on unsynced resync -> hello(run 2) and rejects writes on resync -> hello(null)', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      const watch = client.variables.watch([ref('engine.demand')], { history: 5 });
      const fvar = front.variable('Engine.engine.demand');
      const stopFront = fvar.subscribe(() => undefined);

      await deliver(hello('ready', 1), synced(1), values(100, true, { 'engine.demand': 25 }));
      expect(fvar.get().value).toBe(25);

      // 1. resync -> hello(run 2) without synced(2) yet
      const observedUnsynced: {
        ready: boolean;
        sessionId: string | null;
        varSession: string | null;
        watchValue: unknown;
        frontValue: unknown;
        frontUnit: string;
        frontCanWrite: boolean;
        boundBlock: string | null;
      }[] = [];
      const stopReady1 = client.session.ready.subscribe((isReady) => {
        const view = fvar.get();
        observedUnsynced.push({
          ready: isReady,
          sessionId: client.session.session.get()?.id ?? null,
          varSession: client.variables.state.get().run_id,
          watchValue: watch.value(ref('engine.demand'))?.value ?? null,
          frontValue: view.value,
          frontUnit: view.unit,
          frontCanWrite: view.can_write,
          boundBlock: demand.state.get().block,
        });
        void client.variables
          .write(
            { Engine: { 'engine.demand': 44 } },
            { targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } } },
          )
          .catch(() => undefined);
      });

      await deliver({ type: 'resync' }, hello('ready', 2));
      stopReady1();

      expect(observedUnsynced).toEqual([
        {
          ready: false,
          sessionId: '2',
          varSession: '2',
          watchValue: null,
          frontValue: null,
          frontUnit: '',
          frontCanWrite: false,
          boundBlock: 'disconnected',
        },
      ]);
      expect(http.requests.map((r) => (r.request.body as { run_id?: string }).run_id)).toEqual([
        '2',
      ]);
      expect(client.session.ready.get()).toBe(false);
      expect(demand.state.get().block).toBe('disconnected');
      expect(fvar.get().can_write).toBe(false);

      // Complete sync for run 2 and populate a reading on the rotated post-resync watch id
      http.requests.splice(0);
      await deliver(synced(2), values(200, true, { 'engine.demand': 60 }, 2, 2));
      expect(client.session.ready.get()).toBe(true);
      expect(fvar.get().value).toBe(60);

      // 2. resync -> hello(null) -> synced(null) with a trailing stale run-2 variables frame
      let writeDuringNull: Promise<unknown> | null = null;
      const seenNull: {
        sessionId: string | null;
        varSession: string | null;
        frontValue: unknown;
      }[] = [];
      const stopReady2 = client.session.ready.subscribe((isReady) => {
        if (isReady) return;
        seenNull.push({
          sessionId: client.session.session.get()?.id ?? null,
          varSession: client.variables.state.get().run_id,
          frontValue: fvar.get().value,
        });
        writeDuringNull = client.variables
          .write({ Engine: { 'engine.demand': 88 } })
          .catch((e: unknown) => e);
      });

      await deliver(
        { type: 'resync' },
        {
          type: 'hello',
          vehicle_sil_gui: 7,
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          allowed: serverAllowed(1, alreadyRunning),
          session: null,
          replay: null,
        },
        { type: 'variables', run_id: '2', variables: variables('ready') },
        { type: 'synced', run_id: null, last_seq: null },
      );
      stopReady2();

      expect(seenNull).toEqual([{ sessionId: null, varSession: null, frontValue: null }]);
      expect(await writeDuringNull).toMatchObject({
        kind: 'refused',
        code: 'not-running',
      });
      expect(http.requests).toHaveLength(0);
      expect(client.variables.state.get()).toMatchObject({ run_id: null, status: 'unknown' });

      stopFront();
      watch.close();
      demand.close();
    });

    it('clears readings, pending writes, and binding writeStatus when a new server instance reuses run_id', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      const watch = client.variables.watch([ref('engine.demand')], { history: 5 });
      const fvar = front.variable('Engine.engine.demand');
      const stopFront = fvar.subscribe(() => undefined);

      await deliver(hello('ready', 1), synced(1), values(100, true, { 'engine.demand': 25 }));

      // Complete one binding write so writeStatus is 'applied' on instance 'x' run '1'
      demand.write(30);
      http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
      await deliver(operation(1, 'applied', true));
      expect(demand.state.get().writeStatus).toMatchObject({ kind: 'applied', at_ms: 200 });

      // Start an unsettled write on instance 'x' run '1'
      const pendingOld = client.variables
        .write({ Engine: { 'engine.demand': 40 } })
        .catch((e: unknown) => e);
      http.expectOne('api/write').flush({ run_id: '1', operation: 2 });

      const seenOnRestart: {
        instance: string | null;
        watchValue: unknown;
        frontValue: unknown;
        writeStatusKind: string;
      }[] = [];
      const stopReady = client.session.ready.subscribe((isReady) => {
        if (isReady) return;
        seenOnRestart.push({
          instance: client.session.currentInstance(),
          watchValue: watch.value(ref('engine.demand'))?.value ?? null,
          frontValue: fvar.get().value,
          writeStatusKind: demand.state.get().writeStatus.kind,
        });
      });

      await deliver({ type: 'resync' }, { ...hello('ready', 1), instance: 'y' }, synced(1));
      stopReady();

      expect(seenOnRestart).toEqual([
        {
          instance: 'y',
          watchValue: null,
          frontValue: null,
          writeStatusKind: 'idle',
        },
      ]);
      expect(await pendingOld).toMatchObject({ kind: 'no-answer' });
      expect(demand.state.get().writeStatus).toEqual({ kind: 'idle' });
      expect(watch.value(ref('engine.demand'))).toBeUndefined();

      stopFront();
      watch.close();
      demand.close();
    });

    it('settles pre-switch operations and avoids spurious stale Run 1 values across resync switches and multi-hop batches', async () => {
      const fvar = front.variable('Engine.engine.demand');
      const stopFront = fvar.subscribe(() => undefined);

      await deliver(hello('ready', 1), synced(1), values(100, true, { 'engine.demand': 25 }));

      const writeOn1 = client.variables.write({ Engine: { 'engine.demand': 35 } });
      http.expectOne('api/write').flush({ run_id: '1', operation: 5 });

      const seenViews: {
        sessionId: string | null;
        value: unknown;
        stale: boolean;
        canWrite: boolean;
      }[] = [];
      const stopLog = fvar.subscribe((v) => {
        seenViews.push({
          sessionId: client.session.session.get()?.id ?? null,
          value: v.value,
          stale: v.stale,
          canWrite: v.can_write,
        });
      });

      const sentBefore = socket().sent.length;
      await deliver(
        operation(5, 'applied', true),
        { type: 'resync' },
        hello('ready', 2),
        synced(2),
      );

      await expect(writeOn1).resolves.toMatchObject({ run_id: '1', seq: 5, state: 'applied' });
      // Never emitted a spurious stale Run 1 value or exposed Run 1 value alongside Run 2
      expect(seenViews.some((e) => e.value === 25)).toBe(false);
      expect(socket().sent.slice(sentBefore)).toContainEqual(
        expect.objectContaining({ type: 'watch' }),
      );

      // Multi-hop batch with resync: Run 2 (value 60 on rotated watch id 2) -> session(3) -> resync -> hello(4) -> synced(4)
      await deliver(values(200, true, { 'engine.demand': 60 }, 2, 2));
      expect(fvar.get().value).toBe(60);
      seenViews.length = 0;

      const seenMultiHopReady: {
        sessionId: string | null;
        varSession: string | null;
        frontValue: unknown;
      }[] = [];
      const stopReady = client.session.ready.subscribe((isReady) => {
        if (isReady) return;
        seenMultiHopReady.push({
          sessionId: client.session.session.get()?.id ?? null,
          varSession: client.variables.state.get().run_id,
          frontValue: fvar.get().value,
        });
      });

      const sentBeforeMulti = socket().sent.length;
      await deliver(
        {
          type: 'session',
          session: {
            id: '3',
            state: 'running',
            phase: 'running',
            launcher: {
              mode: 'cold',
              pid: 3,
              running: true,
              process_alive: true,
              exit_code: null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: serverAllowed(3, alreadyRunning),
            timeline_url: null,
            intent: {},
            launcher_state: runningState,
          },
        },
        { type: 'resync' },
        hello('ready', 4),
        synced(4),
      );
      stopReady();
      stopLog();

      expect(seenMultiHopReady).toEqual([{ sessionId: '4', varSession: '4', frontValue: null }]);
      expect(seenViews.some((e) => e.value === 60 || e.sessionId === '3')).toBe(false);
      expect(socket().sent.slice(sentBeforeMulti)).toContainEqual(
        expect.objectContaining({ type: 'watch' }),
      );

      stopFront();
    });

    it('returns a non-null VariableView when FrontVariable.get() unsubscribes its sole subscriber', async () => {
      await deliver(hello('ready', 1), synced(1), values(100, true, { 'engine.demand': 25 }));
      const fvar = front.variable('Engine.engine.demand');

      // 1. Sole subscriber (until) unsubscribes via launcher/controls update inside fvar.get()
      const waitingBlocked = until(fvar, (v) => !v.can_write);
      expect(fvar.get().can_write).toBe(true);
      const readsOnControls: unknown[] = [];
      const stopControls = front.controls.subscribe(() => {
        readsOnControls.push(fvar.get());
      });

      // Trigger a launcher/controls transition while binding.state is still being refreshed
      await deliver({ type: 'resync' }, hello('ready', 2), synced(2));
      stopControls();

      expect(readsOnControls.length).toBeGreaterThan(0);
      expect(readsOnControls.every((v) => v !== null && typeof v === 'object')).toBe(true);
      expect((await waitingBlocked).can_write).toBe(false);
      // After the sole subscriber unsubscribed, get() continues to work cleanly via peek()
      expect(fvar.get().can_write).toBe(true);

      // 2. Sole subscriber unsubscribes during re-entrant binding.state.get() on live run switch
      const holdWatch = client.variables.watch([ref('engine.demand')]);
      await deliver(values(200, true, { 'engine.demand': 42 }, 2, 3));
      const waitingCleared = until(fvar, (v) => v.value === null);
      expect(fvar.get().value).toBe(42);
      const readsOnStatus: unknown[] = [];
      const stopStatus = front.status.subscribe(() => {
        if (client.session.session.get()?.id !== '3') return;
        readsOnStatus.push(fvar.get());
      });

      await deliver(
        {
          type: 'session',
          session: {
            id: '3',
            state: 'running',
            phase: 'running',
            launcher: {
              mode: 'cold',
              pid: 3,
              running: true,
              process_alive: true,
              exit_code: null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: serverAllowed(3, alreadyRunning),
            timeline_url: null,
            intent: {},
            launcher_state: { ...runningState, paused: true },
          },
        },
        { type: 'variables', run_id: '3', variables: variables('ready') },
      );
      stopStatus();
      holdWatch.close();

      expect(readsOnStatus.length).toBeGreaterThan(0);
      expect(readsOnStatus.every((v) => v !== null && typeof v === 'object')).toBe(true);
      expect((await waitingCleared).value).toBeNull();
      expect(fvar.get().can_write).toBe(true);
    });

    it('keeps createVariableEditor.state.get() coherent across live and resync run switches without recursion', async () => {
      const editorVisible = createVariableEditor(front, ref('engine.demand'));
      const editorHidden = createVariableEditor(front, ref('engine.demand'));
      editorVisible.setVisible(true);

      // Guard against infinite recursion or duplicate notifies when a subscriber calls editor.state.get()
      let editorNotifications = 0;
      const stopEditorSub = editorVisible.state.subscribe((st) => {
        editorNotifications += 1;
        expect(editorVisible.state.get()).toEqual(st);
      });

      await deliver(
        hello('ready', 1, { launcher_state: { ...runningState, paused: true } }),
        synced(1),
        values(100, true, { 'engine.demand': 25 }),
      );
      expect(editorVisible.state.get()).toMatchObject({
        shown: 25,
        canWrite: true,
        info: { unit: '%' },
      });
      const countBeforeGet = editorNotifications;
      expect(editorVisible.state.get().shown).toBe(25);
      expect(editorNotifications).toBe(countBeforeGet);

      // 1. Live run replacement: [session(2), variables(2)]
      const seenLive: {
        source: string;
        visVal: unknown;
        visShown: unknown;
        visInfo: unknown;
        visCanWrite: boolean;
        hidInfo: unknown;
        hidCanWrite: boolean;
      }[] = [];
      const recordLive = (source: string) => {
        if (client.session.session.get()?.id !== '2') return;
        const vis = editorVisible.state.get();
        const hid = editorHidden.state.get();
        seenLive.push({
          source,
          visVal: vis.view.value,
          visShown: vis.shown,
          visInfo: vis.info ?? null,
          visCanWrite: vis.canWrite,
          hidInfo: hid.info ?? null,
          hidCanWrite: hid.canWrite,
        });
      };
      const stopStatus1 = front.status.subscribe(() => recordLive('status'));
      const stopControls1 = front.controls.subscribe(() => recordLive('controls'));
      const stopSession1 = client.session.session.subscribe(() => recordLive('session'));

      await deliver(
        {
          type: 'session',
          session: {
            id: '2',
            state: 'running',
            phase: 'running',
            launcher: {
              mode: 'cold',
              pid: 2,
              running: true,
              process_alive: true,
              exit_code: null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: serverAllowed(2, alreadyRunning),
            timeline_url: null,
            intent: {},
            launcher_state: runningState,
          },
        },
        { type: 'variables', run_id: '2', variables: variables('ready') },
      );
      stopStatus1();
      stopControls1();
      stopSession1();

      expect(seenLive.length).toBeGreaterThan(0);
      expect(
        seenLive.every(
          (e) =>
            e.visVal === null &&
            e.visShown === null &&
            e.visInfo === null &&
            !e.visCanWrite &&
            e.hidInfo === null &&
            !e.hidCanWrite,
        ),
      ).toBe(true);

      // 2. Resync switch: [resync, hello(3), synced(3)]
      await deliver(values(200, true, { 'engine.demand': 60 }, 2));
      expect(editorVisible.state.get().shown).toBe(60);

      const seenResync: {
        source: string;
        ready: boolean;
        visVal: unknown;
        visShown: unknown;
        visInfo: unknown;
        visCanWrite: boolean;
        hidInfo: unknown;
        hidCanWrite: boolean;
      }[] = [];
      const recordResync = (source: string) => {
        if (client.session.session.get()?.id !== '3' || client.session.ready.get()) return;
        const vis = editorVisible.state.get();
        const hid = editorHidden.state.get();
        seenResync.push({
          source,
          ready: client.session.ready.get(),
          visVal: vis.view.value,
          visShown: vis.shown,
          visInfo: vis.info ?? null,
          visCanWrite: vis.canWrite,
          hidInfo: hid.info ?? null,
          hidCanWrite: hid.canWrite,
        });
      };
      const stopStatus2 = front.status.subscribe(() => recordResync('status'));
      const stopControls2 = front.controls.subscribe(() => recordResync('controls'));
      const stopSession2 = client.session.session.subscribe(() => recordResync('session'));

      await deliver({ type: 'resync' }, hello('ready', 3), synced(3));
      stopStatus2();
      stopControls2();
      stopSession2();

      expect(seenResync.length).toBeGreaterThan(0);
      expect(
        seenResync.every(
          (e) =>
            !e.ready &&
            e.visVal === null &&
            e.visShown === null &&
            e.visInfo === null &&
            !e.visCanWrite &&
            e.hidInfo === null &&
            !e.hidCanWrite,
        ),
      ).toBe(true);

      // 3. Subscriber closing the editor synchronously during state.get() returns closed state cleanly
      const stopCloseOnNext = editorHidden.state.subscribe(() => {
        editorHidden.close();
      });
      const stopControlsClose = front.controls.subscribe(() => {
        if (client.session.session.get()?.id === '4') {
          expect(editorHidden.state.get().canWrite).toBe(false);
        }
      });
      await deliver({ type: 'resync' }, hello('ready', 4), synced(4));
      stopCloseOnNext();
      stopControlsClose();
      expect(editorHidden.state.get().canWrite).toBe(false);

      stopEditorSub();
      editorVisible.close();
    });

    it('clears prior-run readings and pending writes on a single-batch ABA run switch', async () => {
      const watch = client.variables.watch([ref('engine.demand')], { history: 5 });
      await deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 7,
          features: ['sample-provenance-v1'],
          version: '0.1.0',
          instance: 'x',
          runtime: defaultRuntime,
          allowed: serverAllowed(1, alreadyRunning),
          session: {
            id: '1',
            state: 'running',
            launcher: {
              mode: 'cold',
              pid: 1,
              running: true,
              process_alive: true,
              exit_code: null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: serverAllowed(1, alreadyRunning),
            timeline_url: null,
            intent: {},
            launcher_state: runningState,
          },
          replay: null,
        },
        synced(1),
        values(100, true, { 'engine.demand': 25 }),
      );
      expect(client.variables.state.get()).toMatchObject({ run_id: '1', status: 'unknown' });
      expect(watch.value(ref('engine.demand'))?.value).toBe(25);

      const pendingOld = client.variables
        .write(
          { Engine: { 'engine.demand': 30 } },
          { targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } } },
        )
        .catch((e: unknown) => e);
      http.expectOne('api/write').flush({ run_id: '1', operation: 1 });

      const runSummary = (id: string) => ({
        id,
        state: 'running',
        phase: 'running',
        launcher: {
          mode: 'cold',
          pid: Number(id),
          running: true,
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
        stop: 'none',
        allowed: serverAllowed(Number(id), alreadyRunning),
        timeline_url: null,
        intent: {},
        launcher_state: runningState,
      });

      await deliver(
        { type: 'session', session: runSummary('2') },
        { type: 'session', session: runSummary('1') },
      );

      expect(watch.value(ref('engine.demand'))).toBeUndefined();
      expect(await pendingOld).toMatchObject({ kind: 'no-answer' });
      watch.close();
    });

    it('never emits a writable state during a resync or unsynced hello', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      await deliver(hello('ready', 1), synced(1));
      expect(demand.state.get().block).toBeNull();

      const blocks: (string | null)[] = [];
      demand.state.subscribe((s) => blocks.push(s.block));

      // Sending hello for run 2 without synced drops ready to false before VariablesFeed notifies
      await deliver(hello('ready', 2));
      expect(blocks.length).toBeGreaterThan(0);
      expect(blocks.every((b) => b === 'disconnected')).toBe(true);
      expect(demand.state.get().block).toBe('disconnected');

      await deliver(synced(2));
      expect(blocks.at(-1)).toBeNull();
      demand.close();
    });

    it('clears prior-run values before session notifications on live run replacement over an open socket', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      const fvar = front.variable('Engine.engine.demand');
      const stopFront = fvar.subscribe(() => undefined);

      await deliver(
        hello('ready', 1, { launcher_state: { ...runningState, paused: true } }),
        synced(1),
        values(500, true, { 'engine.demand': 88 }),
      );
      expect(fvar.get().value).toBe(88);

      const seenFront: { value: unknown; canWrite: boolean; kind: string }[] = [];
      const stopFrontLog = fvar.subscribe((v) =>
        seenFront.push({ value: v.value, canWrite: v.can_write, kind: v.condition.kind }),
      );

      const seenOnStatus: {
        statusRun: string;
        varSession: string | null;
        value: unknown;
        canWrite: boolean;
        block: string | null;
      }[] = [];
      const stopStatus = watch(front.status, (st) => {
        if (client.session.session.get()?.id !== '2') return;
        const v = fvar.get();
        seenOnStatus.push({
          statusRun: st.run,
          varSession: client.variables.state.get().run_id,
          value: v.value,
          canWrite: v.can_write,
          block: v.block,
        });
      });

      const seenOnSessionSwitch: {
        ready: boolean;
        varSession: string | null;
        value: unknown;
        canWrite: boolean;
        block: string | null;
      }[] = [];
      const stopSession = client.session.session.subscribe((s) => {
        if (s?.id !== '2') return;
        seenOnSessionSwitch.push({
          ready: client.session.ready.get(),
          varSession: client.variables.state.get().run_id,
          value: fvar.get().value,
          canWrite: fvar.get().can_write,
          block: demand.state.get().block,
        });
        // A binding write while run 2's variables are still unknown is ignored cleanly
        demand.write(55);
        // A low/front write started on the session notification targets run 2, never run 1
        void fvar.write(66, {
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        });
      });

      await deliver(
        {
          type: 'session',
          session: {
            id: '2',
            state: 'running',
            phase: 'running',
            launcher: {
              mode: 'cold',
              pid: 2,
              running: true,
              process_alive: true,
              exit_code: null,
              signal: null,
              silent_s: null,
            },
            stop: 'none',
            allowed: serverAllowed(2, alreadyRunning),
            timeline_url: null,
            intent: {},
            launcher_state: runningState,
          },
        },
        { type: 'variables', run_id: '2', variables: variables('ready') },
      );

      expect(seenOnStatus).toEqual([
        {
          statusRun: 'running',
          varSession: '2',
          value: null,
          canWrite: false,
          block: 'not-ready',
        },
      ]);
      expect(seenOnSessionSwitch).toEqual([
        {
          ready: true,
          varSession: '2',
          value: null,
          canWrite: false,
          block: 'not-ready',
        },
      ]);
      expect(seenFront.some((e) => e.value === 88)).toBe(false);
      expect(http.requests.map((r) => r.request.body)).toEqual([
        {
          run_id: '2',
          instance: 'x',
          writes: { Engine: { 'engine.demand': 66 } },
          targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
        },
      ]);
      http.requests[0]!.flush({ run_id: '2', operation: 1 });
      await deliver({ ...operation(1, 'applied', true), run_id: '2' });

      stopStatus();
      stopSession();
      stopFrontLog();
      stopFront();
      demand.close();
    });

    it('skips superseded intermediate runs on multi-hop batches and settles pre-switch hello operations', async () => {
      const fvar = front.variable('Engine.engine.demand');
      const stopSub = fvar.subscribe(() => undefined);

      await deliver(hello('ready', 1), synced(1));

      // 1. Multi-hop batch (1 -> 2 -> 3): superseded run 2 never becomes writable or receives writes.
      const seenMultiHop: {
        sessionId: string | null;
        varSession: string | null;
        canWrite: boolean;
      }[] = [];
      const stopLog = fvar.subscribe((v) => {
        const sessId = client.session.session.get()?.id ?? null;
        seenMultiHop.push({
          sessionId: sessId,
          varSession: client.variables.state.get().run_id,
          canWrite: v.can_write,
        });
        if (sessId === '3' && v.can_write) void fvar.write(99);
      });

      const runSummary = (id: string) => ({
        id,
        state: 'running',
        phase: 'running',
        launcher: {
          mode: 'cold',
          pid: Number(id),
          running: true,
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
        stop: 'none',
        allowed: serverAllowed(Number(id), alreadyRunning),
        timeline_url: null,
        intent: {},
        launcher_state: runningState,
      });

      await deliver(
        { type: 'session', session: runSummary('2') },
        { type: 'variables', run_id: '2', variables: variables('ready') },
        { type: 'session', session: runSummary('3') },
        { type: 'variables', run_id: '3', variables: { ...variables('connecting'), peers: [] } },
      );
      stopLog();

      expect(seenMultiHop.every((e) => e.varSession === '3' && !e.canWrite)).toBe(true);
      expect(http.requests).toHaveLength(0);

      // 2. WS disconnect immediately settles open writeOn3 as disconnected/unknown (S-2);
      // reconnect hello carrying run 3's settled op coalesced with a switch to run 4 never resurrects writeOn3.
      await deliver({ type: 'variables', run_id: '3', variables: variables('ready') });
      const writeOn3 = fvar.write(42).catch((e: unknown) => e);
      http.expectOne('api/write').flush({ run_id: '3', operation: 7 });

      socket().fail();
      await expect(writeOn3).resolves.toMatchObject({
        code: 'disconnected',
        outcome: 'unknown',
        operation: { run_id: '3', seq: 7 },
      });
      await vi.advanceTimersByTimeAsync(550);
      socket().open();

      await deliver(
        hello('ended', 3, {
          state: 'ended',
          phase: 'ended',
          launcher: {
            mode: 'cold',
            pid: 3,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          launcher_state: { ...runningState, phase: 'ended' },
          variables: variables('ended', true, {
            operations: [
              {
                seq: 7,
                state: 'applied',
                done: true,
                peers: {
                  Engine: { state: 'applied', applied_at_ms: 200, late: false, reason: null },
                },
              },
            ],
            operations_from_seq: 7,
            operations_open_omitted: 0,
          }),
        }),
        synced(3),
        { type: 'session', session: runSummary('4') },
        { type: 'variables', run_id: '4', variables: variables('ready') },
      );

      expect(client.variables.state.get().run_id).toBe('4');
      stopSub();
    });

    it('marks cached readings stale and resends watches across a same-run resync on an open socket', async () => {
      const demand = client.variables.bind(ref('engine.demand'));
      const fvar = front.variable('Engine.engine.demand');
      const stopFront = fvar.subscribe(() => undefined);

      await deliver(hello('ready', 1), synced(1), values(100, true, { 'engine.demand': 25 }));
      const expectedReading = {
        value: 25,
        sampleMs: 100,
        simMs: 100,
        paused: true,
        simNs: null,
        timeEpoch: null,
        holding: null,
        sampleNs: null,
        sampleSeq: null,
      };
      expect(demand.state.get().condition).toEqual({
        kind: 'paused',
        reading: expectedReading,
      });
      expect(fvar.get().stale).toBe(false);

      const sentBefore = socket().sent.length;
      await deliver(
        { type: 'resync', reason: 'slow-client', message: 'dropped' },
        hello('ready', 1),
        synced(1),
      );

      expect(client.session.ready.get()).toBe(true);
      expect(demand.state.get().condition).toEqual({
        kind: 'stale',
        why: 'connection',
        reading: expectedReading,
      });
      expect(fvar.get().stale).toBe(true);
      expect(socket().sent.slice(sentBefore)).toEqual([
        { type: 'unwatch', id: 1 },
        expect.objectContaining({ type: 'watch', id: 2 }),
      ]);

      // Stale frame on pre-resync watch id 1 is ignored; even an identical paused reading on rotated id 2 clears stale
      await deliver(values(100, true, { 'engine.demand': 25 }, 1, 1));
      expect(fvar.get().stale).toBe(true);
      await deliver(values(100, true, { 'engine.demand': 25 }, 1, 2));
      expect(demand.state.get().condition).toEqual({
        kind: 'paused',
        reading: expectedReading,
      });
      expect(fvar.get().stale).toBe(false);

      stopFront();
      demand.close();
    });
  });

  it('clearInvalid clears only client-side invalid status across bindings while preserving in-flight writes and server errors', async () => {
    const first = client.variables.bind(ref('engine.demand'));
    const second = client.variables.bind(ref('engine.demand'));
    await deliver(hello(), synced());

    // Clears client-side invalid status across shared bindings
    first.reject('out of range');
    expect(first.state.get().writeStatus).toEqual({ kind: 'invalid', message: 'out of range' });
    expect(second.state.get().writeStatus).toEqual({ kind: 'invalid', message: 'out of range' });
    first.clearInvalid();
    expect(first.state.get().writeStatus).toEqual({ kind: 'idle' });
    expect(second.state.get().writeStatus).toEqual({ kind: 'idle' });

    // Leaves in-flight sending/pending untouched when reject() then clearInvalid() runs
    first.write(40);
    expect(first.state.get().writeStatus).toEqual({ kind: 'sending', value: 40 });
    expect(first.state.get().pending).toBe(40);
    first.clearInvalid();
    expect(first.state.get().writeStatus).toEqual({ kind: 'sending', value: 40 });
    first.reject('bad draft');
    expect(first.state.get().writeStatus).toEqual({ kind: 'invalid', message: 'bad draft' });
    expect(first.state.get().pending).toBe(40);
    first.clearInvalid();
    expect(first.state.get().writeStatus).toEqual({ kind: 'idle' });
    expect(first.state.get().pending).toBe(40);

    // Settle in-flight write with server refusal, then verify clearInvalid is a no-op
    const [req] = requests();
    req.flush(
      { error: { code: 'not-writable', message: 'refused by server', detail: null } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    first.write(50);
    const [req2] = requests();
    req2.flush(
      { error: { code: 'not-writable', message: 'refused by server', detail: null } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(first.state.get().writeStatus).toMatchObject({
      kind: 'refused',
      message: 'refused by server',
    });
    first.clearInvalid();
    expect(first.state.get().writeStatus).toMatchObject({
      kind: 'refused',
      message: 'refused by server',
    });

    first.close();
    second.close();
  });

  it('automatically clears invalid status on shared block or editable schema change even while all bindings are closed', async () => {
    await deliver(hello(), synced());

    // 1. Unrelated same-run variables broadcast preserves invalid status while unmounted
    const b1 = client.variables.bind(ref('engine.demand'));
    b1.reject('must be <= 100');
    expect(b1.state.get().writeStatus).toEqual({ kind: 'invalid', message: 'must be <= 100' });
    b1.close();

    await deliver({
      type: 'variables',
      run_id: '1',
      variables: {
        ...variables('ready'),
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
            variables: SCHEMA.map((v) => ({ ...v })),
          },
        ],
      },
    });
    const b2 = client.variables.bind(ref('engine.demand'));
    expect(b2.state.get().writeStatus).toEqual({ kind: 'invalid', message: 'must be <= 100' });
    b2.close();

    // 2. Mid-run editable schema change (max 100 -> 200) while unmounted clears invalid status
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: {
        ...variables('ready'),
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
            variables: SCHEMA.map((v) =>
              v.name === 'engine.demand' ? { ...v, max: 200 } : { ...v },
            ),
          },
        ],
      },
    });
    const b3 = client.variables.bind(ref('engine.demand'));
    expect(b3.state.get().writeStatus).toEqual({ kind: 'idle' });

    // 3. Shared launcher block -> unblock while unmounted clears invalid status (no zombie error)
    b3.reject('must be <= 200');
    expect(b3.state.get().writeStatus).toEqual({ kind: 'invalid', message: 'must be <= 200' });
    b3.close();

    await deliver(
      launcherEvent(10, {
        ...runningState,
        allowed: {
          write: {
            ok: false,
            reason: 'scenario-running',
            message: 'scenario plays',
            caution: null,
          },
        },
      }),
    );
    await deliver(launcherEvent(11, runningState));

    const b4 = client.variables.bind(ref('engine.demand'));
    expect(b4.state.get().writeStatus).toEqual({ kind: 'idle' });

    // 4. reject() is ignored while write-blocked; server refused status survives unmounted block -> unblock
    await deliver(
      launcherEvent(12, {
        ...runningState,
        allowed: {
          write: {
            ok: false,
            reason: 'scenario-running',
            message: 'scenario plays',
            caution: null,
          },
        },
      }),
    );
    b4.reject('ignored while blocked');
    expect(b4.state.get().writeStatus).toEqual({ kind: 'idle' });

    await deliver(launcherEvent(13, runningState));
    b4.write(50);
    const [req] = requests();
    req.flush(
      { error: { code: 'not-writable', message: 'refused by server', detail: null } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(b4.state.get().writeStatus).toMatchObject({ kind: 'refused' });
    b4.close();

    await deliver(
      launcherEvent(14, {
        ...runningState,
        allowed: {
          write: {
            ok: false,
            reason: 'scenario-running',
            message: 'scenario plays',
            caution: null,
          },
        },
      }),
    );
    await deliver(launcherEvent(15, runningState));
    const b5 = client.variables.bind(ref('engine.demand'));
    expect(b5.state.get().writeStatus).toMatchObject({
      kind: 'refused',
      message: 'refused by server',
    });
    b5.close();
  });

  it('PR3a: uses connection.epoch (not batchEpoch) on sending WS drop and enforces GuiClient compound exclusion seam', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client);
    expect(binder).toBeDefined();

    // 1) connection.epoch increments on WS close during sending notification -> 0 HTTP POSTs
    const demand = client.variables.bind(ref('engine.demand'));
    let closedOnce = false;
    const stopDrop = demand.state.subscribe((s) => {
      if (s.writeStatus.kind === 'sending' && !closedOnce) {
        closedOnce = true;
        socket().close(1006, 'drop');
      }
    });
    demand.write(42);
    expect(closedOnce).toBe(true);
    http.expectNone('api/write');
    expect(demand.state.get().writeStatus.kind).toBe('dropped');
    stopDrop();

    // Reconnect and verify compound seam
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    deliver = createStreamDeliver(socket);
    await deliver(hello(), synced());

    // 2) Normal write in sending blocks beginCompoundStep(); queued-only allows beginCompoundStep()
    const enqueueP = front.variable('Engine.engine.demand').enqueue(50);
    expect(binder!.hasActiveNormalWriteAdmission()).toBe(true);
    expect(binder!.beginCompoundStep()).toBeNull();
    http.expectOne('api/write').flush({ run_id: '1', operation: 10 });
    await expect(enqueueP).resolves.toMatchObject({ seq: 10 });

    // Now write is only queued (apply-wait): hasActiveNormalWriteAdmission() MUST be false!
    expect(binder!.hasActiveNormalWriteAdmission()).toBe(false);
    const tok = binder!.beginCompoundStep();
    expect(tok).not.toBeNull();
    expect(binder!.isCompoundStepActive()).toBe(true);

    // 3) Compound step active blocks ALL keys with WriteBlock='step-in-progress', rejects writeLatest/enqueue/batch with 0 HTTP and no post-step auto-pump
    expect(demand.state.get().block).toBe('step-in-progress');
    expect(front.variable('Engine.engine.demand').get()).toMatchObject({
      can_write: false,
      block: 'step-in-progress',
      why: { code: 'step-in-progress' },
    });
    expect(front.variable('Engine.engine.offset').get()).toMatchObject({
      can_write: false,
      block: 'step-in-progress',
    });
    demand.write(77); // latest dropped without storing
    await expect(front.variable('Engine.engine.demand').enqueue(77)).rejects.toMatchObject({
      code: 'step-in-progress',
      outcome: 'refused',
    });
    await expect(front.enqueueVariables({ 'Engine.engine.offset': 12 })).rejects.toMatchObject({
      code: 'step-in-progress',
      outcome: 'refused',
    });
    http.expectNone('api/write');

    // 4) Wrong token cannot end compound step; exact token releases with zero post-step auto-pump
    expect(binder!.endCompoundStep(Symbol('wrong'))).toBe(false);
    expect(binder!.isCompoundStepActive()).toBe(true);
    expect(binder!.endCompoundStep(tok!)).toBe(true);
    expect(binder!.isCompoundStepActive()).toBe(false);
    expect(demand.state.get().block).toBeNull();
    http.expectNone('api/write');
    demand.close();
  });

  it('C3A-B2: WS disconnect immediately cancels queued waitQueue admissions, releases sibling keys, clears pendingLatest, and unblocks compound step once in-flight HTTP settles', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const bindDemand = client.variables.bind(ref('engine.demand'));
    const bindOffset = client.variables.bind(ref('engine.offset'));

    // W1 in-flight on engine.demand
    const p1 = front
      .variable('Engine.engine.demand')
      .enqueue(1)
      .catch((e: unknown) => e);
    const req1 = http.expectOne('api/write');

    // W2 multi-key queued on { engine.demand, engine.offset }, plus pendingLatest on engine.offset
    let w2Rejected = false;
    const p2 = front
      .enqueueVariables({ 'Engine.engine.demand': 2, 'Engine.engine.offset': 2 })
      .catch((e: unknown) => {
        w2Rejected = true;
        return e;
      });
    bindOffset.write(99);

    expect(binder.hasActiveWrite(ref('engine.offset'))).toBe(true);

    // WS disconnects (close 1006 -> bumpLinkEpoch before stateValue.set('closed'))
    socket().close(1006, 'drop');
    await vi.advanceTimersByTimeAsync(0);

    // Immediately offline (well before 500ms reconnect backoff): W2 must already be rejected and sibling key released!
    expect(w2Rejected).toBe(true);
    expect(await p2).toMatchObject({ code: 'offline', outcome: 'refused' });
    expect(binder.hasActiveWrite(ref('engine.offset'))).toBe(false);

    // S-2: WS disconnect also immediately settles in-flight W1 as disconnected/unknown and unblocks compound step; late HTTP 200 is ignored
    await expect(p1).resolves.toMatchObject({ code: 'disconnected', outcome: 'unknown' });
    req1.flush({ run_id: '1', operation: 1 });
    expect(binder.hasActiveNormalWriteAdmission()).toBe(false);
    const tok = binder.beginCompoundStep();
    expect(tok).not.toBeNull();
    expect(binder.endCompoundStep(tok!)).toBe(true);

    bindDemand.close();
    bindOffset.close();
  });

  it('C3A-B4: sendLatest HTTP 409 error preserves newer pendingLatest queued after an intervening explicit enqueue', async () => {
    await deliver(hello(), synced());
    const bindDemand = client.variables.bind(ref('engine.demand'));

    bindDemand.write(10);
    const req10 = http.expectOne('api/write');
    expect(req10.request.body).toMatchObject({ writes: { Engine: { 'engine.demand': 10 } } });

    const p20 = front.variable('Engine.engine.demand').enqueue(20);
    bindDemand.write(30);

    // 10 fails HTTP 409 -> 20 dispatches next, then 30 dispatches after 20!
    req10.flush(
      { error: { code: 'write-in-progress', message: 'busy' } },
      { status: 409, statusText: 'Conflict' },
    );
    await Promise.resolve();

    const req20 = http.expectOne('api/write');
    expect(req20.request.body).toMatchObject({ writes: { Engine: { 'engine.demand': 20 } } });
    req20.flush({ run_id: '1', operation: 2 });
    await expect(p20).resolves.toMatchObject({ seq: 2 });

    const req30 = http.expectOne('api/write');
    expect(req30.request.body).toMatchObject({ writes: { Engine: { 'engine.demand': 30 } } });
    req30.flush({ run_id: '1', operation: 3 });
    await Promise.resolve();

    expect(bindDemand.state.get().writeStatus).toEqual({ kind: 'queued', seq: 3, value: 30 });
    bindDemand.close();
  });

  it('C3A-B5: multi-key HTTP-error and finalGateError rollback release all keys atomically before notifying any subscriber', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const bindA = client.variables.bind(ref('engine.demand'));
    const bindB = client.variables.bind(ref('engine.offset'));

    // (a) HTTP 409 error on multi-key batch
    let httpErrBStatus: string | null = null;
    let httpErrCompoundOk: boolean | null = null;
    const stopA1 = bindA.state.subscribe((s) => {
      if (s.writeStatus.kind === 'refused' && httpErrBStatus === null) {
        httpErrBStatus = bindB.state.get().writeStatus.kind;
        const tok = binder.beginCompoundStep();
        httpErrCompoundOk = tok !== null;
        if (tok) binder.endCompoundStep(tok);
      }
    });
    const pHttpErr = front
      .enqueueVariables({ 'Engine.engine.demand': 1, 'Engine.engine.offset': 2 })
      .catch((e: unknown) => e);
    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-in-progress', message: 'busy' } },
        { status: 409, statusText: 'Conflict' },
      );
    await pHttpErr;
    stopA1();
    expect(httpErrBStatus).toBe('refused');
    expect(httpErrCompoundOk).toBe(true);

    // (b) finalGateError rollback (abort inside A's sending subscriber)
    const ac = new AbortController();
    let rollbackBStatus: string | null = null;
    let rollbackCompoundOk: boolean | null = null;
    let sawSending = false;
    const stopA2 = bindA.state.subscribe((s) => {
      if (!sawSending && s.writeStatus.kind === 'sending') {
        sawSending = true;
        ac.abort();
      } else if (sawSending && s.writeStatus.kind !== 'sending' && rollbackBStatus === null) {
        rollbackBStatus = bindB.state.get().writeStatus.kind;
        const tok = binder.beginCompoundStep();
        rollbackCompoundOk = tok !== null;
        if (tok) binder.endCompoundStep(tok);
      }
    });
    const pRollback = front
      .enqueueVariables(
        { 'Engine.engine.demand': 3, 'Engine.engine.offset': 4 },
        { signal: ac.signal },
      )
      .catch((e: unknown) => e);
    expect(await pRollback).toMatchObject({ code: 'aborted', outcome: 'refused' });
    stopA2();
    http.expectNone('api/write');
    expect(rollbackBStatus).not.toBe('sending');
    expect(rollbackCompoundOk).toBe(true);

    bindA.close();
    bindB.close();
  });

  it('C3A-N2: VariableBinder retains reactive subscriptions across raw GuiClient close() -> connect()', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const bindDemand = client.variables.bind(ref('engine.demand'));

    client.close();
    client.connect();
    socket().open();
    deliver = createStreamDeliver(socket);
    await deliver(hello(), synced());

    // 1) reconcileInvalid still clears client-side invalid status when write becomes blocked after reconnect
    bindDemand.reject('out of range');
    expect(bindDemand.state.get().writeStatus).toEqual({
      kind: 'invalid',
      message: 'out of range',
    });
    await deliver(hello('ready', '1', { variables: variables('ready', false) }), synced());
    expect(bindDemand.state.get().writeStatus.kind).toBe('idle');

    // 2) WS disconnect still immediately cancels queued waitQueue admissions after close() -> connect()
    await deliver(hello(), synced());
    const p1 = front
      .variable('Engine.engine.demand')
      .enqueue(1)
      .catch((e: unknown) => e);
    const req1 = http.expectOne('api/write');
    let w2Cancelled = false;
    const p2 = front
      .variable('Engine.engine.demand')
      .enqueue(2)
      .catch((e: unknown) => {
        w2Cancelled = true;
        return e;
      });
    socket().close(1006, 'drop');
    await vi.advanceTimersByTimeAsync(0);
    expect(w2Cancelled).toBe(true);
    expect(await p2).toMatchObject({ code: 'offline', outcome: 'refused' });
    await expect(p1).resolves.toMatchObject({ code: 'disconnected', outcome: 'unknown' });
    req1.flush({ run_id: '1', operation: 1 });
    expect(binder.hasActiveNormalWriteAdmission()).toBe(false);

    bindDemand.close();
  });

  it('C3A-R2-1: front.close() and raw client.close() reject waiting admissions with closed (not offline) and clear pendingLatest view state', async () => {
    // (a) raw client.close() rejects waiting admission with 'closed' and clears pendingLatest on bindings
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const bindDemand = client.variables.bind(ref('engine.demand'));
    const bindOffset = client.variables.bind(ref('engine.offset'));

    const p1 = front
      .variable('Engine.engine.demand')
      .enqueue(1)
      .catch((e: unknown) => e);
    const req1 = http.expectOne('api/write');

    const p2 = binder
      .enqueueExplicit(
        { Engine: { 'engine.demand': 2, 'engine.offset': 2 } },
        {
          pinnedTarget: { instance: 'x', run_id: '1' },
          checkGate: () => null,
        },
      )
      .catch((e: unknown) => e);
    bindDemand.write(88);
    bindOffset.write(99);
    expect(bindDemand.state.get().pending).toBe(88);
    expect(bindOffset.state.get().pending).toBe(99);

    let offsetNotifiedNull = false;
    const stopOffset = bindOffset.state.subscribe((s) => {
      if (s.pending === null) offsetNotifiedNull = true;
    });

    client.close();
    stopOffset();

    expect(await p2).toMatchObject({ code: 'closed', outcome: 'refused' });
    expect(bindDemand.state.get().pending).toBeNull();
    expect(bindOffset.state.get().pending).toBeNull();
    expect(bindOffset.state.get().writeStatus.kind).toBe('dropped');
    expect(offsetNotifiedNull).toBe(true);

    req1.flush(
      { error: { code: 'closed', message: 'closed' } },
      { status: 500, statusText: 'Err' },
    );
    await p1;
    bindDemand.close();
    bindOffset.close();

    // (b) front.close() (direct and inside Pass-2 rollback reentry) rejects waiting admission with 'closed'
    client.connect();
    socket().open();
    deliver = createStreamDeliver(socket);
    await deliver(hello(), synced());

    // Pass-2 rollback reentry calling front.close() while W_queued is waiting in waitQueue
    const acReentry = new AbortController();
    const bindReentryA = client.variables.bind(ref('engine.demand'));
    let sawReentrySending = false;
    let closedInPass2 = false;
    let pQueuedInPass2: Promise<unknown> | null = null;
    const stopReentry = bindReentryA.state.subscribe((s) => {
      if (!sawReentrySending && s.writeStatus.kind === 'sending') {
        sawReentrySending = true;
        // Enqueue W_queued while sendingOwner is still active so W_queued enters waitQueue ('waiting')
        pQueuedInPass2 = front
          .variable('Engine.engine.demand')
          .enqueue(99)
          .catch((e: unknown) => e);
        acReentry.abort();
      } else if (sawReentrySending && s.writeStatus.kind !== 'sending' && !closedInPass2) {
        closedInPass2 = true;
        front.close();
      }
    });
    const pReentry = front
      .enqueueVariables(
        { 'Engine.engine.demand': 30, 'Engine.engine.offset': 40 },
        { signal: acReentry.signal },
      )
      .catch((e: unknown) => e);
    stopReentry();
    bindReentryA.close();
    http.expectNone('api/write');
    expect(closedInPass2).toBe(true);
    expect(await pReentry).toMatchObject({ code: 'aborted', outcome: 'refused' });
    expect(pQueuedInPass2).not.toBeNull();
    expect(await pQueuedInPass2).toMatchObject({ code: 'closed', outcome: 'refused' });
  });

  it('C3A-R2-4: reconciles entry.lastOwnerId and entry.pending across write(), enqueueExplicit() supersede+abort, cancelOfflineWaiting(), and cancelWaitingAdmission()', async () => {
    await deliver(hello(), synced());
    const bindDemand = client.variables.bind(ref('engine.demand'));
    const bindOffset = client.variables.bind(ref('engine.offset'));

    // (a) In-flight sending + pendingLatest(99) + WS drop -> pending cleared atomically and stays null after W1 settles
    const p1 = front
      .variable('Engine.engine.demand')
      .enqueue(10)
      .catch((e: unknown) => e);
    const req1 = http.expectOne('api/write');
    const pWait = front
      .enqueueVariables({ 'Engine.engine.demand': 15, 'Engine.engine.offset': 15 })
      .catch((e: unknown) => e);
    bindDemand.write(99);
    bindOffset.write(77);
    expect(bindDemand.state.get().pending).toBe(99);
    expect(bindOffset.state.get().pending).toBe(77);

    let offsetDisconnectNotifications = 0;
    const stopOffsetDisc = bindOffset.state.subscribe(() => {
      offsetDisconnectNotifications += 1;
    });

    socket().close(1006, 'drop');
    await vi.advanceTimersByTimeAsync(0);
    stopOffsetDisc();

    expect(await pWait).toMatchObject({ code: 'offline', outcome: 'refused' });
    expect(bindDemand.state.get().pending).toBeNull();
    expect(bindOffset.state.get().pending).toBeNull();
    // Atomic Pass 1 -> single Pass 2 notification on engine.offset (not two separate notifications)
    expect(offsetDisconnectNotifications).toBe(1);

    await expect(p1).resolves.toMatchObject({ code: 'disconnected', outcome: 'unknown' });
    req1.flush({ run_id: '1', operation: 1 });
    expect(bindDemand.state.get().pending).toBeNull();

    // Reconnect for (b)
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    deliver = createStreamDeliver(socket);
    await deliver(hello(), synced());

    // (b) In-flight sending + pendingLatest(99) + superseding multi-key enqueue aborted before send
    const p2 = front
      .variable('Engine.engine.demand')
      .enqueue(10)
      .catch((e: unknown) => e);
    const req2 = http.expectOne('api/write');
    bindDemand.write(99);
    expect(bindDemand.state.get().pending).toBe(99);

    const ac = new AbortController();
    const fOffset = front.variable('Engine.engine.offset');
    const offsetWritings: boolean[] = [];
    const stopFOffset = fOffset.subscribe((v) => {
      offsetWritings.push(v.writing);
    });

    const pSup = front
      .enqueueVariables(
        { 'Engine.engine.demand': 20, 'Engine.engine.offset': 30 },
        { signal: ac.signal },
      )
      .catch((e: unknown) => e);
    expect(fOffset.get().writing).toBe(true);

    ac.abort();
    expect(await pSup).toMatchObject({ code: 'aborted', outcome: 'refused' });
    expect(fOffset.get().writing).toBe(false);
    expect(offsetWritings.at(-1)).toBe(false);
    expect(bindDemand.state.get().pending).toBeNull();

    req2.flush({ run_id: '1', operation: 2 });
    await expect(p2).resolves.toMatchObject({ seq: 2 });
    await deliver(operation(2, 'applied', true));
    expect(bindDemand.state.get().pending).toBeNull();

    stopFOffset();
    bindDemand.close();
    bindOffset.close();
  });

  it('C3A-R2-5: stale older ownerId settlements never clear or overwrite a newer settled owner problem', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const fDemand = front.variable('Engine.engine.demand');

    // Direction 1: W1 (seq 1) and W2 (seq 2) queued; newer W2 records problem (and/or settles rejected), then older W1 settles applied
    const p1 = fDemand.enqueue(10);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await expect(p1).resolves.toMatchObject({ seq: 1 });

    const p2 = fDemand.enqueue(20);
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    const q2 = await p2;
    const acWait = new AbortController();
    const waitP = q2.applied({ signal: acWait.signal }).catch((e: unknown) => e);
    acWait.abort();
    expect(await waitP).toMatchObject({ code: 'aborted', outcome: 'unknown' });
    expect(fDemand.get().problem?.code).toBe('aborted');

    // Older W1 settling applied MUST NOT clear newer W2's wait-abort problem while W2 is shownOwnerId!
    await deliver(operation(1, 'applied', true));
    expect(fDemand.get().problem?.code).toBe('aborted');
    expect(binder.problem(ref('engine.demand'))?.code).toBe('aborted');

    // Nor when W2 settles rejected and an older operation settles applied afterwards
    const p2b = fDemand.enqueue(21);
    http.expectOne('api/write').flush({ run_id: '1', operation: 21 });
    await p2b;
    const p2c = fDemand.enqueue(22);
    http.expectOne('api/write').flush({ run_id: '1', operation: 22 });
    await p2c;
    await deliver(makeOperationMsg(22, 'rejected', true, { reason: 'out of bounds' }));
    expect(binder.problem(ref('engine.demand'))).toEqual({
      code: 'rejected',
      message: 'out of bounds',
    });
    await deliver(operation(21, 'applied', true));
    expect(binder.problem(ref('engine.demand'))).toEqual({
      code: 'rejected',
      message: 'out of bounds',
    });
    expect(fDemand.get().problem).toEqual({ code: 'rejected', message: 'out of bounds' });
    await deliver(operation(2, 'applied', true));

    // Direction 2 (including 3-write case): W3 (seq 3), W4 (seq 4), W5 (seq 5) queued;
    // newest W5 settles applied first, then older W3 fails rejected while W4 is still unsettled
    const p3 = fDemand.enqueue(30);
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await p3;
    const p4 = fDemand.enqueue(40);
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await p4;
    const p5 = fDemand.enqueue(50);
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await p5;

    await deliver(operation(5, 'applied', true));
    expect(fDemand.get().problem).toBeNull();
    expect(fDemand.get().write_status).toMatchObject({ kind: 'applied' });

    // Older W3 failing late MUST NOT attach an error onto already-applied W5
    await deliver(makeOperationMsg(3, 'rejected', true, { reason: 'stale failure' }));
    expect(fDemand.get().problem).toBeNull();
    expect(fDemand.get().write_status).toMatchObject({ kind: 'applied' });

    await deliver(operation(4, 'applied', true));
    expect(fDemand.get().problem).toBeNull();
  });

  it('C3A-R2-3: evaluateFinalGate rejects with 0 HTTP POSTs when ready drops to false (resync), rejected becomes true, or incompatible becomes non-null during sending notification', async () => {
    await deliver(hello(), synced());
    for (const fault of ['resync', 'rejected', 'incompatible'] as const) {
      const ready = new Writable<boolean>(true);
      const rejected = new Writable<boolean>(false);
      const incompatible = new Writable<string | null>(null);
      const connState = new Writable<'open' | 'closed' | 'connecting'>('open');
      let sentCalls = 0;
      const customBinder = new VariableBinder({
        variables: {
          state: client.variables.state,
          watch: (vars, opts) => client.variables.watch(vars, opts),
          enqueue: () => {
            sentCalls += 1;
            return Promise.reject(new Error('must not dispatch transport'));
          },
          isStale: () => false,
          runEpoch: () => 1,
        },
        connectionState: connState.readonly(),
        ready: ready.readonly(),
        rejected: rejected.readonly(),
        incompatible: incompatible.readonly(),
        connectionEpoch: () => 1,
        session: client.session.session,
        currentTarget: () => ({ instance: 'x', run_id: '1' }),
        onError: (e) => {
          throw e;
        },
      });
      const binding = customBinder.bind(ref('engine.demand'), { visible: false });
      let flipped = false;
      const stopSub = binding.state.subscribe((s) => {
        if (!flipped && s.writeStatus.kind === 'sending') {
          flipped = true;
          if (fault === 'resync') ready.set(false);
          else if (fault === 'rejected') rejected.set(true);
          else incompatible.set('protocol version mismatch');
        }
      });

      const res = await customBinder
        .enqueueExplicit(
          { Engine: { 'engine.demand': 55 } },
          {
            pinnedTarget: { instance: 'x', run_id: '1' },
            // Simulate front.ts refuseWriteForLink() returning null when link === 'connecting' during resync
            checkGate: () => null,
          },
        )
        .catch((e: unknown) => e);

      expect(flipped).toBe(true);
      expect(sentCalls).toBe(0);
      expect(res).toMatchObject({
        code: fault === 'resync' ? 'offline' : fault,
        outcome: 'refused',
      });
      expect(binding.state.get().pending).toBeNull();
      expect(binding.state.get().writeStatus.kind).toBe('idle');
      stopSub();
      binding.close();
    }
  });

  it('C3B-B3: enforces admission.deadline in waitQueue for single-key and multi-key writes and immediately unblocks sibling keys and compound steps', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const vDemand = front.variable('Engine.engine.demand');
    const vOffset = front.variable('Engine.engine.offset');

    // 1. Single-key write queued behind slow HTTP times out at timeoutMs without waiting for req1
    const p1 = vDemand.enqueue(10);
    const req1 = http.expectOne('api/write');

    let singleSettled = false;
    const pSingle = vDemand.write(20, { timeoutMs: 200 }).catch((e: unknown) => {
      singleSettled = true;
      return e;
    });
    await vi.advanceTimersByTimeAsync(199);
    expect(singleSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(singleSettled).toBe(true);
    expect(await pSingle).toMatchObject({ code: 'timeout', outcome: 'refused' });

    // 2. Multi-key writeVariables queued behind req1 times out at timeoutMs and immediately unblocks sibling key
    let multiSettled = false;
    const pMulti = front
      .writeVariables(
        { 'Engine.engine.demand': 25, 'Engine.engine.offset': 30 },
        { timeoutMs: 150 },
      )
      .catch((e: unknown) => {
        multiSettled = true;
        return e;
      });
    const pSibling = vOffset.enqueue(40);
    // Sibling is blocked behind pMulti's reservation on engine.offset while req1 is still pending
    http.expectNone('api/write');

    await vi.advanceTimersByTimeAsync(150);
    expect(multiSettled).toBe(true);
    expect(await pMulti).toMatchObject({ code: 'timeout', outcome: 'refused' });

    // Immediately after pMulti times out (req1 STILL in flight!), sibling write on engine.offset dispatches!
    const reqSibling = http.expectOne('api/write');
    expect(reqSibling.request.body).toMatchObject({
      writes: { Engine: { 'engine.offset': 40 } },
    });
    reqSibling.flush({ run_id: '1', operation: 2 });
    await expect(pSibling).resolves.toMatchObject({ seq: 2 });

    // Finish req1 -> zero stale admissions left, compound step unblocked immediately
    req1.flush({ run_id: '1', operation: 1 });
    await expect(p1).resolves.toMatchObject({ seq: 1 });
    http.expectNone('api/write');
    expect(binder.hasActiveNormalWriteAdmission()).toBe(false);
    const tok = binder.beginCompoundStep();
    expect(tok).not.toBeNull();
    expect(binder.endCompoundStep(tok!)).toBe(true);
  });

  it('PR5b NB#3: publishes queued transition immediately when next waiting admission on the same key is silentView: true', async () => {
    await deliver(hello(), synced());
    const binder = clientVariableBinder(client)!;
    const vDemand = front.variable('Engine.engine.demand');
    const seenPhases: string[] = [];
    const unsub = vDemand.subscribe((v) => seenPhases.push(v.write_phase), { immediate: true });

    // 1. Start a normal writeLatest (sending) on Engine.engine.demand
    vDemand.writeLatest(10);
    const req1 = http.expectOne('api/write');
    expect(vDemand.get().write_phase).toBe('sending');

    // 2. Queue a silentView: true explicit write (e.g. momentary) behind req1 on the same key
    const silentP = binder.enqueueExplicit(
      { Engine: { 'engine.demand': 20 } },
      {
        pinnedTarget: front.status.get().target,
        silentView: true,
        checkGate: () => null,
        toActionError: (e) => e as ActionError,
      },
    );

    // 3. Complete req1 HTTP 200 -> silentP starts as sendingOwner (silentView: true),
    //    AND vDemand MUST immediately publish `queued` for req1 without waiting for silentP!
    req1.flush({ run_id: '1', operation: 1 });
    const req2 = http.expectOne('api/write');
    expect(vDemand.get().write_phase).toBe('queued');
    expect(seenPhases).toContain('queued');

    req2.flush({ run_id: '1', operation: 2 });
    await expect(silentP).resolves.toMatchObject({ seq: 2 });
    unsub();
  });

  it('B2: preserves write_status.phase="unknown" for WriteError(failed, ..., null) across writeLatest and explicit admission paths', async () => {
    await deliver(hello(), synced());
    const ready = new Writable<boolean>(true);
    const rejected = new Writable<boolean>(false);
    const incompatible = new Writable<string | null>(null);
    const connState = new Writable<'open' | 'closed' | 'connecting'>('open');
    let enqueueImpl: () => Promise<unknown> = () =>
      Promise.reject(new WriteError('failed', 'failed without op record', 'cancelled', null));

    const customBinder = new VariableBinder({
      variables: {
        state: client.variables.state,
        watch: (vars, opts) => client.variables.watch(vars, opts),
        enqueue: () => enqueueImpl() as never,
        isStale: () => false,
        runEpoch: () => 1,
      },
      connectionState: connState.readonly(),
      ready: ready.readonly(),
      rejected: rejected.readonly(),
      incompatible: incompatible.readonly(),
      connectionEpoch: () => 1,
      session: client.session.session,
      currentTarget: () => ({ instance: 'x', run_id: '1' }),
      onError: (e) => {
        throw e;
      },
    });
    const binding = customBinder.bind(ref('engine.demand'), { visible: false });

    // 1. writeLatest immediate rejection with WriteError('failed', ..., null)
    binding.write(10);
    await Promise.resolve();
    await Promise.resolve();
    expect(customBinder.phase(ref('engine.demand'))).toBe('unknown');
    expect(binding.state.get().writeStatus).toMatchObject({
      kind: 'failed',
      phase: 'unknown',
      code: 'cancelled',
      seq: null,
    });

    // 2. writeLatest settled rejection via ON_SETTLED with WriteError('failed', ..., null)
    let latestSettledCb: ((outcome: unknown) => void) | null = null;
    enqueueImpl = () =>
      Promise.resolve({
        run_id: '1',
        seq: 51,
        applied: () => new Promise(() => undefined),
        [ON_SETTLED]: (cb: (outcome: unknown) => void) => {
          latestSettledCb = cb;
          return () => undefined;
        },
      });
    binding.write(11);
    await Promise.resolve();
    await Promise.resolve();
    expect(latestSettledCb).not.toBeNull();
    latestSettledCb!(new WriteError('failed', 'settled failed without op', 'cancelled', null));
    expect(customBinder.phase(ref('engine.demand'))).toBe('unknown');
    expect(binding.state.get().writeStatus).toMatchObject({
      kind: 'failed',
      phase: 'unknown',
      code: 'cancelled',
    });

    // 3. Explicit admission immediate rejection with WriteError('failed', ..., null)
    enqueueImpl = () =>
      Promise.reject(new WriteError('failed', 'explicit reject without op', 'cancelled', null));
    const expRejP = customBinder
      .enqueueExplicit(
        { Engine: { 'engine.demand': 12 } },
        {
          pinnedTarget: { instance: 'x', run_id: '1' },
          checkGate: () => null,
          toActionError: (e) => e as ActionError,
        },
      )
      .catch((e: unknown) => e);
    await expRejP;
    expect(customBinder.phase(ref('engine.demand'))).toBe('unknown');
    expect(binding.state.get().writeStatus).toMatchObject({
      kind: 'failed',
      phase: 'unknown',
      code: 'cancelled',
    });

    // 4. Explicit admission settled rejection via ON_SETTLED with WriteError('failed', ..., null)
    let expSettledCb: ((outcome: unknown) => void) | null = null;
    enqueueImpl = () =>
      Promise.resolve({
        run_id: '1',
        seq: 52,
        applied: () => new Promise(() => undefined),
        [ON_SETTLED]: (cb: (outcome: unknown) => void) => {
          expSettledCb = cb;
          return () => undefined;
        },
      });
    await customBinder.enqueueExplicit(
      { Engine: { 'engine.demand': 13 } },
      {
        pinnedTarget: { instance: 'x', run_id: '1' },
        checkGate: () => null,
        toActionError: (e) => e as ActionError,
      },
    );
    expect(expSettledCb).not.toBeNull();
    expSettledCb!(new WriteError('failed', 'explicit settled without op', 'cancelled', null));
    expect(customBinder.phase(ref('engine.demand'))).toBe('unknown');
    expect(binding.state.get().writeStatus).toMatchObject({
      kind: 'failed',
      phase: 'unknown',
      code: 'cancelled',
    });
    binding.close();
    customBinder.dispose();

    // 5. Hardening #4: out-of-range cancelled applied_writes >= n formats "applied count unknown" (matching settleItemPhase)
    const vDemand = front.variable('Engine.engine.demand');
    const batchP = front.enqueueVariables({
      'Engine.engine.demand': 14,
      'Engine.engine.offset': 15,
    });
    http.expectOne('api/write').flush({ run_id: '1', operation: 53 });
    const batchQ = await batchP;
    const batchErrP = batchQ.applied().catch((e: unknown) => e);
    await deliver(
      makeOperationMsg(53, 'cancelled', true, {
        reason: 'the simulation ended',
        applied_writes: 5,
        failed_write: null,
      }),
    );
    await batchErrP;
    expect(vDemand.get().write_phase).toBe('unknown');
    const batchStatus = vDemand.get().write_status;
    expect(batchStatus).toMatchObject({
      kind: 'failed',
      phase: 'unknown',
    });
    if (batchStatus.kind === 'failed') {
      expect(batchStatus.message).toContain('applied count unknown');
      expect(batchStatus.message).not.toContain('5 applied');
    }

    // 6. One step beyond: subsequent legitimate write succeeds cleanly.
    const nextP = vDemand.write(16);
    http.expectOne('api/write').flush({ run_id: '1', operation: 54 });
    await deliver(makeOperationMsg(54, 'applied', true, { applied_at_ms: 50 }));
    await expect(nextP).resolves.toMatchObject({ seq: 54, applied_at_ms: 50 });
    expect(vDemand.get().write_phase).toBe('applied');
  });

  it('pins peer target at writeLatest creation time and does not rebind buffered pendingLatest if peer restarts before flush', async () => {
    await deliver(hello(), synced());
    const demand = client.variables.bind(ref('engine.demand'));

    // First write enters sending with (inc-Engine, 1).
    demand.write(10);
    const req1 = http.expectOne('api/write');
    expect(req1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 10 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });

    // Second write coalesces into pendingLatest while Engine is still (inc-Engine, 1).
    demand.write(20);
    http.expectNone('api/write');

    // Engine restarts to (inc-Engine-2, 2) BEFORE req1 finishes.
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: {
        ...variables('ready'),
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine-2',
            connection_id: 2,
            variables: SCHEMA.map((v) => ({ ...v })),
          },
        ],
      },
    });

    // req1 completes -> buffered pendingLatest (20) flushes with ORIGINAL (inc-Engine, 1), NOT (inc-Engine-2, 2)!
    req1.flush({ run_id: '1', operation: 1 });
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 20 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    req2.flush({
      run_id: '1',
      operation: 2,
      all_queued: false,
      operation_record: {
        seq: 2,
        state: 'invalid',
        done: true,
        peers: {
          Engine: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale target',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(demand.state.get().writeStatus).toMatchObject({
      kind: 'failed',
      code: 'invalid',
      phase: 'not-applied',
    });
    http.expectNone('api/write'); // Zero auto-resend.

    // Next valid write after restart captures (inc-Engine-2, 2) and succeeds.
    demand.write(30);
    const req3 = http.expectOne('api/write');
    expect(req3.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 30 } },
      targets: { Engine: { incarnation: 'inc-Engine-2', connection_id: 2 } },
    });
    req3.flush({ run_id: '1', operation: 3 });
    await deliver(makeOperationMsg(3, 'applied', true, { applied_at_ms: 40 }));
    expect(demand.state.get().writeStatus).toMatchObject({
      kind: 'applied',
      seq: 3,
      at_ms: 40,
    });
    demand.close();
  });
});
