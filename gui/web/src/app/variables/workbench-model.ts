import {
  VariableInfo,
  VariablePeer,
  VariableRef,
  VariableValue,
  WriteValue,
  hasRange,
} from '@vehicle-sil/gui-client';
import {
  CONNECTED_VARIABLE,
  DashboardEntry,
  DashboardSpec,
  isPanel,
  isWidget,
} from '../widgets/dashboard-spec';

/** View mode for the Variables page. */
export type VariablesViewMode = 'standard' | 'workbench';

/** Three-stage density setting for High-Density Workbench mode. */
export type WorkbenchDensity = 'S' | 'M' | 'L';

/** Filter chip selection for High-Density Workbench mode. */
export type WorkbenchFilter = 'all' | 'input' | 'output' | 'pinned' | 'changed';

/** Compact engineering direction/kind badge shown on each dense workbench row. */
export type DenseBadgeKind = 'DI' | 'DO' | 'AI' | 'AO' | 'IN' | 'OUT';

export const VIEW_MODE_STORAGE_KEY = 'vehicle-sil-variables-view-mode';
export const DENSITY_STORAGE_KEY = 'vehicle-sil-variables-density';
export const PINS_STORAGE_KEY = 'vehicle-sil-variables-pins';

export const WORKBENCH_DENSITIES: readonly WorkbenchDensity[] = ['S', 'M', 'L'];

export interface DenseVariableItem {
  readonly key: string;
  readonly peer: string;
  readonly info: VariableInfo;
  readonly ref: VariableRef;
  readonly badge: DenseBadgeKind;
  readonly hasRange: boolean;
}

export interface DenseEcuGroup {
  readonly peer: string;
  readonly connected: boolean;
  readonly connection: VariableRef | null;
  readonly items: readonly DenseVariableItem[];
}

export interface WorkbenchFilterCounts {
  readonly all: number;
  readonly input: number;
  readonly output: number;
  readonly pinned: number;
  readonly changed: number;
}

/** Stable key for identifying a variable across pins and change tracking. */
export function variableKey(peer: string, name: string): string {
  return `${peer}/${name}`;
}

/** Returns true for the built-in writable `ecu.connected` bus toggle variable. */
export function isBusConnectionVariable(info: VariableInfo): boolean {
  return info.name === CONNECTED_VARIABLE && info.type === 'bool' && info.writable;
}

/** Classifies a variable into a compact direction/kind badge. */
export function denseBadgeOf(info: Pick<VariableInfo, 'type' | 'writable'>): DenseBadgeKind {
  if (info.type === 'bool') return info.writable ? 'DI' : 'DO';
  if (info.type === 'integer' || info.type === 'real') return info.writable ? 'AI' : 'AO';
  return info.writable ? 'IN' : 'OUT';
}

export function isViewMode(value: unknown): value is VariablesViewMode {
  return value === 'standard' || value === 'workbench';
}

export function isWorkbenchDensity(value: unknown): value is WorkbenchDensity {
  return value === 'S' || value === 'M' || value === 'L';
}

export function readStoredViewMode(win: Window | null | undefined): VariablesViewMode {
  try {
    const raw = win?.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return isViewMode(raw) ? raw : 'standard';
  } catch {
    return 'standard';
  }
}

export function storeViewMode(win: Window | null | undefined, mode: VariablesViewMode): void {
  try {
    win?.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Keep working in-memory when storage is unavailable.
  }
}

export function readStoredDensity(win: Window | null | undefined): WorkbenchDensity {
  try {
    const raw = win?.localStorage.getItem(DENSITY_STORAGE_KEY);
    return isWorkbenchDensity(raw) ? raw : 'M';
  } catch {
    return 'M';
  }
}

export function storeDensity(win: Window | null | undefined, density: WorkbenchDensity): void {
  try {
    win?.localStorage.setItem(DENSITY_STORAGE_KEY, density);
  } catch {
    // Keep working in-memory when storage is unavailable.
  }
}

export function readStoredPins(win: Window | null | undefined): ReadonlySet<string> {
  try {
    const raw = win?.localStorage.getItem(PINS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const valid = parsed.filter(
      (entry): entry is string => typeof entry === 'string' && entry.includes('/'),
    );
    return new Set(valid);
  } catch {
    return new Set();
  }
}

export function storePins(win: Window | null | undefined, pins: ReadonlySet<string>): void {
  try {
    win?.localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify([...pins]));
  } catch {
    // Keep working in-memory when storage is unavailable.
  }
}

/**
 * Collects distinct participant ECU names in display order from live variable peers and any
 * additional peers referenced by a custom dashboard spec.
 */
export function collectEcuNames(
  peers: readonly VariablePeer[],
  spec: DashboardSpec,
): readonly string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const add = (name: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  for (const peer of peers) {
    if (peer.variables.length > 0) add(peer.name);
  }
  for (const section of spec.sections) {
    if (section.connection) add(section.connection.peer);
    for (const item of section.items) {
      if (isWidget(item)) add(item.peer);
      else if (isPanel(item)) {
        for (const v of item.variables ?? []) add(v.peer);
      } else if ('missing' in item) {
        add(item.missing);
      }
    }
  }
  return names;
}

