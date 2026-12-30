// Deterministic real-TCP HTTP + WebSocket mock GUI server for Playwright Chromium E2E verification
// of Web Components U1/U2 contracts and the unmodified approved Screen A screen.
// Serves the real built bundles from `build/gui-client/` under `/vsil/*`.
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { REPOSITORY } from './gui-server';

const BUILD_CLIENT_DIR = join(REPOSITORY, 'build', 'gui-client');

export interface RecordedWrite {
  readonly index: number;
  readonly body: {
    readonly writes: Record<string, Record<string, number | boolean | string>>;
    readonly instance?: string;
    readonly at_ms?: number;
    readonly late?: string;
  };
  readonly runId: string;
  readonly instance: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

export interface HeldWrite {
  readonly record: RecordedWrite;
  accept(seq?: number, autoApply?: boolean): number;
  reject(status: number, code: string, message: string): void;
}

export interface MockVarDef {
  name: string;
  type: 'real' | 'integer' | 'bool' | 'enum' | 'string';
  role?: 'input' | 'output' | 'parameter';
  writable?: boolean;
  builtin?: boolean;
  unit?: string;
  min?: number | null;
  max?: number | null;
  step?: number | null;
  description?: string;
  enum?: readonly { name: string; value: number }[] | null;
}

export interface MockPeer {
  name: string;
  connected: boolean;
  step0Eligible?: boolean;
  incarnation?: string;
  connectionId?: number;
  variables: MockVarDef[];
}

export interface MockServerOptions {
  instance?: string;
  configs?: string[];
  initialFile?: string | null;
  initialRun?: {
    runId?: string;
    file?: string;
    paused?: boolean;
    simMs?: number;
  } | null;
  peers?: MockPeer[];
  initialValues?: Record<string, Record<string, number | boolean | string>>;
  routes?: Record<string, { contentType: string; body: string | Buffer }>;
}

const OK_CONTROL = { ok: true, reason: null, message: null, caution: null };
const REFUSE = (reason: string, message: string) => ({
  ok: false,
  reason,
  message,
  caution: null,
});

function fullVarDef(v: MockVarDef) {
  return {
    name: v.name,
    type: v.type,
    role: v.role ?? 'input',
    writable: v.writable ?? true,
    builtin: v.builtin ?? false,
    unit: v.unit ?? '',
    min: v.min ?? null,
    max: v.max ?? null,
    step: v.step ?? null,
    description: v.description ?? '',
    enum: v.enum ?? null,
    availability: 'active',
  };
}

export class MockGuiServer {
  readonly token = 'e2e-mock-token';
  instance: string;
  runId: string | null = null;
  runFile = 'engine_dashboard.yaml';
  runState: 'none' | 'running' | 'paused' | 'ended' = 'none';
  simMs = 0;
  rev = 1;
  eventSeq = 1;
  streamSeq = 1;
  opSeq = 0;
  speed = 1;
  readonly configs: string[];
  readonly initialFile: string | null;
  peers: MockPeer[];
  values: Record<string, Record<string, number | boolean | string>>;
  readonly routes = new Map<string, { contentType: string; body: string | Buffer }>();

  readonly recordedRuns: Record<string, unknown>[] = [];
  readonly recordedTimes: Record<string, unknown>[] = [];
  readonly recordedWrites: RecordedWrite[] = [];
  readonly heldWrites: HeldWrite[] = [];
  holdWrites = false;
  autoApplyWrites = true;
  readonly queuedOps = new Map<
    number,
    { runId: string; writes: Record<string, Record<string, number | boolean | string>> }
  >();

  readonly sockets = new Set<WebSocket>();
  totalWsConnections = 0;
  readonly activeWatches = new Map<WebSocket, Set<number>>();
  private readonly writeWaiters: ((held: HeldWrite) => void)[] = [];
  private readonly recordWaiters: ((rec: RecordedWrite) => void)[] = [];
  private readonly wsCloseWaiters: (() => void)[] = [];

