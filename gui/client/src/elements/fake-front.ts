// A small stand-in for the front door, for the tests of the parts: each state is a cell that the test sets, and each
// operation is a spy. The count of subscriptions shows whether a part cleaned up.
import type { GuiClient } from '../client';
import { registerFrontLow } from '../front-low';
import { ActionError } from '../index';
import { WriteError } from '../low';
import { createLaunchDraft } from '../launch-draft';
import { ownedManualInputs } from '../manual-inputs';
import { createRunInputLifetime } from '../run-input-lifetime';
import { createSpeedPreference } from '../speed-preference';
import {
  BIND_RANGE_INTERNAL_SYMBOL,
  WRITE_INITIATOR_SYMBOL,
  WRITE_VIEW_META_SYMBOL,
  failedOutcome,
  toActionError,
  type ElementViewWriteMeta,
  type ElementWriteTransition,
} from './write-errors';
import type { AppInfo, ScenarioList } from '../protocol-public';
import type {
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
  QueuedWrite,
  RangeInputLike,
  Readable,
  RetainedTimelineSummary,
  ScenarioFile,
  SubscribeOptions,
  VariableGroupSnapshot,
  VariablePeer,
  VariableRef,
  VariableRefMap,
  VariableSubscribeOptions,
  VariableView,
  VariableWriteLatestOptions,
  WriteResult,
} from '../index';
import type {
  QueuedOperation,
  SessionView,
  VariableWatch,
  VariablesState,
  WatchValues,
  WriteOptions,
} from '../low';
import type { WatchOptions } from '../ui';

