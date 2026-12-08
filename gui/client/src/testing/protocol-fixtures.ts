// Compact, composable TypeScript fixtures for all 61 canonical HTTP (37) and WebSocket (24) protocol scenarios.
// Used by Node and ChromiumHeadless unit tests without disk I/O or Python, and cross-checked against Python-generated
// OpenAPI 3.1 and Draft 2020-12 JSON Schemas in `protocol-contract.spec.ts`. Do not import from production code.

type JsonObject = Record<string, unknown>;

const INSTANCE = '0123456789abcdef';
const STARTED_AT = '2026-01-01T00:00:00.000Z';
const ENDED_AT = '2026-01-01T00:00:01.000Z';
const MODIFIED = '2026-01-01T00:00:00Z';
const CONFIG_STAMP = '69fa19546e708c4aa4bb9289490d1dca2f6100b687b288f7b33940e9e491587a';
const SAVED_STAMP = '3cb3a3585ceff9fd89bdea6e668b6cee810df2f19eefa07706df025ee16a356a';
const SIMULATION_YAML = [
  "# A configuration of the GUI server's tests",
  'vehicle_sil_simulation: 2',
  '',
  'networks:',
  '  - name: J1939_CAN',
  '    kind: can',
  'participants:',
  '  - name: Engine',
  '    command: [engine/vehicle_sil_engine_ecu]',
  '  - name: Dashboard',
  '    command: [dashboard/vehicle_sil_dashboard_ecu]',
  '  - name: Logger',
  '    command: [logger/can_logger, "{registry_uri}"]',
  '    describe: false',
  '    required: false',
  '',
].join('\n');

const LAUNCHER_FEATURES = [
  'events',
  'stdin-commands',
  'check-variables',
  'speed',
  'start-paused',
  'time-commands',
  'control-links',
  'scenario',
  'manual-participants',
  'scenario-wave',
  'scenario-motion-expect',
  'scenario-points-file',
  'timeline',
  'timeline-lines',
  'scenario-inputs',
  'network-names',
  'run-traffic',
  'j1939-nodes',
  'connect',
  'connections',
  'connect-counts',
  'state',
  'time-policy',
  'stdin-run-until',
  'request',
  'scenario-samples',
  'run-stop-at',
  'serve',
  'check-file-only',
  'serve-prepare',
  'control-metrics',
  'scenario-control',
  'scenario-time',
  'can-live',
] as const;

const CONTROL_SILKIT = { transport: 'silkit', wire_version: 2, wire_revision: 1 };

function makeAllowed(mode: 'idle' | 'starting' | 'running' = 'idle'): JsonObject {
  const ok = { ok: true, reason: null, message: null };
  const notRunning = {
    ok: false,
    reason: 'not-running',
    message: 'no simulation is running: there is nothing to stop',
  };
  const save = { ...ok, caution: null };
  if (mode === 'starting') {
    return {
      start: { ok: false, reason: 'starting', message: 'a simulation is starting' },
      stop: notRunning,
      force: notRunning,
      save,
    };
  }
  if (mode === 'running') {
    return {
      start: {
        ok: false,
        reason: 'already-running',
        message: 'a simulation is running: stop it and wait for it to end before starting another',
      },
      stop: ok,
      force: ok,
      save,
    };
  }
  return { start: ok, stop: notRunning, force: notRunning, save };
}

function makeRuntime(state: 'cold' | 'idle' | 'ready' | 'running' = 'cold'): JsonObject {
  if (state === 'cold') {
    return {
      mode: 'cold',
      state: 'cold',
      config: null,
      reason: 'launcher-unsupported',
      message:
        'this launcher was built without serve mode: running each simulation in its own launcher',
    };
  }
  return { mode: 'hot', state, config: 'simulation.yaml', reason: null, message: null };
}

function makeCanSummary(
  state: 'off' | 'waiting' | 'recording' | 'ended' = 'off',
  opts?: {
    reason?: string | null;
    networks?: string[];
    totalFrames?: number;
    keptFrames?: number;
    oldestSeq?: number | null;
    latestSeq?: number;
    ringLogBacked?: boolean;
  },
): JsonObject {
  return {
    state,
    reason: opts?.reason !== undefined ? opts.reason : state === 'off' ? 'not-requested' : null,
    networks: opts?.networks ?? [],
    total_frames: opts?.totalFrames ?? 0,
    kept_frames: opts?.keptFrames ?? 0,
    oldest_seq: opts?.oldestSeq ?? null,
    latest_seq: opts?.latestSeq ?? 0,
    ring_log_backed: opts?.ringLogBacked ?? false,
    dropped: {
      total: 0,
      queue: 0,
      stream: 0,
      untimed: 0,
      buffer: 0,
      by_network: {},
    },
  };
}

function makeVariablesOff(state: 'off' | 'ended' = 'off'): JsonObject {
  return {
    state,
    reason:
      state === 'off'
        ? 'this launcher was built without a control server, so the variables of the ECUs cannot be read'
        : null,
    peers: [],
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
    operations_open_omitted: 0,
  };
}

function makeEngineVariables(availability: 'active' | 'unknown' = 'active'): JsonObject[] {
  return [
    {
      name: 'ecu.connected',
      type: 'bool',
      role: 'input',
      writable: true,
      builtin: true,
      unit: '',
      min: null,
      max: null,
      step: null,
      description: 'on its buses',
      enum: null,
      availability: 'active',
    },
    {
      name: 'engine.demand',
      type: 'real',
      role: 'input',
      writable: true,
      builtin: false,
      unit: '%',
      min: 0.0,
      max: 100.0,
      step: null,
      description: 'requested level',
      enum: null,
      availability,
    },
    {
      name: 'engine.mode',
      type: 'enum',
      role: 'input',
      writable: true,
      builtin: false,
      unit: '',
      min: null,
      max: null,
      step: null,
      description: 'operating mode',
      enum: [
        { name: 'off', value: 0 },
        { name: 'on', value: 1 },
      ],
      availability: 'active',
    },
    {
      name: 'engine.speed',
      type: 'integer',
      role: 'output',
      writable: false,
      builtin: false,
      unit: 'rpm',
      min: null,
      max: null,
      step: null,
      description: 'engine speed',
      enum: null,
      availability,
    },
  ];
}

function makeDashboardVariables(): JsonObject[] {
  return [
    {
      name: 'ecu.connected',
      type: 'bool',
      role: 'input',
      writable: true,
      builtin: true,
      unit: '',
      min: null,
      max: null,
      step: null,
      description: 'on its buses',
      enum: null,
      availability: 'active',
    },
    {
      name: 'dashboard.engine_speed',
      type: 'integer',
      role: 'output',
      writable: false,
      builtin: false,
      unit: 'rpm',
      min: null,
      max: null,
      step: null,
      description: 'received speed',
      enum: null,
      availability: 'active',
    },
  ];
}

function makeVariablesReady(
  availability: 'active' | 'unknown' = 'active',
  operations: JsonObject[] = [],
): JsonObject {
  return {
    state: 'ready',
    reason: null,
    peers: [
      { name: 'Engine', connected: true, variables: makeEngineVariables(availability) },
      { name: 'Dashboard', connected: true, variables: makeDashboardVariables() },
    ],
    peers_omitted: 0,
    variables_omitted: 0,
    operations,
    operations_from_seq: 0,
    operations_open_omitted: 0,
  };
}

function makeCheckVariables(): JsonObject[] {
  return [
    {
      name: 'ecu.connected',
      type: 'bool',
      causality: 'input',
      unit: '',
      min: null,
      max: null,
      step: null,
      description: 'on its buses',
      items: [],
      builtin: true,
    },
    {
      name: 'engine.demand',
      type: 'real',
      causality: 'input',
      unit: '%',
      min: 0.0,
      max: 100.0,
      step: null,
      description: 'requested level',
      items: [],
      builtin: false,
    },
    {
      name: 'engine.mode',
      type: 'enum',
      causality: 'input',
      unit: '',
      min: null,
      max: null,
      step: null,
      description: 'operating mode',
      items: [
        { name: 'off', value: 0 },
        { name: 'on', value: 1 },
      ],
      builtin: false,
    },
    {
      name: 'engine.speed',
      type: 'integer',
      causality: 'output',
      unit: 'rpm',
      min: null,
      max: null,
      step: null,
      description: 'engine speed',
      items: [],
      builtin: false,
    },
  ];
}

function makeCheckParticipant(
  name: string,
  opts: {
    line: number;
    command: string[];
    describe?: boolean;
    required?: boolean;
    enabled?: boolean;
    manual?: boolean;
    role?: string;
    stepMs?: number | null;
    control?: JsonObject | null;
    variables?: JsonObject[] | null;
    address?: number;
  },
): JsonObject {
  const describe = opts.describe ?? true;
  const enabled = opts.enabled ?? true;
  const addr = opts.address ?? 0;
  return {
    name,
    line: opts.line,
    command: opts.command,
    describe,
    required: opts.required ?? true,
    enabled,
    manual: opts.manual ?? false,
    role: opts.role ?? (describe ? 'ecu' : 'tool'),
    step_ms: opts.stepMs ?? null,
    status: !enabled ? 'disabled' : describe ? 'described' : 'not-checked',
    reported:
      enabled && describe
        ? {
            vehicle_sil: '<version>',
            name,
            step_ns: 10_000_000,
            networks: [
              {
                name: 'J1939_CAN',
                kind: 'can',
                use: 'j1939',
                nodes: [
                  {
                    address: addr,
                    j1939_name: `0x00000000FE00000${addr + 1}`,
                    arbitrary_address_capable: false,
                  },
                ],
                mac: null,
              },
            ],
          }
        : null,
    variables:
      opts.variables !== undefined
        ? opts.variables
        : enabled && describe
          ? makeCheckVariables()
          : null,
    control:
      opts.control !== undefined ? opts.control : enabled && describe ? CONTROL_SILKIT : null,
    network_map: {},
    j1939_nodes: [],
  };
}

