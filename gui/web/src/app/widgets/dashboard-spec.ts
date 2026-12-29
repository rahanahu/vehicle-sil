import type {
  CheckResult,
  DashboardFile,
  DashboardFileSection,
  DashboardPanelModule,
  DashboardSpan,
  VariableInfo,
  VariablePeer,
  VariableRef,
} from '@vehicle-sil/gui-client';
import {
  discoverPeerBusGates,
  ECU_CONNECTED_VARIABLE,
  hasRange,
  parseBusGateVariable,
  type BusGateNetwork,
} from '@vehicle-sil/gui-client/ui';
import { HISTORY_MAX } from '@vehicle-sil/gui-client/low';

export { hasRange };
export type { DashboardSpan };

/**
 * 部品の種類。`WIDGETS`（widgets.ts）が種類ごとのコンポーネントを持つ。
 * value: 値の表示、number: 数値の入力、slider: スライダー、switch: スイッチ、lamp: ランプ、select: 選択肢、
 * graph: グラフ。
 */
export type WidgetKind = 'value' | 'number' | 'slider' | 'switch' | 'lamp' | 'select' | 'graph';

/** 部品の種類の一覧。 */
export const WIDGET_KINDS: readonly WidgetKind[] = [
  'value',
  'number',
  'slider',
  'switch',
  'lamp',
  'select',
  'graph',
];

/** ダッシュボードに置く部品 1 つ: どの ECU（peer）のどの変数を、どの部品で出すか。 */
export interface DashboardItem {
  peer: string;
  name: string;
  widget: WidgetKind;
  /** 見出しに出す名前（省くと変数の名前）。 */
  label?: string;
  /** グリッドの列スパン（既定 `'normal'`）。 */
  span?: DashboardSpan;
  /** 部品ごとの設定（素のオブジェクト。部品が知っている欄だけ。WIDGET_OPTIONS）。 */
  options?: Readonly<Record<string, unknown>>;
}

/**
 * 持ち込みのパネル 1 つ: custom element（`panel` はその名前）。画面は要素を作り、`client`（ライブラリの
 * GuiClient）、`options`、`variables` をプロパティで渡す。要素を定義するモジュールは DashboardSpec の modules。
 */
export interface DashboardPanel {
  panel: string;
  /** 見出しに出す名前（省くと要素の名前）。 */
  label?: string;
  /** グリッドの列スパン（既定 `'normal'`）。 */
  span?: DashboardSpan;
  options?: Readonly<Record<string, unknown>>;
  /** パネルが使う変数（パネルに渡すだけ。画面は確かめない）。 */
  variables?: readonly VariableRef[];
}

/** ファイルの `auto:` に書いた participant が、いまの実行にない（その場所に理由を出す）。 */
export interface DashboardMissing {
  missing: string;
}

/** まとまりに置くもの: 部品、持ち込みのパネル、ない participant の知らせ。 */
export type DashboardEntry = DashboardItem | DashboardPanel | DashboardMissing;

/** 持ち込みのパネルか。 */
export function isPanel(entry: DashboardEntry): entry is DashboardPanel {
  return 'panel' in entry;
}

/** 変数の部品か。 */
export function isWidget(entry: DashboardEntry): entry is DashboardItem {
  return 'widget' in entry;
}

/** 部品のまとまり（見出しと、並べる順の部品）。 */
export interface DashboardSection {
  title: string;
  items: DashboardEntry[];
  /**
   * 見出しに置く「バスにつなぐ」のスイッチ（その ECU の `ecu.connected`）。外れている間は、まとまりに印と文が出る。
   */
  connection?: VariableRef;
  /**
   * バスごとの送受信ゲート（`ecu.bus.<net>.{connected,tx,rx}`）。監視セクションへ埋め込まず、ECU セクション直下にまとめる。
   */
  busGates?: readonly BusGateNetwork[];
  /** 最初は畳んでおく（畳んでいる間は部品を作らず、値も受け取らない）。 */
  collapsed?: boolean;
  /** セクション内の項目へ適用する既定の列スパン（既定 `'normal'`）。 */
  span?: DashboardSpan;
}

