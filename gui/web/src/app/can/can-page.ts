import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { RouterLink } from '@angular/router';
import {
  CanFrame,
  CanLatestEntry,
  CanVisibilityState,
  aggregateCanLatest,
  isCanLatestStale,
  parseCanHexId,
} from '@vehicle-sil/gui-client';
import { AuthToken } from '../core/auth/auth-token';
import { CanMonitor } from '../core/session/can-monitor';
import { ServerConnection } from '../core/session/server-connection';
import { SimulationTime } from '../core/session/simulation-time';

/** 表示ビューの種類: 時系列トレースまたは ID 別最新値（固定行）。 */
export type CanViewKind = 'trace' | 'latest';

/** トレースの表示モード。29-bit 拡張フレームを暗黙に J1939 とみなさないため、明示的に切り替える。 */
export type CanTraceMode = 'raw' | 'j1939';

/** Raw CAN モードのフォーマット絞り込み。 */
export type CanFormatFilter = 'all' | 'std' | 'ext';

/** J1939 モードの宛先アドレス（DA）絞り込みモード。 */
export type J1939DestFilterMode = 'all' | 'specific' | 'global' | 'none';

/** ID 別最新値行の状態区分。 */
export type CanLatestStatus = 'changed' | 'active' | 'stale';

/** ID 別最新値テーブル 1 行分の表示モデル。 */
export interface CanLatestRow {
  entry: CanLatestEntry;
  bytes: readonly string[];
  status: CanLatestStatus;
}

/** ID 別最新値ビューから開いたインスペクターに付随する集計メタデータ。 */
export interface SelectedLatestMeta {
  key: string;
  prevDataSpaced: string | null;
  changedBytes: readonly boolean[];
  changedByteCount: number;
  lengthChanged: boolean;
  count: number;
  lastIntervalMs: number | null;
}

/** 既定で DOM に描画する最新フレーム件数の上限（10,000 件保持しても描画を軽く保つ）。 */
export const DEFAULT_RENDER_WINDOW = 300;
/** 「さらに表示」で広げる件数。 */
export const RENDER_WINDOW_STEP = 500;

const HEX_DIGITS_RE = /^(?:0[xX])?([0-9a-fA-F]+)$/;

function normalizeHexQuery(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = HEX_DIGITS_RE.exec(trimmed);
  return match ? match[1].toUpperCase() : '';
}

function parseHexByte(input: string, max = 0xff): number | null {
  const value = parseCanHexId(input);
  if (value === null || value > max) return null;
  return value;
}

function splitSpacedBytes(dataSpaced: string): readonly string[] {
  const trimmed = dataSpaced.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

function matchesRawCanId(frame: CanFrame, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const hex = normalizeHexQuery(trimmed);
  if (hex === '') return false;
  if (hex === null) return true;
  const parsed = parseCanHexId(trimmed);
  if (parsed !== null && frame.id === parsed) return true;
  const padded = frame.idHex.slice(2);
  const unpadded = frame.id.toString(16).toUpperCase();
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}

function matchesJ1939Pgn(pgn: number, pgnHex: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const hex = normalizeHexQuery(trimmed);
  if (hex === '') return false;
  if (hex === null) return true;
  const parsed = parseCanHexId(trimmed);
  if (parsed !== null && pgn === parsed) return true;
  const padded = pgnHex.slice(2);
  const unpadded = pgn.toString(16).toUpperCase();
  return padded.startsWith(hex) || unpadded.startsWith(hex);
}

function matchesDataOrText(frame: CanFrame, query: string, mode: CanTraceMode): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const compactHex = trimmed.replace(/\s+/g, '').toUpperCase();
  if (compactHex.length > 0 && frame.dataHex.toUpperCase().includes(compactHex)) return true;
  if (frame.dataSpaced.toLowerCase().includes(lower)) return true;
  if (frame.network.toLowerCase().includes(lower)) return true;
  if (frame.idHex.toLowerCase().includes(lower)) return true;
  if (mode === 'j1939' && frame.j1939) {
    if (frame.j1939.pgnHex.toLowerCase().includes(lower)) return true;
    if (frame.j1939.saHex.toLowerCase().includes(lower)) return true;
    if (frame.j1939.daHex?.toLowerCase().includes(lower)) return true;
  }
  return false;
}

export function formatAsciiPreview(dataHex: string): string {
  const clean = dataHex.replace(/\s+/g, '');
  if (!clean) return '';
  let out = '';
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = Number.parseInt(clean.slice(i, i + 2), 16);
    out += code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '.';
  }
  return out;
}

