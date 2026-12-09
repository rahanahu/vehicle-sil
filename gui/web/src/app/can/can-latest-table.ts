import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import {
  ChangeDetectionStrategy,
  Component,
  afterRenderEffect,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CanFrame, CanLatestEntry, CanRowDecodeSummary } from '@vehicle-sil/gui-client';
import { CanDecodeCell } from './can-decode-cell';
import { CAN_TRACE_ROW_PX, formatCanDestText, formatIntervalMs, formatTimeMs } from './can-format';
import { CanTraceMode } from './can-search';

/** ID 別最新値行の状態区分。 */
export type CanLatestStatus = 'changed' | 'active' | 'stale';

/** ID 別最新値テーブル 1 行分の表示モデル。 */
export interface CanLatestRow {
  entry: CanLatestEntry;
  bytes: readonly string[];
  status: CanLatestStatus;
}

/**
 * `/can` ID 別最新値（Raw CAN / J1939 固定行・変化バイト強調・停滞検知）テーブル。
 */
@Component({
  selector: 'app-can-latest-table',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ScrollingModule, CanDecodeCell],
  template: `
    <cdk-virtual-scroll-viewport
      #latestViewport
      class="box table-wrapper"
      [itemSize]="rowPx"
      [minBufferPx]="minBufferPx"
      [maxBufferPx]="maxBufferPx"
      [style.--can-rows]="rows().length"
      tabindex="0"
      role="region"
      [attr.aria-label]="regionLabel()"
      data-scroll-x
      data-testid="can-table-wrapper"
      (scroll)="syncHeaderOffset()"
      (scrolledIndexChange)="syncHeaderOffset()"
    >
      <table data-testid="can-latest-table" [attr.data-view]="'latest'" [attr.data-mode]="mode()">
        <thead [style.inset-block-start.px]="-headerOffsetPx()">
          @if (mode() === 'raw') {
            <tr>
              <th scope="col" i18n>バス</th>
              <th scope="col" i18n>CAN ID</th>
              <th scope="col" i18n>形式</th>
              <th scope="col" class="num" i18n>DLC</th>
              <th scope="col" i18n>最新データ</th>
              <th scope="col" i18n>デコード</th>
              <th scope="col" class="num" i18n>回数</th>
              <th scope="col" class="num" i18n>間隔 (ms)</th>
              <th scope="col" class="num" i18n>最終時刻 (ms)</th>
              <th scope="col" i18n>状態</th>
            </tr>
          } @else {
            <tr>
              <th scope="col" i18n>バス</th>
              <th scope="col" i18n>Src</th>
              <th scope="col" i18n>Dest</th>
              <th scope="col" i18n>PGN</th>
              <th scope="col" class="num" i18n>Pri</th>
              <th scope="col" class="num" i18n>DLC</th>
              <th scope="col" i18n>最新データ</th>
              <th scope="col" i18n>デコード</th>
              <th scope="col" class="num" i18n>回数</th>
              <th scope="col" class="num" i18n>間隔 (ms)</th>
              <th scope="col" class="num" i18n>最終時刻 (ms)</th>
              <th scope="col" i18n>状態</th>
            </tr>
          }
        </thead>
        <tbody>
          <tr
            *cdkVirtualFor="let row of rows(); trackBy: trackLatestRow; templateCacheSize: 0"
            class="tr"
            tabindex="0"
            data-testid="can-latest-row"
            [attr.data-key]="row.entry.key"
            [attr.data-status]="row.status"
            [class.is-stale]="row.status === 'stale'"
            [class.selected]="isRowSelected(row)"
            [attr.aria-selected]="isRowSelected(row)"
            (click)="selectRow.emit(row)"
            (keydown)="onRowKeydown($event, row)"
          >
            @if (mode() === 'raw') {
              <td lang="en">{{ row.entry.latestFrame.network }}</td>
              <td class="pw-mono id" lang="en">{{ row.entry.latestFrame.idHex }}</td>
              <td class="fmt">
                <span
                  class="pill"
                  [attr.data-kind]="row.entry.latestFrame.extended ? 'ext' : 'std'"
                >
                  {{ row.entry.latestFrame.extended ? 'EXT' : 'STD' }}
                </span>
                @if (row.entry.latestFrame.fd) {
                  <span class="pill" [attr.data-kind]="'fd'">{{ 'FD' }}</span>
                }
                @if (row.entry.latestFrame.rtr) {
                  <span class="pill" [attr.data-kind]="'rtr'">{{ 'RTR' }}</span>
                }
              </td>
              <td class="pw-mono num">
                <span class="byte" [class.byte-changed]="row.entry.lengthChanged">{{
                  row.entry.latestFrame.dlc
                }}</span>
              </td>
              <td class="pw-mono" lang="en" data-testid="latest-data">
                @if (row.bytes.length > 0) {
                  <span class="byte-list">
                    @for (byte of row.bytes; track $index) {
                      <span
                        class="byte"
                        [class.byte-changed]="row.entry.changedBytes[$index]"
                        [attr.data-changed]="row.entry.changedBytes[$index] ? 'true' : null"
                        >{{ byte }}</span
                      >
                    }
                  </span>
                } @else {
                  —
                }
              </td>
              <td class="decode-col" data-testid="latest-decode">
                <app-can-decode-cell [summary]="rowSummary(row)" />
              </td>
              <td class="pw-mono num" data-testid="latest-count">{{ row.entry.count }}</td>
              <td class="pw-mono num muted" data-testid="latest-interval">
                {{ formatInterval(row.entry.lastIntervalMs) }}
              </td>
              <td class="pw-mono num" data-testid="latest-time">
                {{ formatTime(row.entry.lastAtMs) }}
              </td>
              <td>
                <span
                  class="pill status-pill"
                  data-testid="latest-status"
                  [attr.data-status]="row.status"
                >
                  {{ statusLabel(row.status) }}
                </span>
              </td>
            } @else if (row.entry.latestFrame.j1939; as j) {
              <td lang="en">{{ row.entry.latestFrame.network }}</td>
              <td class="pw-mono" lang="en">{{ j.saHex }}</td>
              <td class="pw-mono" [attr.data-da-kind]="j.daKind">
                {{ destText(row.entry.latestFrame) }}
              </td>
              <td class="pw-mono id" lang="en">
                {{ j.pgnHex }}
                <span class="raw-id-sub" lang="en" [title]="row.entry.latestFrame.idHex">{{
                  row.entry.latestFrame.idHex
                }}</span>
              </td>
              <td class="pw-mono num">{{ j.priority }}</td>
              <td class="pw-mono num">
                <span class="byte" [class.byte-changed]="row.entry.lengthChanged">{{
                  row.entry.latestFrame.dlc
                }}</span>
              </td>
              <td class="pw-mono" lang="en" data-testid="latest-data">
                @if (row.bytes.length > 0) {
                  <span class="byte-list">
                    @for (byte of row.bytes; track $index) {
                      <span
                        class="byte"
                        [class.byte-changed]="row.entry.changedBytes[$index]"
                        [attr.data-changed]="row.entry.changedBytes[$index] ? 'true' : null"
                        >{{ byte }}</span
                      >
                    }
                  </span>
                } @else {
                  —
                }
              </td>
              <td class="decode-col" data-testid="latest-decode">
                <app-can-decode-cell [summary]="rowSummary(row)" />
              </td>
              <td class="pw-mono num" data-testid="latest-count">{{ row.entry.count }}</td>
              <td class="pw-mono num muted" data-testid="latest-interval">
                {{ formatInterval(row.entry.lastIntervalMs) }}
              </td>
              <td class="pw-mono num" data-testid="latest-time">
                {{ formatTime(row.entry.lastAtMs) }}
              </td>
              <td>
                <span
                  class="pill status-pill"
                  data-testid="latest-status"
                  [attr.data-status]="row.status"
                >
                  {{ statusLabel(row.status) }}
                </span>
              </td>
            }
          </tr>
        </tbody>
      </table>
    </cdk-virtual-scroll-viewport>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
      --b: var(--mat-sys-outline-variant);
      --m: var(--mat-sys-on-surface-variant);
      --s: var(--app-space-2);
      --p: var(--pw-accent, var(--mat-sys-primary));
    }

    .box {
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      box-shadow: var(--pw-shadow-sm);
    }

    .table-wrapper {
      overflow: auto;
      inline-size: 100%;
      max-inline-size: 100%;
      block-size: clamp(64px, calc(36px + var(--can-rows, 0) * 28px), min(62dvh, 640px));
    }

    :host ::ng-deep .table-wrapper .cdk-virtual-scroll-content-wrapper {
      contain: style;
    }

    .table-wrapper:focus-visible,
    .tr:focus-visible {
      outline: 2px solid var(--p);
      outline-offset: -2px;
    }

    table {
      inline-size: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font: var(--mat-sys-body-small);
    }

    thead {
      position: sticky;
      inset-block-start: 0;
      z-index: 2;
    }

    th,
    td {
      border-block-end: 1px solid var(--b);
      white-space: nowrap;
    }

    th {
      padding: var(--s) 6px;
      background: var(--mat-sys-surface-container);
      color: var(--m);
      font: var(--mat-sys-label-medium);
      font-weight: 600;
      text-align: start;
    }

    td {
      padding: 0 6px;
      block-size: 28px;
      box-sizing: border-box;
      vertical-align: middle;
    }

    .num {
      text-align: end;
    }

    .decode-col {
      max-inline-size: 460px;
      overflow: hidden;
    }

    .id,
    .pill {
      font-weight: 600;
    }

    .tr {
      cursor: pointer;
      block-size: 28px;
    }

    .tr:hover td {
      background: var(--mat-sys-surface-container-low);
    }

    .tr.selected td {
      background: var(--mat-sys-secondary-container);
      color: var(--mat-sys-on-secondary-container);
    }

    .tr.is-stale:not(.selected) td:not(:last-child),
    .muted,
    .raw-id-sub {
      color: var(--m);
    }

    .tr.selected .muted,
    .tr.selected .raw-id-sub {
      color: inherit;
      opacity: 0.85;
    }

    .raw-id-sub {
      margin-inline-start: var(--app-space-1);
      font-weight: 400;
      font-size: 0.85em;
    }

    .fmt {
      display: flex;
      align-items: center;
      gap: var(--app-space-1);
    }

    .byte-list {
      display: inline-flex;
      align-items: center;
      gap: 2px;
    }

    .byte,
    .pill {
      border-radius: var(--mat-sys-corner-extra-small);
    }

    .byte {
      padding: 0 2px;
    }

    .pill {
      font-family: var(--app-font-mono);
      padding: 1px 6px;
      font-size: 11px;
      background: var(--mat-sys-surface-container-high);
    }

    [data-kind='ext'] {
      background: var(--mat-sys-primary-container);
      color: var(--mat-sys-on-primary-container);
    }

    [data-kind='rtr'],
    .pill[data-status='stale'] {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }

    [data-kind='fd'],
    .pill[data-status='active'] {
      background: var(--mat-sys-tertiary-container);
      color: var(--mat-sys-on-tertiary-container);
    }

    .byte-changed,
    .pill[data-status='changed'] {
      background: var(--pw-warn-soft, var(--mat-sys-primary-container));
      color: var(--pw-warn-ink, var(--mat-sys-on-primary-container));
      font-weight: 700;
    }
  `,
})
export class CanLatestTable {
  readonly rows = input.required<readonly CanLatestRow[]>();
  readonly mode = input.required<CanTraceMode>();
  readonly selectedKey = input<string | null>(null);
  readonly selectedFrameSeq = input<number | null>(null);
  readonly regionLabel = input<string>('');
  readonly decodeLookup = input<((frame: CanFrame) => CanRowDecodeSummary | null) | null>(null);
  readonly decodeVersion = input<number>(0);

