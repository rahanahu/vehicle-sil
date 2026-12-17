import { ActionError } from '@vehicle-sil/gui-client';
import type {
  Front,
  OperationView,
  QueuedOperation,
  QueuedWrite,
  VariableInfo,
  VariableView,
  VariablesState,
  WatchValues,
  WriteResult,
} from '@vehicle-sil/gui-client';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';

export interface SmokeQueuedEvent {
  source: string;
  session: string;
  seq: number;
  peer: string;
  name: string;
  value: unknown;
}

export interface SmokeResultEvent {
  source: string;
  ok: boolean;
  phase?: 'not-applied' | 'unknown';
  peer: string;
  name: string;
  value: unknown;
  seq?: number;
  appliedAtMs?: number | null;
  late?: boolean;
  errorCode?: string;
  errorOutcome?: 'refused' | 'unknown';
  isActionError?: boolean;
}

export interface SmokeState {
  writes: { ref: string; value: unknown }[];
  busWrites: { peer: string; writes: Record<string, number | boolean | string> }[];
  queuedEvents: SmokeQueuedEvent[];
  resultEvents: SmokeResultEvent[];
  eventLog: string[];
  loads: { status: string; end: number; file: string | null }[];
  cursors: (number | null)[];
  ready: boolean;
  holdSliderEnqueue: () => void;
  releaseSliderEnqueue: () => void;
}

declare global {
  interface Window {
    __vsilSmoke?: SmokeState;
  }
}

export function initSmokeState(): SmokeState {
  const state: SmokeState = {
    writes: [],
    busWrites: [],
    queuedEvents: [],
    resultEvents: [],
    eventLog: [],
    loads: [],
    cursors: [],
    ready: false,
    holdSliderEnqueue: () => undefined,
    releaseSliderEnqueue: () => undefined,
  };
  window.__vsilSmoke = state;
  return state;
}

export function recordQueued(smoke: SmokeState, source: string, detail: WriteQueuedInfo): void {
  smoke.queuedEvents.push({
    source,
    session: detail.run_id,
    seq: detail.seq,
    peer: detail.peer,
    name: detail.name,
    value: detail.value,
  });
  smoke.eventLog.push(`queued:${detail.seq}`);
}

export function recordResult(smoke: SmokeState, source: string, detail: WriteOutcome): void {
  if (detail.ok) {
    smoke.resultEvents.push({
      source,
      ok: true,
      peer: detail.peer,
      name: detail.name,
      value: detail.value,
      seq: detail.seq,
      appliedAtMs: detail.applied_at_ms,
      late: detail.late,
    });
    smoke.eventLog.push(`result:${detail.seq}`);
  } else {
    smoke.resultEvents.push({
      source,
      ok: false,
      phase: detail.phase,
      peer: detail.peer,
      name: detail.name,
      value: detail.value,
      ...(detail.seq !== undefined ? { seq: detail.seq } : {}),
      errorCode: detail.error.code,
      errorOutcome: detail.error.outcome,
      isActionError: detail.error instanceof ActionError,
    });
    if (detail.seq !== undefined) smoke.eventLog.push(`result:${detail.seq}`);
  }
}