export function formatTimeMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}

export function formatDeltaMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '+';
  return `${sign}${Math.abs(value).toFixed(3)}`;
}

export function formatIntervalMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}

/** 欠落カウントの内訳 1 項目。 */
export interface DropBreakdownItem {
  key: 'queue' | 'stream' | 'untimed' | 'buffer' | 'client';
  label: string;
  count: number;
}

/**
 * ライブ CAN トレース画面（`/can`）。
 *
 * - 表示している間だけ `CanMonitor.watch()` で `watch_can` を購読し、画面を離れると `unwatch_can` を送る。
 * - 時系列 Trace と ID 別最新値（固定行・変化バイト強調・停滞検知）を切り替えられる。
 * - Raw CAN（既定）と明示的な J1939 トレースモードを切り替えられる。
 * - 未接続・記録オフ・待機中・欠落・絞り込み一致 0 件を、それぞれ別の状態として明示する。
 * - 「追従を一時停止」は表示の更新と自動スクロールだけを止め、シミュレーションや記録は止めない。
 */
@Component({
  selector: 'app-can-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButtonModule,
    MatButtonToggleModule,
    MatCardModule,
    MatFormFieldModule,
    MatInputModule,
    MatSelectModule,
    RouterLink,
  ],
  templateUrl: './can-page.html',
  styleUrl: './can-page.css',
})
export class CanPage {
  protected readonly auth = inject(AuthToken);
  protected readonly monitor = inject(CanMonitor);
  protected readonly server = inject(ServerConnection);
  protected readonly simTime = inject(SimulationTime);

  private readonly tableWrapper = viewChild<ElementRef<HTMLElement>>('tableWrapper');
  private lastScrollTop = 0;

  /** 表示ビュー: 時系列 Trace（既定）または ID 別最新値。 */
  protected readonly viewKind = signal<CanViewKind>('trace');

  /** 表示モード: Raw CAN（既定）または J1939。 */
  protected readonly mode = signal<CanTraceMode>('raw');

  /** 共通フィルター。 */
  protected readonly busFilter = signal('');
  protected readonly dataFilter = signal('');

  /** Raw CAN モードのフィルター。 */
  protected readonly formatFilter = signal<CanFormatFilter>('all');
  protected readonly canIdFilter = signal('');

  /** J1939 モードのフィルター。 */
  protected readonly j1939SrcFilter = signal('');
  protected readonly j1939DestMode = signal<J1939DestFilterMode>('all');
  protected readonly j1939DestAddr = signal('');
  protected readonly j1939PgnFilter = signal('');

  /** DOM に描画する最新フレーム件数の上限（実行が変わったら既定値に戻す）。 */
  protected readonly renderWindow = linkedSignal<string | null, number>({
    source: this.monitor.runId,
    computation: () => DEFAULT_RENDER_WINDOW,
  });

  /**
   * 選択中のフレームのスナップショット。リングバッファから古いフレームが押し出されても、
   * インスペクターの表示は消えない（実行が切り替わったときだけ解除する）。
   */
  protected readonly selectedFrame = linkedSignal<string | null, CanFrame | null>({
    source: this.monitor.runId,
    computation: () => null,
  });

  /** ID 別最新値ビューから選択したときの付随メタデータ（前回データ・変化バイト数・受信回数・間隔）。 */
  protected readonly selectedLatestMeta = linkedSignal<string | null, SelectedLatestMeta | null>({
    source: this.monitor.runId,
    computation: () => null,
  });

  protected readonly snapshot = this.monitor.snapshot;
  protected readonly summary = this.monitor.summary;
  protected readonly visibility = this.monitor.visibility;
  protected readonly pausedFollow = this.monitor.pausedFollow;
  protected readonly newWhilePaused = this.monitor.newWhilePaused;
  protected readonly displayFrames = this.monitor.displayFrames;

  /** 選択可能なバス一覧（サーバー要約のネットワーク + 表示中フレームに現れたネットワーク）。 */
  protected readonly availableBuses = computed<readonly string[]>(() => {
    const names = new Set<string>(this.summary()?.networks ?? []);
    for (const frame of this.displayFrames()) {
      if (frame.network) names.add(frame.network);
    }
    return [...names].sort();
  });