/**
 * ダッシュボード: どの変数をどの部品でどこに置くか。素のオブジェクト（JSON にそのまま書ける）。
 * 置き場所は、まとまりの順と、まとまりの中の部品の順で決まる（並べ方は画面の幅に合わせて CSS が決める）。
 */
export interface DashboardSpec {
  sections: DashboardSection[];
  /** 画面の上に出す題（ダッシュボードのファイルの title）。 */
  title?: string;
  /** 持ち込みのパネルを定義するモジュール（ファイルに書いた名前と、画面の base からの相対の URL）。パネルを描く前に読み込む。 */
  modules?: readonly DashboardPanelModule[];
}

/** vehicle-sil がどの ECU にも付ける入力: false の間、ECU はすべてのバスから外れる。 */
export const CONNECTED_VARIABLE = ECU_CONNECTED_VARIABLE;

/**
 * Whether a variable is a built-in monitoring variable added by vehicle-sil rather than one the
 * application declared (`VariableInfo.builtin`).
 */
export function isMonitoring(variable: Pick<VariableInfo, 'builtin'>): boolean {
  return variable.builtin;
}

/** バスごとの送受信ゲート変数（bool の `ecu.bus.<net>.{connected,tx,rx}`）か。 */
export function isPerBusGateVariable(variable: Pick<VariableInfo, 'name' | 'type'>): boolean {
  if (variable.type !== 'bool') return false;
  return parseBusGateVariable(variable.name)?.kind === 'bus';
}

export function busGateKey(peer: string, network: string): string {
  return `${peer}\u0000${network}`;
}

// The check records executable ("from") → simulation ("name") mappings per participant.
// A live-only peer has no such metadata. Never infer its bus from another peer or bus kind.
export function mappedBusNetworks(check: CheckResult | null): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const participant of check?.participants ?? []) {
    const entries = participant.raw?.['network_map'];
    if (!participant.name || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.from === 'string' && typeof entry.name === 'string' && entry.name) {
        names.set(busGateKey(participant.name, entry.from), entry.name);
      }
    }
  }
  return names;
}

/** バスごとの送受信ゲートを検索語と照合するためのテキスト。 */
export function busGateSearchText(
  gate: BusGateNetwork,
  mappedNetworks?: ReadonlyMap<string, string>,
): string {
  return [
    gate.peer,
    gate.network,
    mappedNetworks?.get(busGateKey(gate.peer, gate.network)),
    gate.connected ?? `ecu.bus.${gate.network}.connected`,
    gate.tx ?? `ecu.bus.${gate.network}.tx`,
    gate.rx ?? `ecu.bus.${gate.network}.rx`,
  ].join(' ');
}

/** 見出しの「バスにつなぐ」のスイッチにする変数か（書ける bool の `ecu.connected`）。 */
function isConnection(variable: VariableInfo): boolean {
  return variable.name === CONNECTED_VARIABLE && variable.type === 'bool' && variable.writable;
}

/**
 * The default widget of a variable (the table in "Default widgets" in docs/gui.md).
 * - bool: a switch if writable, a lamp if read-only.
 * - enum (with enumerators): a select if writable, a value display (the enumerator's name) if read-only.
 * - integer, real: a slider if writable with a range, a number input if writable without one, a chart if read-only.
 * - an unknown type: a value display.
 * `writable` (role input or parameter) decides whether it is writable. A parameter gets a writable widget too (it can
 * be written only before the first step; after that the widget gives the reason and refuses).
 */
export function defaultWidget(info: VariableInfo): WidgetKind {
  switch (info.type) {
    case 'bool':
      return info.writable ? 'switch' : 'lamp';
    case 'enum':
      return info.writable && info.enum !== null && info.enum.length > 0 ? 'select' : 'value';
    case 'integer':
    case 'real':
      if (!info.writable) return 'graph';
      return hasRange(info) ? 'slider' : 'number';
    default:
      return 'value';
  }
}

/**
 * 変数の一覧から、ECU ごとのまとまりに既定の部品を並べる（変数のない ECU は出さない）。`ecu.connected` は見出しの
 * 「バスにつなぐ」のスイッチ（connection）にし、アプリの変数を宣言の順に並べ、監視の変数（isMonitoring）は、
 * その後の畳んだまとまり（monitoringTitle(ECU の名前)）にする。
 */
