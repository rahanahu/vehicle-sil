import { CheckResult } from '@vehicle-sil/gui-client';
import {
  Document,
  LineCounter,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isMap,
  isSeq,
  parse,
  parseDocument,
  visit,
} from 'yaml';

/*
 * Designer の編集の論理。Angular に依らない関数だけで、入力は 2 つ: 構成ファイルの YAML の文と、その文の照合の答え
 * （`CheckResult`）。規則は持たない: 誤りは次の照合が言う。画面が判断に使うのは、照合の答えと、文の木の中の位置
 * （ある行が `variants.<名前>` の中にあるか）だけ。
 */

/** 開いた文書。`doc` は編集で書き換わる（画面は編集のたびに `text` から開き直す）。 */
export interface DesignerModel {
  readonly doc: Document.Parsed;
  readonly lineCounter: LineCounter;
  /** 表で編集できる（YAML として読めて、JSON の構成でない）。false のときは文の欄だけ。 */
  readonly editable: boolean;
  /** 文が YAML として読めないときの誤り（なければ空）。 */
  readonly errors: readonly { message: string; line: number | null }[];
  /** 先頭が `{` の構成（JSON または root flow map）。表では書き換えず文の欄だけで編集する。 */
  readonly json: boolean;
  /** 元の文の書式（書き出しで保つ）。 */
  readonly style: { eol: '\n' | '\r\n'; indent: number; indentSeq: boolean };
}

