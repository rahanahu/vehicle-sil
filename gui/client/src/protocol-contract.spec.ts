import { makeJ1939Item, makeQueryItem, makeRetention } from './can-query-test-helpers';
import { createClient } from './client';
import { HttpError, HttpRequest, HttpTransport, errorMessage, fetchTransport } from './http';
import {
  parseProtocolJson,
  readAppInfo,
  readCanBuckets,
  readCanCodecDecodeBatchResponse,
  readCanCodecDecodeResponse,
  readCanCodecRegisterResponse,
  readCanCodecUnregisterResponse,
  readCanCodecsListResponse,
  readCanExportCreateResponse,
  readCanFramesQuery,
  readCanJ1939MessageDetail,
  readCanJ1939Messages,
  readCanRunSummary,
  readCheckResponse,
  readConfigList,
  readConfigText,
  readConnections,
  readDashboardResponse,
  readPrepareResponse,
  readRecording,
  readRunResponse,
  readRunSnapshotResponse,
  readSavedConfig,
  readScenarioList,
  readScenarioSaveResponse,
  readServerMessage,
  readSessionResponse,
  readSessionTimelines,
  readStepAndReadErrorDetail,
  readStepAndReadResponse,
  readTimeResponse,
  readWriteResponse,
} from './protocol';
import { FakeWebSockets } from './testing/fake-web-socket';
import { REQUIRE_ALL_QUEUED, WriteError } from './variables-types';
import {
  PASSED_THROUGH,
  RECORDS,
  UNKNOWN_EVENTS,
  analyzeLauncherReach,
} from './testing/launcher-reach';
import {
  httpExamples,
  protocolDirExists,
  protocolExamples,
  protocolSchemas,
  webSocketExamples,
} from './testing/protocol-examples';
import { PROTOCOL_EXAMPLE_NAMES, buildProtocolExample } from './testing/protocol-fixtures';

const HTTP_READERS: Record<string, (value: unknown) => unknown> = {
  'GET api/app': readAppInfo,
  'GET api/configs': readConfigList,
  'GET api/config': readConfigText,
  'POST api/check': readCheckResponse,
  'POST api/describe': readCheckResponse,
  'POST api/config': readSavedConfig,
  'POST api/connections': readConnections,
  'POST api/prepare': readPrepareResponse,
  'POST api/run': readRunResponse,
  'POST api/stop-session': readRunResponse,
  'POST api/time': readTimeResponse,
  'GET api/session': readSessionResponse,
  'POST api/write': readWriteResponse,
  'GET api/dashboard': readDashboardResponse,
  'GET api/scenarios': readScenarioList,
  'POST api/scenario': readScenarioSaveResponse,
  'GET api/recording': readRecording,
};

type JsonSchema = Record<string, unknown>;

function protocolDir(): string {
  const proc = (
    globalThis as unknown as {
      process: { cwd(): string; env: Record<string, string | undefined> };
    }
  ).process;
  return proc.env['VEHICLE_SIL_PROTOCOL_DIR'] || `${proc.cwd()}/../../build/gui-protocol`;
}

function toWireJson(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(toWireJson);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toWireJson(v)]),
    );
  }
  return value;
}

function resolveSchemaRef(root: JsonSchema, ref: string): JsonSchema {
  if (!ref.startsWith('#/')) throw new Error(`unsupported ref: ${ref}`);
  let current: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    if (typeof current !== 'object' || current === null) {
      throw new Error(`dangling ref: ${ref}`);
    }
    current = (current as Record<string, unknown>)[part];
  }
  if (typeof current !== 'object' || current === null) {
    throw new Error(`dangling ref: ${ref}`);
  }
  return current as JsonSchema;
}

function matchesJsonType(kind: string, value: unknown): boolean {
  if (kind === 'null') return value === null;
  if (kind === 'boolean') return typeof value === 'boolean';
  if (kind === 'string') return typeof value === 'string';
  if (kind === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (kind === 'array') return Array.isArray(value);
  if (kind === 'object')
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  return true;
}

function stableJsonKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJsonKey).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    const entries = Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJsonKey(obj[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function validateAgainstSchema(
  root: JsonSchema,
  rawSchema: JsonSchema,
  value: unknown,
  path = '$',
): string[] {
  const schema =
    typeof rawSchema['$ref'] === 'string' ? resolveSchemaRef(root, rawSchema['$ref']) : rawSchema;

  if ('oneOf' in schema && Array.isArray(schema['oneOf'])) {
    const disc = schema['discriminator'] as
      { propertyName?: string; mapping?: Record<string, string> } | undefined;
    if (
      disc?.propertyName &&
      disc.mapping &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const key = (value as Record<string, unknown>)[disc.propertyName];
      if (typeof key === 'string' && key in disc.mapping) {
        return validateAgainstSchema(root, { $ref: disc.mapping[key] }, value, path);
      }
      return [`${path}.${disc.propertyName}: unexpected discriminator ${JSON.stringify(key)}`];
    }
    const matches = (schema['oneOf'] as JsonSchema[]).filter(
      (branch) => validateAgainstSchema(root, branch, value, path).length === 0,
    );
    return matches.length === 1
      ? []
      : [`${path}: expected exactly 1 oneOf branch match (got ${matches.length})`];
  }

  if ('anyOf' in schema && Array.isArray(schema['anyOf'])) {
    const ok = (schema['anyOf'] as JsonSchema[]).some(
      (branch) => validateAgainstSchema(root, branch, value, path).length === 0,
    );
    return ok ? [] : [`${path}: value matched none of anyOf branches`];
  }

  if ('const' in schema && value !== schema['const']) {
    return [`${path}: expected ${JSON.stringify(schema['const'])}, got ${JSON.stringify(value)}`];
  }

  if ('enum' in schema && Array.isArray(schema['enum']) && !schema['enum'].includes(value)) {
    return [`${path}: expected one of ${JSON.stringify(schema['enum'])}`];
  }

  if (typeof schema['not'] === 'object' && schema['not'] !== null) {
    if (validateAgainstSchema(root, schema['not'] as JsonSchema, value, path).length === 0) {
      return [`${path}: matched forbidden 'not' subschema`];
    }
  }

  const kind = schema['type'];
  if (typeof kind === 'string') {
    if (!matchesJsonType(kind, value)) return [`${path}: expected ${kind}`];
  } else if (Array.isArray(kind)) {
    const allowed = kind.filter((entry): entry is string => typeof entry === 'string');
    if (allowed.length > 0 && !allowed.some((entry) => matchesJsonType(entry, value))) {
      return [`${path}: expected one of ${JSON.stringify(allowed)}`];
    }
  }

  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) {
      return [`${path}: length < ${schema['minLength']}`];
    }
    if (typeof schema['pattern'] === 'string' && !new RegExp(schema['pattern']).test(value)) {
      return [`${path}: does not match ${schema['pattern']}`];
    }
  }

  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) {
      return [`${path}: ${value} < ${schema['minimum']}`];
    }
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) {
      return [`${path}: ${value} > ${schema['maximum']}`];
    }
    if (typeof schema['exclusiveMinimum'] === 'number' && value <= schema['exclusiveMinimum']) {
      return [`${path}: ${value} <= ${schema['exclusiveMinimum']}`];
    }
    if (typeof schema['exclusiveMaximum'] === 'number' && value >= schema['exclusiveMaximum']) {
      return [`${path}: ${value} >= ${schema['exclusiveMaximum']}`];
    }
  }

  if (Array.isArray(value)) {
    const errors: string[] = [];
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) {
      errors.push(`${path}: length ${value.length} < minItems ${schema['minItems']}`);
    }
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems']) {
      errors.push(`${path}: length ${value.length} > maxItems ${schema['maxItems']}`);
    }
    if (schema['uniqueItems'] === true) {
      const seen = new Set<string>();
      for (const [i, item] of value.entries()) {
        const key = stableJsonKey(item);
        if (seen.has(key)) errors.push(`${path}[${i}]: duplicate item`);
        seen.add(key);
      }
    }
    const itemsSchema = schema['items'];
    if (Array.isArray(itemsSchema)) {
      const tupleSchemas = itemsSchema as JsonSchema[];
      const tupleLimit = Math.min(value.length, tupleSchemas.length);
      for (let i = 0; i < tupleLimit; i++) {
        errors.push(...validateAgainstSchema(root, tupleSchemas[i], value[i], `${path}[${i}]`));
      }
      if (value.length > tupleSchemas.length) {
        const extraSchema = schema['additionalItems'];
        if (extraSchema === false) {
          for (let i = tupleSchemas.length; i < value.length; i++) {
            errors.push(`${path}[${i}]: unexpected additional tuple item`);
          }
        } else if (typeof extraSchema === 'object' && extraSchema !== null) {
          for (let i = tupleSchemas.length; i < value.length; i++) {
            errors.push(
              ...validateAgainstSchema(root, extraSchema as JsonSchema, value[i], `${path}[${i}]`),
            );
          }
        }
      }
    } else if (typeof itemsSchema === 'object' && itemsSchema !== null) {
      for (const [i, item] of value.entries()) {
        errors.push(
          ...validateAgainstSchema(root, itemsSchema as JsonSchema, item, `${path}[${i}]`),
        );
      }
    }
    if (Array.isArray(schema['prefixItems'])) {
      const prefixSchemas = schema['prefixItems'] as JsonSchema[];
      const prefixLimit = Math.min(value.length, prefixSchemas.length);
      for (let i = 0; i < prefixLimit; i++) {
        errors.push(...validateAgainstSchema(root, prefixSchemas[i], value[i], `${path}[${i}]`));
      }
    }
    return errors;
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const errors: string[] = [];
    const props = (schema['properties'] as Record<string, JsonSchema> | undefined) ?? {};
    if (
      typeof schema['minProperties'] === 'number' &&
      Object.keys(obj).length < schema['minProperties']
    ) {
      errors.push(`${path}: property count < ${schema['minProperties']}`);
    }
    if (typeof schema['propertyNames'] === 'object' && schema['propertyNames'] !== null) {
      for (const key of Object.keys(obj)) {
        errors.push(
          ...validateAgainstSchema(
            root,
            schema['propertyNames'] as JsonSchema,
            key,
            `${path}.${key}`,
          ),
        );
      }
    }
    if (Array.isArray(schema['required'])) {
      for (const reqKey of schema['required'] as string[]) {
        if (!(reqKey in obj)) errors.push(`${path}.${reqKey}: missing required property`);
      }
    }
    if (schema['additionalProperties'] === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) errors.push(`${path}.${key}: unexpected additional property`);
      }
    }
    if (typeof schema['dependentRequired'] === 'object' && schema['dependentRequired'] !== null) {
      for (const [trigger, needed] of Object.entries(
        schema['dependentRequired'] as Record<string, string[]>,
      )) {
        if (trigger in obj) {
          for (const dep of needed) {
            if (!(dep in obj)) errors.push(`${path}.${dep}: required when ${trigger} is present`);
          }
        }
      }
    }
    for (const [key, propVal] of Object.entries(obj)) {
      if (key in props) {
        errors.push(...validateAgainstSchema(root, props[key], propVal, `${path}.${key}`));
      } else if (
        typeof schema['additionalProperties'] === 'object' &&
        schema['additionalProperties'] !== null
      ) {
        errors.push(
          ...validateAgainstSchema(
            root,
            schema['additionalProperties'] as JsonSchema,
            propVal,
            `${path}.${key}`,
          ),
        );
      }
    }
    return errors;
  }

  return [];
}