export function autoDashboard(
  peers: readonly VariablePeer[],
  monitoringTitle: (peer: string) => string,
): DashboardSpec {
  const peerGatesByName = new Map(discoverPeerBusGates(peers).map((g) => [g.peer, g.networks]));
  const sections: DashboardSection[] = [];
  for (const peer of peers) {
    const item = (variable: VariableInfo): DashboardItem => ({
      peer: peer.name,
      name: variable.name,
      widget: defaultWidget(variable),
    });
    const connection = peer.variables.find(isConnection);
    const busGates = peerGatesByName.get(peer.name) ?? [];
    const rest = peer.variables.filter((v) => v !== connection && !isPerBusGateVariable(v));
    const app = rest.filter((v) => !isMonitoring(v));
    const monitoring = rest.filter(isMonitoring);
    if (app.length > 0 || connection || busGates.length > 0) {
      sections.push({
        title: peer.name,
        items: app.map(item),
        ...(connection ? { connection: { peer: peer.name, name: connection.name } } : {}),
        ...(busGates.length > 0 ? { busGates } : {}),
      });
    }
    if (monitoring.length > 0) {
      sections.push({
        title: monitoringTitle(peer.name),
        items: monitoring.map(item),
        collapsed: true,
      });
    }
  }
  return { sections };
}

/**
 * 名前で絞り込む。空白で区切った語のすべてが、ECU の名前、変数の名前、見出しのどこかに入っている部品だけを残す
 * （大文字と小文字を区別しない）。部品が残らないまとまりは消す。語がなければ、そのまま返す。
 */
export function filterDashboard(
  spec: DashboardSpec,
  query: string,
  mappedNetworks?: ReadonlyMap<string, string>,
): DashboardSpec {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return spec;
  const matchesText = (text: string) => words.every((word) => text.toLowerCase().includes(word));
  const matches = (item: DashboardEntry) => {
    const text = (
      isPanel(item)
        ? `${item.panel} ${item.label ?? ''} ${(item.variables ?? []).map((v) => `${v.peer} ${v.name}`).join(' ')}`
        : isWidget(item)
          ? `${item.peer} ${item.name} ${item.label ?? ''}`
          : `auto ${item.missing}`
    ).toLowerCase();
    return words.every((word) => text.includes(word));
  };
  return {
    ...spec,
    sections: spec.sections
      .map((section) => {
        const { connection, busGates, ...rest } = section;
        const keptConnection =
          connection && matchesText(`${connection.peer} ${connection.name}`) ? { connection } : {};
        const matchedGates = busGates?.filter((gate) =>
          matchesText(busGateSearchText(gate, mappedNetworks)),
        );
        const keptBusGates =
          matchedGates && matchedGates.length > 0 ? { busGates: matchedGates } : {};
        return {
          ...rest,
          ...keptConnection,
          ...keptBusGates,
          items: section.items.filter(matches),
        };
      })
      .filter(
        (section) =>
          section.items.length > 0 ||
          section.connection ||
          (section.busGates && section.busGates.length > 0),
      ),
  };
}

/** 部品の数（見出しのスイッチ・バスゲートも 1 つと数える）。 */
export function countItems(spec: DashboardSpec): number {
  return spec.sections.reduce(
    (sum, section) =>
      sum + section.items.length + (section.connection ? 1 : 0) + (section.busGates?.length ?? 0),
    0,
  );
}

/** 部品ごとに受け付ける設定と、その値の確かめ方。 */
export const WIDGET_OPTIONS: Readonly<
  Record<WidgetKind, Readonly<Record<string, (value: unknown) => boolean>>>
> = {
  value: {},
  number: {},
  slider: { step: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 },
  switch: {},
  lamp: {},
  select: {},
  graph: {
    points: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 2 && v <= HISTORY_MAX,
  },
};

/**
 * 部品が、その変数に使えない理由。
 * - unknown-widget: 知らない部品の種類。
 * - wrong-type: 変数の型に合わない（スイッチに実数、など。types に、その部品が使える型）。
 * - read-only: 書く部品を、読むだけの変数に当てた。
 * - no-range: スライダーを、範囲のない変数に当てた。
 * - no-items: 選択肢を、項目のない列挙に当てた。
 * - unknown-option、bad-option: 部品が知らない設定、値の合わない設定（key）。
 */