  readonly selectRow = output<CanLatestRow>();

  private readonly latestViewport = viewChild<CdkVirtualScrollViewport>('latestViewport');

  protected readonly rowPx = CAN_TRACE_ROW_PX;
  protected readonly minBufferPx = CAN_TRACE_ROW_PX * 5;
  protected readonly maxBufferPx = CAN_TRACE_ROW_PX * 10;
  protected readonly headerOffsetPx = signal(0);
  protected readonly trackLatestRow = (_index: number, row: CanLatestRow) => row.entry.key;
  protected readonly formatTime = formatTimeMs;
  protected readonly formatInterval = formatIntervalMs;
  protected readonly destText = formatCanDestText;

  constructor() {
    effect((onCleanup) => {
      const viewport = this.latestViewport();
      if (!viewport) return;
      const sub = viewport.renderedRangeStream.subscribe(() => {
        this.syncHeaderOffset();
      });
      onCleanup(() => sub.unsubscribe());
    });

    afterRenderEffect(() => {
      const count = this.rows().length;
      const viewport = this.latestViewport();
      if (viewport && count > 0) {
        viewport.checkViewportSize();
        this.syncHeaderOffset();
      }
    });
  }

  protected isRowSelected(row: CanLatestRow): boolean {
    const key = this.selectedKey();
    if (key !== null) return key === row.entry.key;
    return this.selectedFrameSeq() === row.entry.latestFrame.seq;
  }

  protected onRowKeydown(event: KeyboardEvent, row: CanLatestRow): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectRow.emit(row);
    }
  }

  protected rowSummary(row: CanLatestRow): CanRowDecodeSummary | null {
    this.decodeVersion();
    const lookup = this.decodeLookup();
    return lookup ? lookup(row.entry.latestFrame) : null;
  }

  protected syncHeaderOffset(): void {
    const offset = this.latestViewport()?.getOffsetToRenderedContentStart() ?? 0;
    if (offset !== untracked(() => this.headerOffsetPx())) {
      this.headerOffsetPx.set(offset);
    }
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
}