  /** J1939 モードで除外された 11-bit 標準フレーム件数。 */
  protected readonly excludedStdCount = computed(() => {
    let count = 0;
    for (const frame of this.displayFrames()) {
      if (!frame.extended || frame.j1939 === null) count += 1;
    }
    return count;
  });

  /** いずれかのフィルターが入力・選択されているか。 */
  protected readonly hasActiveFilters = computed(() => {
    if (this.busFilter() !== '' || this.dataFilter().trim() !== '') return true;
    if (this.mode() === 'raw') {
      return this.formatFilter() !== 'all' || this.canIdFilter().trim() !== '';
    }
    return (
      this.j1939SrcFilter().trim() !== '' ||
      this.j1939DestMode() !== 'all' ||
      this.j1939PgnFilter().trim() !== ''
    );
  });

  /** 現在のモードとフィルター条件に一致するかを判定する共通関数。 */
  private readonly frameMatcher = computed<(frame: CanFrame) => boolean>(() => {
    const mode = this.mode();
    const bus = this.busFilter();
    const data = this.dataFilter();

    if (mode === 'raw') {
      const format = this.formatFilter();
      const idQuery = this.canIdFilter();
      return (frame) => {
        if (bus && frame.network !== bus) return false;
        if (format === 'std' && frame.extended) return false;
        if (format === 'ext' && !frame.extended) return false;
        if (!matchesRawCanId(frame, idQuery)) return false;
        return matchesDataOrText(frame, data, 'raw');
      };
    }

    const srcQuery = this.j1939SrcFilter().trim();
    const srcParsed = srcQuery ? parseHexByte(srcQuery, 0xff) : null;
    const destMode = this.j1939DestMode();
    const destAddrQuery = this.j1939DestAddr().trim();
    const destAddrParsed = destAddrQuery ? parseHexByte(destAddrQuery, 0xfe) : null;
    const pgnQuery = this.j1939PgnFilter();

    return (frame) => {
      if (!frame.extended || frame.j1939 === null) return false;
      if (bus && frame.network !== bus) return false;
      const j = frame.j1939;
      if (srcQuery) {
        if (srcParsed === null || j.sa !== srcParsed) return false;
      }
      if (destMode === 'specific') {
        if (j.daKind !== 'specific') return false;
        if (destAddrQuery && (destAddrParsed === null || j.da !== destAddrParsed)) return false;
      } else if (destMode === 'global') {
        if (j.daKind !== 'global') return false;
      } else if (destMode === 'none') {
        if (j.daKind !== 'none') return false;
      }
      if (!matchesJ1939Pgn(j.pgn, j.pgnHex, pgnQuery)) return false;
      return matchesDataOrText(frame, data, 'j1939');
    };
  });

  /** 現在のモードとフィルターに一致するフレーム列（古い順）。 */
  protected readonly filteredFrames = computed<readonly CanFrame[]>(() => {
    const match = this.frameMatcher();
    return this.displayFrames().filter(match);
  });

  /** 全表示フレームを `(network, id, extended)` 単位で集計した固定行一覧。 */
  protected readonly allLatestEntries = computed<readonly CanLatestEntry[]>(() =>
    aggregateCanLatest(this.displayFrames()),
  );

  /** 表示中フレーム列の最大仮想時刻（時刻付きフレームがなければ null）。 */
  protected readonly maxDisplayAtMs = computed<number | null>(() => {
    let max: number | null = null;
    for (const frame of this.displayFrames()) {
      if (frame.atMs !== null && Number.isFinite(frame.atMs)) {
        if (max === null || frame.atMs > max) max = frame.atMs;
      }
    }
    return max;
  });

  /**
   * 停滞判定の基準仮想時刻。
   * 追従を一時停止中は凍結したフレーム群の最大時刻のみを使い、追従中は `simMs` との大きい方を使う。
   */
  protected readonly staleReferenceTimeMs = computed<number | null>(() => {
    const maxFrame = this.maxDisplayAtMs();
    const simMs = this.pausedFollow() ? null : this.simTime.simMs();
    const validSim = simMs !== null && Number.isFinite(simMs) ? simMs : null;
    if (validSim === null) return maxFrame;
    if (maxFrame === null) return validSim;
    return Math.max(validSim, maxFrame);
  });

  /** シミュレーション自体が一時停止中か（一時停止中は停滞アラームを抑止する）。 */
  protected readonly isSimPaused = computed(() => this.simTime.paused() === true);