export type ItemProblem =
  | { kind: 'unknown-widget' }
  | { kind: 'wrong-type'; types: readonly string[] }
  | { kind: 'read-only' }
  | { kind: 'no-range' }
  | { kind: 'no-items' }
  | { kind: 'unknown-option' | 'bad-option'; key: string };

/** 部品が使える変数の型と、書く部品か。 */
const FITS: Readonly<Record<WidgetKind, { types: readonly string[] | null; writes: boolean }>> = {
  value: { types: null, writes: false },
  lamp: { types: ['bool'], writes: false },
  graph: { types: ['integer', 'real', 'bool'], writes: false },
  switch: { types: ['bool'], writes: true },
  select: { types: ['enum'], writes: true },
  slider: { types: ['integer', 'real'], writes: true },
  number: { types: ['integer', 'real'], writes: true },
};

/**
 * ダッシュボードの部品 1 つを、変数の定義と照らして確かめる（使えれば null）。変数の定義がない（いまの実行に
 * ない）ときは、設定だけを確かめる（部品が「この実行にない変数」と出す）。
 */
export function checkItem(item: DashboardItem, info: VariableInfo | undefined): ItemProblem | null {
  // 種類と設定の名前は利用者が書いたもの: 自分のキーだけを引く（constructor や __proto__ で原型に当てない）
  if (!Object.hasOwn(FITS, item.widget)) return { kind: 'unknown-widget' };
  const fit = FITS[item.widget];
  const known = WIDGET_OPTIONS[item.widget];
  for (const [key, value] of Object.entries(item.options ?? {})) {
    if (!Object.hasOwn(known, key)) return { kind: 'unknown-option', key };
    if (!known[key](value)) return { kind: 'bad-option', key };
  }
  if (!info) return null;
  if (fit.types && !fit.types.includes(info.type)) return { kind: 'wrong-type', types: fit.types };
  if (fit.writes && !info.writable) return { kind: 'read-only' };
  if (item.widget === 'slider' && !hasRange(info)) return { kind: 'no-range' };
  if (item.widget === 'select' && !(info.enum && info.enum.length > 0)) return { kind: 'no-items' };
  return null;
}

/** ダッシュボード全体を確かめる: 使えない部品の場所（まとまりと部品の番号）と理由。 */
export function checkDashboard(
  spec: DashboardSpec,
  find: (item: DashboardItem) => VariableInfo | undefined,
): { section: number; item: number; problem: ItemProblem }[] {
  const problems: { section: number; item: number; problem: ItemProblem }[] = [];
  spec.sections.forEach((section, s) =>
    section.items.forEach((item, i) => {
      if (!isWidget(item)) return;
      const problem = checkItem(item, find(item));
      if (problem) problems.push({ section: s, item: i, problem });
    }),
  );
  return problems;
}

/**
 * ダッシュボードのファイル（サーバーが確かめた形。`GET api/dashboard`）と、いまの変数の一覧から、描くデータを作る。
 * - `variable`: その変数を、書いた部品で（省けば既定の部品。いまの実行にない変数は値の表示）。
 * - `panel`: 持ち込みのパネル。
 * - `auto: <participant>`: その participant のアプリの変数のうち、ファイルに書いていないもの（`variable` と
 *   パネルの `variables` のどれにもないもの）を既定の部品で、その場所に。監視の変数（isMonitoring）は、その
 *   まとまりの後の畳んだまとまり（monitoringTitle）に。同じ participant の 2 つ目の auto は何も置かない。
 * - auto のない ECU の残りの変数（途中参加を含む）は、末尾に ECU ごとのまとまりで追加する。
 * 部品が変数に合うかは、ここでは確かめない（描くときに checkItem）。
 */