export const SAMPLE_TIMELINE = {
  vehicle_sil_timeline: 2,
  vehicle_sil: '0.5.0',
  file: 'simulation.yaml',
  variant: null,
  params: [],
  time_step_ms: 10,
  scenario: {
    file: 'scenario.yaml',
    name: 'smoke',
    status: 'passed',
    over_at_ms: 8020,
    end_ms: null,
  },
  recorded_to_ms: 8010,
  variables: [
    {
      name: 'Body.level',
      participant: 'Body',
      type: 'real',
      causality: 'input',
      unit: '',
      min: 0,
      max: 100,
      items: [],
      ecu_step_ms: 10,
      written: true,
      watched: false,
    },
  ],
  steps: [
    {
      index: 1,
      line: 7,
      kind: 'set',
      text: 'set Body.level = 5',
      status: 'passed',
      start_ms: 0,
      at_ms: 0,
      end_ms: 0,
      code: null,
      message: null,
      lines: [0],
      watch: null,
      failed: null,
    },
  ],
  series: [
    {
      variable: 'Body.level',
      source: 'written',
      encoding: 'all',
      columns: ['at_ms', 'value'],
      samples: null,
      first_ms: null,
      last_ms: null,
      not_applied_from: null,
      points: [
        [0, 5],
        [4000, 40],
        [8010, 81],
      ],
    },
  ],
  lines: [
    {
      variable: 'Body.level',
      kind: 'set',
      line: 7,
      step: 1,
      from_ms: 0,
      to_ms: 0,
      base: 5,
      base_source: 'written',
      shape: null,
      text: 'Body.level = 5',
    },
  ],
  findings: [],
  limits: {
    points_per_series: 1000,
    points_total: 1000000,
    dropped: [],
  },
};