function makeStandardCheck(opts?: {
  file?: string;
  result?: 'passed' | 'failed';
  errors?: number;
  warnings?: number;
  notes?: number;
  stopAtMs?: number | null;
  timeStepMs?: number;
  disable?: string[];
  manual?: string[];
  participants?: JsonObject[];
  networks?: JsonObject[];
  findings?: JsonObject[];
  scenario?: JsonObject | null;
  timeLock?: JsonObject | null;
  commands?: string | null;
}): JsonObject {
  const file = opts?.file ?? 'simulation.yaml';
  const disabled = new Set(opts?.disable ?? []);
  const manual = new Set(opts?.manual ?? []);
  const participants = opts?.participants ?? [
    makeCheckParticipant('Engine', {
      line: 9,
      command: ['engine/vehicle_sil_engine_ecu'],
      enabled: !disabled.has('Engine'),
      manual: manual.has('Engine'),
      address: 0,
    }),
    makeCheckParticipant('Dashboard', {
      line: 11,
      command: ['dashboard/vehicle_sil_dashboard_ecu'],
      enabled: !disabled.has('Dashboard'),
      manual: manual.has('Dashboard'),
      address: 1,
    }),
    makeCheckParticipant('Logger', {
      line: 13,
      command: ['logger/can_logger', '{registry_uri}'],
      describe: false,
      required: false,
      enabled: !disabled.has('Logger'),
      manual: manual.has('Logger'),
    }),
  ];
  const networks = opts?.networks ?? [
    {
      name: 'J1939_CAN',
      kind: 'can',
      line: 5,
      participants: participants.filter((p) => p['enabled'] && p['describe']).map((p) => p['name']),
      outside: null,
    },
  ];
  const findings = opts?.findings ?? [
    {
      severity: 'note',
      code: 'not-checked',
      file,
      line: 13,
      participant: 'Logger',
      network: null,
      message: "participant 'Logger': not checked (describe: false)",
      detail: null,
    },
  ];
  return {
    vehicle_sil_check: 2,
    vehicle_sil: '<version>',
    file,
    file_sha256: CONFIG_STAMP,
    hot_eligibility: { eligible: true, reason: null, message: null },
    result: opts?.result ?? 'passed',
    strict: false,
    errors: opts?.errors ?? 0,
    warnings: opts?.warnings ?? 0,
    notes: opts?.notes ?? findings.filter((f) => f['severity'] === 'note').length,
    stop_at_ms: opts?.stopAtMs ?? null,
    time_step_ms: opts?.timeStepMs ?? 5,
    start_timeout_ms: 30_000,
    stop_timeout_ms: 10_000,
    registry_uri: null,
    commands: opts?.commands ?? null,
    participants,
    networks,
    findings,
    scenario: opts?.scenario ?? null,
    time_lock: opts?.timeLock ?? { locked: false, reason: null },
  };
}

function makeLauncherState(opts?: {
  rev?: number;
  seq?: number;
  phase?: string;
  paused?: boolean;
  pausedAtMs?: number | null;
  speed?: number | 'max';
  pacing?: string;
  scenario?: boolean;
  stopRequests?: number;
  stopBy?: string | null;
}): JsonObject {
  const paused = opts?.paused ?? false;
  const ok = { ok: true, reason: null, message: null, caution: null };
  const notPaused = { ok: false, reason: 'not-paused', message: 'not paused', caution: null };
  const alreadyPaused = { ok: false, reason: 'paused', message: 'already paused', caution: null };
  return {
    rev: opts?.rev ?? 1,
    seq: opts?.seq ?? 10,
    phase: opts?.phase ?? 'running',
    paused,
    paused_at_ms: opts?.pausedAtMs ?? (paused ? 0 : null),
    holding: false,
    speed: opts?.speed ?? 'max',
    pacing: opts?.pacing ?? (opts?.speed === 1 ? 'on-time' : 'not-paced'),
    stop: { requests: opts?.stopRequests ?? 0, by: opts?.stopBy ?? null },
    scenario: opts?.scenario ?? false,
    handed_over: false,
    scenario_over_at_ms: null,
    outside: [],
    allowed: {
      pause: paused ? alreadyPaused : ok,
      resume: paused ? ok : notPaused,
      step: { ...(paused ? ok : notPaused), min_ms: 1, max_ms: 1_000_000_000_000 },
      run_until: paused ? ok : notPaused,
      speed: { ...ok, min: 1e-6, max: 1_000_000.0 },
      stop: ok,
      write: ok,
    },
  };
}

function makeStateEvent(seq: number, opts?: Parameters<typeof makeLauncherState>[0]): JsonObject {
  const ls = makeLauncherState({ ...opts, seq });
  const { seq: _s, ...rest } = ls;
  void _s;
  return { event: 'state', seq, t_ms: seq * 10, run: '1', ...rest };
}

function makeParticipantSummary(
  name: string,
  state: string,
  opts?: {
    pid?: number | null;
    exitCode?: number | null;
    signal?: string | null;
    manual?: boolean;
    omittedFields?: string[];
    controlLink?: JsonObject | null;
    message?: unknown;
  },
): JsonObject {
  const out: JsonObject = {
    name,
    state,
    pid: opts?.pid !== undefined ? opts.pid : state === 'disabled' ? null : 10002,
    exit_code: opts?.exitCode !== undefined ? opts.exitCode : state === 'ended' ? 0 : null,
    signal: opts?.signal ?? null,
    message: opts?.message ?? null,
    control_link: opts?.controlLink !== undefined ? opts.controlLink : null,
  };
  if (opts?.manual) {
    out['command'] = ['dashboard/vehicle_sil_dashboard_ecu', '--name', 'Dashboard'];
    out['working_directory'] = '/path/to/root';
    out['command_line'] = 'dashboard/vehicle_sil_dashboard_ecu --name Dashboard';
  }
  if (opts?.omittedFields && opts.omittedFields.length > 0) {
    out['omitted_fields'] = opts.omittedFields;
  }
  return out;
}

function makeResultParticipant(
  name: string,
  state: string,
  opts?: {
    enabled?: boolean;
    ended?: string;
    exitCode?: number | null;
    controlLink?: JsonObject | null;
    log?: string | null;
  },
): JsonObject {
  return {
    name,
    required: name !== 'Logger',
    enabled: opts?.enabled ?? state !== 'disabled',
    ended:
      opts?.ended ??
      (state === 'joined' ? 'still_running' : state === 'disabled' ? 'disabled' : 'exited'),
    exit_code: opts?.exitCode !== undefined ? opts.exitCode : state === 'ended' ? 0 : null,
    signal: null,
    for_network: null,
    log: opts?.log !== undefined ? opts.log : null,
    control_link: opts?.controlLink !== undefined ? opts.controlLink : null,
  };
}

/** The check of a run result: the check without participants and networks (as the launcher writes it). */
function runCheck(check: JsonObject | null): JsonObject | null {
  if (check === null) return null;
  const rest = { ...check };
  delete rest['participants'];
  delete rest['networks'];
  return rest;
}

function makeRunResult(opts?: {
  file?: string;
  result?: 'passed' | 'failed' | 'stopped';
  end?: string;
  ok?: boolean;
  interruptedBy?: string | null;
  message?: string;
  stopAtMs?: number | null;
  timing?: JsonObject | null;
  participants?: JsonObject[];
  findings?: JsonObject[];
  check?: JsonObject | null;
  scenario?: JsonObject | null;
  withTraffic?: boolean;
  timeline?: string | null;
}): JsonObject {
  const file = opts?.file ?? 'simulation.yaml';
  const result = opts?.result ?? 'passed';
  const ok = opts?.ok ?? result === 'passed';
  const findings = opts?.findings ?? [];
  const res: JsonObject = {
    vehicle_sil_run: 3,
    vehicle_sil: '<version>',
    file,
    result,
    end: opts?.end ?? (result === 'stopped' ? 'stopped' : 'completed'),
    ok,
    strict: false,
    stop_at_ms: opts?.stopAtMs ?? 1000,
    registry_uri: 'silkit://127.0.0.1:8510',
    message:
      opts?.message ?? (ok ? 'The run reached its end without errors' : 'A participant failed'),
    errors: findings.filter((f) => f['severity'] === 'error').length,
    warnings: findings.filter((f) => f['severity'] === 'warning').length,
    notes: findings.filter((f) => f['severity'] === 'note').length,
    simulation: 'ended',
    interrupted_by: opts?.interruptedBy ?? null,
    timing: opts?.timing ?? null,
    outside: [],
    participants: opts?.participants ?? [
      makeResultParticipant('Engine', 'ended'),
      makeResultParticipant('Dashboard', 'ended'),
      makeResultParticipant('Logger', 'ended'),
    ],
    findings,
    check: runCheck(
      opts?.check !== undefined
        ? opts.check
        : makeStandardCheck({ file, stopAtMs: opts?.stopAtMs ?? 1000 }),
    ),
    scenario: opts?.scenario ?? null,
    timeline: opts?.timeline ?? null,
  };
  if (opts?.withTraffic) {
    res['traffic'] = {
      networks: [
        {
          name: 'J1939_CAN',
          kind: 'can',
          counted: 2,
          delivered: true,
          senders: 1,
          receivers: 1,
          unplaced: [],
          participants: [
            { name: 'Engine', counted: true, frames_sent: 11, frames_received: 0 },
            { name: 'Dashboard', counted: true, frames_sent: 0, frames_received: 11 },
          ],
        },
      ],
      unplaced: [{ participant: 'Logger', reason: 'no_control_link' }],
    };
  }
  return res;
}

function makeSessionSummary(opts?: {
  id?: string;
  file?: string;
  state?: 'running' | 'ended';
  phase?: string;
  stop?: 'none' | 'requested' | 'forced';
  disable?: string[];
  manual?: string[];
  speed?: number | 'max' | null;
  startPaused?: boolean;
  lastSeq?: number;
  simMs?: number;
  check?: JsonObject | null;
  participants?: JsonObject[];
  findings?: JsonObject[];
  findingsOmitted?: number;
  result?: JsonObject | null;
  log?: JsonObject;
  problems?: JsonObject[];
  scenario?: JsonObject | null;
  timelineUrl?: string | null;
  intent?: JsonObject;
  lastCommand?: JsonObject | null;
  launcherState?: JsonObject | null;
  includeVariables?: boolean;
  variables?: JsonObject;
  can?: JsonObject;
  exitCode?: number | null;
  allowedMode?: 'idle' | 'starting' | 'running';
}): JsonObject {
  const state = opts?.state ?? 'ended';
  const running = state === 'running';
  const lastSeq = opts?.lastSeq ?? 20;
  const file = opts?.file ?? 'simulation.yaml';
  const intent: JsonObject = { ...(opts?.intent ?? {}) };
  if (opts?.disable && opts.disable.length > 0 && intent['disable'] === undefined) {
    intent['disable'] = opts.disable;
  }
  if (opts?.manual && opts.manual.length > 0 && intent['manual'] === undefined) {
    intent['manual'] = opts.manual;
  }
  if (opts?.startPaused && intent['start_paused'] === undefined) {
    intent['start_paused'] = true;
  }
  const summary: JsonObject = {
    id: opts?.id ?? '1',
    run_t0_ms: 0,
    file,
    speed: opts?.speed ?? null,
    intent,
    started_at: STARTED_AT,
    ended_at: running ? null : ENDED_AT,
    state,
    launcher: {
      pid: 10001,
      running,
      exit_code: opts?.exitCode !== undefined ? opts.exitCode : running ? null : 0,
      signal: null,
      silent_s: null,
      mode: 'cold',
      process_alive: running,
    },
    stop: opts?.stop ?? 'none',
    phase: opts?.phase ?? (running ? 'running' : 'ended'),
    last_seq: lastSeq,
    last_t_ms: lastSeq * 10,
    time:
      lastSeq > 0
        ? {
            event: 'time',
            seq: Math.max(1, lastSeq - 2),
            t_ms: Math.max(10, (lastSeq - 2) * 10),
            sim_ms: opts?.simMs ?? (running ? 0 : 1000),
            actual_speed: null,
            late_steps: 0,
            max_late_ms: 0,
            slipped_ms: 0,
            late_ms: 0,
          }
        : null,
    check:
      opts?.check !== undefined
        ? opts.check
        : makeStandardCheck({ file, stopAtMs: running ? null : 1000 }),
    registry:
      lastSeq > 0 ? { event: 'registry', seq: 3, t_ms: 30, uri: 'silkit://127.0.0.1:8510' } : null,
    participants: opts?.participants ?? [
      makeParticipantSummary('Engine', running ? 'joined' : 'ended'),
      makeParticipantSummary('Dashboard', running ? 'joined' : 'ended'),
      makeParticipantSummary('Logger', running ? 'started' : 'ended'),
    ],
    participants_omitted: 0,
    findings: opts?.findings ?? [],
    findings_omitted: opts?.findingsOmitted ?? 0,
    result: opts?.result !== undefined ? opts.result : running ? null : makeRunResult({ file }),
    log: opts?.log ?? {
      vehicle_sil_launch: { kept: 2, dropped: 0 },
      Dashboard: { kept: 2, dropped: 0 },
    },
    problems: opts?.problems ?? [],
    problems_omitted: 0,
    scenario: opts?.scenario ?? null,
    timeline_url: opts?.timelineUrl ?? null,
    last_command: opts?.lastCommand ?? null,
    launcher_state:
      opts?.launcherState !== undefined
        ? opts.launcherState
        : makeLauncherState({ phase: running ? 'running' : 'ended', seq: lastSeq - 1 }),
    allowed: makeAllowed(opts?.allowedMode ?? (running ? 'running' : 'idle')),
    can: opts?.can ?? makeCanSummary('off'),
  };
  if (opts?.includeVariables) {
    summary['variables'] = opts.variables ?? makeVariablesOff(running ? 'off' : 'ended');
  }
  return summary;
}

