// A small stand-in for the front door, for the tests of the parts: each state is a cell that the test sets, and each
// operation is a spy. The count of subscriptions shows whether a part cleaned up.
import { ActionError, WriteError } from '../index';
import { failedOutcome } from './write-errors';
import type {
  CheckResult,
  Control,
  Front,
  FrontClock,
  FrontControls,
  FrontQueuedOperation,
  FrontScenario,
  FrontStatus,
  FrontVariable,
  FrontVariableWrites,
  FrontWriteOptions,
  OperationView,
  Outside,
  QueuedOperation,
  QueuedWrite,
  Readable,
  RetainedTimelineSummary,
  SessionView,
  VariableRef,
  VariableView,
  VariableWatch,
  VariablesState,
  WatchOptions,
  WatchValues,
  WriteOptions,
  WriteResult,
} from '../index';

export class Cell<T> implements Readable<T> {
  readonly listeners = new Set<(value: T) => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  subscribe = (listener: (value: T) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(value: T): void {
    this.value = value;
    for (const listener of [...this.listeners]) listener(value);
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
    text: '1',
    unit: '',
    min: null,
    max: null,
    step: null,
    sim_ms: 0,
    stale: false,
    note: null,
    availability: 'active',
    can_write: true,
    why: null,
    writing: false,
    problem: null,
    condition: { kind: 'live', reading: { value: 1, sampleMs: 0, simMs: 0, paused: false } },
    block: null,
    write_status: { kind: 'idle' },
    ...fields,
  }) as VariableView;

export interface FakeVariable extends FrontVariable {
  cell: Cell<VariableView>;
  subscribeOptions: ({ periodMs?: number } | undefined)[];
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
    timelineUrl: Cell<string | null>;
    timelines: Cell<readonly RetainedTimelineSummary[]>;
    session: Cell<SessionView | null>;
    outside: Cell<readonly Outside[]>;
    limits: Cell<{ speed_min: number; speed_max: number; speed_default: number }>;
    variablesState: Cell<VariablesState>;
    watchValues: Cell<WatchValues>;
  };
  variables: Map<string, FakeVariable>;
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
    | 'scenarios'
    | 'connections'
    | 'check'
    | 'timeline'
    | 'dashboard'
    | 'synced',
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
    save: ok(),
  });
  const scenario = new Cell<FrontScenario | null>(null);
  const timelineUrl = new Cell<string | null>(null);
  const timelines = new Cell<readonly RetainedTimelineSummary[]>([]);
  const stagedParameters = new Cell<ReadonlyMap<string, number | boolean | string>>(new Map());
  const session = new Cell<SessionView | null>(null);
  const outside = new Cell<readonly Outside[]>([]);
  const limits = new Cell({ speed_min: 1e-6, speed_max: 1_000_000, speed_default: 1 });
  const variablesState = new Cell<VariablesState>({
    session: null,
    status: 'off',
    reason: null,
    peers: [],
    availability: new Map(),
    peersOmitted: 0,
    variablesOmitted: 0,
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
      const sessionId = variablesState.get().session ?? '1';
      const peersResult: OperationView['peers'] = {};
      for (const peerName of Object.keys(writes)) {
        peersResult[peerName] = {
          state: 'applied',
          appliedAtMs: seq * 10,
          late: false,
          reason: null,
          appliedWrites: Object.keys(writes[peerName] ?? {}).length,
          failedWrite: null,
        };
      }
      const op: OperationView = {
        session: sessionId,
        seq,
        state: 'applied',
        done: true,
        peers: peersResult,
      };
      return {
        session: sessionId,
        seq,
        applied: async () => op,
      };
    },
  );
  const variables = new Map<string, FakeVariable>();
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
    scenarios: vi.fn(async () => [{ path: 'scenarios/a.yaml', name: 'a.yaml', title: null }]),
    connections: vi.fn(async () => []),
    check: vi.fn(async () => ({ findings: [] }) as unknown as CheckResult),
    timeline: vi.fn(async () => ({})),
    dashboard: vi.fn(async () => ({ found: false, errors: [], dashboard: null })),
    synced: vi.fn(async () => status.get()),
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
    writes: FrontVariableWrites,
  ): Record<string, Record<string, number | boolean | string>> => {
    const out: Record<string, Record<string, number | boolean | string>> = {};
    for (const [k, entry] of Object.entries(writes)) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        out[k] = { ...(out[k] ?? {}), ...(entry as Record<string, number | boolean | string>) };
      } else {
        const dot = k.indexOf('.');
        if (dot <= 0 || dot === k.length - 1) {
          throw new ActionError('invalid-argument', `invalid variable ref '${k}'`, 'refused');
        }
        const peer = k.slice(0, dot);
        const name = k.slice(dot + 1);
        out[peer] = { ...(out[peer] ?? {}), [name]: entry as number | boolean | string };
      }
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
    timelineUrl,
    timelines,
    stagedParameters,
    outside,
    stageParameters: vi.fn(),
    clearStagedParameters: vi.fn(),
    sweep: vi.fn(async () => []),
    waitCanMonitorReady: vi.fn(async () => ({ instance: '1', monitor: null })),
    saveScenario: vi.fn(async () => ({ file: 'scenarios/saved.yaml', stamp: '0'.repeat(64) })),
    scenarios: spies.scenarios,
    connections: spies.connections,
    check: spies.check,
    timeline: spies.timeline,
    dashboard: spies.dashboard,
    synced: spies.synced,
    run: {
      start: spies.start,
      stop: spies.stop,
      forceStop: spies.forceStop,
      ready: spies.ready,
      done: spies.done,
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
      let variable = variables.get(key);
      if (!variable) {
        const cell = new Cell<VariableView>(viewOf());
        const subscribeOptions: ({ periodMs?: number } | undefined)[] = [];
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
          session: '1',
          seq,
          peer,
          name,
          value,
          appliedAtMs: seq * 10,
          late: false,
        });
        variable = {
          cell,
          subscribeOptions,
          get: cell.get,
          subscribe: (listener, options) => {
            subscribeOptions.push(options);
            return cell.subscribe(listener);
          },
          enqueue: vi.fn(async (value: number | boolean | string): Promise<QueuedWrite> => {
            const seq = ++nextSeq;
            return {
              session: '1',
              seq,
              peer,
              name,
              value,
              applied: async () => makeResult(value, seq),
            };
          }),
          write: vi.fn(async (value: number | boolean | string) => makeResult(value, ++nextSeq)),
        };
        variables.set(key, variable);
      }
      return variable;
    },
    enqueueVariables: (
      writes: FrontVariableWrites,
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
          session: q.session,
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
    writeVariables: (writes: FrontVariableWrites, options?: FrontWriteOptions) => {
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
      timelineUrl,
      timelines,
      session,
      outside,
      limits,
      variablesState,
      watchValues,
    },
    variables,
    watchCalls,
    enqueueBatch,
    spies,
    subscriptions: () =>
      [
        status,
        clock,
        controls,
        scenario,
        timelineUrl,
        timelines,
        session,
        outside,
        limits,
        variablesState,
        watchValues,
        ...[...variables.values()].map((v) => v.cell),
      ].reduce((sum, cell) => sum + cell.listeners.size, 0) + activeWatches.size,
  };
  return front as unknown as FakeFront;
}