function makeCell<T>(initial: T) {
  let current = initial;
  const listeners = new Set<(value: T) => void>();
  return {
    get: () => current,
    subscribe: (fn: (value: T) => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    set: (next: T) => {
      current = next;
      for (const fn of [...listeners]) fn(next);
    },
  };
}

function makeView(fields: Partial<VariableView>): VariableView {
  return {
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
  } as VariableView;
}

export function createSmokeFront(smoke: SmokeState): Front {
  const ok = { ok: true, reason: null, caution: null };
  const status = makeCell({
    link: 'online' as const,
    run: 'running' as const,
    run_id: 's1' as string | null,
    target: { instance: 'smoke', run_id: 's1' },
    file: 'simulation.yaml',
    result: null,
    problem: null,
  });
  const clock = makeCell({
    sim_ms: 100,
    speed: 1 as number | 'max' | null,
    actual_speed: 1,
    pacing: 'on-time' as const,
  });
  const controls = makeCell({
    start: ok,
    stop: ok,
    force_stop: {
      ok: false,
      reason: { code: 'not-stopping', message: 'not stopping' },
      caution: null,
    },
    pause: ok,
    resume: ok,
    step: { ...ok, min_ms: 1, max_ms: 1000 },
    run_until: ok,
    speed: { ...ok, min: 0.1, max: 100, fastest: true },
    write: ok,
    save: ok,
  });
  const scenario = makeCell(null);
  const timeline_url = makeCell<string | null>(null);
  const runtime = makeCell(null);
  const outside = makeCell([]);

  const initialViews: Record<string, Partial<VariableView>> = {
    'E.e.flag': { value: true, text: 'true' },
    'E.e.throttle': { value: 50, text: '50', unit: '%', min: 0, max: 100, step: 1 },
    'E.e.speed': { value: 42, text: '42', unit: 'km/h', min: 0, max: 200 },
    'E.e.fault': { value: false, text: 'false' },
    'E.e.horn': {
      value: false,
      text: 'false',
      info: {
        name: 'e.horn',
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: false,
        unit: '',
        min: null,
        max: null,
        step: null,
        description: '',
        enum: null,
      },
    },
    'E.e.enabled': {
      value: false,
      text: 'false',
      info: {
        name: 'e.enabled',
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: false,
        unit: '',
        min: null,
        max: null,
        step: null,
        description: '',
        enum: null,
      },
    },
    'E.e.mode': {
      value: 0,
      text: 'OFF',
      info: {
        name: 'e.mode',
        type: 'enum',
        role: 'input',
        writable: true,
        builtin: false,
        unit: '',
        min: null,
        max: null,
        step: null,
        description: '',
        enum: [
          { name: 'OFF', value: 0 },
          { name: 'ECO', value: 1 },
          { name: 'SPORT', value: 2 },
        ],
      },
    },
    'E.e.rpm': {
      value: 1000,
      text: '1000',
      unit: 'rpm',
      min: 0,
      max: 8000,
      step: 50,
      info: {
        name: 'e.rpm',
        type: 'integer',
        role: 'input',
        writable: true,
        builtin: false,
        unit: 'rpm',
        min: 0,
        max: 8000,
        step: 50,
        description: '',
        enum: null,
      },
    },
  };
  const variables = new Map<string, ReturnType<typeof makeCell<VariableView>>>();
  const variableHandles = new Map<string, unknown>();
  let nextSeq = 0;
  let sliderGate: Promise<void> | null = null;
  let releaseGate: (() => void) | null = null;

  smoke.holdSliderEnqueue = () => {
    sliderGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
  };
  smoke.releaseSliderEnqueue = () => {
    const release = releaseGate;
    sliderGate = null;
    releaseGate = null;
    release?.();
  };

  const boolInfo = (name: string): VariableInfo => ({
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: true,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
  });
  const variablesState = makeCell<VariablesState>({
    run_id: 's1',
    status: 'ready',
    reason: null,
    peers: [
      {
        name: 'E',
        connected: true,
        variables: [
          boolInfo('ecu.connected'),
          boolInfo('ecu.bus.CAN1.connected'),
          boolInfo('ecu.bus.CAN1.tx'),
          boolInfo('ecu.bus.CAN1.rx'),
        ],
      },
    ],
    availability: new Map(),
    peers_omitted: 0,
    variables_omitted: 0,
  });
  const watchValues = makeCell<WatchValues>({
    E: {
      'ecu.connected': { value: true, sampleMs: 100, simMs: 100, paused: false },
      'ecu.bus.CAN1.connected': { value: true, sampleMs: 100, simMs: 100, paused: false },
      'ecu.bus.CAN1.tx': { value: true, sampleMs: 100, simMs: 100, paused: false },
      'ecu.bus.CAN1.rx': { value: true, sampleMs: 100, simMs: 100, paused: false },
    },
  });
  const lowSession = makeCell({
    launcher: { running: true },
    state: 'running',
    launcherState: { paused: false, allowed: { write: ok } },
  });

  const makeRunHandle = (instance = 'smoke', run_id = 's1') => {
    const target = { instance, run_id };
    const handleStatus = makeCell({
      link: 'online' as const,
      state: 'running' as const,
      active: true,
      sim_ms: 100,
      paused: false,
      result: null,
      timeline_url: null,
      problem: null,
    });
    return {
      instance,
      run_id,
      target,
      file: 'simulation.yaml',
      active: true,
      timeline_url: null,
      staged_operation: null,
      status: handleStatus,
      time: {
        pause: async () => undefined,
        resume: async () => undefined,
        step: async (ms: number) => ({
          from_ms: 0,
          to_ms: ms,
          delta_ms: ms,
          from_ns: 0n,
          to_ns: BigInt(Math.round(ms * 1_000_000)),
          initial_hold: false,
        }),
        runUntil: async (atMs: number) => ({
          from_ms: 0,
          to_ms: atMs,
          delta_ms: atMs,
          from_ns: 0n,
          to_ns: BigInt(Math.round(atMs * 1_000_000)),
          initial_hold: false,
        }),
        setSpeed: async () => undefined,
      },
      ready: async () => status.get(),
      done: async () => ({ end: 'stopped', scenario: null, ok: true, message: 'done' }),
      stop: async () => undefined,
      forceStop: async () => undefined,
      variable: (ref: string) => front.variable(ref),
      enqueueVariables: async () => ({ run_id, seq: 1, applied: async () => ({}) }),
      writeVariables: async () => ({ run_id, seq: 1, state: 'applied', done: true, peers: {} }),
      timeline: async () => SAMPLE_TIMELINE,
    };
  };

  const lowApp = makeCell({
    app: 'vehicle-sil',
    version: '0.0.0',
    initial_file: 'simulation.yaml',
    features: [],
    limits: { speed_min: 1e-6, speed_max: 1_000_000, speed_default: 1 },
  });
  const lowLimits = makeCell({ speed_min: 1e-6, speed_max: 1_000_000, speed_default: 1 });
  const front = {
    low: {
      app: lowApp,
      limits: lowLimits,
      scenarios: async (file: string) => ({
        file,
        directory: 'scenarios',
        found: true,
        scenarios: [],
        truncated: false,
      }),
      session: {
        session: lowSession,
        ready: makeCell(true),
        currentTarget: () => status.get().target,
        currentInstance: () => status.get().target.instance,
        runSwitchSeq: () => 0,
      },
      connection: { epoch: makeCell(0) },
      variables: {
        state: variablesState,
        watch: () => {
          const local = makeCell<WatchValues>(watchValues.get());
          const unsub = watchValues.subscribe((vals) => local.set(vals));
          return {
            values: local,
            value: (ref: { peer: string; name: string }) => local.get()[ref.peer]?.[ref.name],
            history: () => [],
            close: () => unsub(),
          };
        },
        enqueue: async (
          writes: Record<string, Record<string, number | boolean | string>>,
        ): Promise<QueuedOperation> => {
          const seq = ++nextSeq;
          const peersResult: Record<string, OperationView['peers'][string]> = {};
          for (const [peerName, entries] of Object.entries(writes)) {
            smoke.busWrites.push({ peer: peerName, writes: { ...entries } });
            peersResult[peerName] = {
              state: 'applied',
              applied_at_ms: 100 + seq * 10,
              late: false,
              reason: null,
              applied_writes: Object.keys(entries).length,
              failed_write: null,
            };
          }
          const op: OperationView = {
            run_id: 's1',
            seq,
            state: 'applied',
            done: true,
            peers: peersResult,
          };
          return {
            run_id: 's1',
            seq,
            applied: async () => {
              const cur = watchValues.get();
              const next: Record<
                string,
                Record<
                  string,
                  {
                    value: number | boolean | null;
                    sampleMs: number;
                    simMs: number | null;
                    paused: boolean;
                  }
                >
              > = {};
              for (const [p, map] of Object.entries(cur)) next[p] = { ...map };
              for (const [peerName, entries] of Object.entries(writes)) {
                next[peerName] ??= {};
                for (const [varName, val] of Object.entries(entries)) {
                  if (typeof val === 'boolean' || typeof val === 'number') {
                    next[peerName]![varName] = {
                      value: val,
                      sampleMs: 100 + seq * 10,
                      simMs: 100 + seq * 10,
                      paused: false,
                    };
                  }
                }
              }
              watchValues.set(next);
              return op;
            },
          };
        },
      },
    },
    status,
    clock,
    controls,
    scenario,
    timeline_url,
    runtime,
    outside,
    synced: async () => status.get(),
    configs: async () => ({
      root: '/smoke',
      files: [
        {
          path: 'simulation.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 128,
          simulation: true,
        },
        {
          path: 'bench.yaml',
          modified: '2026-01-01T00:00:00Z',
          size: 256,
          simulation: true,
        },
      ],
      truncated: false,
    }),
    stopCanMonitor: async () => undefined,
    timeline: async () => SAMPLE_TIMELINE,
    dashboard: async () => ({ file: null, sections: [], panels: [], errors: [] }),
    scenarios: async () => [],
    connections: async () => [],
    check: async () => ({ findings: [] }),
    run: {
      start: async () => makeRunHandle(),
      current: () => null,
      attach: (target: { instance: string; run_id: string }) =>
        makeRunHandle(target.instance, target.run_id),
      stop: async () => undefined,
      forceStop: async () => undefined,
    },
    time: {
      pause: async () => undefined,
      resume: async () => undefined,
      step: async (ms: number) => ({
        from_ms: 0,
        to_ms: ms,
        delta_ms: ms,
        from_ns: 0n,
        to_ns: BigInt(Math.round(ms * 1_000_000)),
        initial_hold: false,
      }),
      setSpeed: async () => undefined,
      runUntil: async (atMs: number) => ({
        from_ms: 0,
        to_ms: atMs,
        delta_ms: atMs,
        from_ns: 0n,
        to_ns: BigInt(Math.round(atMs * 1_000_000)),
        initial_hold: false,
      }),
    },
    variable: (ref: string) => {
      const cached = variableHandles.get(ref);
      if (cached) return cached;
      const WRITE_INITIATOR_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-initiator');
      const WRITE_VIEW_META_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-view-meta');
      const BIND_RANGE_INTERNAL_SYMBOL = Symbol.for('vehicle-sil.gui-client.bind-range-internal');
      const extractInitiator = (
        options: unknown,
      ): { initiator: symbol | null; callId: symbol | null } => {
        if (typeof options !== 'object' || options === null)
          return { initiator: null, callId: null };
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
      };
      let cell = variables.get(ref);
      const transitions: Record<string, unknown>[] = [];
      let transitionSeq = 0;
      const attachMeta = (view: VariableView): VariableView => {
        Object.defineProperty(view, WRITE_VIEW_META_SYMBOL, {
          value: {
            run_id: 's1',
            transitionSeq,
            transitions,
            reject: (message: string, initiator: symbol | null = null, value: unknown = '') => {
              const tSeq = ++transitionSeq;
              transitions.push({
                transitionSeq: tSeq,
                kind: 'not-applied',
                initiator,
                callId: null,
                run_id: 's1',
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
              cell!.set(
                attachMeta({
                  ...cell!.get(),
                  write_phase: 'not-applied',
                  write_status: { kind: 'invalid', message },
                }),
              );
            },
            clearInvalid: () => {
              if (cell!.get().write_status.kind === 'invalid') {
                cell!.set(
                  attachMeta({
                    ...cell!.get(),
                    write_phase: 'idle',
                    write_status: { kind: 'idle' },
                  }),
                );
              }
            },
          },
          enumerable: false,
          configurable: true,
          writable: false,
        });
        return view;
      };
      if (!cell) {
        cell = makeCell(attachMeta(makeView(initialViews[ref] ?? {})));
        variables.set(ref, cell);
      }
      const dot = ref.indexOf('.');
      const peer = dot > 0 ? ref.slice(0, dot) : ref;
      const name = dot > 0 ? ref.slice(dot + 1) : ref;

      let latestInFlight = false;
      let latestPending: { value: number | boolean | string; options?: unknown } | null = null;

      const enqueue = async (
        value: number | boolean | string,
        options?: unknown,
      ): Promise<QueuedWrite> => {
        const { initiator, callId } = extractInitiator(options);
        smoke.writes.push({ ref, value });
        if (ref === 'E.e.fault') {
          const err = new ActionError('write-busy', 'too many writes', 'refused');
          const tSeq = ++transitionSeq;
          transitions.push({
            transitionSeq: tSeq,
            kind: 'not-applied',
            initiator,
            callId,
            run_id: 's1',
            seq: null,
            peer,
            name,
            value,
            at_ms: null,
            late: false,
            code: err.code,
            message: err.message,
            operation: null,
            error: err,
          });
          cell!.set(
            attachMeta({
              ...cell!.get(),
              writing: false,
              write_phase: 'not-applied',
              problem: { code: err.code, message: err.message },
            }),
          );
          throw err;
        }
        cell!.set(
          attachMeta({
            ...cell!.get(),
            writing: true,
            write_phase: 'sending',
            display_value: typeof value === 'string' ? cell!.get().display_value : value,
          }),
        );
        if (ref === 'E.e.throttle' && sliderGate !== null) {
          const gate = sliderGate;
          sliderGate = null;
          await gate;
        }
        const seq = ++nextSeq;
        const result: WriteResult = {
          run_id: 's1',
          seq,
          peer,
          name,
          value,
          applied_at_ms: 100 + seq * 10,
          late: false,
        };
        const qSeq = ++transitionSeq;
        transitions.push({
          transitionSeq: qSeq,
          kind: 'queued',
          initiator,
          callId,
          run_id: 's1',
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
        cell!.set(
          attachMeta({
            ...cell!.get(),
            writing: true,
            write_phase: 'queued',
            write_status: { kind: 'queued', seq, value },
          }),
        );
        queueMicrotask(() => {
          const aSeq = ++transitionSeq;
          transitions.push({
            transitionSeq: aSeq,
            kind: 'applied',
            initiator,
            callId,
            run_id: 's1',
            seq,
            peer,
            name,
            value,
            at_ms: result.applied_at_ms,
            late: result.late,
            code: null,
            message: null,
            operation: null,
            error: null,
          });
          const cur = cell!.get();
          cell!.set(
            attachMeta({
              ...cur,
              value: typeof value === 'string' ? cur.value : value,
              display_value: typeof value === 'string' ? cur.display_value : value,
              text: String(value),
              writing: false,
              write_phase: 'applied',
              write_status: { kind: 'applied', at_ms: result.applied_at_ms, seq, value },
            }),
          );
        });
        return {
          run_id: 's1',
          seq,
          peer,
          name,
          value,
          applied: async () => result,
        };
      };

      const writeLatest = (value: number | boolean | string, options?: unknown): void => {
        if (latestInFlight) {
          latestPending = { value, options };
          return;
        }
        latestInFlight = true;
        void enqueue(value, options)
          .catch(() => undefined)
          .finally(() => {
            latestInFlight = false;
            const next = latestPending;
            latestPending = null;
            if (next) writeLatest(next.value, next.options);
          });
      };

      const handle = {
        get: cell.get,
        subscribe: cell.subscribe,
        enqueue,
        write: (value: number | boolean | string, options?: unknown) =>
          enqueue(value, options).then((q) => q.applied()),
        writeLatest,
        bindRange: (input: HTMLInputElement, bindOptions?: { commitOn?: 'input' | 'change' }) => {
          const internal =
            bindOptions && typeof bindOptions === 'object'
              ? ((bindOptions as Record<symbol, unknown>)[BIND_RANGE_INTERNAL_SYMBOL] as
                  | {
                      initiator?: symbol | null;
                      attrMin?: number | null;
                      attrMax?: number | null;
                      attrStep?: string | null;
                      onSync?: (v: VariableView, locked: boolean, ranged: boolean) => void;
                    }
                  | undefined)
              : undefined;
          const sync = (v: VariableView) => {
            const min = internal?.attrMin ?? v.min;
            const max = internal?.attrMax ?? v.max;
            const ranged = min !== null && max !== null && min < max;
            input.disabled = !v.can_write || !ranged;
            if (ranged) {
              input.min = String(min);
              input.max = String(max);
              input.step = internal?.attrStep ?? (v.step === null ? 'any' : String(v.step));
            }
            if (typeof v.display_value === 'number' && Number.isFinite(v.display_value)) {
              input.value = String(v.display_value);
            }
            internal?.onSync?.(v, false, ranged);
          };
          const commit = () => {
            const val = input.valueAsNumber;
            if (!Number.isFinite(val)) return;
            const opts: Record<symbol, unknown> = {};
            if (internal?.initiator) {
              Object.defineProperty(opts, WRITE_INITIATOR_SYMBOL, {
                value: internal.initiator,
                enumerable: false,
                configurable: true,
                writable: false,
              });
            }
            writeLatest(val, opts);
          };
          const onInput = () => {
            if (bindOptions?.commitOn === 'input') commit();
          };
          const onChange = () => {
            if (bindOptions?.commitOn !== 'input') commit();
          };
          input.addEventListener('input', onInput);
          input.addEventListener('change', onChange);
          const unsub = cell!.subscribe(sync);
          sync(cell!.get());
          return () => {
            input.removeEventListener('input', onInput);
            input.removeEventListener('change', onChange);
            unsub();
          };
        },
      };
      variableHandles.set(ref, handle);
      return handle;
    },
    close: () => undefined,
  };
  return front as unknown as Front;
}
