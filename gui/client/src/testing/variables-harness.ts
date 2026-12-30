// Shared internal test fixtures and delivery helpers for variables / binding / editor / momentary / waveform specs.
// Do not import from production code.
import { BATCH_MS } from '../connection';
import type { FakeSocket } from './fake-web-socket';
import { alreadyRunning, defaultRuntime, launcherAllowed, serverAllowed } from './front-harness';

const SEQUENCED_TYPES = new Set([
  'hello',
  'runtime',
  'allowed',
  'event',
  'synced',
  'session',
  'variables',
  'operation',
  'availability',
]);

/** Creates a wire-level variable descriptor with sensible defaults. */
export const makeVarDef = (name: string, fields: Record<string, unknown> = {}) => ({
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

/** Launcher state for a run waiting at the pre-step-0 hold. */
export const HOLDING_STATE = {
  seq: 5,
  rev: 5,
  phase: 'waiting',
  paused: true,
  holding: true,
  speed: 'max',
  pacing: 'not-paced',
  stop: { requests: 0, by: null },
  scenario: false,
  allowed: { write: { ok: true, reason: null, message: null, caution: null } },
  outside: [],
};

/** Launcher state for an active running simulation accepting writes. */
export const RUNNING_STATE = {
  seq: 5,
  rev: 5,
  phase: 'running',
  paused: false,
  paused_at_ms: null,
  holding: false,
  speed: 1,
  pacing: 'on-time',
  stop: { requests: 0, by: null },
  scenario: false,
  allowed: launcherAllowed(),
  outside: [],
};

export const makeVariablesSummary = (
  peers: readonly Record<string, unknown>[],
  state = 'ready',
  more: object = {},
) => {
  const defaultInitial =
    state === 'connecting'
      ? { state: 'pending' }
      : state === 'failed'
        ? { state: 'failed', code: 'ended', peer: null, reason: null }
        : { state: 'ready' };
  return {
    state,
    reason: null,
    initial: defaultInitial,
    peers: peers.map((p) => {
      const peerName = typeof p['name'] === 'string' && p['name'].length > 0 ? p['name'] : 'peer';
      const connected = typeof p['connected'] === 'boolean' ? p['connected'] : true;
      return {
        step0_eligible: true,
        incarnation: `inc-${peerName}`,
        connection_id: connected ? 1 : 0,
        ...p,
      };
    }),
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
    operations_open_omitted: 0,
    ...more,
  };
};

export const makeVarSession = (id: string | number = '1', more: object = {}) => ({
  id: String(id),
  state: 'running',
  launcher: {
    mode: 'cold',
    pid: typeof id === 'number' ? id : 1,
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
  ...more,
});

export const makeVarHello = (session: Record<string, unknown> | null, more: object = {}) => ({
  type: 'hello',
  vehicle_sil_gui: 7,
  version: '0.1.0',
  instance: 'x',
  runtime: defaultRuntime,
  allowed: serverAllowed(1, alreadyRunning),
  session,
  replay: null,
  features: ['sample-provenance-v1'],
  ...more,
});

export const makeSynced = (runId: string | number | null = '1') => ({
  type: 'synced',
  run_id: runId === null ? null : String(runId),
  last_seq: null,
});

export const makeValuesMsg = (
  watchId: number,
  simMs: number,
  paused: boolean,
  peers: Record<string, unknown>,
  runId: string | number = '1',
) => ({
  type: 'values',
  watch_id: watchId,
  run_id: String(runId),
  sim_ms: simMs,
  paused,
  peers,
});

export const makeOperationMsg = (
  seq: number,
  state: string,
  done: boolean,
  peerOverrides: Record<string, unknown> = {},
  runId: string | number = '1',
  peerName = 'Engine',
) => ({
  type: 'operation',
  run_id: String(runId),
  seq,
  state,
  done,
  peers: {
    [peerName]: {
      state,
      applied_at_ms: null,
      late: false,
      reason: null,
      ...peerOverrides,
    },
  },
});

export const makeStateEventMsg = (launcherState: object, runId: string | number = '1') => ({
  type: 'event',
  run_id: String(runId),
  event: {
    event: 'state',
    ...launcherState,
  },
});

export interface StreamDeliver {
  (...messages: unknown[]): Promise<void>;
  reset(): void;
}

/** Creates a batched WebSocket delivery helper that auto-assigns monotonic stream_seq values. */
export function createStreamDeliver(getSocket: () => FakeSocket): StreamDeliver {
  let nextStreamSeq = 1;
  const deliver = (async (...messages: unknown[]): Promise<void> => {
    for (const message of messages) {
      if (message && typeof message === 'object' && !('stream_seq' in message)) {
        const t = (message as { type?: string }).type;
        if (typeof t === 'string' && SEQUENCED_TYPES.has(t)) {
          getSocket().send({ ...(message as object), stream_seq: nextStreamSeq++ });
          continue;
        }
      }
      getSocket().send(message);
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
  }) as StreamDeliver;
  deliver.reset = () => {
    nextStreamSeq = 1;
  };
  return deliver;
}