  /** 現在のモードとフィルターに一致する ID 別最新値行（固定順）。 */
  protected readonly latestRows = computed<readonly CanLatestRow[]>(() => {
    const match = this.frameMatcher();
    const refTime = this.staleReferenceTimeMs();
    const paused = this.isSimPaused();
    const rows: CanLatestRow[] = [];
    for (const entry of this.allLatestEntries()) {
      if (!match(entry.latestFrame)) continue;
      const stale = isCanLatestStale(entry, refTime, paused);
      const status: CanLatestStatus = stale ? 'stale' : entry.hasChanges ? 'changed' : 'active';
      rows.push({
        entry,
        bytes: splitSpacedBytes(entry.latestFrame.dataSpaced),
        status,
      });
    }
    return rows;
  });

  /** DOM に描画する境界付きスライス（最新の `renderWindow()` 件）。 */
  protected readonly renderedFrames = computed<readonly CanFrame[]>(() => {
    const all = this.filteredFrames();
    const limit = this.renderWindow();
    return all.length > limit ? all.slice(all.length - limit) : all;
  });

  /** 描画ウィンドウで隠れている古い一致フレーム件数。 */
  protected readonly hiddenEarlierCount = computed(() =>
    Math.max(0, this.filteredFrames().length - this.renderedFrames().length),
  );

  /** 欠落カウントの内訳（0 より大きい項目のみ）。 */
  protected readonly dropBreakdown = computed<readonly DropBreakdownItem[]>(() => {
    const summaryDrops = this.summary()?.dropped;
    const clientDropped = this.snapshot().clientDropped;
    const items: DropBreakdownItem[] = [];
    if ((summaryDrops?.queue ?? 0) > 0) {
      items.push({ key: 'queue', label: $localize`キュー超過`, count: summaryDrops!.queue });
    }
    if ((summaryDrops?.stream ?? 0) > 0) {
      items.push({ key: 'stream', label: $localize`ストリーム欠落`, count: summaryDrops!.stream });
    }
    if ((summaryDrops?.untimed ?? 0) > 0) {
      items.push({ key: 'untimed', label: $localize`時刻なし除外`, count: summaryDrops!.untimed });
    }
    if ((summaryDrops?.buffer ?? 0) > 0) {
      items.push({
        key: 'buffer',
        label: $localize`サーバーバッファ上限`,
        count: summaryDrops!.buffer,
      });
    }
    if (clientDropped > 0) {
      items.push({
        key: 'client',
        label: $localize`クライアント遅延スキップ`,
        count: clientDropped,
      });
    }
    return items;
  });

  /** 欠落の合計（サーバー側 + WS クライアント側）。 */
  protected readonly totalDropped = computed(() => {
    const summaryDrops = this.summary()?.dropped;
    const bucketSum =
      (summaryDrops?.queue ?? 0) +
      (summaryDrops?.stream ?? 0) +
      (summaryDrops?.untimed ?? 0) +
      (summaryDrops?.buffer ?? 0);
    return Math.max(summaryDrops?.total ?? 0, bucketSum) + this.snapshot().clientDropped;
  });

  /** 状態のラベル。 */
  protected readonly visibilityLabel = computed(() => {
    const v: CanVisibilityState = this.visibility();
    switch (v) {
      case 'unattached':
        return $localize`未接続`;
      case 'not-recording':
        return $localize`記録オフ`;
      case 'waiting':
        return $localize`待機中`;
      case 'recording':
        return $localize`記録中`;
      case 'ended':
        return $localize`実行終了`;
    }
  });

  /** `not-recording` 時の理由区分。 */
  protected readonly notRecordingReasonKind = computed<
    'not-requested' | 'no-can-networks' | 'unsupported' | 'other'
  >(() => {
    const reason = this.summary()?.reason;
    if (reason === 'not-requested') return 'not-requested';
    if (reason === 'no-can-networks' || reason === 'no_can_networks') return 'no-can-networks';
    if (reason === 'unsupported') return 'unsupported';
    return 'other';
  });

  /** 選択中フレームの ASCII プレビュー。 */
  protected readonly selectedAscii = computed(() => {
    const frame = this.selectedFrame();
    return frame ? formatAsciiPreview(frame.dataHex) : '';
  });

  /** 選択中フレームのバイト配列（最新値ビュー経由の差分強調に使用）。 */
  protected readonly selectedPayloadBytes = computed<readonly string[]>(() => {
    const frame = this.selectedFrame();
    return frame ? splitSpacedBytes(frame.dataSpaced) : [];
  });

