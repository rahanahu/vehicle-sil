import {
  ActionError,
  type CheckParticipant,
  type FrontStatus,
  type Intent,
  type ScenarioParamValue,
  type VariableInfo,
  type VariablePeer,
} from '@vehicle-sil/gui-client';
import type { ParamProvenance } from '@vehicle-sil/gui-client/ui';
import { isRunActive, type LogLine, type SessionView } from '@vehicle-sil/gui-client/low';
import { refKey } from './workbench-waves';

export const TAB_NAMES = [
  'ECU I/O',
  'Waveforms',
  'Scenario',
  'Traffic',
  'Logs',
  'Results',
  'Network Designer',
  'Settings',
] as const;

export type Tab = (typeof TAB_NAMES)[number];

export type VariableGroupLane = {
  key: string;
  title: string;
  count: number;
  lanes: [VariableInfo[], VariableInfo[]];
};

export interface WorkbenchIntentInput {
  variant: string;
  scenario: string;
  scenarioCase: string;
  paramOverrides: Readonly<Record<string, ScenarioParamValue>>;
  handoverSelected: boolean;
  speed: string;
  stopAt: string;
  startPaused: boolean;
}

export function formatActiveStopAt(session: SessionView | null): string | number {
  if (!session || !isRunActive(session)) return 'Awaiting check';
  const stopAt = session.check ? session.check.stop_at_ms : session.stopAtMs;
  return stopAt === undefined ? 'Awaiting check' : (stopAt ?? 'No limit');
}

export function isValidWorkbenchStopAt(stopAt: string, handoverSelected: boolean): boolean {
  if (handoverSelected) return true;
  return stopAt === '' || (/^\d+$/.test(stopAt) && Number(stopAt) >= 1 && Number(stopAt) <= 1e12);
}

export function resolvePeerChoice(
  peers: readonly string[],
  participants: readonly CheckParticipant[] | undefined,
  fixedPeer: string | null,
  selected: string | undefined,
): string {
  if (fixedPeer) return fixedPeer;
  if (
    selected &&
    (peers.includes(selected) ||
      !participants ||
      participants.some(
        (participant) => participant.name === selected && participant.enabled !== false,
      ))
  )
    return selected;
  return peers[0] ?? '';
}

export function formatWorkbenchStatusText(
  status: FrontStatus | null,
  handedOver: boolean,
  handoverOverAtMs: number | null,
): string {
  if (!status) return 'Connecting…';
  if (status.link !== 'online') return status.link;
  if (status.problem?.message) return status.problem.message;
  if (handedOver) {
    if (status.run === 'paused') {
      return handoverOverAtMs != null
        ? `Handed over — Paused at ${handoverOverAtMs} ms`
        : 'Handed over — Paused';
    }
    if (status.run === 'running') {
      return handoverOverAtMs != null
        ? `Handed over (at ${handoverOverAtMs} ms) — Running`
        : 'Handed over — Running';
    }
  }
  const states = {
    none: 'Ready',
    starting: 'Starting…',
    waiting: 'Waiting for participants…',
    running: 'Running',
    paused: 'Paused',
    stopping: 'Stopping…',
    ended: 'Run ended',
    crashed: 'Launcher exited',
  };
  return states[status.run];
}

export function filterAndSortVariables(
  peer: VariablePeer | undefined,
  rawQuery: string,
  pinnedOnly: boolean,
  pins: readonly string[],
): VariableInfo[] {
  const query = rawQuery.trim().toLowerCase();
  if (!peer) return [];
  const isPinned = (item: VariableInfo) =>
    pins.includes(refKey({ peer: peer.name, name: item.name }));
  return peer.variables
    .filter(
      (item) =>
        (!pinnedOnly || isPinned(item)) &&
        `${item.name} ${item.description}`.toLowerCase().includes(query),
    )
    .sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)));
}

export function groupVariablesIntoLanes(
  peerChoice: string,
  rows: readonly VariableInfo[],
): VariableGroupLane[] {
  return [true, false].map((writable) => {
    const filtered = rows.filter((row) => row.writable === writable);
    const half = Math.ceil(filtered.length / 2);
    return {
      key: refKey({ peer: peerChoice, name: writable ? 'inputs' : 'outputs' }),
      title: writable ? 'Inputs' : 'Outputs',
      count: filtered.length,
      lanes: [filtered.slice(0, half), filtered.slice(half)],
    };
  });
}

export function filterWorkbenchLogs(
  logs: readonly LogLine[] | undefined,
  rawQuery: string,
): LogLine[] {
  const query = rawQuery.trim().toLowerCase();
  return (logs ?? [])
    .filter((log) => `${log.source} ${log.line}`.toLowerCase().includes(query))
    .slice(-450);
}

export function buildWorkbenchIntent(input: WorkbenchIntentInput): Intent {
  const scenarioCase = input.scenario ? input.scenarioCase : '';
  const paramKeys = input.scenario ? Object.keys(input.paramOverrides).sort() : [];
  const params: Record<string, ScenarioParamValue> | null =
    paramKeys.length > 0
      ? Object.fromEntries(paramKeys.map((k) => [k, input.paramOverrides[k]!]))
      : null;
  const stopAt = input.handoverSelected ? '' : input.stopAt;
  return {
    ...(input.variant ? { variant: input.variant } : {}),
    ...(input.scenario ? { scenario: input.scenario } : {}),
    ...(scenarioCase ? { case: scenarioCase } : {}),
    ...(params ? { params } : {}),
    ...(input.handoverSelected ? { after_scenario: 'pause' as const } : {}),
    ...(stopAt ? { stop_at_ms: Number(stopAt) } : {}),
    ...(input.speed ? { speed: input.speed === 'max' ? input.speed : Number(input.speed) } : {}),
    ...(input.startPaused ? { start_paused: true } : {}),
  };
}

export function formatActionError(error: unknown): string {
  return error instanceof ActionError
    ? [error.message, ...error.findings.map(({ message }) => message)].join('\n')
    : error instanceof Error
      ? error.message
      : String(error);
}

export function formatProvenanceLabel(provenance: ParamProvenance, rawFrom: string | null): string {
  if (provenance === 'missing') return 'required';
  if (provenance === 'other') return rawFrom ?? '';
  return provenance;
}
