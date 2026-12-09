import { ChangeDetectionStrategy, Component, input, model, output } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { CanViewKind, DEFAULT_RENDER_WINDOW, LatestScopeKind } from './can-page-helpers';
import { CanFormatFilter, CanTraceMode, J1939DestFilterMode } from './can-search';

/**
 * `/can` 画面のフィルターバーおよび件数・ウィンドウ／スクロールバック制御バー。
 */
@Component({
  selector: 'app-can-filter-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule],
  template: `
    <section class="box filter-bar gap-b" aria-label="フィルター" i18n-aria-label>
      <div class="row filters-row">
        <label class="f-ctl">
          <span class="f-lbl" i18n>バス</span>
          <select
            #busSel
            class="f-in f-sel"
            data-testid="filter-bus"
            [value]="busFilter()"
            (change)="busFilter.set(busSel.value)"
          >
            <option value="" [selected]="busFilter() === ''" i18n>すべて</option>
            @for (bus of availableBuses(); track bus) {
              <option [value]="bus" [selected]="busFilter() === bus">{{ bus }}</option>
            }
          </select>
        </label>

        @if (mode() === 'raw') {
          <label class="f-ctl">
            <span class="f-lbl" i18n>形式</span>
            <select
              #fmtSel
              class="f-in f-sel"
              data-testid="filter-format"
              [value]="formatFilter()"
              (change)="setFormatFilter(fmtSel.value)"
            >
              <option value="all" [selected]="formatFilter() === 'all'" i18n>すべて</option>
              <option value="std" [selected]="formatFilter() === 'std'" i18n>STD (11-bit)</option>
              <option value="ext" [selected]="formatFilter() === 'ext'" i18n>EXT (29-bit)</option>
            </select>
          </label>

          <label class="f-ctl f-id">
            <span class="f-lbl" i18n>CAN ID (16進)</span>
            <input
              #rawIdInput
              class="f-in pw-mono"
              type="search"
              placeholder="0x123 / 0CF0"
              autocomplete="off"
              data-testid="filter-can-id"
              [value]="canIdFilter()"
              (input)="canIdFilter.set(rawIdInput.value)"
            />
          </label>
        } @else {
          <label class="f-ctl f-short">
            <span class="f-lbl" i18n>Src (16進)</span>
            <input
              #srcInput
              class="f-in pw-mono"
              type="search"
              placeholder="0x00"
              autocomplete="off"
              data-testid="filter-j1939-src"
              [value]="j1939SrcFilter()"
              (input)="j1939SrcFilter.set(srcInput.value)"
            />
          </label>

          <label class="f-ctl">
            <span class="f-lbl" i18n>Dest</span>
            <select
              #destModeSel
              class="f-in f-sel"
              data-testid="filter-j1939-dest-mode"
              [value]="j1939DestMode()"
              (change)="setJ1939DestMode(destModeSel.value)"
            >
              <option value="all" [selected]="j1939DestMode() === 'all'" i18n>すべて</option>
              <option value="specific" [selected]="j1939DestMode() === 'specific'" i18n>
                個別 (0x00..0xFE)
              </option>
              <option value="global" [selected]="j1939DestMode() === 'global'" i18n>
                0xFF (PDU1 / BAM)
              </option>
              <option value="none" [selected]="j1939DestMode() === 'none'" i18n>なし (PDU2)</option>
            </select>
          </label>

          @if (j1939DestMode() === 'specific') {
            <label class="f-ctl f-short">
              <span class="f-lbl" i18n>Dest アドレス</span>
              <input
                #destAddrInput
                class="f-in pw-mono"
                type="search"
                placeholder="0x21"
                autocomplete="off"
                data-testid="filter-j1939-dest-addr"
                [value]="j1939DestAddr()"
                (input)="j1939DestAddr.set(destAddrInput.value)"
              />
            </label>
          }

          <label class="f-ctl f-id">
            <span class="f-lbl" i18n>PGN (16進)</span>
            <input
              #pgnInput
              class="f-in pw-mono"
              type="search"
              placeholder="0xF004"
              autocomplete="off"
              data-testid="filter-j1939-pgn"
              [value]="j1939PgnFilter()"
              (input)="j1939PgnFilter.set(pgnInput.value)"
            />
          </label>
        }

        <label class="f-ctl f-data">
          <span class="f-lbl" i18n>データ / 検索</span>
          <input
            #dataInput
            class="f-in pw-mono"
            type="search"
            placeholder="11 22 / AABB"
            autocomplete="off"
            data-testid="filter-data"
            [value]="dataFilter()"
            (input)="dataFilter.set(dataInput.value)"
          />
        </label>

        @if (hasActiveFilters()) {
          <button
            class="tool-btn"
            type="button"
            data-testid="clear-filters"
            (click)="clearFilters.emit()"
            i18n
          >
            フィルターを解除
          </button>
        }
      </div>

      <div class="row between sub tabnum count-bar">
        <span data-testid="can-match-count">
          @if (viewKind() === 'trace') {
            @if (useReconstructedJ1939()) {
              @if (
                renderedJ1939Count() === 0 && hasUnscannedTraceRange() && !isTraceQueryLoading()
              ) {
                <ng-container i18n>0 件（未走査の範囲あり）</ng-container>
              } @else {
                <ng-container i18n="@@canJ1939MatchCount"
                  >{{ renderedJ1939Count() }} 件の J1939 メッセージ</ng-container
                >
              }
            } @else if (
              filteredFramesCount() === 0 && hasUnscannedTraceRange() && !isTraceQueryLoading()
            ) {
              <ng-container i18n>0 件（未走査の範囲あり）</ng-container>
            } @else if (filteredFramesCount() !== traceCountDenominator()) {
              <ng-container i18n
                >{{ traceCountDenominator() }} 件中
                {{ filteredFramesCount() }} 件を表示</ng-container
              >
            } @else {
              <ng-container i18n>{{ filteredFramesCount() }} 件のフレーム</ng-container>
            }
          } @else {
            @if (isLatestLoading()) {
              <ng-container i18n>ID 別最新値を集計しています…</ng-container>
            } @else if (latestError()) {
              <ng-container i18n>ID 別最新値の取得に失敗しました</ng-container>
            } @else if (latestRowsCount() !== allLatestEntriesCount()) {
              <ng-container i18n
                >{{ allLatestEntriesCount() }} 件の ID 中 {{ latestRowsCount() }} 件を表示（{{
                  latestTotalFrames()
                }}
                フレームから集計）</ng-container
              >
            } @else {
              <ng-container i18n
                >{{ latestRowsCount() }} 件の ID（{{
                  latestTotalFrames()
                }}
                フレームから集計）</ng-container
              >
            }
          }
        </span>

        @if (viewKind() === 'latest' && latestScopeKind(); as scope) {
          <span
            class="pill"
            [class.t-sec]="scope === 'ring-full'"
            [class.t-ter]="scope !== 'ring-full'"
            data-testid="can-latest-scope"
            [attr.data-scope]="scope"
          >
            @switch (scope) {
              @case ('ring-full') {
                <ng-container i18n="@@canLatestScopeRingFull">対象: 保持リング全体</ng-container>
              }
              @case ('ring-evicted') {
                <ng-container i18n="@@canLatestScopeRingEvicted"
                  >対象: 保持リング範囲（押し出し後）</ng-container
                >
              }
              @case ('ws-tail') {
                <ng-container i18n="@@canLatestScopeWsTail"
                  >対象: ライブ受信末尾（最大 4,000 件）</ng-container
                >
              }
              @case ('inline-timeline') {
                <ng-container i18n="@@canLatestScopeInlineTimeline"
                  >対象: タイムライン内フレームのみ</ng-container
                >
              }
            }
          </span>
        }
        @if (viewKind() === 'trace') {
          @if (useReconstructedJ1939()) {
            @if (hasServerOlder() || hasServerNewer() || isJ1939Scrollback()) {
              <span class="row" data-testid="can-window-controls">
                @if (hasServerOlder()) {
                  <button
                    matButton
                    type="button"
                    data-testid="can-load-earlier"
                    [disabled]="isTraceQueryLoading()"
                    (click)="loadEarlier.emit()"
                    i18n
                  >
                    さらに表示
                  </button>
                }
                @if (hasServerNewer()) {
                  <button
                    matButton
                    type="button"
                    data-testid="can-load-newer"
                    [disabled]="isTraceQueryLoading()"
                    (click)="loadNewer.emit()"
                    i18n="@@canJ1939LoadNewer"
                  >
                    新しいメッセージを読み込む
                  </button>
                }
                @if (isJ1939Scrollback()) {
                  <button
                    matButton
                    type="button"
                    data-testid="can-return-live-tail"
                    (click)="returnToLiveTail.emit()"
                    i18n
                  >
                    最新末尾へ戻る
                  </button>
                }
              </span>
            }
          } @else if (hiddenEarlierCount() > 0) {
            <span class="row" data-testid="can-window-controls">
              <span i18n
                >最新 {{ renderedFramesCount() }} 件を描画中（古い
                {{ hiddenEarlierCount() }} 件を省略）</span
              >
              <button
                matButton
                type="button"
                data-testid="can-load-earlier"
                (click)="loadEarlier.emit()"
                i18n
              >
                さらに表示
              </button>
            </span>
          } @else if (hasServerOlder() || hasServerNewer() || isScrollback()) {
            <span class="row" data-testid="can-window-controls">
              @if (hasServerOlder()) {
                <button
                  matButton
                  type="button"
                  data-testid="can-load-earlier"
                  [disabled]="
                    queryLoading() ||
                    ((isScrollback() || isServerReplay()) && serverSearchPending())
                  "
                  (click)="loadEarlier.emit()"
                  i18n
                >
                  さらに表示
                </button>
              }
              @if (hasServerNewer()) {
                <button
                  matButton
                  type="button"
                  data-testid="can-load-newer"
                  [disabled]="isTraceQueryLoading()"
                  (click)="loadNewer.emit()"
                  i18n
                >
                  新しいフレームを読み込む
                </button>
              }
              @if (isScrollback()) {
                <button
                  matButton
                  type="button"
                  data-testid="can-return-live-tail"
                  (click)="returnToLiveTail.emit()"
                  i18n
                >
                  最新末尾へ戻る
                </button>
              }
            </span>
          } @else if (
            renderWindow() > defaultRenderWindow && filteredFramesCount() > defaultRenderWindow
          ) {
            <button
              matButton
              type="button"
              data-testid="can-reset-window"
              (click)="resetRenderWindow.emit()"
              i18n
            >
              最新 {{ defaultRenderWindow }} 件に戻す
            </button>
          }
        }
      </div>
    </section>
  `,
  styles: `
    :host,
    .f-ctl,
    .f-in {
      min-inline-size: 0;
    }

    :host {
      display: block;
      --b: var(--mat-sys-outline-variant);
      --m: var(--mat-sys-on-surface-variant);
      --s: var(--app-space-2);
      --p: var(--pw-accent, var(--mat-sys-primary));
    }

    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s);
    }

    .between {
      justify-content: space-between;
    }

    .gap-b {
      margin-block-end: var(--app-space-3);
    }

    .box {
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      box-shadow: var(--pw-shadow-sm);
    }

    .t-sec {
      background: var(--mat-sys-secondary-container);
      color: var(--mat-sys-on-secondary-container);
    }

    .t-ter {
      background: var(--mat-sys-tertiary-container);
      color: var(--mat-sys-on-tertiary-container);
    }

    .sub {
      overflow-wrap: anywhere;
      font-variant-numeric: tabular-nums;
      font: var(--mat-sys-body-small);
      color: var(--m);
    }

    .pill {
      font-weight: 600;
      border-radius: var(--mat-sys-corner-extra-small);
      font-family: var(--app-font-mono);
      padding: 1px 6px;
      font-size: 11px;
      background: var(--mat-sys-surface-container-high);
    }

    .tool-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      block-size: 30px;
      padding: 3px 10px;
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--mat-sys-on-surface);
      font: inherit;
      font-size: 0.8125rem;
      font-weight: 500;
      line-height: 1.25;
      white-space: nowrap;
      cursor: pointer;
    }

    .tool-btn:hover:not(:disabled) {
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
      color: var(--mat-sys-on-surface);
    }

    .tool-btn:focus-visible {
      outline: 2px solid var(--p);
      outline-offset: -2px;
    }

    .filter-bar {
      padding: 8px 12px;
    }

    .filters-row {
      gap: 6px;
    }

    .f-ctl {
      display: inline-flex;
      align-items: stretch;
      block-size: 30px;
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
      overflow: hidden;
      flex: 0 1 auto;
    }

    .f-ctl:focus-within {
      border-color: var(--p);
      outline: 1px solid var(--p);
    }

    .f-lbl {
      display: inline-flex;
      align-items: center;
      padding: 0 8px;
      background: var(--pw-surface-subtle, var(--mat-sys-surface-container-low));
      border-inline-end: 1px solid var(--pw-border-subtle, var(--b));
      color: var(--m);
      font-size: 0.72rem;
      font-weight: 600;
      white-space: nowrap;
      user-select: none;
    }

    .f-in {
      block-size: 100%;
      border: 0;
      background: transparent;
      color: var(--mat-sys-on-surface);
      font: inherit;
      font-size: 0.8rem;
      padding: 0 8px;
      outline: none;
    }

    select.f-sel {
      appearance: none;
      border: 0;
      border-radius: 0;
      height: 28px;
      padding: 2px 26px 2px 8px;
      background: transparent var(--pw-select-chevron) no-repeat right 8px center / 12px 8px;
      box-shadow: none;
      font-size: 0.78rem;
      cursor: pointer;
    }

    select.f-sel:hover:not(:disabled),
    select.f-sel:focus-visible {
      border-color: transparent;
      background-color: transparent;
      box-shadow: none;
    }

    select.f-sel::picker-icon {
      display: none;
    }

    [dir='rtl'] select.f-sel {
      padding: 2px 8px 2px 26px;
      background-position: left 8px center;
    }

    .f-sel option {
      background: var(--pw-surface-2, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
    }

    .f-short .f-in {
      inline-size: 5rem;
    }

    .f-id .f-in {
      inline-size: 7.5rem;
    }

    .f-data {
      flex: 1 1 11rem;
      max-inline-size: 19rem;
    }

    .f-data .f-in {
      inline-size: 100%;
    }

    .count-bar {
      margin-block-start: var(--s);
    }
  `,
})
export class CanFilterBar {
  readonly mode = input.required<CanTraceMode>();
  readonly viewKind = input.required<CanViewKind>();

