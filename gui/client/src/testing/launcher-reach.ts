// Shared reachability checker for launcher JSON objects passed through `protocol/launcher.ts`.
// Used by both `protocol/launcher.spec.ts` (in-memory TS fixtures) and `protocol-contract.spec.ts`
// (real Python-exported examples). Do not import from production code.
import {
  readCheckResult,
  readFinding,
  readLauncherEvent,
  readRunResult,
} from '../protocol/launcher';
import { Unreadable } from '../protocol/read';
import { HttpExample, WebSocketExample } from './protocol-examples';

/**
 * Keys of the launcher's objects that the parsers do not type: screens and panels read them from `raw`. As
 * `<object>: <key path>` (`[]` stands for every element of an array). A check result inside a run result or an event
 * is listed once, under `check result`. The format versions (`vehicle_sil_check`, `vehicle_sil_run`) are checked by
 * the parsers and passed through too.
 */
export const PASSED_THROUGH: readonly string[] = [
  'check result: vehicle_sil_check',
  'check result: vehicle_sil',
  'check result: file_sha256',
  'check result: hot_eligibility',
  'check result: strict',
  'check result: registry_uri',
  // check --compare-commands: "same", "changed" or null (always null in a run); screens read it from raw
  'check result: commands',
  'check result: start_timeout_ms',
  'check result: stop_timeout_ms',
  'check result: participants[].command',
  'check result: participants[].describe',
  'check result: participants[].reported',
  'check result: participants[].network_map',
  'check result: participants[].j1939_nodes',
  'check result: scenario.inputs',
  'check result: scenario.lines',
  'check result: networks[].line',
  // --connect: where the network is connected (null without it); screens read it from raw
  'check result: networks[].outside',
  // whether a run that is connected outside keeps real time, and because of what; screens read it from raw
  'check result: time_lock',
  'run result: vehicle_sil_run',
  'run result: vehicle_sil',
  'run result: strict',
  // The requested stop time is available in the original launcher result.
  'run result: stop_at_ms',
  // Where the run's registry listened: the same as the uri of the registry event, which the parser types
  'run result: registry_uri',
  // --connect: the bridges the run started (for_network null for a participant of the file) and the networks
  // connected (empty without --connect); screens read them from raw
  'run result: participants[].for_network',
  'run result: outside',
  // The file of --timeline as the launcher was given it (the GUI server's temporary file): screens use the summary's
  // top-level timeline_url instead
  'run result: timeline',
  // Events v4 persistent serve envelope fields passed through in raw on launcher events
  'event check: run',
  'event command: run',
  'event command: time_epoch',
  'event control_link: run',
  'event finding: run',
  'event log: colour',
  'event log: run',
  'event log_dropped: run',
  'event participant: command',
  'event participant: log',
  'event participant: run',
  'event phase: run',
  'event registry: run',
  'event result: launcher_ends',
  'event result: run',
  'event result: status',
  'event scenario_step: run',
  'event state: paused_at_ns',
  'event state: run',
  'event state: time_epoch',
  'event time: run',
  // The ranges of step and speed
  'event state: allowed.speed.max',
  'event state: allowed.speed.min',
  'event state: allowed.step.max_ms',
  'event state: allowed.step.min_ms',
];

/**
 * Launcher events that the parser does not know, and why an example has them. readLauncherEvent returns null for them
 * (they are skipped, so subscribers of onMessages do not get them); the raw notification reaches
 * `client.connection.onBatch`.
 */
export const UNKNOWN_EVENTS: Record<string, string> = {
  mystery: 'an event that a newer launcher may write',
};

/** Events whose parser puts the event's fields into one property (`finding`, `step`, `link`). */
const REGROUPED: Record<string, string> = {
  'event finding': 'finding',
  'event scenario_step': 'step',
  'event control_link': 'link',
};

/** Objects inside an object that are launcher objects of their own: their keys are listed under their own kind. */
const NESTED: Record<string, Record<string, string>> = {
  'run result': { check: 'check result' },
  'event check': { check: 'check result' },
  'event result': { result: 'run result' },
};

/** Objects that the parsers copy as plain records (every key typed, so they have no `raw`). */
export const RECORDS: readonly string[] = [
  'event participant: environment',
  'event log_dropped: sources',
  // the operations by name (each entry has its own raw), and the stop requests
  'event state: allowed',
  'event state: stop',
];

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `raw` of what a parser returned (an own property that is not enumerable, so it is read by its descriptor). */
export const rawOf = (read: unknown): unknown =>
  isObject(read) ? Object.getOwnPropertyDescriptor(read, 'raw')?.value : undefined;

