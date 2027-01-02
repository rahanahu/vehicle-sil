import { ProtocolError, type Reader, field, object, optional, string } from './read';

/** Independent Ethernet NIC selections. An omitted side stays disconnected. */
export interface EthernetConnect {
  readonly physical?: string;
  readonly virtual?: string;
}

/** Legacy single target (including `none`), or explicit Ethernet NIC selections. */
export type ConnectSelection = string | EthernetConnect;

export function hasConnectTarget(value: ConnectSelection | undefined): boolean {
  return typeof value === 'string'
    ? value !== '' && value !== 'none'
    : value?.physical !== undefined || value?.virtual !== undefined;
}

export function copyConnectSelection(selection: ConnectSelection): ConnectSelection {
  if (typeof selection !== 'object' || selection === null) return selection;
  if (Array.isArray(selection)) return [...selection] as unknown as ConnectSelection;
  const entries = Object.entries(selection);
  const seen = new Set(entries.map(([key]) => key));
  for (const side of ['physical', 'virtual'] as const) {
    if (!seen.has(side) && side in selection) {
      entries.push([side, (selection as Record<string, unknown>)[side]]);
    }
  }
  return Object.fromEntries(entries) as ConnectSelection;
}

export function copyConnectMap(
  connect: Record<string, ConnectSelection>,
): Record<string, ConnectSelection> {
  return Object.fromEntries(
    Object.entries(connect).map(([network, selection]) => [
      network,
      copyConnectSelection(selection),
    ]),
  );
}

export const readConnectSelection: Reader<ConnectSelection> = (value, path) => {
  if (typeof value === 'string') return value;
  const f = object(value, path);
  if (Object.keys(f).some((key) => key !== 'physical' && key !== 'virtual')) {
    throw new ProtocolError(path, 'an Ethernet selection with physical and/or virtual NICs');
  }
  const target: Reader<string> = (input, at) => {
    const text = string(input, at);
    if (!text || text === 'none') throw new ProtocolError(at, 'a NIC selector');
    return text;
  };
  const physical = field(f, path, 'physical', optional(target, undefined));
  const virtual = field(f, path, 'virtual', optional(target, undefined));
  return {
    ...(physical !== undefined ? { physical } : {}),
    ...(virtual !== undefined ? { virtual } : {}),
  };
};
