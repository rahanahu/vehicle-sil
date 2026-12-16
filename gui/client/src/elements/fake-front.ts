// A small stand-in for the front door, for the tests of the parts: each state is a cell that the test sets, and each
// operation is a spy. The count of subscriptions shows whether a part cleaned up.
import { ActionError, WriteError } from '../index';
import { failedOutcome } from './write-errors';
import type {
  AppInfo,
  BindRangeOptions,
  CheckResult,
  Control,
  FlatVariableWrites,
  Front,
  FrontClock,
  FrontControls,
  FrontQueuedOperation,
  FrontScenario,
  FrontStatus,
  FrontVariable,
  FrontWriteOptions,
  OperationView,
  Outside,
  QueuedOperation,
  QueuedWrite,
  RangeInputLike,
  Readable,
  RetainedTimelineSummary,
  ScenarioFile,
  ScenarioList,
  SessionView,
  SubscribeOptions,
  VariableGroupSnapshot,
  VariablePeer,
  VariableRef,
  VariableRefMap,
  VariableSubscribeOptions,
  VariableView,
  VariableWatch,
  VariableWriteLatestOptions,
  VariablesState,
  WatchOptions,
  WatchValues,
  WriteOptions,
  WriteResult,
} from '../index';

function subscribeFake<T>(
  get: () => T,
  subscribeRaw: (fn: (value: T) => void) => () => void,
  listener: (value: T) => void,
  options?: SubscribeOptions,
): () => void {
  const signal = options?.signal;
  if (signal?.aborted) return () => undefined;
  let active = true;
  let off: (() => void) | undefined;
  const onAbort = () => stop();
  const stop = () => {
    if (!active) return;
    active = false;
    signal?.removeEventListener('abort', onAbort);
    off?.();
    off = undefined;
  };
  off = subscribeRaw((v) => {
    if (active) listener(v);
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  if (options?.immediate) {
    try {
      listener(get());
    } catch (error) {
      stop();
      throw error;
    }
  }
  return stop;
}

export class Cell<T> implements Readable<T> {
  readonly listeners = new Set<(value: T) => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  subscribe = (listener: (value: T) => void, options?: SubscribeOptions): (() => void) =>
    subscribeFake(
      this.get,
      (fn) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
      listener,
      options,
    );
  set(value: T): void {
    this.value = value;
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener(value);
    }
  }
  /** Replaces some fields. */
  patch(fields: Partial<T>): void {
    this.set({ ...this.value, ...fields });
  }
}

export const ok = (): Control => ({ ok: true, reason: null, caution: null });
export const refused = (code: string, message: string): Control => ({
  ok: false,
  reason: { code, message },
  caution: null,
});

export const viewOf = (fields: Partial<VariableView> = {}): VariableView =>
  ({
    info: null,
    value: 1,
    display_value:
      fields.display_value !== undefined
        ? fields.display_value
        : fields.value !== undefined
          ? fields.value
          : 1,
    pending_value: null,
    text: '1',
    unit: '',
    min: null,
    max: null,
    step: null,
    sample_ms: 0,
    sample_ns: 0n,
    sample_seq: 0n,
    peer_connected: true,
    stale: false,
    note: null,
    availability: 'active',
    can_write: true,
    why: null,
    writing: false,
    write_phase: 'idle',
    problem: null,
    condition: { kind: 'live', reading: { value: 1, sampleMs: 0, simMs: 0, paused: false } },
    block: null,
    write_status: { kind: 'idle' },
    ...fields,
  }) as VariableView;

export interface FakeVariable extends FrontVariable {
  cell: Cell<VariableView>;
  subscribeOptions: (VariableSubscribeOptions | undefined)[];
  writeLatest: ReturnType<
    typeof vi.fn<(value: number | boolean | string, options?: VariableWriteLatestOptions) => void>
  >;
  bindRange: ReturnType<
    typeof vi.fn<(input: RangeInputLike, options?: BindRangeOptions) => () => void>
  >;
  enqueue: ReturnType<
    typeof vi.fn<
      (value: number | boolean | string, options?: FrontWriteOptions) => Promise<QueuedWrite>
    >
  >;
  write: ReturnType<
    typeof vi.fn<
      (value: number | boolean | string, options?: FrontWriteOptions) => Promise<WriteResult>
    >
  >;
}

export interface FakeFront extends Front {
  cells: {
    status: Cell<FrontStatus>;
    clock: Cell<FrontClock>;
    controls: Cell<FrontControls>;
    scenario: Cell<FrontScenario | null>;
    timeline_url: Cell<string | null>;
    timelines: Cell<readonly RetainedTimelineSummary[]>;
    peers: Cell<readonly VariablePeer[]>;
    session: Cell<SessionView | null>;
    outside: Cell<readonly Outside[]>;
    app: Cell<AppInfo | null>;
    limits: Cell<{ speed_min: number; speed_max: number; speed_default: number }>;
    variablesState: Cell<VariablesState>;
    watchValues: Cell<WatchValues>;
  };
  variableMap: Map<string, FakeVariable>;
  watchCalls: { refs: readonly VariableRef[]; options: WatchOptions | undefined }[];
  enqueueBatch: ReturnType<
    typeof vi.fn<
      (
        writes: Record<string, Record<string, number | boolean | string>>,
        options?: WriteOptions,
      ) => Promise<QueuedOperation>
    >
  >;
  spies: Record<
    | 'start'
    | 'stop'
    | 'forceStop'
    | 'ready'
    | 'done'
    | 'pause'
    | 'resume'
    | 'step'
    | 'setSpeed'
    | 'runUntil'
    | 'configs'
    | 'scenarios'
    | 'lowScenarios'
    | 'connections'
    | 'check'
    | 'timeline'
    | 'dashboard'
    | 'synced'
    | 'stopCanMonitor',
    ReturnType<typeof vi.fn>
  >;
  /** How many listeners the states and the variables have now. */
  subscriptions(): number;
}

export function fakeFront(): FakeFront {
  const status = new Cell<FrontStatus>({
    link: 'online',
    run: 'none',
    run_id: null,
    target: null,
    file: 'simulation.yaml',
    result: null,
    problem: null,
  });
  const clock = new Cell<FrontClock>({
    sim_ms: null,
    speed: null,
    actual_speed: null,
    pacing: 'not-paced',
  });
  const controls = new Cell<FrontControls>({
    start: ok(),
    stop: ok(),
    force_stop: refused('not-stopping', 'a first stop has not been sent'),
    pause: ok(),
    resume: ok(),
    step: { ...ok(), min_ms: 1, max_ms: 1000 },
    run_until: ok(),
    speed: { ...ok(), min: 0.1, max: 100, fastest: true },
    write: ok(),
    save: ok(),
  });
  const scenario = new Cell<FrontScenario | null>(null);
  const timeline_url = new Cell<string | null>(null);
  const timelines = new Cell<readonly RetainedTimelineSummary[]>([]);
  const peers = new Cell<readonly VariablePeer[]>([]);
  const session = new Cell<SessionView | null>(null);
  const outside = new Cell<readonly Outside[]>([]);
  const app = new Cell<AppInfo | null>(null);
  const limits = new Cell({ speed_min: 1e-6, speed_max: 1_000_000, speed_default: 1 });
  const variablesState = new Cell<VariablesState>({
    run_id: null,
    status: 'off',
    reason: null,
    peers: [],
    availability: new Map(),
    peers_omitted: 0,
    variables_omitted: 0,
  });
  const watchValues = new Cell<WatchValues>({});
  const watchCalls: { refs: readonly VariableRef[]; options: WatchOptions | undefined }[] = [];
  const activeWatches = new Set<() => void>();
  let batchSeq = 0;
  const enqueueBatch = vi.fn(
    async (
      writes: Record<string, Record<string, number | boolean | string>>,
      options?: WriteOptions,
    ): Promise<QueuedOperation> => {
      void options;
      const seq = ++batchSeq;
      const runId = variablesState.get().run_id ?? '1';
      const peersResult: Record<string, OperationView['peers'][string]> = {};
      for (const peerName of Object.keys(writes)) {
        peersResult[peerName] = {
          state: 'applied',
          applied_at_ms: seq * 10,
          late: false,
          reason: null,
          applied_writes: Object.keys(writes[peerName] ?? {}).length,
          failed_write: null,
        };
      }
      const op: OperationView = {
        run_id: runId,
        seq,
        state: 'applied',
        done: true,
        peers: peersResult,
      };
      return {
        run_id: runId,
        seq,
        applied: async () => op,
      };
    },
  );
  const variableMap = new Map<string, FakeVariable>();
  const spies = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    forceStop: vi.fn(async () => undefined),
    ready: vi.fn(async () => status.get()),
    done: vi.fn(async () => ({
      end: 'completed' as const,
      scenario: null,
      ok: true,
      message: 'ok',
    })),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    step: vi.fn(async () => undefined),
    setSpeed: vi.fn(async () => undefined),
    runUntil: vi.fn(async () => undefined),
    configs: vi.fn(async () => ({
      files: [{ path: 'simulation.yaml', simulation: true }],
      truncated: false,
    })),
    scenarios: vi.fn<
      (options?: { file?: string; signal?: AbortSignal }) => Promise<ScenarioFile[]>
    >(async () => [{ path: 'scenarios/a.yaml', name: 'a.yaml', title: null }]),
    lowScenarios: vi.fn(
      async (file: string, options?: { signal?: AbortSignal }): Promise<ScenarioList> => {
        const result: ScenarioFile[] | ScenarioList = await spies.scenarios(
          options?.signal ? { file, signal: options.signal } : { file },
        );
        if (Array.isArray(result)) {
          return { file, directory: 'scenarios', found: true, scenarios: result, truncated: false };
        }
        return result;
      },
    ),
    connections: vi.fn(async () => []),
    check: vi.fn(async () => ({ findings: [] }) as unknown as CheckResult),
    timeline: vi.fn(async () => ({})),
    dashboard: vi.fn(async () => ({ found: false, errors: [], dashboard: null })),
    synced: vi.fn(async () => status.get()),
    stopCanMonitor: vi.fn(async () => undefined),
  };
  const toFakeActionError = (err: unknown): ActionError => {
    if (err instanceof ActionError) return err;
    if (err instanceof WriteError) {
      const outcome =
        err.kind === 'no-answer' || err.kind === 'closed'
          ? 'unknown'
          : err.kind === 'failed'
            ? failedOutcome(err.operation)
            : 'refused';
      return new ActionError(
        err.code ?? err.kind,
        err.message,
        outcome,
        [],
        undefined,
        err.operation,
      );
    }
    return new ActionError('failed', err instanceof Error ? err.message : String(err), 'unknown');
  };
  const toGroupedWrites = (
    writes: FlatVariableWrites,
  ): Record<string, Record<string, number | boolean | string>> => {
    const out: Record<string, Record<string, number | boolean | string>> = {};
    for (const [k, entry] of Object.entries(writes)) {
      if (typeof entry === 'object' && entry !== null) {
        throw new ActionError(
          'invalid-argument',
          `nested write maps are not supported ('${k}'); use flat 'Peer.var' keys`,
          'refused',
        );
      }
      const dot = k.indexOf('.');
      if (dot <= 0 || dot === k.length - 1) {
        throw new ActionError('invalid-argument', `invalid variable ref '${k}'`, 'refused');
      }
      const peer = k.slice(0, dot);
      const name = k.slice(dot + 1);
      out[peer] = { ...(out[peer] ?? {}), [name]: entry as number | boolean | string };
    }
    if (Object.keys(out).length === 0) {
      throw new ActionError(
        'invalid-argument',
        'writes must specify at least one variable',
        'refused',
      );
    }
    return out;
  };
  const front = {
    low: {
      app,
      scenarios: spies.lowScenarios,
      session: { session, timelines },
      limits,
      variables: {
        state: variablesState,
        watch: (refs: readonly VariableRef[] | 'all', options?: WatchOptions): VariableWatch => {
          const list = refs === 'all' ? [] : refs;
          watchCalls.push({ refs: list, options });
          const handleValues = new Cell<WatchValues>(watchValues.get());
          const unsub = watchValues.subscribe((vals) => handleValues.set(vals));
          let closed = false;
          const stop = () => {
            if (closed) return;
            closed = true;
            unsub();
            activeWatches.delete(stop);
          };
          activeWatches.add(stop);
          return {
            values: handleValues,
            value: (ref) => handleValues.get()[ref.peer]?.[ref.name],
            history: () => [],
            close: stop,
          };
        },
        enqueue: enqueueBatch,
        write: (
          writes: Record<string, Record<string, number | boolean | string>>,
          options?: WriteOptions,
        ) => enqueueBatch(writes, options).then((q) => q.applied()),
      },
    },
    status,
    clock,
    controls,
    scenario,
    timeline_url,
    timelines,
    peers,
    outside,
    sweep: vi.fn(async () => []),
    stopCanMonitor: spies.stopCanMonitor,
    waitCanMonitorReady: vi.fn(async () => ({ instance: '1', monitor: null })),
    saveScenario: vi.fn(async () => ({ file: 'scenarios/saved.yaml', stamp: '0'.repeat(64) })),
    configs: spies.configs,
    scenarios: spies.scenarios,
    connections: spies.connections,
    check: spies.check,
    timeline: spies.timeline,
    dashboard: spies.dashboard,
    synced: spies.synced,
    run: {
      start: spies.start,
      ensurePaused: vi.fn(async () => undefined),
      current: () => null,
      attach: vi.fn(),
      stop: spies.stop,
      forceStop: spies.forceStop,
    },
    time: {
      pause: spies.pause,
      resume: spies.resume,
      step: spies.step,
      setSpeed: spies.setSpeed,
      runUntil: spies.runUntil,
    },
    variable: (ref: string | VariableRef) => {
      const key = typeof ref === 'string' ? ref : `${ref.peer}.${ref.name}`;
      let variable = variableMap.get(key);
      if (!variable) {
        const cell = new Cell<VariableView>(viewOf());
        const subscribeOptions: (VariableSubscribeOptions | undefined)[] = [];
        let peer: string;
        let name: string;
        if (typeof ref === 'string') {
          const dot = ref.indexOf('.');
          peer = dot > 0 ? ref.slice(0, dot) : ref;
          name = dot > 0 ? ref.slice(dot + 1) : ref;
        } else {
          peer = ref.peer;
          name = ref.name;
        }
        let nextSeq = 0;
        const makeResult = (value: number | boolean | string, seq: number): WriteResult => ({
          run_id: '1',
          seq,
          peer,
          name,
          value,
          applied_at_ms: seq * 10,
          late: false,
        });
        variable = {
          cell,
          subscribeOptions,
          get: cell.get,
          subscribe: (listener, options) => {
            subscribeOptions.push(options);
            return cell.subscribe(listener, options);
          },
          writeLatest: vi.fn(() => undefined),
          bindRange: vi.fn(() => () => undefined),
          enqueue: vi.fn(async (value: number | boolean | string): Promise<QueuedWrite> => {
            const seq = ++nextSeq;
            return {
              run_id: '1',
              seq,
              peer,
              name,
              value,
              applied: async () => makeResult(value, seq),
            };
          }),
          write: vi.fn(async (value: number | boolean | string) => makeResult(value, ++nextSeq)),
        };
        variableMap.set(key, variable);
      }
      return variable;
    },
    variables: <const M extends VariableRefMap>(
      refs: M,
      options?: Pick<VariableSubscribeOptions, 'periodMs'>,
    ): Readable<VariableGroupSnapshot<M>> => {
      const snapshot = (): VariableGroupSnapshot<M> => {
        const st = status.get();
        const clk = clock.get();
        const values = {} as Record<string, number | boolean | string | null>;
        const views = {} as Record<string, VariableView>;
        for (const [alias, ref] of Object.entries(refs)) {
          const v = front.variable(ref).get();
          values[alias] = v.value;
          views[alias] = v;
        }
        return {
          run: st.run,
          run_id: st.run_id,
          sim_ms: clk.sim_ms,
          paused: st.run === 'paused',
          values: values as VariableGroupSnapshot<M>['values'],
          views: views as VariableGroupSnapshot<M>['views'],
        };
      };
      return {
        get: snapshot,
        subscribe: (listener, subOpts) =>
          subscribeFake(
            snapshot,
            (fn) => {
              const unsubs = [
                status.subscribe(() => fn(snapshot())),
                clock.subscribe(() => fn(snapshot())),
                ...Object.values(refs).map((ref) =>
                  front.variable(ref).subscribe(() => fn(snapshot()), options),
                ),
              ];
              return () => {
                for (const u of unsubs) u();
              };
            },
            listener,
            subOpts,
          ),
      };
    },
    enqueueVariables: (
      writes: FlatVariableWrites,
      options?: FrontWriteOptions,
    ): Promise<FrontQueuedOperation> => {
      let grouped: Record<string, Record<string, number | boolean | string>>;
      try {
        grouped = toGroupedWrites(writes);
      } catch (error) {
        return Promise.reject(toFakeActionError(error));
      }
      const call = options !== undefined ? enqueueBatch(grouped, options) : enqueueBatch(grouped);
      return call.then(
        (q): FrontQueuedOperation => ({
          run_id: q.run_id,
          seq: q.seq,
          applied: (waitOpts) =>
            q.applied(waitOpts).catch((err: unknown) => {
              throw toFakeActionError(err);
            }),
        }),
        (err: unknown) => {
          throw toFakeActionError(err);
        },
      );
    },
    writeVariables: (writes: FlatVariableWrites, options?: FrontWriteOptions) => {
      let grouped: Record<string, Record<string, number | boolean | string>>;
      try {
        grouped = toGroupedWrites(writes);
      } catch (error) {
        return Promise.reject(toFakeActionError(error));
      }
      const call = options !== undefined ? enqueueBatch(grouped, options) : enqueueBatch(grouped);
      return call
        .then((q) => q.applied())
        .catch((err: unknown) => {
          throw toFakeActionError(err);
        });
    },
    close: vi.fn(),
    cells: {
      status,
      clock,
      controls,
      scenario,
      timeline_url,
      timelines,
      peers,
      session,
      outside,
      app,
      limits,
      variablesState,
      watchValues,
    },
    variableMap,
    watchCalls,
    enqueueBatch,
    spies,
    subscriptions: () =>
      [
        status,
        clock,
        controls,
        scenario,
        timeline_url,
        timelines,
        peers,
        session,
        outside,
        app,
        limits,
        variablesState,
        watchValues,
        ...[...variableMap.values()].map((v) => v.cell),
      ].reduce((sum, cell) => sum + cell.listeners.size, 0) + activeWatches.size,
  };
  return front as unknown as FakeFront;
}