function attachFakeViewMeta(view: VariableView, meta: ElementViewWriteMeta): VariableView {
  Object.defineProperty(view, WRITE_VIEW_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return view;
}

function extractFakeInitiator(options: unknown): {
  readonly initiator: symbol | null;
  readonly callId: symbol | null;
} {
  if (typeof options !== 'object' || options === null) return { initiator: null, callId: null };
  const raw = (options as Record<symbol, unknown>)[WRITE_INITIATOR_SYMBOL];
  if (typeof raw === 'symbol') return { initiator: raw, callId: null };
  if (typeof raw === 'object' && raw !== null) {
    const tag = raw as { element?: unknown; callId?: unknown };
    return {
      initiator: typeof tag.element === 'symbol' ? tag.element : null,
      callId: typeof tag.callId === 'symbol' ? tag.callId : null,
    };
  }
  return { initiator: null, callId: null };
}

function fakeHasRange(r: { min: number | null; max: number | null }): boolean {
  return (
    r.min !== null &&
    r.max !== null &&
    Number.isFinite(r.min) &&
    Number.isFinite(r.max) &&
    r.min < r.max
  );
}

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
  constructor(
    private value: T,
    private readonly beforeSet?: (next: T, previous: T) => void,
  ) {}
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
    this.beforeSet?.(value, this.value);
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
    current_value:
      fields.current_value !== undefined
        ? fields.current_value
        : fields.value !== undefined
          ? fields.value
          : 1,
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
    linkEpoch: Cell<number>;
    runSwitchSeq: Cell<number>;
    clock: Cell<FrontClock>;
    controls: Cell<FrontControls>;
    scenario: Cell<FrontScenario | null>;
    timeline_url: Cell<string | null>;
    timelines: Cell<readonly RetainedTimelineSummary[]>;
    peers: Cell<readonly VariablePeer[]>;
    session: Cell<SessionView | null>;
    outside: Cell<readonly Outside[]>;
    app: Cell<AppInfo | null>;
    limits: Cell<{
      speed_min: number;
      speed_max: number;
      speed_default: number;
      step_ms_max: number;
    }>;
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
    | 'startPeer'
    | 'stopPeer'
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
  const linkEpoch = new Cell(0);
  const ready = new Cell(true);
  const status = new Cell<FrontStatus>(
    {
      link: 'online',
      run: 'none',
      run_id: null,
      target: null,
      file: 'simulation.yaml',
      result: null,
      problem: null,
    },
    (next, previous) => {
      if (next.link !== previous.link) {
        linkEpoch.set(linkEpoch.get() + 1);
        ready.set(next.link === 'online');
      }
    },
  );
  const runSwitchSeq = new Cell(0);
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
  const limits = new Cell({
    speed_min: 1e-6,
    speed_max: 1_000_000,
    speed_default: 1,
    step_ms_max: 1_000_000_000_000,
  });
  const variablesState = new Cell<VariablesState>({
    run_id: null,
    status: 'unknown',
    reason: null,
    initial: { state: 'pending' },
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
    startPeer: vi.fn(async (peer: string) => ({
      instance: 'inst-1',
      run_id: '1',
      peer,
      connection_id: 1,
      incarnation: 'inc-1',
    })),
    stopPeer: vi.fn(async (peer: string) => ({
      instance: 'inst-1',
      run_id: '1',
      peer,
      connection_id: 1,
      incarnation: 'inc-1',
      forced: false,
    })),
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
      (options?: {
        file?: string;
        signal?: import('../abort-signal').AbortSignalLike;
      }) => Promise<ScenarioFile[]>
    >(async () => [{ path: 'scenarios/a.yaml', name: 'a.yaml', title: null }]),
    lowScenarios: vi.fn(
      async (
        file: string,
        options?: { signal?: import('../abort-signal').AbortSignalLike },
      ): Promise<ScenarioList> => {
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
  let fakeClosed = false;
  const fakeLow = {
    connection: { state: new Cell('open'), epoch: linkEpoch },
    connect: vi.fn(),
    loadApp: vi.fn(async () => app.get()),
    app,
    scenarios: spies.lowScenarios,
    session: {
      session,
      timelines,
      ready,
      currentTarget: () => status.get().target,
      currentInstance: () => status.get().target?.instance ?? null,
      runSwitchSeq: runSwitchSeq.get,
    },
    limits,
    run: {
      starting: new Cell(false),
    },
    variables: {
      state: variablesState,
      operations: new Cell([]),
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
  };
  const emptyCanSnap = () => ({
    runId: null,
    visibility: 'unattached' as const,
    summary: null,
    monitor: null,
    ringLogBacked: false,
    serverTailEvicted: 0,
    droppedTotal: 0,
    frames: [],
    latest: [],
    latestOverflow: 0,
    maxAtMs: null,
    clientDropped: 0,
    clientEvicted: 0,
    watching: false,
    latestSeq: 0,
  });
  const front = {
    status,
    clock,
    controls,
    scenario,
    timeline_url,
    timelines,
    peers,
    outside,
    can: {
      get: emptyCanSnap,
      state: emptyCanSnap,
      subscribe: () => () => undefined,
      watch: () => () => undefined,
      clear: () => undefined,
    },
    canMonitor: {
      status: vi.fn(async () => ({ instance: '1', monitor: null })),
      start: vi.fn(async () => ({ instance: '1', monitor: null })),
      ready: vi.fn(async () => ({ instance: '1', monitor: null })),
      stop: spies.stopCanMonitor,
    },
    direct: {
      candidates: vi.fn(async () => ({ instance: '1', candidates: [] })),
      status: vi.fn(async () => ({ instance: '1', targets: [] })),
      prepare: vi.fn(async () => ({ version: 'prep-1', peer: 'Diag', channels: [] })),
      start: vi.fn(async () => ({ instance: '1', target: 'D1' })),
      stopAll: vi.fn(async () => ({ instance: '1', results: [] })),
    },
    createManualInputs: () => {
      if (fakeClosed) throw new ActionError('closed', 'the client was closed', 'refused');
      return ownedManualInputs(front as unknown as Front);
    },
    createLaunchDraft: (options?: import('../launch-draft').LaunchDraftOptions) => {
      if (fakeClosed) throw new ActionError('closed', 'the client was closed', 'refused');
      return createLaunchDraft(front as unknown as Front, options);
    },
    createSpeedPreference: (options?: import('../speed-preference').SpeedPreferenceOptions) => {
      if (fakeClosed) throw new ActionError('closed', 'the client was closed', 'refused');
      return createSpeedPreference(front as unknown as Front, options);
    },
    createRunInputLifetime: () => {
      if (fakeClosed) throw new ActionError('closed', 'the client was closed', 'refused');
      return createRunInputLifetime(fakeLow as unknown as GuiClient);
    },
    sweep: vi.fn(async () => []),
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
      current: () => null,
      attach: vi.fn(),
      stop: spies.stop,
      forceStop: spies.forceStop,
      startPeer: spies.startPeer,
      stopPeer: spies.stopPeer,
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
        const curVars = variablesState.get();
        if (!curVars.peers.some((p) => p.name === peer)) {
          const mockPeer: VariablePeer = {
            name: peer,
            connected: true,
            step0_eligible: true,
            incarnation: `inc-${peer}`,
            connection_id: 1,
            variables: [],
          };
          variablesState.set({ ...curVars, peers: [...curVars.peers, mockPeer] });
        }
        let nextSeq = 0;
        let fakeTransitionSeq = 0;
        const fakeTransitions: ElementWriteTransition[] = [];
        const withMeta = (v: VariableView): VariableView =>
          attachFakeViewMeta(v, {
            run_id: status.get().run_id ?? '1',
            transitionSeq: fakeTransitionSeq,
            transitions: fakeTransitions,
            reject: (message, initiator = null, value = '') => {
              const tSeq = ++fakeTransitionSeq;
              fakeTransitions.push({
                transitionSeq: tSeq,
                kind: 'not-applied',
                initiator,
                callId: null,
                run_id: status.get().run_id ?? '1',
                seq: null,
                peer,
                name,
                value,
                at_ms: null,
                late: false,
                code: 'invalid-argument',
                message,
                operation: null,
                error: new ActionError('invalid-argument', message, 'refused'),
              });
              cell.set(
                withMeta({
                  ...cell.get(),
                  write_phase: 'not-applied',
                  write_status: { kind: 'invalid', message },
                }),
              );
            },
            clearInvalid: () => {
              if (cell.get().write_status.kind === 'invalid') {
                cell.set(
                  withMeta({
                    ...cell.get(),
                    write_phase: 'idle',
                    write_status: { kind: 'idle' },
                  }),
                );
              }
            },
          });
        cell.set(withMeta(cell.get()));
        const origSet = cell.set.bind(cell);
        cell.set = (next: VariableView) => {
          origSet(withMeta(next));
        };
        const makeResult = (value: number | boolean | string, seq: number): WriteResult => ({
          run_id: '1',
          seq,
          peer,
          name,
          value,
          applied_at_ms: seq * 10,
          late: false,
        });
        const enqueueFn = vi.fn(
          async (
            value: number | boolean | string,
            options?: FrontWriteOptions,
          ): Promise<QueuedWrite> => {
            const { initiator, callId } = extractFakeInitiator(options);
            const seq = ++nextSeq;
            const runId = status.get().run_id ?? '1';
            const res = makeResult(value, seq);
            const queued: QueuedWrite = {
              run_id: runId,
              seq,
              peer,
              name,
              value,
              applied: async () => res,
            };
            if (initiator !== null) {
              const qSeq = ++fakeTransitionSeq;
              fakeTransitions.push({
                transitionSeq: qSeq,
                kind: 'queued',
                initiator,
                callId,
                run_id: runId,
                seq,
                peer,
                name,
                value,
                at_ms: null,
                late: false,
                code: null,
                message: null,
                operation: null,
                error: null,
              });
              cell.set({
                ...cell.get(),
                writing: true,
                write_phase: 'queued',
                write_status: { kind: 'queued', seq, value },
                display_value: typeof value === 'string' ? cell.get().display_value : value,
              });
              queueMicrotask(() => {
                const aSeq = ++fakeTransitionSeq;
                fakeTransitions.push({
                  transitionSeq: aSeq,
                  kind: 'applied',
                  initiator,
                  callId,
                  run_id: runId,
                  seq,
                  peer,
                  name,
                  value,
                  at_ms: res.applied_at_ms,
                  late: res.late,
                  code: null,
                  message: null,
                  operation: null,
                  error: null,
                });
                cell.set({
                  ...cell.get(),
                  writing: false,
                  write_phase: 'applied',
                  write_status: { kind: 'applied', at_ms: res.applied_at_ms, seq, value },
                });
              });
            }
            return queued;
          },
        );
        const writeLatestFn = vi.fn(
          (value: number | boolean | string, options?: VariableWriteLatestOptions) => {
            void enqueueFn(value, options as FrontWriteOptions).catch((error: unknown) => {
              const { initiator, callId } = extractFakeInitiator(options);
              if (initiator !== null) {
                const actionErr = toActionError(error);
                const phase = actionErr.outcome === 'unknown' ? 'unknown' : 'not-applied';
                const eSeq = ++fakeTransitionSeq;
                fakeTransitions.push({
                  transitionSeq: eSeq,
                  kind: phase,
                  initiator,
                  callId,
                  run_id: status.get().run_id ?? '1',
                  seq: actionErr.operation?.seq ?? null,
                  peer,
                  name,
                  value,
                  at_ms: null,
                  late: false,
                  code: actionErr.code,
                  message: actionErr.message,
                  operation: actionErr.operation,
                  error: actionErr,
                });
                cell.set({
                  ...cell.get(),
                  writing: false,
                  write_phase: phase,
                  problem: { code: actionErr.code, message: actionErr.message },
                });
              }
            });
          },
        );
        variable = {
          cell,
          subscribeOptions,
          get: cell.get,
          subscribe: (listener, options) => {
            subscribeOptions.push(options);
            return cell.subscribe(listener, options);
          },
          writeLatest: writeLatestFn,
          bindRange: vi.fn((input: RangeInputLike, bindOptions?: BindRangeOptions) => {
            const internal =
              bindOptions && typeof bindOptions === 'object'
                ? ((bindOptions as Record<symbol, unknown>)[BIND_RANGE_INTERNAL_SYMBOL] as
                    | {
                        initiator?: symbol | null;
                        alive?: () => boolean;
                        attrMin?: number | null;
                        attrMax?: number | null;
                        attrStep?: string | null;
                        requireRange?: boolean;
                        onSync?: (v: VariableView, locked: boolean, ranged: boolean) => void;
                      }
                    | undefined)
                : undefined;
            const commitOn = bindOptions?.commitOn ?? 'input';
            const win = input.ownerDocument?.defaultView ?? null;
            let unbound = false;
            let locked = false;
            let activePointerId: number | null = null;
            let pendingTimer: ReturnType<typeof setTimeout> | undefined;
            const clearPending = () => {
              clearTimeout(pendingTimer);
              pendingTimer = undefined;
            };
            const effectiveRange = (v: VariableView) => {
              const min =
                internal?.attrMin !== undefined && internal.attrMin !== null
                  ? internal.attrMin
                  : v.min;
              const max =
                internal?.attrMax !== undefined && internal.attrMax !== null
                  ? internal.attrMax
                  : v.max;
              return { min, max, ranged: fakeHasRange({ min, max }) };
            };
            const sync = (v: VariableView) => {
              if (unbound) return;
              const { min, max, ranged } = effectiveRange(v);
              input.disabled = !v.can_write || (internal?.requireRange === true && !ranged);
              if (!v.can_write) {
                locked = false;
                clearPending();
              }
              if (!locked && activePointerId === null && pendingTimer === undefined) {
                if (ranged) {
                  input.min = String(min);
                  input.max = String(max);
                  input.step =
                    internal?.attrStep !== undefined && internal.attrStep !== null
                      ? internal.attrStep
                      : v.step === null
                        ? 'any'
                        : String(v.step);
                }
                if (typeof v.display_value === 'number' && Number.isFinite(v.display_value)) {
                  input.value = String(v.display_value);
                }
              }
              internal?.onSync?.(v, locked || activePointerId !== null, ranged);
            };
            const sendVal = (val: number) => {
              if (internal?.alive && !internal.alive()) return;
              const target = status.get().target ?? {
                instance: 'fake',
                run_id: status.get().run_id ?? '1',
              };
              const opts: VariableWriteLatestOptions = { target };
              if (internal?.initiator) {
                Object.defineProperty(opts, WRITE_INITIATOR_SYMBOL, {
                  value: internal.initiator,
                  enumerable: false,
                  configurable: true,
                  writable: false,
                });
              }
              variable!.writeLatest(val, opts);
            };
            const onPointerDown = (e: unknown) => {
              const pid = (e as { pointerId?: number })?.pointerId ?? 0;
              activePointerId = pid;
              locked = true;
              clearPending();
            };
            const onPointerUp = (e: unknown) => {
              const pid = (e as { pointerId?: number })?.pointerId ?? 0;
              if (activePointerId === null || pid !== activePointerId) return;
              activePointerId = null;
              locked = false;
              clearPending();
              pendingTimer = setTimeout(() => {
                pendingTimer = undefined;
                if (!unbound) sync(cell.get());
              }, 0);
            };
            const onInput = () => {
              const val = input.valueAsNumber;
              if (!Number.isFinite(val)) return;
              const v = cell.get();
              const { ranged } = effectiveRange(v);
              if (internal?.requireRange && !ranged) return;
              locked = true;
              internal?.onSync?.(v, true, ranged);
              if (commitOn === 'input') sendVal(val);
            };
            const onChange = () => {
              clearPending();
              locked = false;
              const val = input.valueAsNumber;
              const v = cell.get();
              const { ranged } = effectiveRange(v);
              if (Number.isFinite(val) && !(internal?.requireRange && !ranged)) {
                sendVal(val);
              }
              if (!unbound) sync(cell.get());
            };
            input.addEventListener('pointerdown', onPointerDown);
            input.addEventListener('pointerup', onPointerUp);
            input.addEventListener('input', onInput);
            input.addEventListener('change', onChange);
            win?.addEventListener?.('pointerup', onPointerUp);
            const unsub = variable!.subscribe(sync, {
              ...(bindOptions?.periodMs !== undefined ? { periodMs: bindOptions.periodMs } : {}),
              immediate: true,
            });
            return () => {
              unbound = true;
              clearPending();
              input.removeEventListener('pointerdown', onPointerDown);
              input.removeEventListener('pointerup', onPointerUp);
              input.removeEventListener('input', onInput);
              input.removeEventListener('change', onChange);
              win?.removeEventListener?.('pointerup', onPointerUp);
              unsub();
            };
          }),
          enqueue: enqueueFn,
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
    close: vi.fn(() => {
      fakeClosed = true;
    }),
    cells: {
      status,
      linkEpoch,
      runSwitchSeq,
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
  registerFrontLow(front as unknown as Front, fakeLow as unknown as GuiClient, () => fakeClosed);
  return front as unknown as FakeFront;
}