  protected readonly tableRegionLabel = computed(() =>
    this.viewKind() === 'latest' ? $localize`ID 別最新 CAN 値一覧` : $localize`CAN トレース一覧`,
  );

  protected readonly defaultRenderWindow = DEFAULT_RENDER_WINDOW;
  protected readonly formatTime = formatTimeMs;
  protected readonly formatDelta = formatDeltaMs;
  protected readonly formatInterval = formatIntervalMs;

  constructor() {
    // この画面が開いている間だけライブ CAN フレーム購読を有効化する（離脱時に自動で unwatch_can）
    this.monitor.watch();

    // 時系列 Trace の追従中だけ最新行が見えるようにスクロール位置を末尾へ維持する
    afterRenderEffect(() => {
      if (this.viewKind() !== 'trace') return;
      const rows = this.renderedFrames();
      const paused = this.pausedFollow();
      if (paused || rows.length === 0) return;
      const el = this.tableWrapper()?.nativeElement;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      this.lastScrollTop = el.scrollTop;
    });
  }

  protected setViewKind(next: CanViewKind): void {
    this.viewKind.set(next);
  }

  protected setMode(next: CanTraceMode): void {
    this.mode.set(next);
  }

  protected togglePauseFollow(): void {
    if (this.pausedFollow()) {
      this.resumeFollow();
    } else {
      this.monitor.pauseFollow();
    }
  }

  protected resumeFollow(): void {
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
    this.monitor.resumeFollow();
  }

  protected clearBuffer(): void {
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
    this.monitor.clear();
  }

  protected clearFilters(): void {
    this.busFilter.set('');
    this.dataFilter.set('');
    this.formatFilter.set('all');
    this.canIdFilter.set('');
    this.j1939SrcFilter.set('');
    this.j1939DestMode.set('all');
    this.j1939DestAddr.set('');
    this.j1939PgnFilter.set('');
  }

  protected loadEarlier(): void {
    this.renderWindow.update((n) => n + RENDER_WINDOW_STEP);
  }

  protected resetRenderWindow(): void {
    this.renderWindow.set(DEFAULT_RENDER_WINDOW);
  }

  protected selectFrame(frame: CanFrame): void {
    this.selectedFrame.set(frame);
    this.selectedLatestMeta.set(null);
  }

  protected selectLatestRow(row: CanLatestRow): void {
    this.selectedFrame.set(row.entry.latestFrame);
    this.selectedLatestMeta.set({
      key: row.entry.key,
      prevDataSpaced: row.entry.prevDataSpaced,
      changedBytes: row.entry.changedBytes,
      changedByteCount: row.entry.changedBytes.filter(Boolean).length,
      lengthChanged: row.entry.lengthChanged,
      count: row.entry.count,
      lastIntervalMs: row.entry.lastIntervalMs,
    });
  }

  protected isLatestRowSelected(row: CanLatestRow): boolean {
    const meta = this.selectedLatestMeta();
    if (meta) return meta.key === row.entry.key;
    return this.selectedFrame()?.seq === row.entry.latestFrame.seq;
  }

  protected closeInspector(): void {
    this.selectedFrame.set(null);
    this.selectedLatestMeta.set(null);
  }

  protected onRowKeydown(event: KeyboardEvent, frame: CanFrame): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectFrame(frame);
    }
  }

  protected onLatestRowKeydown(event: KeyboardEvent, row: CanLatestRow): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectLatestRow(row);
    }
  }

  protected onTableScroll(): void {
    if (this.viewKind() !== 'trace') return;
    const el = this.tableWrapper()?.nativeElement;
    if (!el) return;
    const top = el.scrollTop;
    const nearBottom = el.scrollHeight - el.clientHeight - top < 24;
    if (!nearBottom && top < this.lastScrollTop - 4 && !this.pausedFollow()) {
      this.monitor.pauseFollow();
    }
    this.lastScrollTop = top;
  }

  protected statusLabel(status: CanLatestStatus): string {
    switch (status) {
      case 'changed':
        return $localize`変化あり`;
      case 'stale':
        return $localize`停滞`;
      case 'active':
        return $localize`更新中`;
    }
  }

  protected destText(frame: CanFrame): string {
    const j = frame.j1939;
    if (!j) return '—';
    if (j.daKind === 'global') return $localize`0xFF (グローバル)`;
    if (j.daKind === 'specific' && j.daHex) return j.daHex;
    return '—';
  }
}