/** 元の文の、改行、字下げの幅、`- ` を鍵と同じ列に書くか。読み取れなければ 2 と字下げあり。 */
function styleOf(source: string): DesignerModel['style'] {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const isKey = (line: string) => /^\s*[^\s#-][^#]*:\s*(#.*)?$/.test(line);
  const lead = (line: string) => line.length - line.trimStart().length;
  let indent = 2;
  let indentSeq = true;
  let seenMap = false;
  let seenSeq = false;
  for (let i = 0; i + 1 < lines.length && !(seenMap && seenSeq); i++) {
    if (!isKey(lines[i])) continue;
    const next = lines[i + 1];
    const step = lead(next) - lead(lines[i]);
    if (/^\s*- /.test(next)) {
      if (!seenSeq) {
        indentSeq = step > 0;
        if (step > 0 && !seenMap) indent = Math.min(step, 8);
      }
      seenSeq = true;
    } else if (step > 0 && next.trim() !== '' && !next.trimStart().startsWith('#')) {
      if (!seenMap && !(seenSeq && indentSeq)) indent = Math.min(step, 8);
      seenMap = true;
    }
  }
  return { eol, indent, indentSeq };
}

/** 文を開く。読めない文でも開く（`errors` に出る。表の編集は止まる）。 */
export function open(text: string): DesignerModel {
  const json = text
    .replace(/^\uFEFF/, '')
    .trimStart()
    .startsWith('{');
  const lineCounter = new LineCounter();
  // failsafe: every plain value stays the text that was written (the launcher has no types: `007` and `0x1F` are text)
  const doc = parseDocument(text, { lineCounter, keepSourceTokens: false, schema: 'failsafe' });
  const errors = doc.errors.map((e) => ({
    message: e.message.split('\n')[0],
    line: e.linePos?.[0].line ?? null,
  }));
  return {
    doc,
    lineCounter,
    json,
    errors,
    editable: !json && errors.length === 0,
    style: styleOf(text),
  };
}

/**
 * 書き出す。エイリアスは書かない（ランチャーはアンカーとエイリアスを読まない）。長い行を折り返さない。元の文の字下げの
 * 幅、`- ` の列、改行（CRLF）を保つ。保てないもの: 行末のコメントの揃え、続く空行（1 行になる）、`>-` の折り返し。
 * 二重引用内の DEL / C1 (U+007F..U+009F、NEL を含む) および LS/PS (U+2028/U+2029) は `\uXXXX` へ正規化する。
 */
export function text(model: DesignerModel): string {
  let out = model.doc.toString({
    flowCollectionPadding: false,
    lineWidth: 0,
    indent: model.style.indent,
    indentSeq: model.style.indentSeq,
  });
  out = escapeDoubleQuotedSpecials(out);
  return model.style.eol === '\r\n' ? out.replace(/\r?\n/g, '\r\n') : out;
}

/** 文字列に DEL / C1 (U+007F..U+009F) または LS/PS (U+2028/U+2029) が含まれるか。 */
function hasUnsafeQuotedChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/** 二重引用リテラル内の DEL / C1 / NEL / LS / PS を `\uXXXX` へエスケープする（他の箇所は不変）。 */
function escapeDoubleQuotedSpecials(source: string): string {
  if (!hasUnsafeQuotedChar(source)) return source;
  const reparsed = parseDocument(source, { schema: 'failsafe', keepSourceTokens: false });
  if (reparsed.errors.length > 0) return source;
  const patches: [number, number, string][] = [];
  visit(reparsed, {
    Scalar(_, node) {
      if (node.type !== Scalar.QUOTE_DOUBLE || !node.range) return;
      const [start, end] = node.range;
      const slice = source.slice(start, end);
      if (!hasUnsafeQuotedChar(slice)) return;
      let escaped = '';
      for (let i = 0; i < slice.length; i++) {
        const code = slice.charCodeAt(i);
        if ((code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
          escaped += `\\u${code.toString(16).padStart(4, '0')}`;
        } else {
          escaped += slice[i];
        }
      }
      patches.push([start, end, escaped]);
    },
  });
  if (patches.length === 0) return source;
  patches.sort((a, b) => b[0] - a[0]);
  let out = source;
  for (const [start, end, replacement] of patches) {
    out = out.slice(0, start) + replacement + out.slice(end);
  }
  return out;
}

/** 共通の部分の `participants` の名前（保存した文と比べるのに使う）。 */
export function participantNames(model: DesignerModel): Set<string> {
  return commonNames(model);
}

// --- 見る ---------------------------------------------------------------------------------------------

export interface NetworkCodecView {
  file: string;
  dbcMode: string;
  line: number | null;
}

export interface NetworkView {
  name: string;
  kind: string;
  /** 照合が言う、このネットワークにいる participant。 */
  participants: string[];
  /** 構成ファイルで宣言された Codec ファイル（なければ空）。 */
  codecs: NetworkCodecView[];
}

/** 写像の 1 行（照合の `network_map[]`）。 */
export interface MapLine {
  /** シミュレーションの名前（鍵）。 */
  name: string;
  /** 実行ファイルの名前（値）。 */
  from: string;
  line: number | null;
}

/** J1939 チャネルのノード申告。 */
export interface J1939NodeView {
  address: number;
  j1939Name: string | null;
  arbitraryAddressCapable: boolean;
}

/** LIN チャネルの役割。 */
export type LinRole = 'master' | 'slave';

/** 実行ファイルのネットワークの名前ごとの口（同じ名前の `can()` と `j1939()` は 1 つにまとめる）。 */
export interface ChannelView {
  /** 実行ファイルの名前。 */
  from: string;
  kinds: string[];
  uses: string[];
  /** ECU が報告した MAC（なければ null: 報告なし）。 */
  mac: string | null;
  /** J1939 ノードの申告（アドレス、NAME、AAC）。 */
  j1939Nodes: J1939NodeView[];
  /** LIN ロール（`lin_master` / `lin_slave` または `role` 由来。LIN 以外は空）。 */
  linRoles: LinRole[];
  /** 申告されたコントローラー名（重複なし。なければ空）。 */
  controllers: string[];
  /** 申告された最小スロット長（ナノ秒。なければ null）。 */
  minSlotNs: number | null;
  /** つながっているシミュレーションのネットワーク（写像の行がなければ、実行ファイルの名前のまま）。 */
  network: string;
  /** 写像の行（なければ null）。 */
  line: number | null;
  /** その行が `variants.<名前>` の中にあるとき、その variant の名前。表では変えられない。 */
  overriddenBy: string | null;
}

export interface ParticipantView {
  name: string;
  /** 照合の状態（`described`、`not_described` など）。 */
  status: string;
  /** 構成ファイルの `describe: false`。 */
  describeOff: boolean;
  /** 実行ファイルの申告を読めた（チャネルが分かる）。false のとき `channels` は空。 */
  known: boolean;
  channels: ChannelView[];
  /** 照合が言う写像の全部の行（チャネルが分からない participant の行も、申告にない名前の行も）。 */
  mapLines: MapLine[];
  /** 共通の部分の `participants` にいる（表から写像を書ける）。 */
  inCommon: boolean;
}

export interface DesignerView {
  editable: boolean;
  networks: NetworkView[];
  participants: ParticipantView[];
  /** 構成ファイルの variant の名前（なければ空）。 */
  variants: string[];
  /** 照合した variant（なければ null）。 */
  variant: string | null;
  /** 申告を読んでいない participant の名前（照合の状態が `not_described`）。 */
  notDescribed: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asText = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const asNonEmptyText = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};
const asInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) ? value : null;
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function parseLinRole(use: string | null, role: string | null): LinRole | null {
  const normalizedRole = role?.toLowerCase() ?? '';
  if (normalizedRole === 'master' || use === 'lin_master') return 'master';
  if (normalizedRole === 'slave' || use === 'lin_slave') return 'slave';
  return null;
}

/** 文の木の中の `variants.<名前>` の行の範囲。 */
function variantRanges(model: DesignerModel): { name: string; from: number; to: number }[] {
  const variants = model.doc.get('variants', true);
  if (!isMap(variants)) return [];
  const lineAt = (offset: number) => model.lineCounter.linePos(offset).line;
  const ranges: { name: string; from: number; to: number }[] = [];
  for (const pair of variants.items) {
    const key = pair.key as { value?: unknown; range?: [number, number, number] | null };
    const value = pair.value as { range?: [number, number, number] | null } | null;
    if (!key.range) continue;
    const from = lineAt(key.range[0]);
    const end = value?.range ? value.range[1] : key.range[1];
    ranges.push({
      name: String(key.value ?? ''),
      from,
      to: Math.max(from, lineAt(Math.max(end - 1, 0))),
    });
  }
  return ranges;
}

/** 共通の部分の `participants` の名前。 */
function commonNames(model: DesignerModel): Set<string> {
  const seq = model.doc.get('participants', true);
  const names = new Set<string>();
  if (isSeq(seq)) {
    for (const item of seq.items) {
      if (isMap(item)) names.add(String(item.get('name') ?? ''));
    }
  }
  return names;
}

/** 画面に出す形にする。文と、その文の照合の答えだけを読む。 */
export function view(model: DesignerModel, check: CheckResult): DesignerView {
  const ranges = variantRanges(model);
  const inCommon = commonNames(model);
  const networks = check.networks
    .filter((n) => n.name !== null)
    .map((n): NetworkView => {
      const codecs: NetworkCodecView[] = asList(n.raw?.['codecs']).flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const file = asText(entry['file']);
        if (file === null || file.length === 0) return [];
        return [
          {
            file,
            dbcMode: asText(entry['dbc_mode']) ?? 'auto',
            line: asInt(entry['line']),
          },
        ];
      });
      return {
        name: n.name as string,
        kind: n.kind ?? '',
        participants: n.participants,
        codecs,
      };
    });
  const participants = check.participants
    .filter((p) => p.name !== null)
    .map((p): ParticipantView => {
      const name = p.name as string;
      const raw = p.raw ?? {};
      const reported = raw['reported'];
      const reportedNetworks =
        p.status === 'described' && isRecord(reported) ? asList(reported['networks']) : null;
      const mapLines: MapLine[] = asList(raw['network_map']).flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const from = asText(entry['from']);
        const mapped = asText(entry['name']);
        const line = typeof entry['line'] === 'number' ? entry['line'] : null;
        return from !== null && mapped !== null ? [{ name: mapped, from, line }] : [];
      });
      const byName = new Map<
        string,
        {
          kinds: string[];
          uses: string[];
          mac: string | null;
          j1939Nodes: J1939NodeView[];
          linRoles: LinRole[];
          controllers: string[];
          minSlotNs: number | null;
        }
      >();
      for (const entry of reportedNetworks ?? []) {
        if (!isRecord(entry)) continue;
        const from = asText(entry['name']);
        if (from === null) continue;
        const channel = byName.get(from) ?? {
          kinds: [],
          uses: [],
          mac: null,
          j1939Nodes: [],
          linRoles: [],
          controllers: [],
          minSlotNs: null,
        };
        const kind = asText(entry['kind']);
        const use = asText(entry['use']);
        if (kind !== null && !channel.kinds.includes(kind)) channel.kinds.push(kind);
        if (use !== null && !channel.uses.includes(use)) channel.uses.push(use);
        if (kind === 'ethernet') {
          channel.mac ??= asNonEmptyText(entry['mac']);
        }
        const linRole = parseLinRole(use, asText(entry['role']));
        if (linRole !== null && !channel.linRoles.includes(linRole)) {
          channel.linRoles.push(linRole);
        }
        const controller = asText(entry['controller']);
        if (
          controller !== null &&
          controller.length > 0 &&
          !channel.controllers.includes(controller)
        ) {
          channel.controllers.push(controller);
        }
        const minSlotNs = asInt(entry['min_slot_ns']);
        if (minSlotNs !== null && minSlotNs > 0) {
          channel.minSlotNs =
            channel.minSlotNs === null ? minSlotNs : Math.min(channel.minSlotNs, minSlotNs);
        }
        for (const rawNode of asList(entry['nodes'])) {
          if (!isRecord(rawNode)) continue;
          const address = asInt(rawNode['address']);
          if (address === null || address < 0 || address > 255) continue;
          channel.j1939Nodes.push({
            address,
            j1939Name: asNonEmptyText(rawNode['j1939_name']) ?? asNonEmptyText(rawNode['name']),
            arbitraryAddressCapable: rawNode['arbitrary_address_capable'] === true,
          });
        }
        byName.set(from, channel);
      }
      const channels = [...byName].map(([from, c]): ChannelView => {
        const row = mapLines.find((l) => l.from === from);
        const line = row?.line ?? null;
        const variant =
          line === null ? null : (ranges.find((r) => line >= r.from && line <= r.to)?.name ?? null);
        return { from, ...c, network: row?.name ?? from, line, overriddenBy: variant };
      });
      return {
        name,
        status: p.status,
        describeOff: raw['describe'] === false,
        known: reportedNetworks !== null,
        channels,
        mapLines,
        inCommon: inCommon.has(name),
      };
    });
  const variants = asList(check.raw?.['variants']).filter(
    (v): v is string => typeof v === 'string',
  );
  return {
    editable: model.editable,
    networks,
    participants,
    variants,
    variant: asText(check.raw?.['variant']),
    notDescribed: participants.filter((p) => p.status === 'not_described').map((p) => p.name),
  };
}