function makeHello(opts?: {
  streamSeq?: number;
  session?: JsonObject | null;
  allowedMode?: 'idle' | 'starting' | 'running';
  replay?: JsonObject | null;
  runtime?: JsonObject;
}): JsonObject {
  return {
    type: 'hello',
    vehicle_sil_gui: 5,
    version: '<version>',
    instance: INSTANCE,
    stream_seq: opts?.streamSeq ?? 0,
    session: opts?.session ?? null,
    allowed: makeAllowed(opts?.allowedMode ?? 'idle'),
    replay: opts?.replay ?? null,
    runtime: opts?.runtime ?? makeRuntime('cold'),
  };
}

function httpEx(
  description: string,
  method: string,
  path: string,
  status: number,
  response: unknown,
  body?: unknown,
): JsonObject {
  const request: JsonObject = { method, path };
  if (body !== undefined) request['body'] = body;
  return { description, request, status, response };
}

function wsEx(description: string, client: unknown[], server: unknown[]): JsonObject {
  return { description, client, server };
}

function makeErrorBody(code: string, message: string, detail: unknown = null): JsonObject {
  return { error: { code, message, detail } };
}

function makeTimelineResponse(): JsonObject {
  return {
    vehicle_sil_timeline: 3,
    vehicle_sil: '<version>',
    file: 'simulation.yaml',
    variant: null,
    params: [],
    time_step_ms: 5,
    scenario: {
      file: 'scenarios/fails.yaml',
      name: 'speed too high',
      status: 'failed',
      over_at_ms: 101,
      end_ms: null,
    },
    recorded_to_ms: 100,
    variables: [
      {
        name: 'Engine.engine.demand',
        participant: 'Engine',
        type: 'real',
        causality: 'input',
        unit: '%',
        min: 0,
        max: 100,
        items: [],
        ecu_step_ms: 10,
        written: true,
        watched: false,
      },
      {
        name: 'Engine.engine.speed',
        participant: 'Engine',
        type: 'integer',
        causality: 'output',
        unit: 'rpm',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
    ],
    steps: [
      {
        index: 1,
        line: 5,
        kind: 'set',
        text: 'set Engine.engine.demand = 50',
        status: 'passed',
        start_ms: 0,
        at_ms: 0,
        end_ms: 0,
        code: null,
        message: null,
        lines: [0],
        watch: null,
        failure: null,
      },
      {
        index: 2,
        line: 7,
        kind: 'expect',
        text: 'expect Engine.engine.speed ge 5000',
        status: 'failed',
        start_ms: 100,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        message: 'not true at 100 ms: Engine.engine.speed ge 5000, but it was 550',
        lines: [],
        watch: {
          mode: 'at',
          from_ms: 100,
          to_ms: null,
          conditions: [
            {
              variable: 'Engine.engine.speed',
              compare: [{ op: 'ge', value: 5000, tolerance: null }],
            },
          ],
        },
        failure: {
          at_ms: 100,
          code: 'scenario-failed',
          conditions: [
            {
              condition: 0,
              variable: 'Engine.engine.speed',
              expected: [{ op: 'ge', value: 5000, tolerance: null }],
              actual: 550,
              sample_ms: 100,
            },
          ],
          writes: [],
          write: null,
        },
      },
      {
        index: 3,
        line: 9,
        kind: 'expect',
        text: 'expect Engine.engine.speed eq 0',
        status: 'not_run',
        start_ms: null,
        at_ms: null,
        end_ms: null,
        code: null,
        message: null,
        lines: [],
        watch: {
          mode: 'at',
          from_ms: null,
          to_ms: null,
          conditions: [
            {
              variable: 'Engine.engine.speed',
              compare: [{ op: 'eq', value: 0, tolerance: null }],
            },
          ],
        },
        failure: null,
      },
    ],
    series: [
      {
        variable: 'Engine.engine.demand',
        source: 'written',
        encoding: 'all',
        columns: ['at_ms', 'value'],
        samples: null,
        first_ms: null,
        last_ms: null,
        not_applied_from: null,
        points: [[0, 50]],
      },
      {
        variable: 'Engine.engine.speed',
        source: 'sampled',
        encoding: 'changes',
        columns: ['at_ms', 'value'],
        samples: 11,
        first_ms: 0,
        last_ms: 100,
        not_applied_from: null,
        points: [
          [0, 50],
          [50, 300],
          [100, 550],
        ],
      },
    ],
    lines: [
      {
        variable: 'Engine.engine.demand',
        kind: 'set',
        line: 5,
        step: 1,
        from_ms: 0,
        to_ms: 0,
        base: 50,
        base_source: 'written',
        shape: null,
        text: 'Engine.engine.demand = 50',
      },
    ],
    findings: [],
    limits: { points_per_series: 100_000, points_total: 1_000_000, dropped: [] },
  };
}

/** Builds a sequential WebSocket stream with monotonic `stream_seq` and `event.seq`. */
function makeWsRun(opts: {
  description: string;
  file?: string;
  extraEvents?: (nextEv: (kind: string, fields: JsonObject) => JsonObject) => JsonObject[];
  extraMessages?: (nextStreamSeq: () => number) => JsonObject[];
  finalSession: JsonObject;
  check?: JsonObject;
  initialSession?: JsonObject;
  resultEvent?: JsonObject | null;
  includeInitialLogs?: boolean;
}): JsonObject {
  const file = opts.file ?? 'simulation.yaml';
  let sseq = 0;
  let evSeq = 0;
  const nextStreamSeq = () => ++sseq;
  const nextEv = (kind: string, fields: JsonObject): JsonObject => {
    const seq = ++evSeq;
    return {
      type: 'event',
      stream_seq: nextStreamSeq(),
      run_id: '1',
      event: { event: kind, seq, t_ms: seq * 10, run: '1', ...fields },
    };
  };
  const check = opts.check ?? makeStandardCheck({ file, stopAtMs: 1000 });
  const initSession =
    opts.initialSession ??
    makeSessionSummary({
      file,
      state: 'running',
      phase: 'starting',
      lastSeq: 0,
      simMs: 0,
      check: null,
      participants: [],
      result: null,
      log: {},
      launcherState: null,
    });
  const server: JsonObject[] = [
    makeHello({ streamSeq: 0, session: null }),
    { type: 'synced', stream_seq: 0, run_id: null, last_seq: null },
    {
      type: 'allowed',
      stream_seq: nextStreamSeq(),
      run_id: null,
      allowed: makeAllowed('starting'),
    },
    { type: 'session', stream_seq: nextStreamSeq(), session: initSession },
    {
      type: 'variables',
      stream_seq: nextStreamSeq(),
      run_id: '1',
      variables: makeVariablesOff('off'),
    },
    nextEv('run_start', { id: 1 }),
    nextEv('check', { check }),
    nextEv('registry', { uri: 'silkit://127.0.0.1:8510' }),
    nextEv('participant', {
      name: 'Engine',
      state: 'started',
      pid: 10002,
      command: ['engine/vehicle_sil_engine_ecu'],
      log: null,
    }),
    nextEv('participant', { name: 'Engine', state: 'joined', pid: 10002 }),
    nextEv('control_link', { name: 'Engine', state: 'connected', variables: 4 }),
    nextEv('phase', { phase: 'running' }),
    {
      type: 'event',
      stream_seq: nextStreamSeq(),
      run_id: '1',
      event: makeStateEvent(++evSeq, { rev: 1, phase: 'running', paused: false, speed: 'max' }),
    },
  ];
  if (opts.includeInitialLogs !== false) {
    server.push(
      nextEv('log', {
        source: 'Dashboard',
        line: 't=0 ms engine speed 0 rpm (0 messages)',
        colour: 'cyan',
      }),
      nextEv('time', {
        sim_ms: 1000,
        actual_speed: null,
        late_steps: 0,
        max_late_ms: 0,
        slipped_ms: 0,
        late_ms: 0,
      }),
    );
  }
  if (opts.extraEvents) {
    server.push(...opts.extraEvents(nextEv));
  }
  if (opts.extraMessages) {
    server.push(...opts.extraMessages(nextStreamSeq));
  }
  if (opts.resultEvent !== null) {
    server.push(
      nextEv('phase', { phase: 'ended' }),
      {
        type: 'event',
        stream_seq: nextStreamSeq(),
        run_id: '1',
        event: makeStateEvent(++evSeq, { rev: 2, phase: 'ended', paused: false, speed: 'max' }),
      },
      opts.resultEvent ??
        nextEv('result', {
          launcher_ends: true,
          status: {
            state: 'idle',
            runs: 1,
            eligibility: { eligible: true, reason: null, message: null },
          },
          result: opts.finalSession['result'] ?? makeRunResult({ file, check }),
        }),
    );
  }
  server.push({ type: 'session', stream_seq: nextStreamSeq(), session: opts.finalSession });
  return wsEx(opts.description, [{ type: 'auth', token: '<token>' }], server);
}

/** Builds all 60 canonical HTTP (37) and WebSocket (23) protocol examples in memory. */
export function buildProtocolExamples(): Map<string, unknown> {
  const passCheck = makeStandardCheck({ file: 'simulation.yaml', stopAtMs: 1000 });
  const passResult = makeRunResult({
    file: 'simulation.yaml',
    stopAtMs: 1000,
    check: passCheck,
    withTraffic: true,
  });
  const passSessionEnded = makeSessionSummary({
    file: 'simulation.yaml',
    state: 'ended',
    check: passCheck,
    participants: [
      makeParticipantSummary('Engine', 'ended', {
        controlLink: { state: 'connected', variables: 4, version: null, late_messages: null },
      }),
      makeParticipantSummary('Dashboard', 'ended'),
      makeParticipantSummary('Logger', 'ended'),
    ],
    result: passResult,
  });

  const runningCheck = makeStandardCheck({ file: 'ignore-stop.yaml', stopAtMs: null });
  const runningSession = makeSessionSummary({
    file: 'ignore-stop.yaml',
    state: 'running',
    check: runningCheck,
    result: null,
  });

  const checkFailedFinding = {
    severity: 'error',
    code: 'step-mismatch',
    file: 'check-error.yaml',
    line: 11,
    participant: 'Engine',
    network: null,
    message:
      "participant 'Engine': step_ms is 20, but the executable's step is 10 ms: write step_ms: 10, or remove step_ms",
    detail: null,
  };
  const checkFailedObj = makeStandardCheck({
    file: 'check-error.yaml',
    result: 'failed',
    errors: 1,
    notes: 1,
    findings: [
      checkFailedFinding,
      {
        severity: 'note',
        code: 'not-checked',
        file: 'check-error.yaml',
        line: 14,
        participant: 'Logger',
        network: null,
        message: "participant 'Logger': not checked (describe: false)",
        detail: null,
      },
    ],
  });

  const connectCheck = makeStandardCheck({
    file: 'connect.yaml',
    stopAtMs: 1000,
    warnings: 1,
    notes: 1,
    participants: [
      makeCheckParticipant('Engine', {
        line: 14,
        command: ['engine/vehicle_sil_engine_ecu'],
        address: 0,
      }),
      makeCheckParticipant('Dashboard', {
        line: 16,
        command: ['dashboard/vehicle_sil_dashboard_ecu'],
        address: 1,
      }),
    ],
    networks: [
      {
        name: 'J1939_CAN',
        kind: 'can',
        line: 5,
        participants: ['Engine', 'Dashboard'],
        outside: null,
      },
      {
        name: 'ETH_EXT',
        kind: 'ethernet',
        line: 8,
        participants: ['Engine'],
        outside: { backend: 'packet', target: 'fake0' },
      },
    ],
    findings: [
      {
        severity: 'warning',
        code: 'outside-speed-set',
        file: 'connect.yaml',
        line: 8,
        participant: null,
        network: 'ETH_EXT',
        message: 'ETH_EXT is connected outside: the run keeps real time (speed 1)',
        detail: null,
      },
    ],
    timeLock: { locked: true, because: ['ETH_EXT'] },
  });

  const scenarioCheckObj = makeStandardCheck({
    file: 'simulation.yaml',
    scenario: {
      file: 'scenarios/throttle.yaml',
      name: 'throttle up',
      steps: 2,
      end_ms: 500,
      inputs: ['Engine.engine.demand'],
      lines: [5, 7],
    },
  });

  const scenarioRunSteps = [
    {
      index: 1,
      line: 5,
      kind: 'set',
      text: 'set Engine.engine.demand = 50',
      status: 'passed',
      start_ms: 0,
      at_ms: 0,
      end_ms: 0,
      code: null,
      message: null,
    },
    {
      index: 2,
      line: 7,
      kind: 'expect',
      text: 'expect Engine.engine.speed ge 5000',
      status: 'failed',
      start_ms: 100,
      at_ms: 100,
      end_ms: 100,
      code: 'scenario-failed',
      message: 'not true at 100 ms: Engine.engine.speed ge 5000, but it was 550',
    },
    {
      index: 3,
      line: 9,
      kind: 'expect',
      text: 'expect Engine.engine.speed eq 0',
      status: 'not_run',
      start_ms: null,
      at_ms: null,
      end_ms: null,
      code: null,
      message: null,
    },
  ];
  const scenarioResult = makeRunResult({
    file: 'simulation.yaml',
    result: 'failed',
    ok: false,
    message: 'scenario failed at step 2',
    findings: [
      {
        severity: 'error',
        code: 'scenario-failed',
        file: 'scenarios/fails.yaml',
        line: 7,
        participant: null,
        network: null,
        message: 'not true at 100 ms: Engine.engine.speed ge 5000, but it was 550',
        detail: null,
      },
    ],
    scenario: {
      file: 'scenarios/fails.yaml',
      name: 'speed too high',
      status: 'failed',
      over_at_ms: 101,
      end_ms: null,
      steps: scenarioRunSteps,
    },
    timeline: '/path/to/vehicle-sil-gui-timelines/run.timeline.json',
  });

  const controlTroubleCheck = makeStandardCheck({
    file: 'control-trouble.yaml',
    stopAtMs: 1000,
    participants: [
      makeCheckParticipant('Engine', {
        line: 9,
        command: ['engine/ecu'],
        control: CONTROL_SILKIT,
        address: 0,
      }),
      makeCheckParticipant('Dashboard', {
        line: 11,
        command: ['dash/ecu'],
        control: CONTROL_SILKIT,
        address: 1,
      }),
      makeCheckParticipant('Gauge', {
        line: 13,
        command: ['gauge/ecu'],
        control: null,
        address: 2,
      }),
      makeCheckParticipant('Logger', {
        line: 15,
        command: ['logger/can_logger'],
        describe: false,
        required: false,
        control: null,
      }),
    ],
    findings: [
      {
        severity: 'note',
        code: 'control-link-not-offered',
        file: 'control-trouble.yaml',
        line: 13,
        participant: 'Gauge',
        network: null,
        message: "participant 'Gauge': does not offer variables",
        detail: null,
      },
    ],
  });

  const clNoHello = { state: 'no_hello', variables: null, version: null, late_messages: 0 };
  const clMismatch = { state: 'version_mismatch', variables: null, version: 1, late_messages: 0 };
  const clNotOffered = { state: 'not_offered', variables: null, version: null, late_messages: 0 };
  const clNone = { state: 'none', variables: null, version: null, late_messages: 0 };

  const entries: [string, unknown][] = [
    // -------------------------------------------------------------- 37 HTTP examples
    [
      'app',
      httpEx('The server, the launcher it found, and the limits.', 'GET', 'api/app', 200, {
        vehicle_sil_gui: 5,
        version: '<version>',
        instance: INSTANCE,
        root: '/path/to/root',
        initial_file: null,
        launcher: {
          path: '/path/to/vehicle_sil_launch',
          usable: true,
          problems: [],
          version: {
            vehicle_sil_launch: 1,
            vehicle_sil: '<version>',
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
            features: [...LAUNCHER_FEATURES],
          },
        },
        variables: {
          available: false,
          reason:
            'this launcher was built without a control server, so the variables of the ECUs cannot be read',
        },
        limits: {
          log_lines_per_source: 2000,
          check_timeout_s: 120,
          speed_min: 1e-6,
          speed_max: 1_000_000.0,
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
        },
      }),
    ],
    [
      'configs',
      httpEx('The configuration files under the root.', 'GET', 'api/configs', 200, {
        root: '/path/to/root',
        files: [
          { path: 'bad-lines.yaml', modified: MODIFIED, size: 542, simulation: true },
          { path: 'check-error.yaml', modified: MODIFIED, size: 597, simulation: true },
          { path: 'connect.yaml', modified: MODIFIED, size: 633, simulation: true },
          { path: 'forever.yaml', modified: MODIFIED, size: 551, simulation: true },
          { path: 'participant-crash.yaml', modified: MODIFIED, size: 560, simulation: true },
          { path: 'simulation.yaml', modified: MODIFIED, size: 538, simulation: true },
        ],
        truncated: false,
      }),
    ],
    [
      'prepare',
      httpEx(
        'Warm up the persistent runtime for a configuration when eligible.',
        'POST',
        'api/prepare',
        200,
        { instance: INSTANCE },
        { file: 'simulation.yaml' },
      ),
    ],
    [
      'check-passed',
      httpEx(
        'A check that passed.',
        'POST',
        'api/check',
        200,
        {
          file: 'simulation.yaml',
          disable: [],
          manual: [],
          scenario: null,
          exit_code: 0,
          check: makeStandardCheck({ file: 'simulation.yaml' }),
        },
        { file: 'simulation.yaml', disable: [] },
      ),
    ],
    [
      'check-disabled',
      httpEx(
        'A check with one participant left out.',
        'POST',
        'api/check',
        200,
        {
          file: 'simulation.yaml',
          disable: ['Dashboard'],
          manual: [],
          scenario: null,
          exit_code: 0,
          check: makeStandardCheck({ file: 'simulation.yaml', disable: ['Dashboard'] }),
        },
        { file: 'simulation.yaml', disable: ['Dashboard'] },
      ),
    ],
    [
      'check-failed',
      httpEx(
        'A check that found an error (still status 200: the check ran).',
        'POST',
        'api/check',
        200,
        {
          file: 'check-error.yaml',
          disable: [],
          manual: [],
          scenario: null,
          exit_code: 1,
          check: checkFailedObj,
        },
        { file: 'check-error.yaml', disable: [] },
      ),
    ],
    [
      'check-manual',
      httpEx(
        'A check with one participant that the user starts (manual).',
        'POST',
        'api/check',
        200,
        {
          file: 'simulation.yaml',
          disable: [],
          manual: ['Dashboard'],
          scenario: null,
          exit_code: 0,
          check: makeStandardCheck({ file: 'simulation.yaml', manual: ['Dashboard'] }),
        },
        { file: 'simulation.yaml', disable: [], manual: ['Dashboard'] },
      ),
    ],
    [
      'check-scenario',
      httpEx(
        'A check with a scenario.',
        'POST',
        'api/check',
        200,
        {
          file: 'simulation.yaml',
          disable: [],
          manual: [],
          scenario: 'scenarios/throttle.yaml',
          exit_code: 0,
          check: scenarioCheckObj,
        },
        { file: 'simulation.yaml', disable: [], scenario: 'scenarios/throttle.yaml' },
      ),
    ],
    [
      'check-connect',
      httpEx(
        'A check with ETH_EXT connected to a listed target.',
        'POST',
        'api/check',
        200,
        {
          file: 'connect.yaml',
          disable: [],
          manual: [],
          scenario: null,
          exit_code: 0,
          check: connectCheck,
        },
        { file: 'connect.yaml', connect: { ETH_EXT: 'fake0' }, stop_at_ms: 1000 },
      ),
    ],
    [
      'check-text',
      httpEx(
        'A check of an unsaved text of simulation.yaml.',
        'POST',
        'api/check',
        200,
        {
          file: 'simulation.yaml',
          disable: [],
          manual: [],
          scenario: null,
          exit_code: 0,
          check: makeStandardCheck({ file: 'simulation.yaml', commands: 'same' }),
        },
        { file: 'simulation.yaml', text: `${SIMULATION_YAML}# edited on the screen\n` },
      ),
    ],
    [
      'describe',
      httpEx(
        'Describe the executables of the saved file again.',
        'POST',
        'api/describe',
        200,
        {
          file: 'simulation.yaml',
          variant: null,
          exit_code: 0,
          check: makeStandardCheck({ file: 'simulation.yaml' }),
        },
        { file: 'simulation.yaml' },
      ),
    ],
    [
      'config',
      httpEx(
        'The text of a configuration file as it is saved.',
        'GET',
        'api/config?file=simulation.yaml',
        200,
        {
          file: 'simulation.yaml',
          text: SIMULATION_YAML,
          stamp: CONFIG_STAMP,
        },
      ),
    ],
    [
      'save-config',
      httpEx(
        'Save an edited text of simulation.yaml with its stamp.',
        'POST',
        'api/config',
        200,
        { file: 'simulation.yaml', stamp: SAVED_STAMP },
        { file: 'simulation.yaml', text: `${SIMULATION_YAML}# saved\n`, stamp: CONFIG_STAMP },
      ),
    ],
    [
      'connections',
      httpEx(
        'Where ETH_EXT can be connected on this computer.',
        'POST',
        'api/connections',
        200,
        {
          file: 'connect.yaml',
          network: 'ETH_EXT',
          exit_code: 0,
          connections: {
            vehicle_sil_connections: 1,
            vehicle_sil: '<version>',
            file: 'connect.yaml',
            result: 'listed',
            networks: [
              {
                name: 'ETH_EXT',
                kind: 'ethernet',
                tool: 'vehicle_sil_ethernet_bridge',
                backend: 'packet',
                tool_path: '/path/to/tools/vehicle_sil_ethernet_bridge',
                list: {
                  vehicle_sil_targets: 1,
                  tool: 'vehicle_sil_ethernet_bridge',
                  backend: 'packet',
                  source: 'fake pcap version 1.0 (TEST ONLY)',
                  targets: [
                    {
                      value: 'fake0',
                      label: 'fake0',
                      detail: 'up, connected; Fake Ethernet adapter with a device that answers',
                      usable: true,
                      reason: null,
                      in_use: false,
                      in_use_by: [],
                      in_use_count: 0,
                    },
                  ],
                },
              },
              {
                name: 'ETH_EXT',
                kind: 'ethernet',
                tool: 'vehicle_sil_ethernet_bridge',
                backend: 'tap',
                tool_path: '/path/to/tools/vehicle_sil_ethernet_bridge',
                list: {
                  vehicle_sil_targets: 1,
                  tool: 'vehicle_sil_ethernet_bridge',
                  backend: 'tap',
                  source: 'linux tap',
                  targets: [
                    {
                      value: 'tap:lo',
                      label: 'lo',
                      detail: 'not Ethernet (link type 772), down',
                      usable: false,
                      reason: 'not Ethernet (link type 772)',
                      in_use: false,
                      in_use_by: [],
                      in_use_count: 0,
                    },
                  ],
                },
              },
            ],
          },
        },
        { file: 'connect.yaml', network: 'ETH_EXT' },
      ),
    ],
    [
      'scenarios',
      httpEx(
        'The scenario files of a configuration.',
        'GET',
        'api/scenarios?file=simulation.yaml',
        200,
        {
          file: 'simulation.yaml',
          directory: 'scenarios',
          found: true,
          scenarios: [
            {
              path: 'scenarios/fails.yaml',
              name: 'fails.yaml',
              title: 'speed too high',
              size: 294,
            },
            {
              path: 'scenarios/throttle.yaml',
              name: 'throttle.yaml',
              title: 'throttle up',
              size: 328,
            },
          ],
          truncated: false,
        },
      ),
    ],
    [
      'dashboard',
      httpEx(
        'The dashboard file next to a configuration.',
        'GET',
        'api/dashboard?file=simulation.yaml',
        200,
        {
          file: 'simulation.yaml',
          path: 'simulation.dashboard.yaml',
          found: true,
          errors: [],
          dashboard: {
            title: 'Engine and dashboard',
            panels: [{ module: 'panels/rpm-bar.js', url: 'panels/<key>/panels/rpm-bar.js' }],
            sections: [
              {
                title: 'Engine',
                collapsed: false,
                items: [
                  {
                    variable: { peer: 'Engine', name: 'engine.throttle' },
                    widget: 'slider',
                    label: 'Throttle',
                    options: { step: 5 },
                  },
                  {
                    variable: { peer: 'Engine', name: 'engine.speed' },
                    widget: 'graph',
                    label: 'Engine speed',
                    options: {},
                  },
                  {
                    panel: 'rpm-bar',
                    label: 'Engine speed (panel)',
                    options: { max: 4000 },
                    variables: [{ peer: 'Engine', name: 'engine.speed' }],
                  },
                  { auto: 'Engine' },
                ],
              },
              {
                title: 'Dashboard',
                collapsed: false,
                items: [
                  {
                    variable: { peer: 'Dashboard', name: 'dashboard.engine_speed' },
                    widget: null,
                    label: 'Speed on the dashboard',
                    options: {},
                  },
                  { auto: 'Dashboard' },
                ],
              },
            ],
          },
        },
      ),
    ],
    [
      'dashboard-errors',
      httpEx('A dashboard file with mistakes.', 'GET', 'api/dashboard?file=bench.yaml', 200, {
        file: 'bench.yaml',
        path: 'bench.dashboard.yaml',
        found: true,
        errors: [
          {
            line: 5,
            column: 19,
            at: 'sections[0].items[0].variable',
            message: "'speed' is not <participant>.<variable>",
          },
          {
            line: 7,
            column: 9,
            at: 'sections[0].items[1].colour',
            message: "unknown key 'colour' in a variable item",
          },
        ],
        dashboard: null,
      }),
    ],
    [
      'recording',
      httpEx('The applied writes of the run as scenario YAML.', 'GET', 'api/recording', 200, {
        recording: {
          run_id: '1',
          file: 'forever.yaml',
          state: 'running',
          available: true,
          reason: null,
          writes: 2,
          omitted: 0,
          steps: 1,
          end_ms: null,
          yaml: 'vehicle_sil_scenario: 1\nname: "recorded from forever.yaml (run 1)"\nsteps:\n  - at_ms: 0\n    set:\n      Engine.engine.demand: 40.0\n      Engine.engine.mode: "on"\n',
        },
      }),
    ],
    [
      'timeline',
      httpEx(
        'The recorded timeline JSON of a completed scenario run.',
        'GET',
        'api/timeline/1',
        200,
        makeTimelineResponse(),
      ),
    ],
    [
      'run',
      httpEx(
        'Start a run.',
        'POST',
        'api/run',
        200,
        { instance: INSTANCE, run_id: '1' },
        { file: 'ignore-stop.yaml', disable: [] },
      ),
    ],
    [
      'run-connect',
      httpEx(
        'Start a run with ETH_EXT connected to a listed target.',
        'POST',
        'api/run',
        200,
        { instance: INSTANCE, run_id: '1' },
        { file: 'connect.yaml', connect: { ETH_EXT: 'fake0' }, stop_at_ms: 1000 },
      ),
    ],
    [
      'stop',
      httpEx(
        'Ask the run to stop in order.',
        'POST',
        'api/stop-session',
        200,
        { instance: INSTANCE, run_id: '1' },
        { run_id: '1', instance: INSTANCE, force: false },
      ),
    ],
    [
      'stop-force',
      httpEx(
        'Ask the run to stop without waiting.',
        'POST',
        'api/stop-session',
        200,
        { instance: INSTANCE, run_id: '1' },
        { run_id: '1', instance: INSTANCE, force: true },
      ),
    ],
    [
      'stop-ended',
      httpEx(
        'Stop when the run has ended.',
        'POST',
        'api/stop-session',
        200,
        { instance: INSTANCE, run_id: '1' },
        { run_id: '1', instance: INSTANCE, force: false },
      ),
    ],
    [
      'time',
      httpEx(
        'A time command.',
        'POST',
        'api/time',
        200,
        { run_id: '1', command: { command: 'step', ms: 25 } },
        { command: 'step', ms: 25, run_id: '1', instance: INSTANCE },
      ),
    ],
    [
      'write',
      httpEx(
        'A write to ECU variables.',
        'POST',
        'api/write',
        200,
        { run_id: '1', operation: 1 },
        {
          run_id: '1',
          instance: INSTANCE,
          writes: { Engine: { 'engine.demand': 40, 'engine.mode': 'on' } },
        },
      ),
    ],
    [
      'session-running',
      httpEx('A run that is running.', 'GET', 'api/session', 200, {
        instance: INSTANCE,
        session: { ...runningSession, variables: makeVariablesOff('off') },
        allowed: makeAllowed('running'),
        runtime: makeRuntime('cold'),
      }),
    ],
    [
      'session-ended',
      httpEx('The summary after the run ended.', 'GET', 'api/session', 200, {
        instance: INSTANCE,
        session: { ...passSessionEnded, variables: makeVariablesOff('ended') },
        allowed: makeAllowed('idle'),
        runtime: makeRuntime('cold'),
      }),
    ],
    [
      'error-already-running',
      httpEx(
        'Start while a run is running.',
        'POST',
        'api/run',
        409,
        makeErrorBody(
          'already-running',
          'a simulation is running: stop it and wait for it to end before starting another',
        ),
        { file: 'ignore-stop.yaml', disable: [] },
      ),
    ],
    [
      'error-check-failed',
      httpEx(
        'A start whose check found an error.',
        'POST',
        'api/run',
        422,
        makeErrorBody('check-failed', 'the check of check-error.yaml found 1 error(s)', {
          result: 'failed',
          findings: checkFailedObj['findings'],
        }),
        { file: 'check-error.yaml', disable: [] },
      ),
    ],
    [
      'error-commands-changed',
      httpEx(
        'An edit that changes the commands that run.',
        'POST',
        'api/config',
        403,
        makeErrorBody(
          'commands-changed',
          "the GUI server saves only an edit that keeps the commands that run (the commands that run differ from simulation.yaml: participant 'Engine': command differs): make this edit in a text editor, or start the GUI with --allow-command-changes",
          {
            result: 'passed',
            commands: 'changed',
            findings: [
              {
                severity: 'note',
                code: 'commands-changed',
                file: 'simulation.yaml',
                line: 9,
                participant: 'Engine',
                network: null,
                message: "participant 'Engine': command differs",
                detail: null,
              },
            ],
          },
        ),
        {
          file: 'simulation.yaml',
          text: SIMULATION_YAML.replace(
            '[engine/vehicle_sil_engine_ecu]',
            '[engine/vehicle_sil_engine_ecu, --verbose]',
          ),
          stamp: SAVED_STAMP,
        },
      ),
    ],
    [
      'error-config-unreadable',
      httpEx(
        'A configuration file that is not UTF-8 text.',
        'GET',
        'api/config?file=latin1.yaml',
        422,
        makeErrorBody('config-unreadable', 'latin1.yaml is not UTF-8 text'),
      ),
    ],
    [
      'error-not-writable',
      httpEx(
        'An output cannot be written.',
        'POST',
        'api/write',
        400,
        makeErrorBody(
          'not-writable',
          "Engine's engine.speed is an output: only inputs and parameters can be written",
          { peer: 'Engine', name: 'engine.speed' },
        ),
        { run_id: '1', instance: INSTANCE, writes: { Engine: { 'engine.speed': 900 } } },
      ),
    ],
    [
      'error-scenario-not-listed',
      httpEx(
        'A scenario not listed by GET api/scenarios.',
        'POST',
        'api/check',
        400,
        makeErrorBody('scenario-not-listed', "'forever.yaml' is not a scenario of simulation.yaml"),
        { file: 'simulation.yaml', scenario: 'forever.yaml' },
      ),
    ],
    [
      'error-scenario-running',
      httpEx(
        'A write while the run plays a scenario.',
        'POST',
        'api/write',
        409,
        makeErrorBody(
          'scenario-running',
          'this run plays a scenario, and until it ends only the scenario writes variables',
        ),
        { run_id: '1', instance: INSTANCE, writes: { Engine: { 'engine.demand': 40 } } },
      ),
    ],
    [
      'error-session-changed',
      httpEx(
        'A write meant for another run.',
        'POST',
        'api/write',
        409,
        makeErrorBody(
          'session-changed',
          'the write is meant for the run 2, but the run that is running is 1',
        ),
        { run_id: '2', instance: INSTANCE, writes: { Engine: { 'engine.demand': 1 } } },
      ),
    ],
    [
      'error-target-not-listed',
      httpEx(
        'A target that POST api/connections did not list as usable.',
        'POST',
        'api/check',
        400,
        makeErrorBody(
          'target-not-listed',
          "there is no list of where 'ETH_EXT' of connect.yaml can be connected",
          {
            network: 'ETH_EXT',
            target: 'fake0',
          },
        ),
        { file: 'connect.yaml', connect: { ETH_EXT: 'fake0' }, stop_at_ms: 1000 },
      ),
    ],

    // -------------------------------------------------------------- 23 WebSocket examples
    [
      'ws-pass',
      makeWsRun({
        description: 'A run that passes.',
        check: passCheck,
        finalSession: passSessionEnded,
      }),
    ],
    [
      'ws-replay',
      wsEx(
        'A screen that connects after the run.',
        [{ type: 'auth', token: '<token>' }],
        [
          makeHello({
            streamSeq: 20,
            session: { ...passSessionEnded, variables: makeVariablesOff('ended') },
            replay: { after_stream_seq: null },
          }),
          {
            type: 'event',
            stream_seq: 12,
            run_id: '1',
            event: {
              event: 'log',
              seq: 12,
              t_ms: 120,
              run: '1',
              source: 'Dashboard',
              line: 't=0 ms engine speed 0 rpm (0 messages)',
            },
          },
          { type: 'synced', stream_seq: 20, run_id: '1', last_seq: 20 },
        ],
      ),
    ],
    [
      'ws-scenario',
      makeWsRun({
        description: 'A run with a scenario whose second step fails.',
        check: scenarioCheckObj,
        extraEvents: (nextEv) => [
          nextEv('scenario_step', {
            index: 1,
            line: 5,
            kind: 'set',
            text: 'set Engine.engine.demand = 50',
            status: 'running',
          }),
          nextEv('scenario_step', {
            index: 1,
            line: 5,
            kind: 'set',
            text: 'set Engine.engine.demand = 50',
            status: 'passed',
            start_ms: 0,
            at_ms: 0,
            end_ms: 0,
          }),
          nextEv('scenario_step', {
            index: 2,
            line: 7,
            kind: 'expect',
            text: 'expect Engine.engine.speed ge 5000',
            status: 'running',
          }),
          nextEv('scenario_step', {
            index: 2,
            line: 7,
            kind: 'expect',
            text: 'expect Engine.engine.speed ge 5000',
            status: 'failed',
            start_ms: 100,
            at_ms: 100,
            end_ms: 100,
            code: 'scenario-failed',
            message: 'not true at 100 ms: Engine.engine.speed ge 5000, but it was 550',
          }),
          nextEv('finding', {
            severity: 'error',
            code: 'scenario-failed',
            file: 'scenarios/fails.yaml',
            line: 7,
            participant: null,
            network: null,
            message: 'not true at 100 ms: Engine.engine.speed ge 5000, but it was 550',
            detail: null,
          }),
        ],
        finalSession: makeSessionSummary({
          file: 'simulation.yaml',
          state: 'ended',
          check: scenarioCheckObj,
          result: scenarioResult,
          scenario: {
            file: 'scenarios/fails.yaml',
            name: 'speed too high',
            step_count: 3,
            steps: scenarioRunSteps,
            steps_omitted: 0,
            status: 'failed',
            over_at_ms: 101,
            handed_over: false,
          },
          timelineUrl: 'api/timeline/1',
        }),
      }),
    ],
    [
      'ws-manual',
      makeWsRun({
        description: 'A run with a manual participant.',
        file: 'manual.yaml',
        extraEvents: (nextEv) => [
          nextEv('participant', {
            name: 'Dashboard',
            state: 'manual',
            command: ['dashboard/vehicle_sil_dashboard_ecu', '--name', 'Dashboard'],
            working_directory: '/path/to/root',
            command_line: 'dashboard/vehicle_sil_dashboard_ecu --name Dashboard',
          }),
          nextEv('participant', { name: 'Dashboard', state: 'joined' }),
        ],
        finalSession: makeSessionSummary({
          file: 'manual.yaml',
          manual: ['Dashboard'],
          participants: [
            makeParticipantSummary('Engine', 'ended'),
            makeParticipantSummary('Dashboard', 'joined', {
              pid: null,
              exitCode: null,
              manual: true,
            }),
          ],
          result: makeRunResult({
            file: 'manual.yaml',
            participants: [
              makeResultParticipant('Engine', 'ended'),
              makeResultParticipant('Dashboard', 'joined', { exitCode: null }),
            ],
          }),
        }),
      }),
    ],
    [
      'ws-time',
      (() => {
        let sseq = 0;
        let evSeq = 0;
        const nextStream = () => ++sseq;
        const ev = (kind: string, fields: JsonObject) => {
          const seq = ++evSeq;
          return {
            type: 'event',
            stream_seq: nextStream(),
            run_id: '1',
            event: { event: kind, seq, t_ms: seq * 10, run: '1', ...fields },
          };
        };
        const st = (opts: Parameters<typeof makeLauncherState>[0]) => ({
          type: 'event',
          stream_seq: nextStream(),
          run_id: '1',
          event: makeStateEvent(++evSeq, opts),
        });
        const timing = {
          speed: 1,
          time_step_ms: 5,
          wall_ms: 1000,
          paused_ms: 500,
          sim_ms: 50,
          actual_speed: 1.5,
          late_steps: 0,
          max_late_ms: 0,
          slipped_ms: 0,
        };
        const timeResult = makeRunResult({
          file: 'forever.yaml',
          result: 'stopped',
          ok: false,
          interruptedBy: 'stop command',
          stopAtMs: null,
          timing,
          participants: [
            makeResultParticipant('Engine', 'ended'),
            makeResultParticipant('Dashboard', 'ended'),
          ],
        });
        const finalSess = makeSessionSummary({
          file: 'forever.yaml',
          disable: ['Logger'],
          speed: 'max',
          startPaused: true,
          state: 'ended',
          stop: 'requested',
          simMs: 50,
          participants: [
            makeParticipantSummary('Engine', 'ended'),
            makeParticipantSummary('Dashboard', 'ended'),
            makeParticipantSummary('Logger', 'disabled'),
          ],
          result: timeResult,
          launcherState: makeLauncherState({
            rev: 5,
            seq: 15,
            phase: 'ended',
            paused: false,
            speed: 1,
          }),
        });
        return wsEx(
          'Started paused at speed max: step 25 ms, speed 1, resume, refused step, pause, stop.',
          [{ type: 'auth', token: '<token>' }],
          [
            makeHello({ streamSeq: 0, session: null }),
            { type: 'synced', stream_seq: 0, run_id: null, last_seq: null },
            {
              type: 'allowed',
              stream_seq: nextStream(),
              run_id: null,
              allowed: makeAllowed('starting'),
            },
            {
              type: 'session',
              stream_seq: nextStream(),
              session: makeSessionSummary({
                file: 'forever.yaml',
                disable: ['Logger'],
                speed: 'max',
                startPaused: true,
                state: 'running',
                simMs: 0,
                result: null,
                launcherState: makeLauncherState({
                  rev: 1,
                  seq: 1,
                  phase: 'running',
                  paused: true,
                  speed: 'max',
                }),
              }),
            },
            {
              type: 'variables',
              stream_seq: nextStream(),
              run_id: '1',
              variables: makeVariablesOff('off'),
            },
            ev('run_start', { id: 1 }),
            ev('check', {
              check: makeStandardCheck({ file: 'forever.yaml', disable: ['Logger'] }),
            }),
            ev('phase', { phase: 'waiting' }),
            st({ rev: 1, phase: 'waiting', paused: true, pausedAtMs: 0, speed: 'max' }),
            ev('phase', { phase: 'running' }),
            st({ rev: 2, phase: 'running', paused: true, pausedAtMs: 0, speed: 'max' }),
            ev('time', {
              sim_ms: 0,
              actual_speed: null,
              late_steps: 0,
              max_late_ms: 0,
              slipped_ms: 0,
              late_ms: 0,
            }),
            ev('command', {
              command: 'step',
              source: 'stdin',
              accepted: true,
              message: null,
              reason: null,
              ms: 25,
              at_ms: 25,
              id: null,
            }),
            ev('time', {
              sim_ms: 25,
              actual_speed: null,
              late_steps: 0,
              max_late_ms: 0,
              slipped_ms: 0,
              late_ms: 0,
            }),
            st({ rev: 3, phase: 'running', paused: true, pausedAtMs: 25, speed: 'max' }),
            ev('command', {
              command: 'speed',
              source: 'stdin',
              accepted: true,
              message: null,
              reason: null,
              id: null,
            }),
            st({ rev: 4, phase: 'running', paused: false, speed: 1, pacing: 'on-time' }),
            ev('command', {
              command: 'step',
              source: 'stdin',
              accepted: false,
              message: 'step works while paused',
              reason: 'not-paused',
              id: null,
            }),
            ev('phase', { phase: 'ended' }),
            st({ rev: 5, phase: 'ended', paused: false, speed: 1 }),
            ev('result', {
              launcher_ends: true,
              status: {
                state: 'idle',
                runs: 1,
                eligibility: { eligible: true, reason: null, message: null },
              },
              result: timeResult,
            }),
            { type: 'session', stream_seq: nextStream(), session: finalSess },
          ],
        );
      })(),
    ],
    [
      'ws-late',
      makeWsRun({
        description: 'A run at speed 1 whose step starts 200 ms late.',
        file: 'late.yaml',
        includeInitialLogs: false,
        extraEvents: (nextEv) => [
          nextEv('time', {
            sim_ms: 0,
            actual_speed: null,
            late_steps: 0,
            max_late_ms: 0,
            slipped_ms: 0,
            late_ms: 0,
          }),
          nextEv('time', {
            sim_ms: 100,
            actual_speed: null,
            late_steps: 1,
            max_late_ms: 200,
            slipped_ms: 200,
            late_ms: 200,
          }),
          nextEv('time', {
            sim_ms: 100,
            actual_speed: 1.5,
            late_steps: 1,
            max_late_ms: 200,
            slipped_ms: 200,
            late_ms: 0,
          }),
          nextEv('finding', {
            severity: 'warning',
            code: 'behind-real-time',
            file: 'late.yaml',
            line: null,
            participant: null,
            network: null,
            message: 'behind real time (1 late step, max 200 ms)',
            detail: null,
          }),
        ],
        finalSession: makeSessionSummary({
          file: 'late.yaml',
          speed: 1,
          stop: 'requested',
          participants: [
            makeParticipantSummary('Engine', 'ended'),
            makeParticipantSummary('Dashboard', 'ended'),
          ],
          result: makeRunResult({
            file: 'late.yaml',
            result: 'stopped',
            ok: false,
            interruptedBy: 'stop command',
            timing: {
              speed: 1,
              time_step_ms: 5,
              wall_ms: 1000,
              paused_ms: 0,
              sim_ms: 100,
              actual_speed: 1.5,
              late_steps: 1,
              max_late_ms: 200,
              slipped_ms: 200,
            },
            participants: [
              makeResultParticipant('Engine', 'ended'),
              makeResultParticipant('Dashboard', 'ended'),
            ],
          }),
        }),
      }),
    ],
    [
      'ws-control-trouble',
      (() => {
        let sseq = 0;
        let evSeq = 0;
        const nextStream = () => ++sseq;
        const ev = (kind: string, fields: JsonObject) => {
          const seq = ++evSeq;
          return {
            type: 'event',
            stream_seq: nextStream(),
            run_id: '1',
            event: { event: kind, seq, t_ms: seq * 10, run: '1', ...fields },
          };
        };
        const res = makeRunResult({
          file: 'control-trouble.yaml',
          check: controlTroubleCheck,
          participants: [
            makeResultParticipant('Engine', 'ended', { controlLink: clNoHello }),
            makeResultParticipant('Dashboard', 'ended', { controlLink: clMismatch }),
            makeResultParticipant('Gauge', 'ended', { controlLink: clNotOffered }),
            makeResultParticipant('Logger', 'ended', { controlLink: clNone }),
          ],
        });
        const finalSess = makeSessionSummary({
          file: 'control-trouble.yaml',
          check: controlTroubleCheck,
          participants: [
            makeParticipantSummary('Engine', 'ended', { controlLink: clNoHello }),
            makeParticipantSummary('Dashboard', 'ended', { controlLink: clMismatch }),
            makeParticipantSummary('Gauge', 'ended', { controlLink: clNotOffered }),
            makeParticipantSummary('Logger', 'ended', { controlLink: clNone }),
          ],
          result: res,
        });
        return wsEx(
          'Control links: no_hello, version_mismatch, not_offered, none.',
          [{ type: 'auth', token: '<token>' }],
          [
            makeHello({ streamSeq: 0, session: null }),
            { type: 'synced', stream_seq: 0, run_id: null, last_seq: null },
            {
              type: 'allowed',
              stream_seq: nextStream(),
              run_id: null,
              allowed: makeAllowed('starting'),
            },
            {
              type: 'variables',
              stream_seq: nextStream(),
              run_id: '1',
              variables: makeVariablesOff('off'),
            },
            ev('run_start', { id: 1 }),
            ev('check', { check: controlTroubleCheck }),
            ev('control_link', { name: 'Engine', state: 'no_hello' }),
            ev('control_link', { name: 'Dashboard', state: 'version_mismatch', version: 1 }),
            ev('control_link', { name: 'Gauge', state: 'not_offered' }),
            ev('control_link', { name: 'Logger', state: 'none' }),
            ev('result', {
              launcher_ends: true,
              status: {
                state: 'idle',
                runs: 1,
                eligibility: { eligible: true, reason: null, message: null },
              },
              result: res,
            }),
            { type: 'session', stream_seq: nextStream(), session: finalSess },
          ],
        );
      })(),
    ],
    [
      'ws-participant-crash',
      (() => {
        const crashFinding = {
          severity: 'error',
          code: 'participant-failed',
          file: 'participant-crash.yaml',
          line: 11,
          participant: 'Dashboard',
          network: null,
          message: "required participant 'Dashboard' exited with code 3",
          detail: null,
        };
        return makeWsRun({
          description: 'A required participant fails while running.',
          file: 'participant-crash.yaml',
          extraEvents: (nextEv) => [
            nextEv('participant', { name: 'Dashboard', state: 'failed', pid: 10003, exit_code: 3 }),
            nextEv('finding', crashFinding),
          ],
          finalSession: makeSessionSummary({
            file: 'participant-crash.yaml',
            participants: [
              makeParticipantSummary('Engine', 'ended'),
              makeParticipantSummary('Dashboard', 'failed', { exitCode: 3 }),
              makeParticipantSummary('Logger', 'ended'),
            ],
            findings: [crashFinding],
            result: makeRunResult({
              file: 'participant-crash.yaml',
              result: 'failed',
              ok: false,
              message: "required participant 'Dashboard' exited with code 3",
              findings: [crashFinding],
              participants: [
                makeResultParticipant('Engine', 'ended'),
                makeResultParticipant('Dashboard', 'failed', { exitCode: 3 }),
                makeResultParticipant('Logger', 'ended'),
              ],
            }),
          }),
        });
      })(),
    ],
    [
      'ws-launcher-crash',
      makeWsRun({
        description: 'The launcher dies without a result.',
        file: 'launcher-crash.yaml',
        resultEvent: null,
        extraMessages: (nextStream) => [
          {
            type: 'error',
            stream_seq: nextStream(),
            run_id: '1',
            code: 'launcher-stderr',
            message: 'the launcher wrote: replay_launcher: dying on purpose (fault launcher-crash)',
            detail: null,
          },
          {
            type: 'error',
            stream_seq: nextStream(),
            run_id: '1',
            code: 'no-result',
            message: 'the launcher exited with code 2 without writing a result',
            detail: null,
          },
        ],
        finalSession: makeSessionSummary({
          file: 'launcher-crash.yaml',
          state: 'ended',
          phase: 'running',
          exitCode: 2,
          participants: [
            makeParticipantSummary('Engine', 'joined', { exitCode: null }),
            makeParticipantSummary('Dashboard', 'joined', { exitCode: null }),
            makeParticipantSummary('Logger', 'started', { exitCode: null }),
          ],
          result: null,
          problems: [
            {
              code: 'launcher-stderr',
              message:
                'the launcher wrote: replay_launcher: dying on purpose (fault launcher-crash)',
              detail: null,
            },
            {
              code: 'no-result',
              message: 'the launcher exited with code 2 without writing a result',
              detail: null,
            },
          ],
        }),
      }),
    ],
    [
      'ws-bad-lines',
      makeWsRun({
        description: 'Bad lines, an unknown event (mystery), and a gap in seq.',
        file: 'bad-lines.yaml',
        extraEvents: (nextEv) => [nextEv('mystery', { extra: 1 })],
        extraMessages: (nextStream) => [
          {
            type: 'error',
            stream_seq: nextStream(),
            run_id: '1',
            code: 'launcher-output',
            message: 'line from launcher is not JSON',
            detail: null,
          },
          {
            type: 'error',
            stream_seq: nextStream(),
            run_id: '1',
            code: 'launcher-output',
            message: 'line from launcher is not an event object',
            detail: null,
          },
          {
            type: 'error',
            stream_seq: nextStream(),
            run_id: '1',
            code: 'seq-gap',
            message: 'launcher event sequence jumped from 15 to 20',
            detail: null,
          },
        ],
        finalSession: makeSessionSummary({
          file: 'bad-lines.yaml',
          problems: [
            { code: 'launcher-output', message: 'line from launcher is not JSON', detail: null },
            {
              code: 'launcher-output',
              message: 'line from launcher is not an event object',
              detail: null,
            },
            {
              code: 'seq-gap',
              message: 'launcher event sequence jumped from 15 to 20',
              detail: null,
            },
          ],
        }),
      }),
    ],
    [
      'ws-log-dropped',
      makeWsRun({
        description: 'The launcher dropped some log lines.',
        file: 'log-dropped.yaml',
        extraEvents: (nextEv) => [nextEv('log_dropped', { count: 12, sources: { Engine: 12 } })],
        finalSession: makeSessionSummary({
          file: 'log-dropped.yaml',
          log: { Engine: { kept: 2, dropped: 12 }, Dashboard: { kept: 2, dropped: 0 } },
        }),
      }),
    ],
    [
      'ws-large-fields',
      makeWsRun({
        description: 'A participant event with an overlong command omitted from summary.',
        file: 'large-fields.yaml',
        extraMessages: (nextStream) => [
          {
            type: 'error',
            stream_seq: nextStream(),
            run_id: '1',
            code: 'kept-limit',
            message: 'command omitted from Engine summary because it exceeded 4 KiB',
            detail: { what: 'participant', name: 'Engine', field: 'command' },
          },
        ],
        finalSession: makeSessionSummary({
          file: 'large-fields.yaml',
          participants: [
            makeParticipantSummary('Engine', 'ended', { omittedFields: ['command'] }),
            makeParticipantSummary('Dashboard', 'ended'),
            makeParticipantSummary('Logger', 'ended'),
          ],
          problems: [
            {
              code: 'kept-limit',
              message: 'command omitted from Engine summary because it exceeded 4 KiB',
              detail: { what: 'participant', name: 'Engine', field: 'command' },
            },
          ],
        }),
      }),
    ],
    [
      'ws-loose-fields',
      makeWsRun({
        description: 'Known events whose unchecked fields are missing or have loose types.',
        file: 'loose-fields.yaml',
        extraEvents: (nextEv) => [
          nextEv('finding', {
            severity: 'note',
            message: 'a finding with only a severity and a message',
          }),
          nextEv('registry', { uri: null }),
          nextEv('participant', { name: 'Engine', state: 'joined', signal: 9, message: 123 }),
          (() => {
            const logMsg = nextEv('log', {
              source: 'vehicle_sil_launch',
              line: 'a log event without t_ms',
            });
            delete (logMsg['event'] as JsonObject)['t_ms'];
            return logMsg;
          })(),
        ],
        finalSession: makeSessionSummary({
          file: 'loose-fields.yaml',
          findings: [{ severity: 'note', message: 'a finding with only a severity and a message' }],
          participants: [
            makeParticipantSummary('Engine', 'ended', { message: 123 }),
            makeParticipantSummary('Dashboard', 'ended'),
            makeParticipantSummary('Logger', 'ended'),
          ],
        }),
      }),
    ],
    [
      'ws-variables',
      wsEx(
        'A run with variables: schema, watch, write, step, end.',
        [
          { type: 'auth', token: '<token>' },
          {
            type: 'watch',
            id: 1,
            period_ms: 100,
            variables: [
              { peer: 'Engine', name: 'engine.demand' },
              { peer: 'Engine', name: 'engine.speed' },
            ],
          },
          { type: 'watch', id: 2, variables: 'all', period_ms: 5 },
          { type: 'unwatch', id: 1 },
        ],
        [
          makeHello({ streamSeq: 0, session: null }),
          { type: 'synced', stream_seq: 0, run_id: null, last_seq: null },
          { type: 'allowed', stream_seq: 1, run_id: null, allowed: makeAllowed('starting') },
          {
            type: 'session',
            stream_seq: 2,
            session: makeSessionSummary({ file: 'forever.yaml', state: 'running', result: null }),
          },
          {
            type: 'variables',
            stream_seq: 3,
            run_id: '1',
            variables: { ...makeVariablesOff('off'), state: 'connecting', reason: null },
          },
          {
            type: 'variables',
            stream_seq: 4,
            run_id: '1',
            variables: makeVariablesReady('active'),
          },
          {
            type: 'values',
            watch_id: 1,
            run_id: '1',
            sim_ms: 0,
            paused: true,
            peers: {},
          },
          {
            type: 'operation',
            stream_seq: 5,
            run_id: '1',
            seq: 1,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
            },
          },
          {
            type: 'values',
            watch_id: 1,
            run_id: '1',
            sim_ms: 200,
            paused: true,
            peers: {
              Engine: { sample_ms: 200, values: { 'engine.demand': 40, 'engine.speed': 600 } },
            },
          },
          {
            type: 'operation',
            stream_seq: 6,
            run_id: '1',
            seq: 1,
            state: 'applied',
            done: true,
            peers: {
              Engine: {
                state: 'applied',
                applied_at_ms: 200,
                late: false,
                reason: null,
                applied_writes: 2,
                failed_write: null,
              },
            },
          },
          {
            type: 'error',
            run_id: null,
            code: 'invalid-watch',
            message: 'period_ms must be a whole number of milliseconds from 20 to 60000',
            detail: { id: 2 },
          },
          {
            type: 'variables',
            stream_seq: 7,
            run_id: '1',
            variables: { ...makeVariablesReady('active'), state: 'ended' },
          },
          {
            type: 'session',
            stream_seq: 8,
            session: makeSessionSummary({
              file: 'forever.yaml',
              state: 'ended',
              stop: 'requested',
              result: makeRunResult({
                file: 'forever.yaml',
                result: 'stopped',
                ok: false,
                interruptedBy: 'stop command',
              }),
            }),
          },
        ],
      ),
    ],
    [
      'ws-variables-failed',
      wsEx(
        'The run control server cannot be reached.',
        [{ type: 'auth', token: '<token>' }],
        [
          {
            type: 'variables',
            stream_seq: 1,
            run_id: '1',
            variables: { ...makeVariablesOff('off'), state: 'connecting', reason: null },
          },
          {
            type: 'variables',
            stream_seq: 2,
            run_id: '1',
            variables: {
              ...makeVariablesOff('off'),
              state: 'connecting',
              reason: 'the control server cannot be reached',
            },
          },
          {
            type: 'variables',
            stream_seq: 3,
            run_id: '1',
            variables: {
              ...makeVariablesOff('off'),
              state: 'failed',
              reason: 'the control server cannot be reached',
            },
          },
        ],
      ),
    ],
    [
      'ws-availability',
      wsEx(
        'Variable availability changes after the first step.',
        [{ type: 'auth', token: '<token>' }],
        [
          {
            type: 'variables',
            stream_seq: 1,
            run_id: '1',
            variables: { ...makeVariablesOff('off'), state: 'connecting', reason: null },
          },
          {
            type: 'variables',
            stream_seq: 2,
            run_id: '1',
            variables: makeVariablesReady('unknown'),
          },
          {
            type: 'availability',
            stream_seq: 3,
            run_id: '1',
            peers: { Engine: { 'engine.demand': 'inactive', 'engine.speed': 'active' } },
          },
          {
            type: 'operation',
            stream_seq: 4,
            run_id: '1',
            seq: 1,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
            },
          },
          {
            type: 'operation',
            stream_seq: 5,
            run_id: '1',
            seq: 1,
            state: 'applied',
            done: true,
            peers: {
              Engine: {
                state: 'applied',
                applied_at_ms: 100,
                late: false,
                reason: null,
                applied_writes: 1,
                failed_write: null,
              },
            },
          },
          {
            type: 'variables',
            stream_seq: 6,
            run_id: '1',
            variables: { ...makeVariablesReady('active'), state: 'ended' },
          },
        ],
      ),
    ],
    [
      'ws-allowed',
      wsEx(
        'What the server accepts changed with no session message.',
        [{ type: 'auth', token: '<token>' }],
        [
          makeHello({ streamSeq: 0, session: null, allowedMode: 'idle' }),
          { type: 'synced', stream_seq: 0, run_id: null, last_seq: null },
          { type: 'allowed', stream_seq: 1, run_id: null, allowed: makeAllowed('starting') },
          { type: 'allowed', stream_seq: 2, run_id: null, allowed: makeAllowed('idle') },
        ],
      ),
    ],
    [
      'ws-dropped',
      wsEx(
        'A screen that reconnects after more log lines than the server keeps.',
        [{ type: 'auth', token: '<token>', instance: INSTANCE, run_id: '1', after_stream_seq: 20 }],
        [
          makeHello({
            streamSeq: 2144,
            session: {
              ...passSessionEnded,
              file: 'flood.yaml',
              last_seq: 2143,
              last_t_ms: 21_430,
              variables: makeVariablesOff('ended'),
            },
            replay: { after_stream_seq: 20 },
          }),
          {
            type: 'dropped',
            run_id: '1',
            reason: 'not-kept',
            log: { Engine: 100 },
            at_least: [],
            events: 0,
          },
          {
            type: 'event',
            stream_seq: 145,
            run_id: '1',
            event: {
              event: 'log',
              seq: 145,
              t_ms: 1450,
              run: '1',
              source: 'Engine',
              line: 'flood line 100',
            },
          },
          { type: 'synced', stream_seq: 2144, run_id: '1', last_seq: 2143 },
        ],
      ),
    ],
    [
      'ws-kept-limit',
      wsEx(
        'A screen that connects after a run with more findings and a >4 MiB result.',
        [{ type: 'auth', token: '<token>' }],
        [
          makeHello({
            streamSeq: 40_044,
            session: makeSessionSummary({
              file: 'large-result.yaml',
              lastSeq: 40_043,
              findings: [
                {
                  severity: 'note',
                  code: 'flood',
                  file: 'large-result.yaml',
                  line: null,
                  participant: null,
                  network: null,
                  message: 'finding 0',
                  detail: null,
                },
              ],
              findingsOmitted: 1800,
              result: {
                vehicle_sil_run: 3,
                vehicle_sil: '<version>',
                file: 'large-result.yaml',
                result: 'passed',
                end: 'completed',
                ok: true,
                message: 'The run reached its end without errors',
                errors: 0,
                warnings: 0,
                notes: 2000,
                simulation: 'ended',
                interrupted_by: null,
              },
              problems: [
                { code: 'kept-limit', message: 'findings truncated', detail: { what: 'findings' } },
                { code: 'kept-limit', message: 'result truncated', detail: { what: 'result' } },
              ],
              includeVariables: true,
            }),
            replay: { after_stream_seq: null },
          }),
          { type: 'synced', stream_seq: 40_044, run_id: '1', last_seq: 40_043 },
        ],
      ),
    ],
    [
      'ws-resync',
      wsEx(
        'What a screen that reads too slowly gets when required frames overflow.',
        [],
        [
          {
            type: 'resync',
            reason: 'slow-client',
            message:
              'this screen read too slowly and messages were dropped: the state is sent again from the start',
          },
        ],
      ),
    ],
    [
      'ws-slow-client',
      wsEx(
        'What a screen that reads too slowly gets when log frames are shed.',
        [],
        [
          {
            type: 'dropped',
            run_id: '1',
            reason: 'slow-client',
            log: { Engine: 1000 },
            at_least: [],
            events: 0,
          },
        ],
      ),
    ],
    [
      'ws-unauthorized',
      wsEx(
        'A wrong token: an error, then close with 4401.',
        [{ type: 'auth', token: 'wrong' }],
        [
          {
            type: 'error',
            run_id: null,
            code: 'unauthorized',
            message: 'the first message must be {"type":"auth","token":...}',
            detail: null,
          },
        ],
      ),
    ],
    [
      'ws-can',
      wsEx(
        'Opt-in live CAN trace: watch_can streams throttled can_frames batches alongside can_status transitions.',
        [
          { type: 'auth', token: '<token>' },
          { type: 'watch_can', after_seq: 0, period_ms: 50 },
          { type: 'unwatch_can' },
        ],
        [
          makeHello({ streamSeq: 0, session: null }),
          { type: 'synced', stream_seq: 0, run_id: null, last_seq: null },
          {
            type: 'can_status',
            stream_seq: 1,
            run_id: '1',
            can: makeCanSummary('recording', {
              reason: null,
              networks: ['J1939_CAN'],
            }),
          },
          {
            type: 'can_frames',
            run_id: '1',
            networks: ['J1939_CAN'],
            frames: [
              [1, 5.0, 0, 0x123, 0, 4, '01020304'],
              [2, 10.0, 0, 0x0cf00400, 1, 8, '0011223344556677'],
              [3, 15.0, 0, 0x18eaff17, 1, 3, '00ee00'],
            ],
            dropped: {
              total: 0,
              queue: 0,
              stream: 0,
              untimed: 0,
              buffer: 0,
              by_network: {},
            },
            client_dropped: 0,
            kept_frames: 3,
            oldest_seq: 1,
            latest_seq: 3,
            has_more: false,
          },
          {
            type: 'can_status',
            stream_seq: 2,
            run_id: '1',
            can: makeCanSummary('ended', {
              reason: null,
              networks: ['J1939_CAN'],
              totalFrames: 3,
              keptFrames: 3,
              oldestSeq: 1,
              latestSeq: 3,
            }),
          },
          {
            type: 'session',
            stream_seq: 3,
            session: makeSessionSummary({
              state: 'ended',
              intent: { record_can: true },
              can: makeCanSummary('ended', {
                reason: null,
                networks: ['J1939_CAN'],
                totalFrames: 3,
                keptFrames: 3,
                oldestSeq: 1,
                latestSeq: 3,
              }),
            }),
          },
        ],
      ),
    ],
    [
      'error-invalid-watch',
      wsEx(
        'A watch with period_ms out of bounds.',
        [{ type: 'watch', id: 2, variables: 'all', period_ms: 5 }],
        [
          {
            type: 'error',
            run_id: null,
            code: 'invalid-watch',
            message: 'period_ms must be a whole number of milliseconds from 20 to 60000',
            detail: { id: 2 },
          },
        ],
      ),
    ],
  ];

  entries.sort(([a], [b]) => a.localeCompare(b));
  return new Map(entries);
}

/** Sorted canonical names of all 61 HTTP (37) and WebSocket (24) protocol examples. */
export const PROTOCOL_EXAMPLE_NAMES: readonly string[] = [...buildProtocolExamples().keys()];

/** Returns a fresh copy of one named protocol example from the in-memory fixture builders. */
export function buildProtocolExample(name: string): unknown {
  const found = buildProtocolExamples().get(name);
  if (found === undefined) {
    throw new Error(`unknown protocol example: ${name}`);
  }
  return found;
}
