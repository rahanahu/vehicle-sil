// Provides canonical HTTP and WebSocket protocol examples for unit tests. Do not import from production code.
// Without a `dir` argument, examples come from in-memory TypeScript fixture builders (`protocol-fixtures.ts`), which
// run identically on Node and in ChromiumHeadless with zero disk I/O and zero Python dependency. Passing an explicit
// `dir` (Node only) loads exported JSON captures from disk for cross-layer contract verification.
import { buildProtocolExample, buildProtocolExamples } from './protocol-fixtures';

/** An HTTP example ({description, request, status, response}). */
export interface HttpExample {
  name: string;
  description: string;
  request: { method: string; path: string; body?: unknown };
  status: number;
  response: unknown;
}

/** A WebSocket example ({description, client, server}). */
export interface WebSocketExample {
  name: string;
  description: string;
  client: unknown[];
  server: unknown[];
}

interface NodeFs {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readFileSync(path: string | URL, encoding: 'utf8'): string;
}

interface NodeProcess {
  cwd(): string;
}

/**
 * Names (without extension) and contents of all 60 canonical protocol examples.
 * When `dir` is omitted, returns fresh in-memory TypeScript fixtures (`protocol-fixtures.ts`) in both Node and browser
 * tests. When `dir` is passed (Node only), reads `<name>.json` files from `dir`.
 */
export async function protocolExamples(dir?: string): Promise<Map<string, unknown>> {
  if (dir === undefined) {
    return buildProtocolExamples();
  }
  if (!(globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node) {
    throw new Error('protocolExamples(dir) requires Node.js');
  }
  // Load node: built-ins at run time, so browser test bundles (esbuild) do not include them
  const fsName = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
  const examples = new Map<string, unknown>();
  for (const file of fs.readdirSync(dir).sort()) {
    if (file.endsWith('.json')) {
      examples.set(
        file.slice(0, -'.json'.length),
        JSON.parse(fs.readFileSync(`${dir}/${file}`, 'utf8')),
      );
    }
  }
  return examples;
}

/** Returns a fresh copy of one named HTTP protocol example without building the other 60. */
export function httpExample(name: string): HttpExample {
  return { name, ...(buildProtocolExample(name) as Omit<HttpExample, 'name'>) };
}

export async function httpExamples(dir?: string): Promise<HttpExample[]> {
  return [...(await protocolExamples(dir))]
    .filter(([, value]) => typeof value === 'object' && value !== null && 'request' in value)
    .map(([name, value]) => ({ name, ...(value as Omit<HttpExample, 'name'>) }));
}

export async function webSocketExamples(dir?: string): Promise<WebSocketExample[]> {
  return [...(await protocolExamples(dir))]
    .filter(([, value]) => typeof value === 'object' && value !== null && 'server' in value)
    .map(([name, value]) => ({ name, ...(value as Omit<WebSocketExample, 'name'>) }));
}

export interface ProtocolSchemas {
  openapi: Record<string, unknown>;
  wsServer: Record<string, unknown>;
  wsClient: Record<string, unknown>;
  wsCommandEvent: Record<string, unknown>;
  cliJson: Record<string, unknown>;
  timeline: Record<string, unknown>;
}

/** Returns true if `dir` exists on disk (Node tests only). */
export async function protocolDirExists(dir: string): Promise<boolean> {
  const fsName = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
  return fs.existsSync(dir);
}

/**
 * Loads the generated OpenAPI 3.1 document and Draft 2020-12 JSON Schemas from build/gui-protocol/ (Node tests only).
 */
export async function protocolSchemas(protocolDir?: string): Promise<ProtocolSchemas> {
  const fsName = 'node:fs';
  const yamlName = 'yaml';
  const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
  const yamlMod = (await import(/* @vite-ignore */ yamlName)) as {
    parse(text: string): Record<string, unknown>;
  };
  const process = (globalThis as unknown as { process: NodeProcess }).process;
  const dir = protocolDir ?? `${process.cwd()}/../../build/gui-protocol`;
  const readJson = (rel: string): Record<string, unknown> =>
    JSON.parse(fs.readFileSync(`${dir}/${rel}`, 'utf8')) as Record<string, unknown>;
  return {
    openapi: yamlMod.parse(fs.readFileSync(`${dir}/openapi.yaml`, 'utf8')),
    wsServer: readJson('schemas/ws-server.schema.json'),
    wsClient: readJson('schemas/ws-client.schema.json'),
    wsCommandEvent: readJson('schemas/ws-command-event.schema.json'),
    cliJson: readJson('schemas/cli-json.schema.json'),
    timeline: JSON.parse(
      fs.readFileSync(`${process.cwd()}/../../schema/timeline.schema.json`, 'utf8'),
    ) as Record<string, unknown>,
  };
}

export interface RepoSchemas {
  simulation: {
    definitions: {
      millis: { minimum: number; maximum: number };
    };
  };
  runRequest: {
    properties: {
      speed: {
        oneOf: [{ minimum: number; maximum: number }, ...unknown[]];
      };
      stop_at_ms: { minimum: number; maximum: number };
      late_tolerance_ms: { minimum: number; maximum: number };
      record_after_fail_ms: { minimum: number; maximum: number };
    };
  };
  sharedConstants: {
    exit_codes: Record<string, number>;
    manual_stays_line: string;
    scenario_client: string;
  };
}

/**
 * Loads the shared repository JSON Schemas and constants manifest (`schema/simulation.schema.json`,
 * `schema/run-request.schema.json`, `schema/shared-constants.json`) in both Node and browser tests.
 */
export async function repoSchemas(): Promise<RepoSchemas> {
  if (!(globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node) {
    const { commands } = (await import('vitest/browser')) as unknown as {
      commands: Record<
        'readRepoSchemas',
        () => Promise<{ simulation: string; runRequest: string; sharedConstants: string }>
      >;
    };
    const raw = await commands.readRepoSchemas();
    return {
      simulation: JSON.parse(raw.simulation) as RepoSchemas['simulation'],
      runRequest: JSON.parse(raw.runRequest) as RepoSchemas['runRequest'],
      sharedConstants: JSON.parse(raw.sharedConstants) as RepoSchemas['sharedConstants'],
    };
  }
  const fsName = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
  const process = (globalThis as unknown as { process: NodeProcess }).process;
  const read = (file: string): unknown =>
    JSON.parse(fs.readFileSync(`${process.cwd()}/../../schema/${file}`, 'utf8'));
  return {
    simulation: read('simulation.schema.json') as RepoSchemas['simulation'],
    runRequest: read('run-request.schema.json') as RepoSchemas['runRequest'],
    sharedConstants: read('shared-constants.json') as RepoSchemas['sharedConstants'],
  };
}