interface LauncherObject {
  kind: string;
  raw: unknown;
  read: unknown;
}

export interface LauncherReachReport {
  kinds: Set<string>;
  untyped: Set<string>;
  lost: Set<string>;
  notRaw: Set<string>;
  unknownEvents: Set<string>;
}

function walk(
  raw: unknown,
  typed: unknown,
  kept: unknown,
  path: string,
  out: { untyped: Set<string>; lost: Set<string>; notRaw: Set<string> },
): void {
  if (raw === typed) return;
  if (isObject(raw) && isObject(typed)) {
    if (path !== '' && kept !== raw) out.notRaw.add(path);
    for (const [key, value] of Object.entries(raw)) {
      const at = path === '' ? key : `${path}.${key}`;
      if (key in typed) walk(value, typed[key], rawOf(typed[key]), at, out);
      else if (isObject(kept) && kept[key] === value) out.untyped.add(at);
      else out.lost.add(at);
    }
  } else if (Array.isArray(raw) && Array.isArray(typed) && raw.length === typed.length) {
    raw.forEach((item, i) => walk(item, typed[i], rawOf(typed[i]), `${path}[]`, out));
  }
}

export function analyzeLauncherReach(
  httpList: readonly HttpExample[],
  wsList: readonly WebSocketExample[],
): LauncherReachReport {
  const objects: LauncherObject[] = [];
  const add = (
    kind: string,
    raw: unknown,
    read: (value: unknown, path: string, u: Unreadable) => unknown,
  ) => {
    if (raw === null || raw === undefined) return;
    const u = new Unreadable(kind);
    const value = read(raw, kind, u);
    if (u.parts.length === 0) objects.push({ kind, raw, read: value });
  };
  const summary = (raw: unknown) => {
    if (!isObject(raw)) return;
    add('check result', raw['check'], readCheckResult);
    add('run result', raw['result'], readRunResult);
    for (const finding of (raw['findings'] as unknown[] | undefined) ?? []) {
      add('finding', finding, readFinding);
    }
  };
  for (const example of httpList) {
    if (example.status >= 400 || !isObject(example.response)) continue;
    if (example.request.path === 'api/check') {
      add('check result', example.response['check'], readCheckResult);
    }
    summary(example.response['session']);
  }
  for (const example of wsList) {
    for (const message of example.server) {
      if (!isObject(message)) continue;
      if (message['type'] === 'hello' || message['type'] === 'session') summary(message['session']);
      if (message['type'] !== 'event' || !isObject(message['event'])) continue;
      const event = message['event'];
      const read = readLauncherEvent(event, 'event', true);
      if (!read?.unreadable) {
        objects.push({ kind: `event ${String(event['event'])}`, raw: event, read });
      }
    }
  }

  const kinds = new Set(objects.map((o) => o.kind));
  const untyped = new Set<string>();
  const lost = new Set<string>();
  const notRaw = new Set<string>();
  const unknownEvents = new Set<string>();

  for (const { kind, raw, read } of objects) {
    if (read === null) {
      unknownEvents.add(kind.replace(/^event /, ''));
      continue;
    }
    if (!isObject(raw) || !isObject(read)) continue;
    if (rawOf(read) !== raw) notRaw.add(kind);
    let typed: Fields = { ...read };
    const group = REGROUPED[kind];
    if (group !== undefined && isObject(read[group])) {
      if (rawOf(read[group]) !== raw) notRaw.add(`${kind}: ${group}`);
      typed = { ...typed, ...read[group] };
    }
    for (const [key, nestedKind] of Object.entries(NESTED[kind] ?? {})) {
      if (isObject(raw[key]) && isObject(read[key])) {
        objects.push({ kind: nestedKind, raw: raw[key], read: read[key] });
        typed = { ...typed, [key]: raw[key] };
      }
    }
    const one = { untyped: new Set<string>(), lost: new Set<string>(), notRaw: new Set<string>() };
    walk(raw, typed, raw, '', one);
    for (const key of one.untyped) untyped.add(`${kind}: ${key}`);
    for (const key of one.lost) lost.add(`${kind}: ${key}`);
    for (const key of one.notRaw) notRaw.add(`${kind}: ${key}`);
  }

  return { kinds, untyped, lost, notRaw, unknownEvents };
}