  private readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly tcpSockets = new Set<Socket>();
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private port = 0;

  constructor(options: MockServerOptions = {}) {
    this.instance = options.instance ?? 'inst-a';
    this.configs = options.configs ?? ['engine_dashboard.yaml', 'bench_alt.yaml'];
    this.initialFile = options.initialFile ?? this.configs[0] ?? null;
    this.peers = options.peers ?? [
      {
        name: 'Engine',
        connected: true,
        variables: [
          { name: 'engine.throttle', type: 'real', min: 0, max: 100, step: 5, unit: '%' },
          {
            name: 'engine.speed',
            type: 'real',
            role: 'output',
            writable: false,
            min: 0,
            max: 4000,
            unit: 'rpm',
          },
          { name: 'engine.rpm_cmd', type: 'real', min: 0, max: 6000, step: 10, unit: 'rpm' },
          {
            name: 'engine.mode',
            type: 'enum',
            enum: [
              { name: 'Off', value: 0 },
              { name: 'Eco', value: 1 },
              { name: 'Sport', value: 2 },
            ],
          },
          { name: 'engine.enable', type: 'bool' },
          { name: 'engine.horn', type: 'bool' },
          { name: 'ecu.connected', type: 'bool', builtin: true },
          { name: 'ecu.bus.CAN1.connected', type: 'bool', builtin: true },
          { name: 'ecu.bus.CAN1.tx', type: 'bool', builtin: true },
          { name: 'ecu.bus.CAN1.rx', type: 'bool', builtin: true },
        ],
      },
      {
        name: 'Dashboard',
        connected: true,
        variables: [
          {
            name: 'dashboard.engine_speed',
            type: 'real',
            role: 'output',
            writable: false,
            min: 0,
            max: 4000,
            unit: 'rpm',
          },
        ],
      },
    ];
    this.values = options.initialValues ?? {
      Engine: {
        'engine.throttle': 20,
        'engine.speed': 800,
        'engine.rpm_cmd': 1000,
        'engine.mode': 0,
        'engine.enable': false,
        'engine.horn': false,
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      },
      Dashboard: {
        'dashboard.engine_speed': 800,
      },
    };
    if (options.routes) {
      for (const [path, entry] of Object.entries(options.routes)) {
        this.routes.set(path, entry);
      }
    }
    if (options.initialRun) {
      this.runId = options.initialRun.runId ?? '1';
      this.runFile = options.initialRun.file ?? this.runFile;
      this.runState = options.initialRun.paused ? 'paused' : 'running';
      this.simMs = options.initialRun.simMs ?? 100;
    }

    this.server = createServer((req, res) => {
      void this.handleHttp(req, res).catch(() => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500).end();
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });
    this.server.on('connection', (socket) => {
      if (this.stopping) {
        socket.destroy();
        return;
      }
      this.tcpSockets.add(socket);
      socket.on('close', () => {
        this.tcpSockets.delete(socket);
      });
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      if (this.stopping) {
        socket.destroy();
        return;
      }
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWs(ws);
      });
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  urlFor(path = '/'): string {
    return `${this.baseUrl}${path}#token=${this.token}`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = (async () => {
      const serverClose = new Promise<void>((resolve) => this.server.close(() => resolve()));
      for (const ws of new Set([...this.sockets, ...this.wss.clients])) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      this.sockets.clear();
      this.activeWatches.clear();
      // Destroy idle keep-alive, held HTTP, and Chromium preconnect TCP sockets so
      // http.Server.close() never waits up to requestTimeout (5 minutes).
      this.server.closeAllConnections();
      for (const socket of [...this.tcpSockets]) {
        socket.destroy();
      }
      this.tcpSockets.clear();
      await new Promise<void>((resolve) => this.wss.close(() => resolve()));
      await serverClose;
    })();
    return this.stopPromise;
  }

  waitForHeldWrite(timeoutMs = 5000): Promise<HeldWrite> {
    if (this.heldWrites.length > 0) {
      return Promise.resolve(this.heldWrites.shift()!);
    }
    return new Promise<HeldWrite>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.writeWaiters.indexOf(onWrite);
        if (idx >= 0) this.writeWaiters.splice(idx, 1);
        reject(new Error(`timed out waiting for held write (${timeoutMs}ms)`));
      }, timeoutMs);
      const onWrite = (held: HeldWrite) => {
        clearTimeout(timer);
        resolve(held);
      };
      this.writeWaiters.push(onWrite);
    });
  }

  waitForRecordedWrite(count: number, timeoutMs = 5000): Promise<RecordedWrite> {
    if (this.recordedWrites.length >= count) {
      return Promise.resolve(this.recordedWrites[count - 1]!);
    }
    return new Promise<RecordedWrite>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.recordWaiters.indexOf(onRec);
        if (idx >= 0) this.recordWaiters.splice(idx, 1);
        reject(
          new Error(`timed out waiting for write #${count} (have ${this.recordedWrites.length})`),
        );
      }, timeoutMs);
      const onRec = () => {
        if (this.recordedWrites.length >= count) {
          clearTimeout(timer);
          const idx = this.recordWaiters.indexOf(onRec);
          if (idx >= 0) this.recordWaiters.splice(idx, 1);
          resolve(this.recordedWrites[count - 1]!);
        }
      };
      this.recordWaiters.push(onRec);
    });
  }

  waitForZeroSockets(timeoutMs = 5000): Promise<void> {
    if (this.sockets.size === 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.wsCloseWaiters.indexOf(check);
        if (idx >= 0) this.wsCloseWaiters.splice(idx, 1);
        reject(
          new Error(`timed out waiting for all WebSockets to close (open=${this.sockets.size})`),
        );
      }, timeoutMs);
      const check = () => {
        if (this.sockets.size === 0) {
          clearTimeout(timer);
          const idx = this.wsCloseWaiters.indexOf(check);
          if (idx >= 0) this.wsCloseWaiters.splice(idx, 1);
          resolve();
        }
      };
      this.wsCloseWaiters.push(check);
    });
  }

  private launcherAllowed() {
    const paused = this.runState === 'paused';
    return {
      pause: paused ? OK_CONTROL : OK_CONTROL,
      resume: paused ? OK_CONTROL : REFUSE('not-paused', 'resume works while paused'),
      step: paused
        ? { ...OK_CONTROL, min_ms: 1, max_ms: 5000 }
        : { ...REFUSE('not-paused', 'step works while paused'), min_ms: 1, max_ms: 5000 },
      speed: { ...OK_CONTROL, min: 0.1, max: 100 },
      run_until: OK_CONTROL,
      stop: OK_CONTROL,
      write: OK_CONTROL,
    };
  }

  private serverAllowed() {
    const running = this.runState === 'running' || this.runState === 'paused';
    return {
      start: running ? REFUSE('already-running', 'a simulation is already running') : OK_CONTROL,
      stop: running ? OK_CONTROL : REFUSE('not-running', 'no simulation is running'),
      force: REFUSE('not-stopping', 'stop has not been requested'),
      save: OK_CONTROL,
    };
  }

  private launcherStateObj() {
    const paused = this.runState === 'paused';
    return {
      event: 'state',
      seq: this.eventSeq,
      t_ms: this.simMs,
      rev: this.rev,
      phase: this.runState === 'ended' ? 'ended' : 'running',
      paused,
      paused_at_ms: paused ? this.simMs : null,
      paused_at_ns: paused ? this.simMs * 1_000_000 : null,
      time_epoch: this.rev,
      holding: false,
      speed: this.speed,
      pacing: 'on-time',
      stop: { requests: 0, by: null },
      scenario: false,
      allowed: this.launcherAllowed(),
      outside: [],
    };
  }

  private variablesSummary() {
    if (this.runId === null || this.runState === 'none') {
      // Protocol 7 has no `off`: a run that is not running yet is still connecting to its Control Server
      return {
        state: 'connecting',
        reason: null,
        initial: { state: 'pending' },
        peers: [],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      };
    }
    return {
      state: this.runState === 'ended' ? 'ended' : 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers: this.peers.map((p) => ({
        name: p.name,
        connected: p.connected,
        step0_eligible: p.step0Eligible ?? true,
        incarnation: p.incarnation ?? `inc-${p.name}`,
        connection_id: p.connectionId ?? (p.connected ? 1 : 0),
        variables: p.variables.map(fullVarDef),
      })),
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
    };
  }

  private sessionSummary() {
    if (this.runId === null || this.runState === 'none') return null;
    const ended = this.runState === 'ended';
    return {
      id: this.runId,
      file: this.runFile,
      state: ended ? 'ended' : 'running',
      launcher: {
        pid: 1001,
        running: !ended,
        mode: 'cold',
        process_alive: !ended,
        exit_code: ended ? 0 : null,
        signal: null,
        silent_s: null,
      },
      stop: 'none',
      phase: ended ? 'ended' : 'running',
      launcher_state: ended ? null : this.launcherStateObj(),
      allowed: this.serverAllowed(),
      timeline_url: null,
      intent: {},
      result: ended ? { ok: true, passed: true, summary: 'ended', exit_code: 0 } : null,
      variables: this.variablesSummary(),
    };
  }

  private sendSeq(ws: WebSocket, msg: Record<string, unknown>): void {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify({ ...msg, stream_seq: this.streamSeq++ }));
  }

  broadcastSeq(msg: Record<string, unknown>): void {
    const seq = this.streamSeq++;
    const payload = JSON.stringify({ ...msg, stream_seq: seq });
    for (const ws of this.sockets) {
      if (ws.readyState === 1) ws.send(payload);
    }
  }

  broadcastValues(): void {
    if (this.runId === null || this.runState === 'none') return;
    const paused = this.runState === 'paused';
    const peersPayload: Record<
      string,
      { sample_ms: number; sample_connection_id: number; values: Record<string, unknown> }
    > = {};
    for (const [peer, vars] of Object.entries(this.values)) {
      const peerDef = this.peers.find((p) => p.name === peer);
      const sampleConnId = peerDef ? (peerDef.connectionId ?? (peerDef.connected ? 1 : 0)) : 1;
      peersPayload[peer] = {
        sample_ms: this.simMs,
        sample_connection_id: sampleConnId,
        values: { ...vars },
      };
    }
    for (const [ws, watchIds] of this.activeWatches) {
      if (ws.readyState !== 1) continue;
      for (const id of watchIds) {
        ws.send(
          JSON.stringify({
            type: 'values',
            watch_id: id,
            run_id: this.runId,
            sim_ms: this.simMs,
            sim_ns: this.simMs * 1_000_000,
            time_epoch: this.rev,
            paused,
            peers: peersPayload,
          }),
        );
      }
    }
  }

  private sendHello(ws: WebSocket): void {
    this.sendSeq(ws, {
      type: 'hello',
      vehicle_sil_gui: 7,
      features: ['sample-provenance-v1'],
      version: '0.13.0',
      instance: this.instance,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      allowed: this.serverAllowed(),
      session: this.sessionSummary(),
      replay: null,
    });
    if (this.runId !== null && this.runState !== 'none' && this.runState !== 'ended') {
      this.sendSeq(ws, {
        type: 'event',
        run_id: this.runId,
        event: {
          event: 'time',
          seq: ++this.eventSeq,
          t_ms: this.simMs,
          sim_ms: this.simMs,
          actual_speed: this.runState === 'paused' ? 0 : this.speed,
        },
      });
    }
    this.sendSeq(ws, {
      type: 'synced',
      run_id: this.runId,
      last_seq: this.eventSeq,
    });
  }

  /** Switches active `(instance, run_id)` and pushes a fresh `hello` + `synced` + `values` to all connected clients. */
  switchTarget(opts: {
    runId: string;
    instance?: string;
    paused?: boolean;
    simMs?: number;
    values?: Record<string, Record<string, number | boolean | string>>;
  }): void {
    this.runId = opts.runId;
    if (opts.instance !== undefined) this.instance = opts.instance;
    this.runState = opts.paused ? 'paused' : 'running';
    this.simMs = opts.simMs ?? 100;
    this.rev += 1;
    this.eventSeq += 1;
    this.queuedOps.clear();
    if (opts.values) {
      for (const [peer, vars] of Object.entries(opts.values)) {
        this.values[peer] = { ...(this.values[peer] ?? {}), ...vars };
      }
    }
    for (const ws of this.sockets) {
      this.sendHello(ws);
    }
    this.broadcastValues();
  }

  /** Disconnects or reconnects one ECU peer and notifies clients via `variables`. */
  setPeerConnected(peerName: string, connected: boolean): void {
    for (const p of this.peers) {
      if (p.name === peerName) p.connected = connected;
    }
    if (this.runId !== null) {
      this.broadcastSeq({
        type: 'variables',
        run_id: this.runId,
        variables: this.variablesSummary(),
      });
      this.broadcastValues();
    }
  }

  /** Abruptly drops all active WebSockets (simulating network disconnect). */
  dropWebSockets(): void {
    for (const ws of [...this.sockets]) {
      ws.close(1011, 'simulated disconnect');
    }
  }

  /** Applies one queued write operation (updating values and emitting WS `operation` + `values`). */
  applyOperation(seq: number, late = false): void {
    const queued = this.queuedOps.get(seq);
    if (!queued) return;
    this.queuedOps.delete(seq);
    const peersOutcome: Record<string, unknown> = {};
    for (const [peer, vars] of Object.entries(queued.writes)) {
      this.values[peer] = { ...(this.values[peer] ?? {}), ...vars };
      if (peer === 'Engine' && typeof vars['engine.throttle'] === 'number') {
        const speed = Math.round(600 + vars['engine.throttle'] * 30);
        this.values['Engine']!['engine.speed'] = speed;
        if (this.values['Dashboard']) {
          this.values['Dashboard']['dashboard.engine_speed'] = speed;
        }
      }
      peersOutcome[peer] = {
        state: 'applied',
        applied_at_ms: this.simMs,
        late,
        reason: null,
        applied_writes: Object.keys(vars).length,
        failed_write: null,
      };
    }
    this.broadcastSeq({
      type: 'operation',
      run_id: queued.runId,
      seq,
      state: 'applied',
      done: true,
      peers: peersOutcome,
    });
    this.broadcastValues();
  }

  private handleWs(ws: WebSocket): void {
    this.sockets.add(ws);
    this.totalWsConnections += 1;
    const watches = new Set<number>();
    this.activeWatches.set(ws, watches);

    let authed = false;
    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!authed && msg['type'] === 'auth') {
        authed = true;
        this.sendHello(ws);
        return;
      }
      if (msg['type'] === 'watch' && typeof msg['id'] === 'number') {
        watches.add(msg['id']);
        this.broadcastValues();
      } else if (msg['type'] === 'unwatch' && typeof msg['id'] === 'number') {
        watches.delete(msg['id']);
      }
    });

    ws.on('close', () => {
      this.sockets.delete(ws);
      this.activeWatches.delete(ws);
      for (const fn of [...this.wsCloseWaiters]) fn();
    });
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const text = Buffer.concat(chunks).toString('utf-8').trim();
    if (!text) return {};
    return JSON.parse(text) as Record<string, unknown>;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(text);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = parsed.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type, authorization, x-vehicle-sil-token',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    // Serve built /vsil/* bundles and manifest-registered chunks from build/gui-client/
    if (path.startsWith('/vsil/')) {
      const file = path.slice('/vsil/'.length);
      const allowed: Record<string, string> = {
        'vehicle-sil-gui-client.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-gui-ui.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-gui-can.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-gui-low.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-gui-protocol.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-gui-elements.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-gui-panel.mjs': 'text/javascript; charset=utf-8',
        'vehicle-sil-elements.css': 'text/css; charset=utf-8',
        'panel.d.ts': 'text/plain; charset=utf-8',
      };
      let contentType = allowed[file];
      if (!contentType && file.startsWith('chunks/') && !file.includes('..')) {
        const manifestPath = join(BUILD_CLIENT_DIR, 'vsil-manifest.json');
        if (existsSync(manifestPath)) {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
            chunks?: unknown;
          };
          if (Array.isArray(manifest.chunks) && manifest.chunks.includes(file)) {
            contentType = 'text/javascript; charset=utf-8';
          }
        }
      }
      if (!contentType || !existsSync(join(BUILD_CLIENT_DIR, file))) {
        res.writeHead(404).end('not found');
        return;
      }
      const data = readFileSync(join(BUILD_CLIENT_DIR, file));
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(data);
      return;
    }

    const custom = this.routes.get(path);
    if (custom) {
      res.writeHead(200, { 'content-type': custom.contentType, 'cache-control': 'no-store' });
      res.end(custom.body);
      return;
    }

    if (path === '/api/app' && req.method === 'GET') {
      this.sendJson(res, 200, {
        vehicle_sil_gui: 7,
        features: ['sample-provenance-v1'],
        version: '0.13.0',
        instance: this.instance,
        root: '/mock',
        initial_file: this.initialFile,
        launcher: {
          path: '/mock/vehicle_sil_launch',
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
            features: [
              'events',
              'stdin-commands',
              'request',
              'stdin-run-until',
              'state',
              'check-variables',
              'speed',
              'start-paused',
              'manual-participants',
              'time-commands',
              'control-links',
              'control-server',
              'initial-control-v1',
              'scenario',
              'timeline',
              'can-live',
            ],
          },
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
      });
      return;
    }

    if (path === '/api/configs' && req.method === 'GET') {
      this.sendJson(res, 200, {
        root: '/mock',
        files: this.configs.map((cfg) => ({
          path: cfg,
          modified: '2026-01-01T00:00:00Z',
          size: 512,
          simulation: true,
        })),
        truncated: false,
      });
      return;
    }

    if (path === '/api/scenarios' && req.method === 'GET') {
      this.sendJson(res, 200, { file: this.runFile, scenarios: [] });
      return;
    }

    if (path === '/api/run' && req.method === 'POST') {
      const body = await this.readJsonBody(req);
      this.recordedRuns.push(body);
      const nextId = String((Number(this.runId ?? '0') || 0) + 1);
      this.runId = nextId;
      if (typeof body['file'] === 'string' && body['file']) this.runFile = body['file'];
      this.runState = body['start_paused'] ? 'paused' : 'running';
      this.simMs = 0;
      this.rev += 1;
      this.eventSeq += 1;
      this.queuedOps.clear();
      this.sendJson(res, 200, { session: this.sessionSummary(), instance: this.instance });
      this.broadcastSeq({ type: 'session', session: this.sessionSummary() });
      this.broadcastSeq({
        type: 'variables',
        run_id: this.runId,
        variables: this.variablesSummary(),
      });
      this.eventSeq += 1;
      this.broadcastSeq({
        type: 'event',
        run_id: this.runId,
        event: this.launcherStateObj(),
      });
      this.broadcastValues();
      return;
    }

    if (
      (path === '/api/stop-session' || path === '/api/run/stop' || path === '/api/stop') &&
      req.method === 'POST'
    ) {
      this.runState = 'ended';
      this.rev += 1;
      this.eventSeq += 1;
      this.queuedOps.clear();
      this.sendJson(res, 200, { ok: true, session: this.sessionSummary() });
      this.broadcastSeq({ type: 'session', session: this.sessionSummary() });
      this.broadcastSeq({
        type: 'variables',
        run_id: this.runId,
        variables: this.variablesSummary(),
      });
      return;
    }

    if (path === '/api/time' && req.method === 'POST') {
      const body = await this.readJsonBody(req);
      this.recordedTimes.push(body);
      // The request body can arrive after switchTarget(); never apply it to another run.
      if (
        this.runId === null ||
        body['instance'] !== this.instance ||
        body['run_id'] !== this.runId
      ) {
        this.sendJson(res, 409, {
          error: {
            code: 'session-changed',
            message: 'run target mismatch',
            detail: { mutated: false },
          },
        });
        return;
      }
      const command = String(body['command'] ?? '');
      const id = typeof body['id'] === 'number' ? body['id'] : 1;
      if (command === 'pause') {
        this.runState = 'paused';
      } else if (command === 'resume') {
        this.runState = 'running';
      } else if (command === 'step') {
        const ms = typeof body['ms'] === 'number' ? body['ms'] : 10;
        this.simMs += ms;
      } else if (command === 'speed' && typeof body['speed'] === 'number') {
        this.speed = body['speed'];
      }
      this.rev += 1;
      const cmdSeq = ++this.eventSeq;
      this.sendJson(res, 200, {
        run_id: this.runId,
        command: { command, id },
        decision: {
          accepted: true,
          command,
          id,
          seq: cmdSeq,
          time_epoch: this.rev,
          at_ms: this.simMs,
          reason: null,
          message: null,
        },
      });
      this.broadcastSeq({
        type: 'event',
        run_id: this.runId,
        event: {
          event: 'command',
          seq: cmdSeq,
          t_ms: this.simMs,
          command,
          source: 'stdin',
          accepted: true,
          message: null,
          reason: null,
          ms: typeof body['ms'] === 'number' ? body['ms'] : null,
          id,
        },
      });
      this.broadcastSeq({
        type: 'event',
        run_id: this.runId,
        event: {
          event: 'time',
          seq: ++this.eventSeq,
          t_ms: this.simMs,
          sim_ms: this.simMs,
          actual_speed: this.runState === 'paused' ? 0 : this.speed,
        },
      });
      this.eventSeq += 1;
      this.broadcastSeq({
        type: 'event',
        run_id: this.runId,
        event: this.launcherStateObj(),
      });
      if (command === 'step' || command === 'resume') {
        for (const seq of [...this.queuedOps.keys()]) {
          this.applyOperation(seq);
        }
      }
      return;
    }

    if (path === '/api/write' && req.method === 'POST') {
      const body = (await this.readJsonBody(req)) as RecordedWrite['body'];
      const runId = this.runId ?? '1';
      const record: RecordedWrite = {
        index: this.recordedWrites.length + 1,
        body,
        runId,
        instance: body.instance ?? this.instance,
        headers: { ...req.headers },
      };
      this.recordedWrites.push(record);
      for (const fn of [...this.recordWaiters]) fn(record);

      if (body.instance && body.instance !== this.instance) {
        this.sendJson(res, 409, {
          error: { code: 'session-changed', message: 'instance mismatch' },
        });
        return;
      }

      const accept = (
        explicitSeq?: number,
        applyNow = this.autoApplyWrites && this.runState !== 'paused',
      ): number => {
        const seq = explicitSeq ?? ++this.opSeq;
        this.queuedOps.set(seq, { runId, writes: body.writes });
        this.sendJson(res, 200, { run_id: runId, operation: seq, all_queued: true });
        if (applyNow) {
          queueMicrotask(() => this.applyOperation(seq));
        }
        return seq;
      };

      if (this.holdWrites) {
        const held: HeldWrite = {
          record,
          accept,
          reject: (status, code, message) => {
            this.sendJson(res, status, { error: { code, message } });
          },
        };
        const waiter = this.writeWaiters.shift();
        if (waiter) waiter(held);
        else this.heldWrites.push(held);
        return;
      }

      accept();
      return;
    }

    res.writeHead(404).end('not found');
  }
}