export function fileDashboard(
  file: DashboardFile,
  peers: readonly VariablePeer[],
  monitoringTitle: (peer: string) => string,
): DashboardSpec {
  const key = (peer: string, name: string) => `${peer}\u0000${name}`;
  const placed = new Set<string>();
  for (const section of file.sections) {
    for (const item of section.items) {
      if ('variable' in item) placed.add(key(item.variable.peer, item.variable.name));
      if ('panel' in item) for (const v of item.variables) placed.add(key(v.peer, v.name));
    }
  }
  const infos = new Map<string, VariableInfo>();
  for (const peer of peers) for (const v of peer.variables) infos.set(key(peer.name, v.name), v);
  const peersByName = new Map(peers.map((peer) => [peer.name, peer]));
  const autoDone = new Set<string>();
  const peerGatesByName = new Map(discoverPeerBusGates(peers).map((g) => [g.peer, g.networks]));
  const sections: DashboardSection[] = [];
  const appendSection = (section: DashboardFileSection, fallback = false) => {
    const items: DashboardEntry[] = [];
    const monitoring: DashboardSection[] = [];
    const sectionBusGates: BusGateNetwork[] = [];
    let connection: VariableRef | undefined;
    for (const item of section.items) {
      if ('variable' in item) {
        const { peer, name } = item.variable;
        const info = infos.get(key(peer, name));
        items.push({
          peer,
          name,
          widget: (item.widget ?? (info ? defaultWidget(info) : 'value')) as WidgetKind,
          ...(item.label !== null ? { label: item.label } : {}),
          ...(item.span !== undefined ? { span: item.span } : {}),
          ...(Object.keys(item.options).length > 0 ? { options: item.options } : {}),
        });
      } else if ('panel' in item) {
        items.push({
          panel: item.panel,
          ...(item.label !== null ? { label: item.label } : {}),
          ...(item.span !== undefined ? { span: item.span } : {}),
          options: item.options,
          variables: item.variables,
        });
      } else if (!autoDone.has(item.auto)) {
        autoDone.add(item.auto);
        const peer = peersByName.get(item.auto);
        if (!peer && peers.length > 0) items.push({ missing: item.auto });
        let rest = (peer?.variables ?? []).filter((v) => !placed.has(key(item.auto, v.name)));
        // ecu.connected: このまとまりの見出しのスイッチ（まとまりに 1 つ。2 つ目の ECU のものは部品で並ぶ）
        const own = connection ? undefined : rest.find(isConnection);
        if (own) {
          connection = { peer: item.auto, name: own.name };
          rest = rest.filter((v) => v !== own);
        }
        const peerGates = peerGatesByName.get(item.auto) ?? [];
        const autoBusGates = peerGates.filter((net) => {
          const names = [net.connected, net.tx, net.rx].filter((n): n is string => n !== null);
          return names.length > 0 && names.every((n) => !placed.has(key(item.auto, n)));
        });
        if (autoBusGates.length > 0) {
          const groupedNames = new Set(
            autoBusGates.flatMap((net) =>
              [net.connected, net.tx, net.rx].filter((n): n is string => n !== null),
            ),
          );
          sectionBusGates.push(...autoBusGates);
          rest = rest.filter((v) => !(v.type === 'bool' && groupedNames.has(v.name)));
        }
        const entry = (v: VariableInfo): DashboardItem => ({
          peer: item.auto,
          name: v.name,
          widget: defaultWidget(v),
        });
        const watching = (v: VariableInfo) => !isConnection(v) && isMonitoring(v);
        items.push(...rest.filter((v) => !watching(v)).map(entry));
        const watchers = rest.filter(watching);
        if (watchers.length > 0) {
          monitoring.push({
            title: monitoringTitle(item.auto),
            items: watchers.map(entry),
            collapsed: true,
          });
        }
      }
    }
    if (!fallback || items.length || connection || sectionBusGates.length) {
      sections.push({
        title: section.title,
        items,
        ...(section.collapsed ? { collapsed: true } : {}),
        ...(section.span !== undefined ? { span: section.span } : {}),
        ...(connection ? { connection } : {}),
        ...(sectionBusGates.length > 0 ? { busGates: sectionBusGates } : {}),
      });
    }
    sections.push(...monitoring);
  };
  for (const section of file.sections) appendSection(section);
  for (const { name } of peers) {
    if (!autoDone.has(name)) {
      appendSection({ title: name, collapsed: false, items: [{ auto: name }] }, true);
    }
  }
  return {
    sections,
    ...(file.title !== null ? { title: file.title } : {}),
    modules: file.panels,
  };
}