describe('generated OpenAPI 3.1 and WebSocket JSON Schemas align with client builders and readers', () => {
  it('covers all 36 HTTP endpoints and validates client request payloads against OpenAPI 3.1', async () => {
    const { openapi } = await protocolSchemas(protocolDir());
    expect(openapi['openapi']).toBe('3.1.0');
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;

    const expectedRoutes: [string, string][] = [
      ['get', '/api/app'],
      ['get', '/api/configs'],
      ['get', '/api/config'],
      ['post', '/api/config'],
      ['post', '/api/check'],
      ['post', '/api/describe'],
      ['post', '/api/connections'],
      ['post', '/api/prepare'],
      ['post', '/api/run'],
      ['post', '/api/stop-session'],
      ['post', '/api/time'],
      ['post', '/api/write'],
      ['get', '/api/session'],
      ['get', '/api/runs/{run_id}/snapshot'],
      ['post', '/api/runs/{run_id}/step-and-read'],
      ['get', '/api/dashboard'],
      ['get', '/api/scenarios'],
      ['post', '/api/scenario'],
      ['get', '/api/recording'],
      ['get', '/api/timeline/{run_id}'],
      ['get', '/api/runs/{run_id}/can/summary'],
      ['get', '/api/runs/{run_id}/can/frames'],
      ['get', '/api/runs/{run_id}/can/buckets'],
      ['get', '/api/runs/{run_id}/can/latest'],
      ['get', '/api/runs/{run_id}/can/j1939/messages'],
      ['get', '/api/runs/{run_id}/can/j1939/messages/{seq}'],
      ['post', '/api/runs/{run_id}/can/exports'],
      ['get', '/api/runs/{run_id}/can/exports/{export_id}'],
      ['get', '/api/can-monitor'],
      ['post', '/api/can-monitor'],
      ['post', '/api/can-monitor/stop'],
      ['get', '/api/direct/candidates'],
      ['post', '/api/direct/prepare'],
      ['post', '/api/direct/start'],
      ['get', '/api/direct'],
      ['post', '/api/direct/stop-all'],
      ['get', '/api/can-codecs'],
      ['post', '/api/can-codecs/register'],
      ['post', '/api/can-codecs/unregister'],
      ['post', '/api/can-codecs/decode'],
      ['post', '/api/can-codecs/decode-batch'],
    ];
    for (const [method, route] of expectedRoutes) {
      expect(paths[route]?.[method], `${method.toUpperCase()} ${route}`).toBeDefined();
    }

    const reqSchemaOf = (route: string): JsonSchema => {
      const op = paths[route]['post'];
      const rb = op['requestBody'] as { content: { 'application/json': { schema: JsonSchema } } };
      return rb.content['application/json'].schema;
    };

    const exampleResp = (name: string) =>
      (buildProtocolExample(name) as { response: unknown }).response;
    const recorded: HttpRequest[] = [];
    const http: HttpTransport = (req, done) => {
      recorded.push(req);
      const path = req.path.split('?')[0];
      const replies: Record<string, unknown> = {
        'api/prepare': { instance: 'inst-1' },
        'api/check': exampleResp('check-passed'),
        'api/describe': exampleResp('describe'),
        'api/config': { file: 'simulation.yaml', stamp: 'a'.repeat(64) },
        'api/scenario': { file: 'scenarios/saved.yaml', stamp: 'b'.repeat(64) },
        'api/connections': exampleResp('connections'),
        'api/run': { instance: 'inst-1', run_id: 'inst-1-1' },
        'api/stop-session': { instance: 'inst-1', run_id: 'inst-1-1' },
        'api/time': { run_id: 'inst-1-1', command: { command: 'pause' } },
        'api/write': { run_id: 'inst-1-1', operation: 1 },
        'api/can-monitor': {
          instance: 'inst-1',
          monitor: {
            id: 'can-monitor-1',
            registry_uri: 'silkit://127.0.0.1:8500',
            networks: ['CAN1'],
            participant_name: null,
            state: 'recording',
            error: null,
            can: {
              state: 'recording',
              reason: null,
              networks: ['CAN1'],
              total_frames: 0,
              kept_frames: 0,
              oldest_seq: null,
              latest_seq: 0,
              dropped: {
                total: 0,
                queue: 0,
                stream: 0,
                untimed: 0,
                buffer: 0,
                by_network: {},
              },
            },
          },
        },
        'api/can-monitor/stop': { instance: 'inst-1', monitor: null },
        'api/direct/candidates': {
          instance: 'inst-1',
          candidates: [{ id: 'cand-1', label: 'Diag', version: 'v1' }],
        },
        'api/direct/prepare': {
          version: 'prep-1',
          peer: 'Diag',
          channels: [
            {
              id: 'ch-1',
              label: 'virtual:1',
              hw_type: 1,
              hw_index: 0,
              serial: 1,
              hw_channel: 0,
              busy: false,
              shared: false,
            },
          ],
        },
        'api/direct/start': { instance: 'inst-1', target: 'D1' },
        'api/direct': {
          instance: 'inst-1',
          targets: [
            {
              target: 'D1',
              peer: 'Diag',
              channel: 'virtual:1',
              state: 'running',
              result: null,
              shared_bus: false,
            },
          ],
        },
        'api/direct/stop-all': {
          instance: 'inst-1',
          results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
        },
      };
      done({ ok: true, body: replies[path] ?? {} });
      return () => undefined;
    };

    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret-token',
        http,
        socket: sockets.factory,
      });

      // Bring WS session online so targeted stop / time / write build real targeted requests
      const runningResp = exampleResp('session-running') as {
        instance: string;
        session: Record<string, unknown>;
        allowed: Record<string, unknown>;
        runtime: Record<string, unknown>;
      };
      client.connect();
      const sock = sockets.last();
      sock.open();
      sock.send({
        type: 'hello',
        vehicle_sil_gui: 7,
        version: '0.7.0',
        instance: 'inst-1',
        stream_seq: 1,
        session: {
          ...runningResp.session,
          id: 'inst-1-1',
          variables: {
            state: 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'Engine',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-Engine',
                connection_id: 1,
                variables: [],
              },
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
            operations_open_omitted: 0,
          },
        },
        allowed: runningResp.allowed,
        replay: null,
        runtime: runningResp.runtime,
      });
      sock.send({ type: 'synced', stream_seq: 1, run_id: 'inst-1-1', last_seq: 1 });
      vi.advanceTimersByTime(100);

      await client.prepare({ file: 'simulation.yaml', disable: ['Logger'] });
      await client.check({ file: 'simulation.yaml', disable: ['Dashboard'] });
      await client.check({ file: 'simulation.yaml', text: 'vehicle_sil_simulation: 2\n' });
      await client.describe({ file: 'simulation.yaml' });
      await client.saveConfig({
        file: 'simulation.yaml',
        text: 'vehicle_sil_simulation: 2\n',
        stamp: 'a'.repeat(64),
      });
      await client.saveScenario({
        file: 'scenarios/saved.yaml',
        text: 'vehicle_sil_scenario: 2\nsteps: []\n',
        overwrite: true,
      });
      await client.connections({ file: 'connect.yaml', network: 'ETH' });
      await client.run.stop();
      expect(client.time.step(100)).toEqual({ sent: true });
      const stepId = (recorded.at(-1)?.body as { id?: number } | undefined)?.id ?? null;
      expect(typeof stepId).toBe('number');
      // Clear waiting state via a matching command event so a second time command is emitted
      sock.send({
        type: 'event',
        stream_seq: 2,
        run_id: 'inst-1-1',
        event: {
          event: 'command',
          seq: 99,
          command: 'step',
          source: 'stdin',
          accepted: true,
          message: null,
          reason: null,
          ms: 100,
          at_ms: 100,
          id: stepId,
        },
      });
      vi.advanceTimersByTime(100);
      expect(client.time.setSpeed('max')).toEqual({ sent: true });
      const writePromise = client.variables.write({ Engine: { 'engine.demand': 40 } });
      // Settle the write operation cleanly so no dangling rejection happens on client.close()
      sock.send({
        type: 'operation',
        stream_seq: 3,
        run_id: 'inst-1-1',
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
      });
      vi.advanceTimersByTime(100);
      await writePromise;

      const watch = client.variables.watch([{ peer: 'Engine', name: 'engine.speed' }], {
        periodMs: 100,
      });
      watch.close();

      // Start run on a fresh idle client
      const idleClient = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret-token',
        http,
        socket: sockets.factory,
      });
      await idleClient.run.start({
        file: 'simulation.yaml',
        disable: [],
        record_can: true,
        can_max_bytes: 67_108_864,
        speed: 'max',
        start_paused: true,
      });
      await idleClient.canMonitor();
      await idleClient.startCanMonitor({
        registry_uri: 'silkit://127.0.0.1:8500',
        networks: ['CAN1'],
      });
      await idleClient.stopCanMonitor();
      await idleClient.directCandidates();
      await idleClient.prepareDirect({ instance: 'inst-1', id: 'cand-1', version: 'v1' });
      await idleClient.startDirect({ instance: 'inst-1', id: 'ch-1', version: 'prep-1' });
      await idleClient.directStatus();
      await idleClient.stopAllDirect({ instance: 'inst-1', targets: ['D1'] });

      const postRequests = recorded.filter((r) => r.method === 'POST');
      expect(postRequests.map((r) => r.path)).toEqual(
        expect.arrayContaining([
          'api/prepare',
          'api/check',
          'api/describe',
          'api/config',
          'api/scenario',
          'api/connections',
          'api/stop-session',
          'api/time',
          'api/write',
          'api/run',
          'api/can-monitor',
          'api/can-monitor/stop',
          'api/direct/prepare',
          'api/direct/start',
          'api/direct/stop-all',
        ]),
      );
      for (const req of postRequests) {
        const route = `/${req.path.split('?')[0]}`;
        const errors = validateAgainstSchema(openapi, reqSchemaOf(route), req.body, route);
        expect(errors, `${route}: ${JSON.stringify(req.body)}`).toEqual([]);
      }

      // Verify negative schema checks catch targeting & extra-key drift
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/time'), {
          command: 'pause',
          run_id: 'inst-1-1',
        }).length,
      ).toBeGreaterThan(0);
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/prepare'), {
          file: 'simulation.yaml',
          unknown_field: 1,
        }).length,
      ).toBeGreaterThan(0);
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/prepare'), {
          file: 'simulation.yaml',
          variant: null,
        }).length,
      ).toBeGreaterThan(0);
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/run'), {
          file: 'simulation.yaml',
          connect: { '': 'eth0' },
        }).length,
      ).toBeGreaterThan(0);
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/write'), {
          run_id: 'inst-1-1',
          writes: {},
        }).length,
      ).toBeGreaterThan(0);

      // Validate CAN ASC export request & response against OpenAPI 3.1 + client reader
      const exportReq = {
        format: 'asc',
        networks: ['CAN_A'],
        from_ms: 1.5,
        to_ms: 10.0,
        on_unsupported: 'skip',
      };
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/runs/{run_id}/can/exports'), exportReq),
      ).toEqual([]);
      expect(
        validateAgainstSchema(openapi, reqSchemaOf('/api/runs/{run_id}/can/exports'), {
          format: 'asc',
          networks: null,
        }).length,
      ).toBeGreaterThan(0);

      const exportRespSchema = (
        paths['/api/runs/{run_id}/can/exports']['post']['responses'] as Record<
          string,
          { content: { 'application/json': { schema: JsonSchema } } }
        >
      )['200'].content['application/json'].schema;
      const exportRespSample = {
        instance: 'inst-1',
        run_id: 'inst-1-1',
        export_id: 'exp-1',
        filename: 'run-inst-1-1.asc',
        size_bytes: 128,
        api_download_path: 'api/runs/inst-1-1/can/exports/exp-1',
        download_url: 'can-exports/ticket123/run-inst-1-1.asc',
        scope: {
          format: 'asc',
          networks: ['CAN_A'],
          can_ids: null,
          extended: null,
          rtr: null,
          fd: null,
          pgns: null,
          sas: null,
          das: null,
          da_kind: null,
          from_ns: 1_500_000,
          to_ns: 10_000_000,
          on_unsupported: 'skip',
        },
        report: {
          format: 'asc',
          execution: {
            complete: true,
            matched_frames: 2,
            written_frames: 2,
            skipped_frames: 0,
            first_seq: 1,
            last_seq: 2,
            first_at_ns: 2_000_000,
            last_at_ns: 5_000_000,
          },
          source_gaps: {
            may_have_gaps: false,
            clean_close: true,
            requested_evicted: false,
            matching_networks_have_untimed_drops: false,
            matching_networks_untimed_dropped: 0,
            recording_dropped_frames: 0,
            recording_untimed_dropped: 0,
            affected_networks: [],
          },
          conversion: {
            has_value_or_frame_loss: false,
            value_losses: {},
            skipped_frames: 0,
            skipped_reasons: {},
            omitted_source_fields: ['seq'],
            assumed_target_defaults: ['header_epoch_date'],
            format_metadata: { channel_map: { '1': 'CAN_A' } },
          },
        },
      };
      expect(validateAgainstSchema(openapi, exportRespSchema, exportRespSample)).toEqual([]);
      expect(toWireJson(readCanExportCreateResponse(exportRespSample))).toEqual(exportRespSample);

      client.close();
      idleClient.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates client WS frames against ws-client.schema.json and covers all 15 ws-server types', async () => {
    const { wsClient, wsServer } = await protocolSchemas(protocolDir());
    const runningResp = (buildProtocolExample('session-running') as { response: unknown })
      .response as {
      session: Record<string, unknown>;
      allowed: Record<string, unknown>;
      runtime: Record<string, unknown>;
    };
    const sockets = new FakeWebSockets();
    vi.useFakeTimers();
    let sentFrames: unknown[];
    try {
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret-token',
        http: (_req, done) => {
          done({ ok: true, body: {} });
          return () => undefined;
        },
        socket: sockets.factory,
      });
      client.connect();
      const sock = sockets.last();
      sock.open();
      sock.send({
        type: 'hello',
        vehicle_sil_gui: 7,
        version: '0.7.0',
        instance: 'inst-1',
        stream_seq: 1,
        session: { ...runningResp.session, id: 'inst-1-1' },
        allowed: runningResp.allowed,
        replay: null,
        runtime: runningResp.runtime,
      });
      sock.send({ type: 'synced', stream_seq: 1, run_id: 'inst-1-1', last_seq: 1 });
      vi.advanceTimersByTime(100);
      const watch = client.variables.watch('all', { periodMs: 100 });
      await Promise.resolve();
      watch.close();
      await Promise.resolve();
      const stopCan = client.can.watch({ periodMs: 100 });
      await Promise.resolve();
      stopCan();
      await Promise.resolve();
      sentFrames = [...sock.sent];
      client.close();
    } finally {
      vi.useRealTimers();
    }

    expect(sentFrames.map((m) => (m as { type: string }).type)).toEqual([
      'auth',
      'watch',
      'unwatch',
      'watch_can',
      'unwatch_can',
    ]);
    for (const [i, frame] of sentFrames.entries()) {
      expect(
        validateAgainstSchema(wsClient, wsClient, frame, `ws-client[${i}]`),
        JSON.stringify(frame),
      ).toEqual([]);
    }

    // Every server->client frame type in ws-server.schema.json is seen in examples and read by readServerMessage
    const mapping = (wsServer['discriminator'] as { mapping: Record<string, string> }).mapping;
    const schemaTypes = Object.keys(mapping).sort();
    expect(schemaTypes).toEqual([
      'allowed',
      'availability',
      'can_frames',
      'can_status',
      'dropped',
      'error',
      'event',
      'hello',
      'operation',
      'resync',
      'runtime',
      'session',
      'synced',
      'values',
      'variables',
    ]);
    const exampleTypes = new Set(
      (await webSocketExamples()).flatMap((ex) =>
        ex.server.map((m) => (m as { type: string }).type),
      ),
    );
    // `runtime` is emitted live on prepare/run transitions; validate it against ws-server.schema.json and readServerMessage
    const runtimeFrame = {
      type: 'runtime',
      stream_seq: 4,
      runtime: {
        mode: 'hot',
        state: 'ready',
        config: 'simulation.yaml',
        reason: null,
        message: null,
      },
    };
    expect(validateAgainstSchema(wsServer, wsServer, runtimeFrame, 'ws-runtime')).toEqual([]);
    expect(readServerMessage(runtimeFrame)).toMatchObject({ type: 'runtime' });

    // Validate optional standalone external CAN monitor fields on `hello` and `can_status`
    const monitorMeta = {
      id: 'can-monitor-1',
      registry_uri: 'silkit://127.0.0.1:8500',
      networks: ['CAN1'],
      participant_name: null,
      state: 'recording',
      error: null,
    };
    const monitorCanSummary = {
      state: 'recording',
      reason: null,
      networks: ['CAN1'],
      total_frames: 1,
      kept_frames: 1,
      oldest_seq: 1,
      latest_seq: 1,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    };
    const helloWithMonitor = {
      type: 'hello',
      vehicle_sil_gui: 7,
      version: '0.7.0',
      instance: 'inst-1',
      stream_seq: 1,
      session: null,
      allowed: runningResp.allowed,
      replay: null,
      runtime: runningResp.runtime,
      can_monitor: { ...monitorMeta, can: monitorCanSummary },
    };
    expect(validateAgainstSchema(wsServer, wsServer, helloWithMonitor, 'ws-hello-monitor')).toEqual(
      [],
    );
    expect(readServerMessage(helloWithMonitor)).toMatchObject({
      type: 'hello',
      can_monitor: { id: 'can-monitor-1', registry_uri: 'silkit://127.0.0.1:8500' },
    });
    const canStatusWithMonitor = {
      type: 'can_status',
      stream_seq: 5,
      run_id: 'can-monitor-1',
      can: monitorCanSummary,
      monitor: monitorMeta,
    };
    expect(
      validateAgainstSchema(wsServer, wsServer, canStatusWithMonitor, 'ws-can-status-monitor'),
    ).toEqual([]);
    expect(readServerMessage(canStatusWithMonitor)).toMatchObject({
      type: 'can_status',
      run_id: 'can-monitor-1',
      monitor: { id: 'can-monitor-1', state: 'recording' },
    });

    exampleTypes.add('runtime');
    expect([...exampleTypes].sort()).toEqual(schemaTypes);
  });

  it('decodes all 61 real Python-exported examples and checks launcher-event reachability', async () => {
    const dir = `${protocolDir()}/examples`;
    expect(
      await protocolDirExists(dir),
      `missing Python-exported examples directory ${dir}: run pytest gui/server/tests/test_protocol_examples.py with VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES=${dir}`,
    ).toBe(true);

    const exportedMap = await protocolExamples(dir);
    expect([...exportedMap.keys()].sort()).toEqual([...PROTOCOL_EXAMPLE_NAMES].sort());

    const exportedHttp = await httpExamples(dir);
    const exportedWs = await webSocketExamples(dir);
    expect(exportedHttp.length + exportedWs.length).toBe(PROTOCOL_EXAMPLE_NAMES.length);
    expect(exportedHttp.length).toBe(37);
    expect(exportedWs.length).toBe(24);

    for (const example of exportedHttp) {
      const key = `${example.request.method} ${example.request.path.split('?')[0]}`;
      if (example.status >= 400) {
        const error = HttpError.from(example.status, '', example.response);
        const message = (example.response as { error: { message: string } }).error.message;
        expect(errorMessage(error), example.name).toBe(message);
        continue;
      }
      if (key.startsWith('GET api/timeline/')) {
        expect((example.response as Record<string, unknown>)['vehicle_sil_timeline']).toBe(4);
        continue;
      }
      const read = HTTP_READERS[key];
      expect(read, `${example.name}: no reader for ${key}`).toBeDefined();
      const parsed = read(example.response);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'unreadable' in parsed &&
        Array.isArray((parsed as { unreadable?: unknown }).unreadable)
      ) {
        expect((parsed as { unreadable: string[] }).unreadable, example.name).toEqual([]);
      }
    }

    const allowUnreadable = new Set(['ws-loose-fields', 'ws-kept-limit']);
    for (const example of exportedWs) {
      expect(example.server.length, example.name).toBeGreaterThan(0);
      for (const [i, message] of example.server.entries()) {
        const read = readServerMessage(message);
        const raw = message as { type: string; event?: { event: string } };
        if (raw.type === 'event' && raw.event?.event === 'mystery') {
          expect(read, `${example.name} server[${i}]`).toBeNull();
        } else {
          expect(read?.type, `${example.name} server[${i}]`).toBe(raw.type);
          if (!allowUnreadable.has(example.name)) {
            if (read?.type === 'event') {
              expect(read.event.unreadable ?? [], `${example.name} server[${i}]`).toEqual([]);
            } else if ((read?.type === 'hello' || read?.type === 'session') && read.session) {
              expect(read.session.unreadable, `${example.name} server[${i}]`).toEqual([]);
            }
          }
        }
      }
    }

    const reach = analyzeLauncherReach(exportedHttp, exportedWs);
    for (const kind of [
      'check result',
      'run result',
      'finding',
      'event check',
      'event result',
      'event scenario_step',
    ]) {
      expect(reach.kinds, `real exported examples have no whole ${kind}`).toContain(kind);
    }
    expect([...reach.notRaw].filter((key) => !RECORDS.includes(key)).sort()).toEqual([]);
    expect([...reach.lost].sort()).toEqual([]);
    expect(
      [...reach.untyped].filter((key) => !PASSED_THROUGH.includes(key)).sort(),
      'real Python-exported examples contain an untyped launcher key missing from PASSED_THROUGH',
    ).toEqual([]);
    expect([...reach.unknownEvents].sort()).toEqual(Object.keys(UNKNOWN_EVENTS).sort());
  });

  it('validates all 61 in-memory TypeScript fixtures against Python-generated OpenAPI 3.1 and WS schemas', async () => {
    const {
      openapi,
      wsServer,
      wsClient,
      wsCommandEvent,
      timeline: timelineSchema,
    } = await protocolSchemas(protocolDir());
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;
    const components = openapi['components'] as { schemas: Record<string, JsonSchema> };
    const errorSchema = components.schemas['ErrorResponse'];

    const tsHttp = await httpExamples();
    const tsWs = await webSocketExamples();
    expect(tsHttp.length).toBe(37);
    expect(tsWs.length).toBe(24);

    const openApiRoute = (rawPath: string): string => {
      const clean = `/${rawPath.split('?')[0].replace(/^\/+/, '')}`;
      return clean.startsWith('/api/timeline/') ? '/api/timeline/{run_id}' : clean;
    };

    for (const example of tsHttp) {
      const method = example.request.method.toLowerCase();
      const route = openApiRoute(example.request.path);
      const op = paths[route]?.[method];
      expect(
        op,
        `${example.name}: missing OpenAPI op ${method.toUpperCase()} ${route}`,
      ).toBeDefined();
      const responses = op['responses'] as Record<string, JsonSchema>;
      expect(
        String(example.status) in responses,
        `${example.name}: status ${example.status} missing from ${method.toUpperCase()} ${route}`,
      ).toBe(true);

      const reqBody = example.request.body;
      const reqSchema = (
        op['requestBody'] as
          { content?: { 'application/json'?: { schema: JsonSchema } } } | undefined
      )?.content?.['application/json']?.schema;

      if (example.status >= 400) {
        expect(
          validateAgainstSchema(openapi, errorSchema, example.response, `${example.name}.response`),
          `${example.name} error response`,
        ).toEqual([]);
        if (reqSchema && reqBody !== undefined && ![400, 413, 415].includes(example.status)) {
          expect(
            validateAgainstSchema(openapi, reqSchema, reqBody, `${example.name}.request`),
            `${example.name} error request`,
          ).toEqual([]);
        }
        continue;
      }

      if (reqSchema && reqBody !== undefined) {
        expect(
          validateAgainstSchema(openapi, reqSchema, reqBody, `${example.name}.request`),
          `${example.name} request`,
        ).toEqual([]);
      }
      if (route === '/api/timeline/{run_id}') {
        expect(
          validateAgainstSchema(
            timelineSchema,
            timelineSchema,
            example.response,
            `${example.name}.response`,
          ),
          `${example.name} timeline response`,
        ).toEqual([]);
      } else {
        const respSchema = (
          responses['200']['content'] as { 'application/json': { schema: JsonSchema } }
        )['application/json'].schema;
        expect(
          validateAgainstSchema(openapi, respSchema, example.response, `${example.name}.response`),
          `${example.name} response`,
        ).toEqual([]);
      }
    }

    for (const example of tsWs) {
      for (const [i, cmsg] of example.client.entries()) {
        expect(
          validateAgainstSchema(wsClient, wsClient, cmsg, `${example.name}.client[${i}]`),
          `${example.name}.client[${i}]`,
        ).toEqual([]);
      }

      for (const [i, smsg] of example.server.entries()) {
        const raw = smsg as { type: string; event?: { event?: string } };
        if (example.name === 'ws-loose-fields' && raw.type === 'event') continue;
        expect(
          validateAgainstSchema(wsServer, wsServer, smsg, `${example.name}.server[${i}]`),
          `${example.name}.server[${i}]`,
        ).toEqual([]);
        if (raw.type === 'event' && raw.event?.event === 'command') {
          expect(
            validateAgainstSchema(
              wsCommandEvent,
              wsCommandEvent,
              smsg,
              `${example.name}.server[${i}]`,
            ),
            `${example.name}.server[${i}] command event`,
          ).toEqual([]);
        }
      }
    }
  });

  it('validates CAN history REST responses against OpenAPI 3.1 schemas and client readers', async () => {
    const { openapi } = await protocolSchemas(protocolDir());
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;

    const retention = makeRetention({
      total_frames: 5_000,
      retained_frames: 4_800,
      dropped_frames: 200,
      oldest_seq: 201,
      latest_seq: 5_000,
      oldest_at_ns: 200_000_000n,
      latest_at_ns: 5_000_000_000n,
      oldest_ms: 200,
      latest_ms: 5_000,
    });
    const sampleJ1939Msg = makeJ1939Item(201, 203, {
      last_seq: 204,
      started_at_ns: 200_000_000n,
      started_at_ms: 200,
      network: 'J1939_CAN',
      transport: 'bam',
      priority: 7,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      sa: 0x21,
      sa_hex: '0x21',
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global',
      length: 20,
      expected_length: 20,
      packets_expected: 3,
      packets_received: 3,
      frame_count: 4,
      data: '101112131415161718191A1B1C1D1E1F20212223',
    });

    const cases: {
      route: string;
      payload: unknown;
      read: (value: unknown) => unknown;
    }[] = [
      {
        route: '/api/runs/{run_id}/can/summary',
        payload: {
          format: 1,
          retention,
          networks: [
            {
              name: 'J1939_CAN',
              total_frames: 5_000,
              dropped_frames: 200,
              untimed_dropped: 0,
              dropped_from_ns: 0n,
              dropped_before_ns: 200_000_000n,
              dropped_from_ms: 0,
              dropped_before_ms: 200,
            },
          ],
        },
        read: readCanRunSummary,
      },
      {
        route: '/api/runs/{run_id}/can/frames',
        payload: {
          retention,
          networks: ['J1939_CAN'],
          items: [makeQueryItem(201, 200)],
          has_more: true,
          scan_limited: false,
          cursor_seq: 201,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
        },
        read: readCanFramesQuery,
      },
      {
        route: '/api/runs/{run_id}/can/buckets',
        payload: {
          retention,
          from_ns: 200_000_000n,
          to_ns: 5_000_000_000n,
          from_ms: 200,
          to_ms: 5_000,
          buckets: [
            {
              from_ns: 200_000_000n,
              to_ns: 2_600_000_000n,
              from_ms: 200,
              to_ms: 2_600,
              count: 2_400,
              first_seq: 201,
              last_seq: 2_600,
            },
          ],
          approximate: false,
          complete: true,
          cursor_seq: null,
        },
        read: readCanBuckets,
      },
      {
        route: '/api/runs/{run_id}/can/j1939/messages',
        payload: {
          retention,
          networks: ['J1939_CAN'],
          items: [sampleJ1939Msg],
          has_more: false,
          scan_limited: false,
          cursor_at_ns: null,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        },
        read: readCanJ1939Messages,
      },
      {
        route: '/api/runs/{run_id}/can/j1939/messages/{seq}',
        payload: {
          retention,
          networks: ['J1939_CAN'],
          found: true,
          evicted: false,
          partial_frames_evicted: false,
          message: sampleJ1939Msg,
          frames: [
            {
              frame: {
                seq: 201,
                at_ns: 200_000_000n,
                at_ms: 200,
                network: 'J1939_CAN',
                id: 0x1cecff21,
                id_hex: '0x1CECFF21',
                extended: true,
                dlc: 8,
                data: '20140003FFCAFE00',
                rtr: false,
                fd: false,
                j1939: {
                  priority: 7,
                  pgn: 0xec00,
                  pgn_hex: '0xEC00',
                  sa: 0x21,
                  sa_hex: '0x21',
                  da: 0xff,
                  da_hex: '0xFF',
                  da_kind: 'global',
                  pdu1: true,
                },
              },
              role: 'bam',
              tp_seq: null,
              retransmit: false,
              conflicting: false,
              bad_packet: false,
              from_responder: false,
              direction: 'initiator',
            },
          ],
        },
        read: readCanJ1939MessageDetail,
      },
    ];

    for (const c of cases) {
      const op = paths[c.route]?.['get'];
      expect(op, `missing OpenAPI op GET ${c.route}`).toBeDefined();
      const responses = op['responses'] as Record<string, JsonSchema>;
      const respSchema = (
        responses['200']['content'] as { 'application/json': { schema: JsonSchema } }
      )['application/json'].schema;
      expect(
        validateAgainstSchema(openapi, respSchema, toWireJson(c.payload), `${c.route}.response`),
        `${c.route} OpenAPI response`,
      ).toEqual([]);
      expect(c.read(c.payload)).toEqual(c.payload);
    }

    const codecInfo = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'codecs/engine.yaml',
      format: 'yaml',
      source_kind: 'file',
      origin: 'user',
      file: 'codecs/engine.yaml',
      message_count: 2,
      raw_count: 1,
      j1939_count: 1,
    };
    const codecCases: {
      method: 'get' | 'post';
      route: string;
      request?: unknown;
      response: unknown;
      read: (v: unknown) => unknown;
    }[] = [
      {
        method: 'get',
        route: '/api/can-codecs',
        response: {
          instance: 'inst-1',
          available: true,
          reason: null,
          codec_revision: 1,
          networks: { CAN1: [codecInfo] },
          items: [codecInfo],
          sync_warnings: [],
        },
        read: readCanCodecsListResponse,
      },
      {
        method: 'post',
        route: '/api/can-codecs/register',
        request: {
          network: 'CAN1',
          file: 'codecs/engine.yaml',
          format: 'yaml',
        },
        response: {
          instance: 'inst-1',
          codec_revision: 1,
          codec: codecInfo,
          warnings: [],
        },
        read: readCanCodecRegisterResponse,
      },
      {
        method: 'post',
        route: '/api/can-codecs/unregister',
        request: { id: 'codec-1' },
        response: {
          instance: 'inst-1',
          codec_revision: 2,
          removed_ids: ['codec-1'],
        },
        read: readCanCodecUnregisterResponse,
      },
      {
        method: 'post',
        route: '/api/can-codecs/decode',
        request: {
          kind: 'raw',
          network: 'CAN1',
          can_id: 0x100,
          extended: false,
          rtr: false,
          data: 'FFFFFFFFFFFFFFFF',
        },
        response: {
          codec_revision: 1,
          kind: 'raw',
          network: 'CAN1',
          matched: true,
          status: 'decoded',
          transfer_status: null,
          source_id: 'codec-1',
          filename: 'codecs/engine.yaml',
          definition: {
            name: 'Wide64',
            comment: '',
            match_kind: 'raw',
            pgn: null,
            pgn_hex: null,
            can_id: 0x100,
            can_id_hex: '0x100',
            extended: false,
            sa: null,
            da: null,
            length: 8,
          },
          payload_length: 8,
          expected_length: 8,
          reason: null,
          signals: [
            {
              name: 'counter64',
              state: 'valid',
              raw: '18446744073709551615',
              raw_hex: '0xFFFFFFFFFFFFFFFF',
              physical: 1.8446744073709552e19,
              unit: '',
              enum_name: null,
              special_name: null,
              spn: null,
              start_bit: 0,
              length: 64,
              byte_order: 'little',
              signed: false,
              scale: 1,
              offset: 0,
              raw_min: '0',
              raw_max: '18446744073709551615',
              comment: '',
            },
          ],
        },
        read: readCanCodecDecodeResponse,
      },
      {
        method: 'post',
        route: '/api/can-codecs/decode-batch',
        request: {
          max_signals: 6,
          items: [
            {
              kind: 'raw',
              network: 'CAN1',
              can_id: 0x100,
              extended: false,
              data: 'FFFFFFFFFFFFFFFF',
            },
            {
              kind: 'raw',
              network: 'CAN_OTHER',
              can_id: 0x200,
              extended: false,
              data: '00',
            },
          ],
        },
        response: {
          codec_revision: 1,
          items: [
            {
              status: 'decoded',
              transfer_status: null,
              source_id: 'codec-1',
              message_name: 'Wide64',
              total_signals: 1,
              error_count: 0,
              signals: [
                {
                  name: 'counter64',
                  state: 'valid',
                  physical: 1.8446744073709552e19,
                  unit: '',
                  label: null,
                  exact: '18446744073709551615',
                },
              ],
            },
            null,
          ],
        },
        read: readCanCodecDecodeBatchResponse,
      },
    ];

    for (const c of codecCases) {
      const op = paths[c.route]?.[c.method];
      expect(op, `missing OpenAPI op ${c.method.toUpperCase()} ${c.route}`).toBeDefined();
      if (c.request !== undefined) {
        const reqBody = op['requestBody'] as {
          content: { 'application/json': { schema: JsonSchema } };
        };
        expect(
          validateAgainstSchema(
            openapi,
            reqBody.content['application/json'].schema,
            c.request,
            `${c.route}.request`,
          ),
          `${c.route} OpenAPI request`,
        ).toEqual([]);
      }
      const responses = op['responses'] as Record<string, JsonSchema>;
      const respSchema = (
        responses['200']['content'] as { 'application/json': { schema: JsonSchema } }
      )['application/json'].schema;
      expect(
        validateAgainstSchema(openapi, respSchema, c.response, `${c.route}.response`),
        `${c.route} OpenAPI response`,
      ).toEqual([]);
      expect(c.read(c.response)).toEqual(c.response);
    }
  });

  it('validates RetainedTimelineSummary across OpenAPI SessionResponse and WS hello/session schemas', async () => {
    const { openapi, wsServer } = await protocolSchemas(protocolDir());
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;
    const sessionRespSchema = (
      paths['/api/session']['get']['responses'] as Record<
        string,
        { content: { 'application/json': { schema: JsonSchema } } }
      >
    )['200'].content['application/json'].schema;

    const runningResp = (buildProtocolExample('session-running') as { response: unknown })
      .response as {
      instance: string;
      session: Record<string, unknown>;
      allowed: Record<string, unknown>;
      runtime: Record<string, unknown>;
    };
    const sampleTimeline = {
      run_id: 'inst-1-1',
      timeline_url: 'api/timeline/inst-1-1',
      file: 'simulation.yaml',
      variant: null,
      scenario: 'scenarios/fails.yaml',
      scenario_name: 'Fail check',
      case: null,
      params: { speed: 10 },
      status: 'failed',
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: '2026-01-01T00:00:01.000Z',
      ended_sim_ms: 0,
      has_can_log: false,
    };

    const sessionWithTimelines = {
      instance: runningResp.instance,
      session: null,
      allowed: runningResp.allowed,
      runtime: runningResp.runtime,
      timelines: [sampleTimeline],
    };
    expect(validateAgainstSchema(openapi, sessionRespSchema, sessionWithTimelines)).toEqual([]);
    expect(readSessionTimelines(sessionWithTimelines)).toEqual([sampleTimeline]);

    // SessionResponse without timelines stays backward-compatible.
    const sessionWithoutTimelines = {
      instance: runningResp.instance,
      session: null,
      allowed: runningResp.allowed,
      runtime: runningResp.runtime,
    };
    expect(validateAgainstSchema(openapi, sessionRespSchema, sessionWithoutTimelines)).toEqual([]);
    expect(readSessionTimelines(sessionWithoutTimelines)).toEqual([]);

    // WS hello with timelines validates against ws-server.schema.json and readServerMessage.
    const helloWithTimelines = {
      type: 'hello',
      vehicle_sil_gui: 7,
      version: '0.1.0',
      instance: runningResp.instance,
      stream_seq: 1,
      session: null,
      allowed: runningResp.allowed,
      replay: null,
      runtime: runningResp.runtime,
      timelines: [sampleTimeline],
    };
    expect(validateAgainstSchema(wsServer, wsServer, helloWithTimelines)).toEqual([]);
    const parsedHello = readServerMessage(helloWithTimelines);
    expect(parsedHello?.type === 'hello' && parsedHello.timelines).toEqual([sampleTimeline]);

    // WS session: omitted timelines and populated timelines pass; explicit null is rejected (OmitOnly).
    const wsSessionObj = { ...runningResp.session };
    delete wsSessionObj['variables'];
    const wsSessionOmitted = {
      type: 'session',
      stream_seq: 2,
      session: wsSessionObj,
    };
    const wsSessionEnded = {
      type: 'session',
      stream_seq: 3,
      session: wsSessionObj,
      timelines: [sampleTimeline],
    };
    const wsSessionNull = {
      type: 'session',
      stream_seq: 4,
      session: wsSessionObj,
      timelines: null,
    };
    expect(validateAgainstSchema(wsServer, wsServer, wsSessionOmitted)).toEqual([]);
    expect(validateAgainstSchema(wsServer, wsServer, wsSessionEnded)).toEqual([]);
    expect(validateAgainstSchema(wsServer, wsServer, wsSessionNull).length).toBeGreaterThan(0);

    const parsedOmitted = readServerMessage(wsSessionOmitted);
    expect(parsedOmitted && 'timelines' in parsedOmitted).toBe(false);
    const parsedEnded = readServerMessage(wsSessionEnded);
    expect(parsedEnded?.type === 'session' && parsedEnded.timelines).toEqual([sampleTimeline]);

    // WS values frame carries read-scoped sim_ns, time_epoch, and optional holding (plus unconfirmed null point).
    const valuesConfirmed = {
      type: 'values',
      watch_id: 1,
      run_id: 'inst-1-1',
      sim_ms: 10,
      sim_ns: 10_000_000,
      time_epoch: 2,
      paused: true,
      peers: {
        Engine: {
          sample_ms: 10,
          sample_ns: 10_000_000,
          sample_seq: 3,
          values: { 'engine.speed': 1500 },
        },
      },
    };
    const valuesUnconfirmed = {
      type: 'values',
      watch_id: 1,
      run_id: 'inst-1-1',
      sim_ms: null,
      sim_ns: null,
      time_epoch: null,
      paused: false,
      peers: {},
    };
    expect(validateAgainstSchema(wsServer, wsServer, valuesConfirmed, 'ws-values')).toEqual([]);
    expect(validateAgainstSchema(wsServer, wsServer, valuesUnconfirmed, 'ws-values-null')).toEqual(
      [],
    );
    expect(
      validateAgainstSchema(wsServer, wsServer, { ...valuesConfirmed, time_epoch: -1 }).length,
    ).toBeGreaterThan(0);
    const valuesZeroSeq = {
      ...valuesConfirmed,
      peers: {
        Engine: {
          ...valuesConfirmed.peers.Engine,
          sample_seq: 0,
        },
      },
    };
    expect(validateAgainstSchema(wsServer, wsServer, valuesZeroSeq).length).toBeGreaterThan(0);
    expect(() => readServerMessage(valuesZeroSeq)).toThrow();
    expect(toWireJson(readServerMessage(valuesConfirmed))).toEqual(valuesConfirmed);
    expect(readServerMessage(valuesUnconfirmed)).toEqual(valuesUnconfirmed);
  });

  it('validates POST /api/runs/{run_id}/step-and-read OpenAPI schema (uint64 staged_operation_seq and peer-nested writes)', async () => {
    const { openapi } = await protocolSchemas(protocolDir());
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;
    const op = paths['/api/runs/{run_id}/step-and-read']['post'];
    const reqSchema = (
      op['requestBody'] as { content: { 'application/json': { schema: JsonSchema } } }
    ).content['application/json'].schema;
    const respSchema = (
      op['responses'] as Record<string, { content: { 'application/json': { schema: JsonSchema } } }>
    )['200'].content['application/json'].schema;

    // Request: valid staged_operation_seq passes; 0 and > uint64 max are rejected.
    expect(
      validateAgainstSchema(openapi, reqSchema, {
        instance: 'inst-1',
        step_ms: 10,
        writes: { Engine: { 'engine.throttle': 10 }, 'Engine.engine': { throttle: 20 } },
        staged_operation_seq: 1,
      }),
    ).toEqual([]);
    expect(
      validateAgainstSchema(openapi, reqSchema, {
        instance: 'inst-1',
        step_ms: 10,
        staged_operation_seq: 0,
      }).length,
    ).toBeGreaterThan(0);
    expect(
      validateAgainstSchema(openapi, reqSchema, {
        instance: 'inst-1',
        step_ms: 10,
        staged_operation_seq: 1e20,
      }).length,
    ).toBeGreaterThan(0);

    // Response: peer-nested writes & staged_writes pass; legacy flat writes dict is rejected.
    const nestedResp = {
      status: 'partial',
      instance: 'inst-1',
      run_id: 'inst-1-1',
      time_epoch: 2,
      all_writes_applied: false,
      time: {
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0,
        to_ns: 10_000_000,
        initial_hold: false,
      },
      writes: {
        Engine: {
          'engine.throttle': {
            status: 'not-applied',
            peer: 'Engine',
            name: 'engine.throttle',
            value: 10,
            seq: 2,
            applied_at_ms: null,
            late: false,
            reason: 'invalid',
            peer_state: 'invalid',
          },
        },
        'Engine.engine': {
          throttle: {
            status: 'applied',
            peer: 'Engine.engine',
            name: 'throttle',
            value: 20,
            seq: 2,
            applied_at_ms: 10,
            late: false,
          },
        },
      },
      readings: {},
      staged_writes: {
        Engine: {
          '': {
            status: 'unknown',
            peer: 'Engine',
            name: '',
            value: null,
            seq: 1,
            applied_at_ms: null,
            late: false,
            reason: 'write has not been queued by the ECU yet',
            peer_state: 'sent',
          },
        },
      },
      operation: null,
      error: {
        code: 'write-not-applied',
        message: 'one or more writes were not applied',
        outcome: 'unknown',
      },
    };
    expect(validateAgainstSchema(openapi, respSchema, nestedResp)).toEqual([]);
    // Client reader roundtrip on the OpenAPI-validated payload
    const parsedStep = readStepAndReadResponse(nestedResp);
    expect(parsedStep.time.to_ns).toBe(10_000_000n);
    expect(parsedStep.writes['Engine']['engine.throttle'].status).toBe('not-applied');
    expect(parsedStep.writes['Engine.engine']['throttle'].status).toBe('applied');
    expect(parsedStep.staged_writes?.['Engine']?.[''].peer_state).toBe('sent');
    expect(validateAgainstSchema(openapi, respSchema, toWireJson(parsedStep))).toEqual([]);

    // Request with string & VariableRefInput read entries validates against OpenAPI
    expect(
      validateAgainstSchema(openapi, reqSchema, {
        instance: 'inst-1',
        step_ms: 10,
        read: {
          rpm: 'Engine.engine.speed',
          dotted: { peer: 'Engine.engine', name: 'speed' },
        },
        timeout_ms: 5_000,
      }),
    ).toEqual([]);

    // Response with all 5 SnapshotReadingWire statuses validates & roundtrips through readStepAndReadResponse
    const allReadingsResp = {
      ...nestedResp,
      readings: {
        obs: {
          status: 'observed',
          peer: 'Engine',
          name: 'engine.speed',
          value: 1500.5,
          changed: true,
          availability: 'active',
          sample_ms: 10,
          sample_ns: 10_000_000,
          sample_seq: 2,
          sample_updated: true,
          virtual_time: true,
          step_ns: 10_000_000,
          step_ms: 10,
          sample_period_ns: 10_000_000,
          sample_period_ms: 10,
        },
        wait: {
          status: 'waiting',
          peer: 'Engine',
          name: 'engine.temp',
          availability: 'inactive',
          virtual_time: true,
          step_ns: 10_000_000,
          step_ms: 10,
          sample_period_ns: null,
          sample_period_ms: null,
        },
        disc: {
          status: 'ecu-disconnected',
          peer: 'Offline',
          name: 'x',
          availability: 'unknown',
          last_value: null,
          last_sample_ms: null,
          last_sample_ns: null,
          last_sample_seq: null,
          virtual_time: true,
          step_ns: 10_000_000,
          step_ms: 10,
          sample_period_ns: 10_000_000,
          sample_period_ms: 10,
        },
        unsettled: {
          status: 'not-settled',
          peer: 'Hung',
          name: 'y',
          availability: 'active',
          last_value: 7,
          last_sample_ms: 5,
          last_sample_ns: 5_000_000,
          last_sample_seq: 1,
          virtual_time: true,
          step_ns: 10_000_000,
          step_ms: 10,
          sample_period_ns: 10_000_000,
          sample_period_ms: 10,
        },
        miss: {
          status: 'missing',
          peer: 'Ghost',
          name: 'z',
          reason: 'unknown-participant',
        },
      },
    };
    expect(validateAgainstSchema(openapi, respSchema, allReadingsResp)).toEqual([]);
    const parsedReadings = readStepAndReadResponse(allReadingsResp);
    expect(parsedReadings.readings['obs'].status).toBe('observed');
    expect(parsedReadings.readings['unsettled'].status).toBe('not-settled');
    if (parsedReadings.readings['unsettled'].status === 'not-settled') {
      expect(parsedReadings.readings['unsettled'].last_sample_ns).toBe(5_000_000n);
      expect(parsedReadings.readings['unsettled'].last_sample_seq).toBe(1n);
    }
    expect(validateAgainstSchema(openapi, respSchema, toWireJson(parsedReadings))).toEqual([]);

    // RunSnapshotResponse roundtrip against GET /api/runs/{run_id}/snapshot OpenAPI 200 schema
    const snapOp = paths['/api/runs/{run_id}/snapshot']['get'];
    const snapRespSchema = (
      snapOp['responses'] as Record<
        string,
        { content: { 'application/json': { schema: JsonSchema } } }
      >
    )['200'].content['application/json'].schema;
    const snapWire = {
      instance: 'inst-1',
      run_id: 'inst-1-1',
      run_state: 'paused',
      sim_ms: 10,
      sim_ns: 10_000_000,
      time_epoch: 2,
      holding: false,
      reason: null,
      peers: {
        Engine: {
          status: 'observed',
          connected: true,
          virtual_time: true,
          step_ns: 10_000_000,
          sample_period_ns: 10_000_000,
          sample_ms: 10,
          sample_ns: 10_000_000,
          sample_seq: 2,
          values: { 'engine.speed': 1500 },
          availability: { 'engine.speed': 'active' },
        },
        Ghost: {
          status: 'missing',
          connected: false,
          virtual_time: null,
          step_ns: null,
          sample_period_ns: null,
          sample_ms: null,
          sample_ns: null,
          sample_seq: null,
          values: {},
          availability: {},
        },
      },
    };
    expect(validateAgainstSchema(openapi, snapRespSchema, snapWire)).toEqual([]);
    const parsedSnap = readRunSnapshotResponse(snapWire);
    expect(parsedSnap.sim_ns).toBe(10_000_000n);
    expect(parsedSnap.peers['Ghost'].status).toBe('missing');
    expect(validateAgainstSchema(openapi, snapRespSchema, toWireJson(parsedSnap))).toEqual([]);

    // StepAndReadErrorDetail roundtrip against OpenAPI schema (if exposed in components)
    const components = (
      openapi['components'] as { schemas?: Record<string, JsonSchema> } | undefined
    )?.schemas;
    const errDetailSchema = components?.['StepAndReadErrorDetail'];
    const errDetailWire = {
      mutated: true,
      reason: 'snapshot-failed',
      operation: {
        seq: 42,
        state: 'applied',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 10,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      },
      phase: 'snapshot',
      instance: 'inst-1',
      run_id: 'inst-1-1',
      time_epoch: 2,
      time: {
        from_ms: 0,
        to_ms: 10,
        delta_ms: 10,
        from_ns: 0,
        to_ns: 10_000_000,
        initial_hold: false,
      },
    };
    const parsedErrDetail = readStepAndReadErrorDetail(errDetailWire);
    expect(parsedErrDetail.time?.to_ns).toBe(10_000_000n);
    if (errDetailSchema) {
      expect(validateAgainstSchema(openapi, errDetailSchema, errDetailWire)).toEqual([]);
      expect(validateAgainstSchema(openapi, errDetailSchema, toWireJson(parsedErrDetail))).toEqual(
        [],
      );
    }

    expect(
      validateAgainstSchema(openapi, respSchema, {
        ...nestedResp,
        writes: {
          'Engine.engine.throttle': nestedResp.writes.Engine['engine.throttle'],
        },
      }).length,
    ).toBeGreaterThan(0);
  });

  it('validates real WriteResponse shapes (exported write.json, partial receipt, full rejection, evicted) against OpenAPI 3.1 and WriteTracker', async () => {
    const { openapi } = await protocolSchemas(protocolDir());
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;
    const writeRespSchema = (
      paths['/api/write']['post']['responses'] as Record<
        string,
        { content: { 'application/json': { schema: JsonSchema } } }
      >
    )['200'].content['application/json'].schema;

    // 1. Live Python-exported write.json matches OpenAPI 3.1 and decodes operation_record via readWriteResponse
    const exported = await protocolExamples(`${protocolDir()}/examples`);
    const writeExample = exported.get('write') as { response: Record<string, unknown> } | undefined;
    expect(writeExample, 'missing exported write.json').toBeDefined();
    expect(
      validateAgainstSchema(openapi, writeRespSchema, writeExample!.response, 'write.json'),
    ).toEqual([]);
    const parsedExported = readWriteResponse(writeExample!.response);
    expect(parsedExported.all_queued).toBe(true);
    expect(parsedExported.operation_record).toEqual({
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
    });

    // 2. Partial receipt, full rejection, and evicted WriteResponse shapes validate cleanly against OpenAPI 3.1
    const partialReceiptWire = {
      run_id: 'inst-1-1',
      operation: 7,
      all_queued: false,
      operation_record: {
        seq: 7,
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
          Receiver: {
            state: 'rejected',
            applied_at_ms: null,
            late: false,
            reason: 'queue full',
            applied_writes: 0,
            failed_write: 0,
          },
        },
      },
    };
    const fullRejectWire = {
      run_id: 'inst-1-1',
      operation: 8,
      all_queued: false,
      operation_record: {
        seq: 8,
        state: 'rejected',
        done: true,
        peers: {
          Engine: {
            state: 'rejected',
            applied_at_ms: null,
            late: false,
            reason: 'not writable now',
            applied_writes: 0,
            failed_write: 0,
          },
          Receiver: {
            state: 'rejected',
            applied_at_ms: null,
            late: false,
            reason: 'queue full',
            applied_writes: 0,
            failed_write: 0,
          },
        },
      },
    };
    const evictedWire = { run_id: 'inst-1-1', operation: 9, all_queued: false };

    for (const [label, sample] of [
      ['partialReceipt', partialReceiptWire],
      ['fullReject', fullRejectWire],
      ['evicted', evictedWire],
    ] as const) {
      expect(validateAgainstSchema(openapi, writeRespSchema, sample, label), label).toEqual([]);
      const decoded = readWriteResponse(sample);
      expect(decoded.operation).toBe(sample.operation);
      expect(decoded.all_queued).toBe(sample.all_queued);
    }

    // 3. OpenAPI 3.1 rejects fabricated non-existent top-level fields (`peers`, `status`) on POST /api/write
    expect(
      validateAgainstSchema(openapi, writeRespSchema, {
        run_id: 'inst-1-1',
        operation: 7,
        all_queued: false,
        peers: partialReceiptWire.operation_record.peers,
      }).length,
    ).toBeGreaterThan(0);
    expect(
      validateAgainstSchema(openapi, writeRespSchema, {
        run_id: 'inst-1-1',
        operation: 7,
        status: 'queued',
        all_queued: false,
      }).length,
    ).toBeGreaterThan(0);

    // 4. Real WriteTracker consumes the OpenAPI-validated partial-receipt HTTP 200 payload BEFORE any WS operation frame
    const runningResp = (buildProtocolExample('session-running') as { response: unknown })
      .response as {
      session: Record<string, unknown>;
      allowed: Record<string, unknown>;
      runtime: Record<string, unknown>;
    };
    vi.useFakeTimers();
    try {
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret-token',
        http: (req, done) => {
          if (req.path === 'api/write') {
            done({ ok: true, body: partialReceiptWire });
          } else {
            done({ ok: true, body: {} });
          }
          return () => undefined;
        },
        socket: sockets.factory,
      });
      try {
        client.connect();
        const sock = sockets.last();
        sock.open();
        sock.send({
          type: 'hello',
          vehicle_sil_gui: 7,
          version: '0.7.0',
          instance: 'inst-1',
          stream_seq: 1,
          session: {
            ...runningResp.session,
            id: 'inst-1-1',
            variables: {
              state: 'ready',
              reason: null,
              initial: { state: 'ready' },
              peers: [
                {
                  name: 'Engine',
                  connected: true,
                  step0_eligible: true,
                  incarnation: 'inc-Engine',
                  connection_id: 1,
                  variables: [],
                },
                {
                  name: 'Receiver',
                  connected: true,
                  step0_eligible: true,
                  incarnation: 'inc-Receiver',
                  connection_id: 2,
                  variables: [],
                },
              ],
              peers_omitted: 0,
              variables_omitted: 0,
              operations: [],
              operations_from_seq: 0,
              operations_open_omitted: 0,
            },
          },
          allowed: runningResp.allowed,
          replay: null,
          runtime: runningResp.runtime,
        });
        sock.send({ type: 'synced', stream_seq: 1, run_id: 'inst-1-1', last_seq: 1 });
        vi.advanceTimersByTime(100);

        let caught: unknown = null;
        try {
          await client.variables.enqueue(
            { Engine: { 'engine.demand': 40 }, Receiver: { 'receiver.flag': true } },
            { [REQUIRE_ALL_QUEUED]: true },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(WriteError);
        const writeErr = caught as WriteError;
        expect(writeErr.code).toBe('write-not-queued');
        expect(writeErr.operation).toMatchObject({
          run_id: 'inst-1-1',
          seq: 7,
          state: 'queued',
          done: false,
          peers: {
            Engine: { state: 'queued', reason: null },
            Receiver: {
              state: 'rejected',
              reason: 'queue full',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        });
      } finally {
        client.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('v0.13.0 >2^53 bigint HTTP & WS wire precision', () => {
  it('preserves >2^53 bigint values through fetchTransport -> parseProtocolJson -> HTTP reader', async () => {
    const rawBody = `{
      "format": 1,
      "retention": {
        "available": true,
        "recording": false,
        "closed": true,
        "clean_close": true,
        "max_bytes": 1024,
        "retained_bytes": 512,
        "chunk_count": 1,
        "format": 1,
        "total_frames": 2,
        "retained_frames": 2,
        "dropped_frames": 0,
        "untimed_dropped": 0,
        "oldest_seq": 1,
        "latest_seq": 2,
        "oldest_at_ns": 9007199254740993,
        "latest_at_ns": 9007199254740995,
        "oldest_ms": 9007199,
        "latest_ms": 9007199
      },
      "networks": []
    }`;
    const transport = fetchTransport({
      baseUrl: 'http://127.0.0.1:8080',
      fetch: async () =>
        ({
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => rawBody,
          json: async () => JSON.parse(rawBody),
        }) as unknown as Response,
    });
    const client = createClient({ baseUrl: 'http://127.0.0.1:8080', http: transport });
    const summary = await client.getCanSummary('run-1');
    expect(summary.retention.oldest_at_ns).toBe(9007199254740993n);
    expect(summary.retention.latest_at_ns).toBe(9007199254740995n);
  });

  it('preserves >2^53 bigint values through parseProtocolJson -> readServerMessage for WS values', () => {
    const rawWs = `{
      "type": "values",
      "watch_id": 9,
      "run_id": "run-1",
      "sim_ms": 15,
      "sim_ns": 9007199254740993,
      "time_epoch": 12,
      "paused": false,
      "holding": false,
      "peers": {
        "Engine": {
          "sample_ms": 15,
          "sample_ns": 9007199254740995,
          "sample_seq": 1844674407370955161,
          "values": { "rpm": 1500 }
        }
      }
    }`;
    const msg = readServerMessage(parseProtocolJson(rawWs));
    expect(msg?.type).toBe('values');
    if (msg?.type === 'values') {
      expect(msg.sim_ns).toBe(9007199254740993n);
      expect(msg.time_epoch).toBe(12);
      expect(msg.holding).toBe(false);
      expect(msg.peers['Engine'].sample_ns).toBe(9007199254740995n);
      expect(msg.peers['Engine'].sample_seq).toBe(1844674407370955161n);
    }
  });

  it('validates ScenarioStep failure and can_evidence against generated OpenAPI 3.1 SessionResponse schema', async () => {
    const { openapi } = await protocolSchemas(protocolDir());
    const paths = openapi['paths'] as Record<string, Record<string, JsonSchema>>;
    const sessionRespSchema = (
      paths['/api/session']['get']['responses'] as Record<
        string,
        { content: { 'application/json': { schema: JsonSchema } } }
      >
    )['200'].content['application/json'].schema;

    const baseResp = structuredClone(
      (buildProtocolExample('session-ended') as { response: Record<string, unknown> }).response,
    );
    const baseSession = baseResp['session'] as Record<string, unknown>;
    baseSession['scenario'] = {
      file: 'scenarios/check.yaml',
      name: 'check',
      status: 'failed',
      step_count: 2,
      over_at_ms: 200,
      steps_omitted: 0,
      handed_over: false,
      steps: [
        {
          index: 1,
          status: 'passed',
          kind: 'set',
          text: 'set Engine.throttle = 50',
          line: 3,
          start_ms: 0,
          at_ms: 0,
          end_ms: 0,
          code: null,
          message: null,
          call_stack: null,
        },
        {
          index: 2,
          status: 'failed',
          kind: 'expect_can',
          text: 'expect_can CAN1 0x123',
          line: 8,
          start_ms: 50,
          at_ms: 200,
          end_ms: 200,
          code: 'scenario-failed',
          message: 'no frame matched',
          call_stack: null,
          failure: {
            at_ms: 200,
            code: 'scenario-failed',
            conditions: [],
            writes: [
              {
                variable: 'Engine.throttle',
                at_ms: 50,
                value: 50,
                applied: false,
                reason: 'late',
              },
            ],
          },
          can_evidence: {
            network: 'CAN1',
            kind: 'raw',
            can_id: 0x123,
            extended: false,
            matched_count: 0,
            signals: [],
          },
        },
      ],
    };

    expect(validateAgainstSchema(openapi, sessionRespSchema, baseResp)).toEqual([]);
    const parsed = readSessionResponse(baseResp);
    expect(parsed?.unreadable).toEqual([]);
    expect('failure' in (parsed?.scenario?.steps[0] ?? {})).toBe(false);
    expect('can_evidence' in (parsed?.scenario?.steps[0] ?? {})).toBe(false);
    expect(parsed?.scenario?.steps[1]?.failure?.conditions).toEqual([]);
    expect(parsed?.scenario?.steps[1]?.failure?.writes).toHaveLength(1);
    expect(parsed?.scenario?.steps[1]?.can_evidence?.matched_count).toBe(0);
    expect(parsed?.scenario?.steps[1]?.can_evidence?.signals).toEqual([]);

    // Explicit null on failure / can_evidence is rejected by the OpenAPI schema (OmitOnly).
    const withNullFailure = structuredClone(baseResp);
    (
      (
        (withNullFailure['session'] as Record<string, unknown>)['scenario'] as Record<
          string,
          unknown
        >
      )['steps'] as Record<string, unknown>[]
    )[0]['failure'] = null;
    expect(
      validateAgainstSchema(openapi, sessionRespSchema, withNullFailure).length,
    ).toBeGreaterThan(0);
  });
});