  readonly busFilter = model<string>('');
  readonly formatFilter = model<CanFormatFilter>('all');
  readonly canIdFilter = model<string>('');
  readonly j1939SrcFilter = model<string>('');
  readonly j1939DestMode = model<J1939DestFilterMode>('all');
  readonly j1939DestAddr = model<string>('');
  readonly j1939PgnFilter = model<string>('');
  readonly dataFilter = model<string>('');

  readonly availableBuses = input<readonly string[]>([]);
  readonly hasActiveFilters = input(false);
  readonly useReconstructedJ1939 = input(false);
  readonly renderedJ1939Count = input(0);
  readonly hasUnscannedTraceRange = input(false);
  readonly isTraceQueryLoading = input(false);
  readonly filteredFramesCount = input(0);
  readonly traceCountDenominator = input(0);
  readonly isLatestLoading = input(false);
  readonly latestError = input<string | null>(null);
  readonly latestRowsCount = input(0);
  readonly allLatestEntriesCount = input(0);
  readonly latestTotalFrames = input(0);
  readonly latestScopeKind = input<LatestScopeKind | null>(null);
  readonly hasServerOlder = input(false);
  readonly hasServerNewer = input(false);
  readonly isJ1939Scrollback = input(false);
  readonly hiddenEarlierCount = input(0);
  readonly renderedFramesCount = input(0);
  readonly isScrollback = input(false);
  readonly queryLoading = input(false);
  readonly isServerReplay = input(false);
  readonly serverSearchPending = input(false);
  readonly renderWindow = input(DEFAULT_RENDER_WINDOW);

  readonly clearFilters = output<void>();
  readonly loadEarlier = output<void>();
  readonly loadNewer = output<void>();
  readonly returnToLiveTail = output<void>();
  readonly resetRenderWindow = output<void>();

  protected readonly defaultRenderWindow = DEFAULT_RENDER_WINDOW;

  protected setFormatFilter(value: string): void {
    if (value === 'all' || value === 'std' || value === 'ext') {
      this.formatFilter.set(value);
    }
  }

  protected setJ1939DestMode(value: string): void {
    if (value === 'all' || value === 'specific' || value === 'global' || value === 'none') {
      this.j1939DestMode.set(value);
    }
  }
}