// --- 書き換える（共通の部分だけ。variant の中は書き換えない） --------------------------------------------------

const YAML_BOOL_OR_NULL_RE = /^(?:true|false|on|off|yes|no|y|n|null|~)$/i;
const YAML_NON_FINITE_RE = /^[+-]?\.(?:inf|nan)$/i;
const YAML_RADIX_NUMBER_RE =
  /^[+-]?(?:0[oO][0-7](?:_+[0-7]|[0-7])*|0[bB][01](?:_+[01]|[01])*|0[xX][0-9a-fA-F](?:_+[0-9a-fA-F]|[0-9a-fA-F])*)$/;
const YAML_DEC_OR_FLOAT_RE =
  /^[+-]?(?:[0-9](?:_+[0-9]|[0-9])*(?:\.(?:[0-9](?:_+[0-9]|[0-9])*)?)?(?:[eE][+-]?[0-9](?:_+[0-9]|[0-9])*)?|\.[0-9](?:_+[0-9]|[0-9])*(?:[eE][+-]?[0-9](?:_+[0-9]|[0-9])*)?)$/;
const YAML_INDICATOR_START_RE = /^[?:,[\]{}#&*!|>'"%@`-]/;

/**
 * 新規に書く文字列が、YAML 1.2 Core 契約（および禁止数値表記・予約キー・YAML 1.1 互換・制御文字制限）の下で
 * 裸のままでは文字列として安全に再読込できないか判定する。
 */
function needsDoubleQuoting(value: string): boolean {
  if (value === '' || value === '<<' || value.trim() !== value) return true;
  if (
    YAML_BOOL_OR_NULL_RE.test(value) ||
    YAML_NON_FINITE_RE.test(value) ||
    YAML_RADIX_NUMBER_RE.test(value) ||
    YAML_DEC_OR_FLOAT_RE.test(value) ||
    YAML_INDICATOR_START_RE.test(value)
  ) {
    return true;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  try {
    return parse(value) !== value;
  } catch {
    return true;
  }
}

/**
 * 新しく書く文字列の節。YAML 1.2 Core 契約で非文字列または禁止表記・予約構文に読まれ得る綴り
 * （`0b1010`, `1_000`, `0X1F`, `010`, `true`, `on`, `<<`, `?foo`, `:bar`, 制御文字など）は二重引用符にする。
 */
function stringNode(value: string): Scalar<string> {
  const node = new Scalar(value);
  if (needsDoubleQuoting(value)) node.type = Scalar.QUOTE_DOUBLE;
  return node;
}

/** 共通の部分の participant の文の木の節（なければ、表では書けない、という誤り）。 */
function participantNode(model: DesignerModel, name: string): YAMLMap {
  const seq = model.doc.get('participants', true);
  const node = isSeq(seq)
    ? seq.items.find((p) => isMap(p) && String(p.get('name')) === name)
    : undefined;
  if (!isMap(node)) {
    throw new Error(
      `participant ${name} is not in the common part of the file: edit it in the text`,
    );
  }
  return node;
}

/** ネットワークを足す（`networks` の末尾）。同じ名前かどうかは見ない（次の照合が言う）。 */
export function addNetwork(model: DesignerModel, name: string, kind: string): void {
  let networks = model.doc.get('networks', true);
  if (!isSeq(networks)) {
    networks = new YAMLSeq(model.doc.schema);
    model.doc.set('networks', networks);
  }
  if (isSeq(networks)) {
    networks.flow = false;
    const entry = new YAMLMap(model.doc.schema);
    entry.set(new Scalar('name'), stringNode(name));
    entry.set(new Scalar('kind'), stringNode(kind));
    networks.add(entry);
  }
}

/**
 * ネットワークを消す。共通の部分の participant の `network_names` で、これを鍵にする行も消す（残すと次の照合が
 * 誤りにする）。variant の中の行と、`j1939_nodes` の `network` は消さない（照合が言う。文で直す）。
 */
export function removeNetwork(model: DesignerModel, name: string): void {
  const networks = model.doc.get('networks', true);
  if (isSeq(networks)) {
    const index = networks.items.findIndex((n) => isMap(n) && String(n.get('name')) === name);
    if (index >= 0) networks.items.splice(index, 1);
  }
  const participants = model.doc.get('participants', true);
  if (!isSeq(participants)) return;
  for (const participant of participants.items) {
    if (!isMap(participant)) continue;
    const map = participant.get('network_names', true);
    if (!isMap(map)) continue;
    map.delete(name);
    if (map.items.length === 0) participant.delete('network_names');
  }
}

const valueOf = (pair: { value: unknown }): string => {
  const value = pair.value as { value?: unknown } | null;
  return String(value?.value ?? value ?? '');
};

/**
 * `participant` の実行ファイルのネットワーク `from` を、シミュレーションのネットワーク `network` につなぐ。共通の部分の
 * `network_names` に `network: from` を書く。同じ名前なら行は要らない（ランチャーは実行ファイルの名前のままにする）ので、
 * 消す。`network` が、この participant の別の口の行の鍵なら、書かずに誤りを投げる（`network_names` は鍵が 1 つの
 * 写像で、上書きすると別の口のつなぎ方が黙って消えるため）。
 */
export function wire(
  model: DesignerModel,
  participant: string,
  from: string,
  network: string,
): void {
  const node = participantNode(model, participant);
  const existing = node.get('network_names', true);
  let map: YAMLMap | null = isMap(existing) ? existing : null;
  if (map && network !== from) {
    const taken = map.items.find(
      (pair) => String((pair.key as { value?: unknown }).value ?? pair.key) === network,
    );
    if (taken && valueOf(taken) !== from) {
      throw new Error(
        `${network} is already the name that ${valueOf(taken)} of ${participant} is connected to: ` +
          `a network takes one port of a participant. Connect ${valueOf(taken)} to another network first`,
      );
    }
  }
  if (map) {
    const old = map.items.find((pair) => valueOf(pair) === from);
    if (old) map.delete(old.key);
  }
  if (network !== from) {
    if (!map) {
      map = new YAMLMap(model.doc.schema);
      node.set(new Scalar('network_names'), map);
    }
    map.set(stringNode(network), stringNode(from));
  }
  if (map && map.items.length === 0) node.delete('network_names');
}