/**
 * Filters a DashboardSpec down to a single participant ECU (showing its widgets, custom panels,
 * and bus connection switch), or returns `spec` unchanged when `peer` is null ("All").
 */
export function filterDashboardByPeer(spec: DashboardSpec, peer: string | null): DashboardSpec {
  if (peer === null) return spec;
  const matchesEntry = (entry: DashboardEntry, sectionTitle: string, connectionPeer?: string) => {
    if (isWidget(entry)) return entry.peer === peer;
    if (isPanel(entry)) {
      if (entry.variables && entry.variables.length > 0) {
        return entry.variables.some((v) => v.peer === peer);
      }
      return sectionTitle === peer || connectionPeer === peer;
    }
    return entry.missing === peer;
  };
  return {
    ...spec,
    sections: spec.sections
      .map((section) => {
        const { connection, ...rest } = section;
        const keptConnection = connection?.peer === peer ? { connection } : {};
        const items = section.items.filter((entry) =>
          matchesEntry(entry, section.title, connection?.peer),
        );
        return { ...rest, ...keptConnection, items };
      })
      .filter((section) => section.items.length > 0 || section.connection),
  };
}

/** Builds per-ECU dense variable groups from peers (splitting out `ecu.connected` for header toggle). */
export function buildDenseGroups(peers: readonly VariablePeer[]): readonly DenseEcuGroup[] {
  const groups: DenseEcuGroup[] = [];
  for (const peer of peers) {
    const connectionVar = peer.variables.find(isBusConnectionVariable);
    const items: DenseVariableItem[] = [];
    for (const info of peer.variables) {
      if (info === connectionVar) continue;
      items.push({
        key: variableKey(peer.name, info.name),
        peer: peer.name,
        info,
        ref: { peer: peer.name, name: info.name },
        badge: denseBadgeOf(info),
        hasRange: hasRange(info),
      });
    }
    if (items.length > 0 || connectionVar) {
      groups.push({
        peer: peer.name,
        connected: peer.connected,
        connection: connectionVar ? { peer: peer.name, name: connectionVar.name } : null,
        items,
      });
    }
  }
  return groups;
}

/** Checks whether a dense variable item matches a whitespace-separated search query. */
export function matchesDenseQuery(item: DenseVariableItem, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const haystack =
    `${item.peer} ${item.info.name} ${item.info.description} ${item.badge}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** Checks whether a dense variable item matches the active workbench filter chip. */
export function matchesWorkbenchFilter(
  item: DenseVariableItem,
  filter: WorkbenchFilter,
  pins: ReadonlySet<string>,
  changed: ReadonlySet<string>,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'input':
      return item.info.writable;
    case 'output':
      return !item.info.writable;
    case 'pinned':
      return pins.has(item.key);
    case 'changed':
      return changed.has(item.key);
  }
}

/** Checks whether a group's built-in bus connection toggle (`ecu.connected`) matches the search query. */
function matchesConnectionQuery(group: DenseEcuGroup, words: readonly string[]): boolean {
  if (!group.connection) return false;
  if (words.length === 0) return true;
  const haystack = `${group.peer} ${group.connection.name}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** Filters dense ECU groups by ECU selector, search query, and active filter chip, plus computes chip counts. */
export function filterDenseGroups(
  groups: readonly DenseEcuGroup[],
  options: {
    selectedEcu: string | null;
    query: string;
    filter: WorkbenchFilter;
    pins: ReadonlySet<string>;
    changed: ReadonlySet<string>;
  },
): {
  readonly groups: readonly DenseEcuGroup[];
  readonly counts: WorkbenchFilterCounts;
  readonly total: number;
  readonly shown: number;
} {
  const words = options.query.toLowerCase().split(/\s+/).filter(Boolean);
  let total = 0;
  let all = 0;
  let input = 0;
  let output = 0;
  let pinned = 0;
  let changed = 0;
  let shown = 0;

  const filteredGroups: DenseEcuGroup[] = [];
  for (const group of groups) {
    total += group.items.length;
    if (options.selectedEcu !== null && group.peer !== options.selectedEcu) continue;

    const queryMatched = group.items.filter((item) => matchesDenseQuery(item, words));
    for (const item of queryMatched) {
      all += 1;
      if (item.info.writable) input += 1;
      else output += 1;
      if (options.pins.has(item.key)) pinned += 1;
      if (options.changed.has(item.key)) changed += 1;
    }

    const items = queryMatched.filter((item) =>
      matchesWorkbenchFilter(item, options.filter, options.pins, options.changed),
    );
    shown += items.length;
    const keepConnectionOnly =
      group.connection !== null &&
      (options.filter === 'all' || options.filter === 'input') &&
      matchesConnectionQuery(group, words);
    if (items.length > 0 || keepConnectionOnly) {
      filteredGroups.push({ ...group, items });
    }
  }

  return {
    groups: filteredGroups,
    counts: { all, input, output, pinned, changed },
    total,
    shown,
  };
}

/** Compares two variable values for change-from-initial tracking. */
export function valuesDiffer(initial: VariableValue, current: VariableValue | WriteValue): boolean {
  return !Object.is(initial, current);
}
