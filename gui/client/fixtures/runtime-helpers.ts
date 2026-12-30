import { ActionError } from '@vehicle-sil/gui-client';
import type { Front, VariableInfo } from '@vehicle-sil/gui-client';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
import { HttpError, createFrontWithTransport } from '@vehicle-sil/gui-client/low';
import type {
  HttpRequest,
  HttpOutcome,
  HttpTransport,
  SocketFactory,
  SocketHandlers,
  SocketLike,
} from '@vehicle-sil/gui-client/low';
import { PROTOCOL_VERSION } from '@vehicle-sil/gui-client/protocol';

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

function varMeta(name: string, type: string, extra: Partial<VariableInfo> = {}): VariableInfo {
  return {
    name,
    type,
    role: 'input',
    writable: true,
    builtin: false,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...extra,
  };
}

/**
 * Builds a real `Front` (via `createFrontWithTransport` from `@vehicle-sil/gui-client/low`) backed by an in-memory
 * fake HTTP + WebSocket transport so Chromium smoke tests exercise the genuine packed library (`Front`, `GuiClient`,
 * `getLowClient`, `LaunchDraft`, `SpeedPreference`, `ManualInputs`, `VariableBinder`, and all `<vsil-*>` elements).
 */
export function createSmokeFront(smoke: SmokeState): Front {
  const ok = { ok: true, reason: null, message: null, caution: null };
  const notStopping = {
    ok: false,
    reason: 'not-stopping',
    message: 'not stopping',
    caution: null,
  };
  const limits = {
    log_lines_per_source: 2000,
    check_timeout_s: 120,
    speed_min: 1e-6,
    speed_max: 1_000_000,
    speed_default: 1,
    step_ms_max: 1_000_000_000_000,
    watches: 16,
    watch_variables: 2000,
    watch_period_ms_min: 20,
    watch_period_ms_max: 60_000,
    writes_per_request: 256,
    write_at_ms_max: 1_000_000_000_000,
    write_timeout_s: 5.0,
    can: {
      max_frames: 20_000,
      max_frames_per_network: 10_000,
      max_bytes: 8 * 1024 * 1024,
      ws_batch_frames: 512,
      ws_period_ms_min: 50,
      ws_period_ms_default: 100,
      ws_period_ms_max: 5000,
    },
  };

  const variableInfos: VariableInfo[] = [
    varMeta('e.flag', 'bool'),
    varMeta('e.throttle', 'real', { unit: '%', min: 0, max: 100, step: 1 }),
    varMeta('e.speed', 'real', { role: 'output', writable: false, unit: 'km/h', min: 0, max: 200 }),
    varMeta('e.fault', 'bool'),
    varMeta('e.horn', 'bool'),
    varMeta('e.enabled', 'bool'),
    varMeta('e.mode', 'enum', {
      enum: [
        { name: 'OFF', value: 0 },
        { name: 'ECO', value: 1 },
        { name: 'SPORT', value: 2 },
      ],
    }),
    varMeta('e.rpm', 'integer', { unit: 'rpm', min: 0, max: 8000, step: 50 }),
    varMeta('ecu.connected', 'bool', { builtin: true }),
    varMeta('ecu.bus.CAN1.connected', 'bool', { builtin: true }),
    varMeta('ecu.bus.CAN1.tx', 'bool', { builtin: true }),
    varMeta('ecu.bus.CAN1.rx', 'bool', { builtin: true }),
  ];

  const liveValues: Record<string, number | boolean | null> = {
    'e.flag': true,
    'e.throttle': 50,
    'e.speed': 42,
    'e.fault': false,
    'e.horn': false,
    'e.enabled': false,
    'e.mode': 0,
    'e.rpm': 1000,
    'ecu.connected': true,
    'ecu.bus.CAN1.connected': true,
    'ecu.bus.CAN1.tx': true,
    'ecu.bus.CAN1.rx': true,
  };

  let nextSeq = 0;
  let streamSeq = 0;
  let sampleSeq = 1;
  let simMs = 100;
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

  let activeHandlers: SocketHandlers | null = null;
  const activeWatches = new Map<number, string[]>();

  const emitWs = (msg: unknown) => {
    activeHandlers?.message(JSON.stringify(msg));
  };

  const pushValuesForWatch = (watchId: number, names: string[]) => {
    const picked: Record<string, number | boolean | null> = {};
    for (const n of names) {
      if (Object.hasOwn(liveValues, n)) picked[n] = liveValues[n]!;
    }
    emitWs({
      type: 'values',
      watch_id: watchId,
      run_id: 's1',
      sim_ms: simMs,
      sim_ns: simMs * 1_000_000,
      paused: false,
      holding: false,
      peers: {
        E: {
          sample_ms: simMs,
          sample_ns: simMs * 1_000_000,
          sample_seq: sampleSeq,
          values: picked,
        },
      },
    });
  };

  const pushAllWatches = () => {
    sampleSeq++;
    for (const [watchId, names] of activeWatches) {
      pushValuesForWatch(watchId, names);
    }
  };

  const socket: SocketFactory = (_url: string, handlers: SocketHandlers): SocketLike => {
    activeHandlers = handlers;
    let closed = false;
    queueMicrotask(() => {
      if (closed) return;
      handlers.open();
      const launcherAllowed = {
        pause: ok,
        resume: ok,
        step: { ...ok, min_ms: 1, max_ms: 1000 },
        run_until: ok,
        speed: { ...ok, min: 0.1, max: 100 },
        stop: ok,
        write: ok,
      };
      emitWs({
        type: 'hello',
        vehicle_sil_gui: PROTOCOL_VERSION,
        features: ['sample-provenance-v1'],
        version: '0.13.0',
        instance: 'smoke',
        stream_seq: ++streamSeq,
        session: {
          id: 's1',
          file: 'simulation.yaml',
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
          launcher_state: {
            rev: 1,
            phase: 'running',
            paused: false,
            paused_at_ms: null,
            paused_at_ns: null,
            holding: false,
            time_epoch: 1,
            speed: 1,
            pacing: 'on-time',
            stop: null,
            allowed: launcherAllowed,
          },
          allowed: { start: ok, stop: ok, force: notStopping, save: ok },
          timeline_url: null,
          intent: {},
          variables: {
            state: 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'E',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-E',
                connection_id: 1,
                variables: variableInfos.map((v) => ({ ...v, availability: 'active' })),
              },
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
            operations_open_omitted: 0,
          },
        },
        allowed: { start: ok, stop: ok, force: notStopping, save: ok },
        replay: null,
        runtime: {
          mode: 'cold',
          state: 'running',
          config: 'simulation.yaml',
          reason: null,
          message: null,
        },
        timelines: [],
      });
      emitWs({
        type: 'synced',
        stream_seq: ++streamSeq,
        run_id: 's1',
        last_seq: 1,
      });
    });
    return {
      send(data: string) {
        if (closed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg['type'] === 'watch' && typeof msg['id'] === 'number') {
          const id = msg['id'];
          const vars = msg['variables'];
          const names: string[] = [];
          if (vars === 'all') {
            names.push(...Object.keys(liveValues));
          } else if (Array.isArray(vars)) {
            for (const entry of vars) {
              if (
                entry &&
                typeof entry === 'object' &&
                (entry as Record<string, unknown>)['peer'] === 'E' &&
                typeof (entry as Record<string, unknown>)['name'] === 'string'
              ) {
                names.push((entry as Record<string, unknown>)['name'] as string);
              }
            }
          }
          activeWatches.set(id, names);
          queueMicrotask(() => {
            if (!closed && activeWatches.has(id)) pushValuesForWatch(id, names);
          });
        } else if (msg['type'] === 'unwatch' && typeof msg['id'] === 'number') {
          activeWatches.delete(msg['id']);
        }
      },
      close() {
        closed = true;
        activeWatches.clear();
        if (activeHandlers === handlers) activeHandlers = null;
      },
    };
  };

  const okOutcome = (body: unknown): HttpOutcome => ({ ok: true, body });
  const errOutcome = (status: number, code: string, message: string): HttpOutcome => ({
    ok: false,
    error: new HttpError(status, code, { code, message, detail: null }),
  });

  const handleHttp = async (req: HttpRequest): Promise<HttpOutcome> => {
    const path = req.path.split('?')[0] ?? req.path;
    if (req.method === 'GET' && path === 'api/app') {
      return okOutcome({
        vehicle_sil_gui: PROTOCOL_VERSION,
        features: ['sample-provenance-v1'],
        version: '0.13.0',
        instance: 'smoke',
        root: '/smoke',
        initial_file: 'simulation.yaml',
        launcher: {
          path: '/smoke/vehicle_sil_launch',
          usable: true,
          problems: [],
          version: {
            vehicle_sil_launch: 1,
            vehicle_sil: '0.13.0',
            formats: {
              check: 2,
              run: 3,
              events: 4,
              describe: 1,
              test: 2,
              timeline: 2,
              connections: 1,
              control_metrics: 1,
            },
            features: ['control-server', 'initial-control-v1'],
          },
        },
        limits,
      });
    }
    if (req.method === 'GET' && path === 'api/configs') {
      return okOutcome({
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
      });
    }
    if (req.method === 'GET' && path === 'api/scenarios') {
      return okOutcome({
        file: 'simulation.yaml',
        directory: 'scenarios',
        found: true,
        scenarios: [],
        truncated: false,
      });
    }
    if (req.method === 'POST' && path === 'api/check') {
      return okOutcome({
        vehicle_sil_check: 2,
        ok: true,
        exit_code: 0,
        findings: [],
        participants: [],
        networks: [],
        scenario: null,
        variant: null,
      });
    }
    if (req.method === 'POST' && path === 'api/write') {
      const payload = (req.body ?? {}) as {
        writes?: Record<string, Record<string, number | boolean | string>>;
      };
      const writes = payload.writes ?? {};
      const peerEntries = Object.entries(writes);
      const isBusBatch = peerEntries.some(([, vars]) =>
        Object.keys(vars).some((k) => k.startsWith('ecu.bus.')),
      );
      if (isBusBatch) {
        for (const [peerName, vars] of peerEntries) {
          smoke.busWrites.push({ peer: peerName, writes: { ...vars } });
        }
      } else {
        for (const [peerName, vars] of peerEntries) {
          for (const [varName, val] of Object.entries(vars)) {
            smoke.writes.push({ ref: `${peerName}.${varName}`, value: val });
          }
        }
      }

      if (writes['E'] && Object.hasOwn(writes['E'], 'e.fault')) {
        return errOutcome(409, 'write-busy', 'too many writes');
      }
      if (writes['E'] && Object.hasOwn(writes['E'], 'e.throttle') && sliderGate !== null) {
        const gate = sliderGate;
        sliderGate = null;
        await gate;
      }

      const seq = ++nextSeq;
      const appliedAtMs = 100 + seq * 10;
      const peersQueued: Record<string, unknown> = {};
      const peersApplied: Record<string, unknown> = {};
      for (const [peerName, vars] of peerEntries) {
        peersQueued[peerName] = {
          state: 'queued',
          applied_at_ms: null,
          late: false,
          reason: null,
          applied_writes: 0,
          failed_write: null,
        };
        peersApplied[peerName] = {
          state: 'applied',
          applied_at_ms: appliedAtMs,
          late: false,
          reason: null,
          applied_writes: Object.keys(vars).length,
          failed_write: null,
        };
      }

      setTimeout(() => {
        emitWs({
          type: 'operation',
          stream_seq: ++streamSeq,
          run_id: 's1',
          seq,
          state: 'queued',
          done: false,
          peers: peersQueued,
        });
        setTimeout(() => {
          simMs = appliedAtMs;
          for (const [, vars] of peerEntries) {
            for (const [varName, val] of Object.entries(vars)) {
              if (typeof val === 'number' || typeof val === 'boolean') {
                liveValues[varName] = val;
              }
            }
          }
          emitWs({
            type: 'operation',
            stream_seq: ++streamSeq,
            run_id: 's1',
            seq,
            state: 'applied',
            done: true,
            peers: peersApplied,
          });
          pushAllWatches();
        }, 0);
      }, 0);

      return okOutcome({ run_id: 's1', operation: seq, all_queued: true });
    }
    return errOutcome(404, 'not-found', `unhandled ${req.method} ${path}`);
  };

  const http: HttpTransport = (req, done) => {
    void handleHttp(req).then(done);
  };

  return createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8765/',
    token: null,
    autoConnect: true,
    batchMs: 0,
    http,
    socket,
  });
}
