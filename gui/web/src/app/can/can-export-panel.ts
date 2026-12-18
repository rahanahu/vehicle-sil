import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type {
  CanExportCreateRequest,
  CanExportCreateResponse,
  CanExportNetworkGapInfo,
  CanExportOnUnsupported,
} from '@vehicle-sil/gui-client/can';
import { formatTimeMs } from './can-format';
import { CanTraceMode } from './can-search';

interface CountEntry {
  readonly key: string;
  readonly count: number;
}

interface ChannelMapEntry {
  readonly channel: string;
  readonly network: string;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function toCountEntries(map: Readonly<Record<string, number>>): readonly CountEntry[] {
  return Object.entries(map)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => ({ key, count }));
}

function toSafeDownloadHref(downloadUrl: string): string | null {
  const trimmed = downloadUrl.trim();
  const normalized = trimmed.replace(/^\/+/, '');
  if (!normalized.startsWith('can-exports/')) return null;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x5c) return null;
  }
  return `/${normalized}`;
}

function formatAffectedNetworkGap(net: CanExportNetworkGapInfo): string {
  const base = `${net.network}: dropped=${net.dropped_frames}, untimed=${net.untimed_dropped}`;
  return net.evicted_in_scope ? `${base}, evicted_in_scope` : base;
}

/**
 * `/can` 画面の保存済み `.canlog` からの Vector ASC (`.asc`) エクスポートパネル。
 *
 * - Raw CAN ワイヤーフレームをスコープ明示（Run ID / バス / 仮想時刻範囲 / 非対応フレーム処理）で出力する。
 * - J1939 モードでは TP.CM / TP.DT を欠落させないため、PGN / Src / Dest / データ検索を引き継がず注意書きを表示する。
 * - 完了時にサーバーの 3 軸レポート（実行件数・ソース欠落・変換ロス）と再ダウンロードリンクを表示する。
 */
@Component({
  selector: 'app-can-export-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="box panel gap-b"
      data-testid="can-export-panel"
      aria-label="Vector ASC エクスポート"
      i18n-aria-label="@@canExportPanelAria"
    >
      <div class="row between scope-head">
        <div class="row scope-meta">
          <strong i18n="@@canExportTitle">ASC エクスポート</strong>
          <span class="pill" data-testid="can-export-scope-format" i18n="@@canExportScopeFormat">
            Vector ASC (.asc) — Raw CAN ワイヤーフレーム
          </span>
          <span class="sub" data-testid="can-export-scope-run">
            <ng-container i18n="@@canExportScopeRunLabel">実行:</ng-container>
            <code class="pw-mono" lang="en">{{ runId() }}</code>
            @if (recordingTitle(); as title) {
              <span class="title-sep" lang="en">({{ title }})</span>
            }
          </span>
        </div>
        <button
          type="button"
          class="tool-btn btn-sm"
          data-testid="can-export-close"
          (click)="closePanel.emit()"
          i18n="@@canExportCloseBtn"
        >
          閉じる
        </button>
      </div>

      @if (mode() === 'j1939') {
        <p
          class="pad mt2 banner"
          [class.t-warn]="hasActiveJ1939Filters()"
          [class.t-sec]="!hasActiveJ1939Filters()"
          role="note"
          data-testid="can-export-j1939-note"
          [attr.data-j1939-filters-active]="hasActiveJ1939Filters() ? 'true' : 'false'"
          i18n="@@canExportJ1939Note"
        >
          ASC エクスポートは Raw CAN ワイヤーフレーム（TP.CM / TP.DT
          を含む）を出力します。複数フレーム転送（BAM / RTS/CTS）が壊れないよう、J1939 の PGN / Src
          / Dest / データ検索条件は適用されません（バスと時刻範囲のみ反映されます）。
        </p>
      } @else if (hasActiveRawNonBusFilters()) {
        <p
          class="pad mt2 banner t-sec"
          role="note"
          data-testid="can-export-raw-note"
          i18n="@@canExportRawNote"
        >
          エクスポートにはこのパネルで指定したバスと時刻範囲のみが適用されます（CAN
          ID・形式・データ検索フィルターは反映されません）。
        </p>
      }

      <form class="row mt2 form-row" (submit)="onSubmit($event)">
        <label class="f-ctl">
          <span class="f-lbl" i18n="@@canExportBusLabel">バス</span>
          <select
            #busSel
            class="f-in f-sel"
            data-testid="can-export-bus"
            [disabled]="busy()"
            [value]="selectedBus()"
            (change)="onBusChange(busSel.value)"
          >
            <option value="" [selected]="selectedBus() === ''" i18n="@@canExportAllBuses">
              すべてのバス
            </option>
            @for (bus of busOptions(); track bus) {
              <option [value]="bus" [selected]="selectedBus() === bus">{{ bus }}</option>
            }
          </select>
        </label>

        <label class="f-ctl f-ms">
          <span class="f-lbl" i18n="@@canExportFromMsLabel">開始 (ms)</span>
          <input
            #fromInput
            type="text"
            inputmode="decimal"
            class="f-in pw-mono"
            autocomplete="off"
            placeholder="先頭から"
            i18n-placeholder="@@canExportFromMsPlaceholder"
            data-testid="can-export-from-ms"
            [disabled]="busy()"
            [value]="fromMsText()"
            (input)="onFromMsInput(fromInput.value)"
          />
        </label>

        <label class="f-ctl f-ms">
          <span class="f-lbl" i18n="@@canExportToMsLabel">終了 (ms)</span>
          <input
            #toInput
            type="text"
            inputmode="decimal"
            class="f-in pw-mono"
            autocomplete="off"
            placeholder="末尾まで"
            i18n-placeholder="@@canExportToMsPlaceholder"
            data-testid="can-export-to-ms"
            [disabled]="busy()"
            [value]="toMsText()"
            (input)="onToMsInput(toInput.value)"
          />
        </label>

        <button
          type="button"
          class="tool-btn btn-sm"
          data-testid="can-export-use-visible"
          [disabled]="busy() || !hasVisibleSpan()"
          (click)="useVisibleWindow()"
          i18n="@@canExportUseVisibleBtn"
        >
          表示範囲を使用
        </button>

        <button
          type="button"
          class="tool-btn btn-sm"
          data-testid="can-export-reset-range"
          [disabled]="busy() || (fromMsText() === '' && toMsText() === '')"
          (click)="resetRange()"
          i18n="@@canExportResetRangeBtn"
        >
          全範囲にリセット
        </button>

        <button
          type="button"
          class="tool-btn btn-sm"
          data-testid="can-export-sync-bus"
          [disabled]="busy()"
          (click)="syncBusFromCurrent()"
          i18n="@@canExportSyncBusBtn"
        >
          現在のバスを反映
        </button>

        <label class="f-ctl">
          <span class="f-lbl" i18n="@@canExportOnUnsupportedLabel">非対応フレーム</span>
          <select
            #unsupSel
            class="f-in f-sel"
            data-testid="can-export-on-unsupported"
            [disabled]="busy()"
            [value]="onUnsupported()"
            (change)="onUnsupportedChange(unsupSel.value)"
          >
            <option
              value="error"
              [selected]="onUnsupported() === 'error'"
              i18n="@@canExportOnUnsupportedError"
            >
              エラーで中止 (error)
            </option>
            <option
              value="skip"
              [selected]="onUnsupported() === 'skip'"
              i18n="@@canExportOnUnsupportedSkip"
            >
              スキップして集計 (skip)
            </option>
          </select>
        </label>

        <button
          type="submit"
          class="tool-btn primary-btn"
          data-testid="can-export-submit"
          [disabled]="busy()"
        >
          @if (busy()) {
            <ng-container i18n="@@canExportRunningBtn">エクスポート中…</ng-container>
          } @else {
            <ng-container i18n="@@canExportSubmitBtn">ASC をダウンロード</ng-container>
          }
        </button>
      </form>

      @if (activeError(); as err) {
        <p class="pad mt2 banner t-err" role="alert" data-testid="can-export-error">
          {{ err }}
        </p>
      }

      @if (result(); as res) {
        <div class="report-wrap mt2" data-testid="can-export-report">
          <div class="row between report-head">
            <div class="row">
              <strong class="pw-mono" lang="en" data-testid="can-export-filename">{{
                res.filename
              }}</strong>
              <span class="sub tabnum" data-testid="can-export-size">
                {{ formatBytes(res.size_bytes) }}
              </span>
            </div>
            @if (downloadHref(); as href) {
              <a
                #downloadLink
                class="tool-btn btn-sm"
                data-testid="can-export-download-link"
                [href]="href"
                [attr.download]="res.filename"
                i18n="@@canExportDownloadAgain"
              >
                .asc を再ダウンロード
              </a>
            }
          </div>

          <div class="report-grid mt2">
            <!-- 1. Execution -->
            <div class="report-card" data-testid="can-export-execution">
              <div class="card-title" i18n="@@canExportExecTitle">実行サマリー</div>
              <dl class="kv tabnum">
                <dt i18n="@@canExportWrittenLabel">出力フレーム</dt>
                <dd data-testid="can-export-written">{{ res.report.execution.written_frames }}</dd>
                <dt i18n="@@canExportMatchedLabel">一致フレーム</dt>
                <dd data-testid="can-export-matched">{{ res.report.execution.matched_frames }}</dd>
                <dt i18n="@@canExportSkippedLabel">スキップ</dt>
                <dd data-testid="can-export-skipped">{{ res.report.execution.skipped_frames }}</dd>
                @if (executionTimeSpan(); as span) {
                  <dt i18n="@@canExportTimeSpanLabel">時刻範囲</dt>
                  <dd data-testid="can-export-timespan">{{ span }}</dd>
                }
              </dl>
              @if (channelMapEntries().length > 0) {
                <div class="sub mt1" data-testid="can-export-channel-map">
                  <ng-container i18n="@@canExportChannelMapLabel">チャネル対応:</ng-container>
                  @for (ch of channelMapEntries(); track ch.channel) {
                    <span class="pill ch-pill" lang="en">{{ ch.channel }}={{ ch.network }}</span>
                  }
                </div>
              }
            </div>

            <!-- 2. Source Gaps -->
            <div class="report-card" data-testid="can-export-source-gaps">
              <div class="row between card-head">
                <span class="card-title" i18n="@@canExportGapsTitle">ソース記録の欠落</span>
                @if (!res.report.source_gaps.may_have_gaps) {
                  <span
                    class="badge b-ok"
                    data-testid="can-export-source-gaps-ok"
                    i18n="@@canExportGapsOk"
                  >
                    欠落なし
                  </span>
                } @else {
                  <span
                    class="badge b-warn"
                    data-testid="can-export-source-gaps-warn"
                    i18n="@@canExportGapsWarn"
                  >
                    欠落の可能性あり
                  </span>
                }
              </div>
              @if (res.report.source_gaps.may_have_gaps) {
                <ul class="detail-list mt1" data-testid="can-export-source-gaps-details">
                  @if (res.report.source_gaps.requested_evicted) {
                    <li i18n="@@canExportGapEvicted">
                      指定範囲の一部はリングバッファから押し出されています（記録全体の押し出し:
                      {{ res.report.source_gaps.recording_dropped_frames }} 件）。
                    </li>
                  }
                  @if (!res.report.source_gaps.clean_close) {
                    <li i18n="@@canExportGapUncleanClose">
                      .canlog
                      が正常終了フッターなしで閉じられたため、末尾フレームが欠落している可能性があります。
                    </li>
                  }
                  @if (res.report.source_gaps.matching_networks_have_untimed_drops) {
                    <li i18n="@@canExportGapUntimed">
                      対象バスで仮想時刻なしのフレーム
                      {{ res.report.source_gaps.matching_networks_untimed_dropped }}
                      件が除外されています。
                    </li>
                  }
                  @for (net of res.report.source_gaps.affected_networks; track net.network) {
                    <li class="pw-mono" lang="en">{{ formatAffectedNetwork(net) }}</li>
                  }
                </ul>
              } @else {
                <p class="sub m0 mt1" i18n="@@canExportGapsCleanNote">
                  指定範囲にリング押し出しや未計測欠落は検出されませんでした。
                </p>
              }
            </div>

            <!-- 3. Conversion Loss -->
            <div class="report-card" data-testid="can-export-conversion">
              <div class="row between card-head">
                <span class="card-title" i18n="@@canExportConvTitle">形式変換の忠実度</span>
                @if (!res.report.conversion.has_value_or_frame_loss) {
                  <span
                    class="badge b-ok"
                    data-testid="can-export-conversion-ok"
                    i18n="@@canExportConvOk"
                  >
                    値・フレーム損失なし
                  </span>
                } @else {
                  <span
                    class="badge b-warn"
                    data-testid="can-export-conversion-warn"
                    i18n="@@canExportConvWarn"
                  >
                    変換ロスあり
                  </span>
                }
              </div>
              @if (valueLossEntries().length > 0 || skippedReasonEntries().length > 0) {
                <ul class="detail-list mt1" data-testid="can-export-conversion-losses">
                  @for (loss of valueLossEntries(); track loss.key) {
                    <li>
                      <code lang="en">{{ loss.key }}</code>: <strong>{{ loss.count }}</strong>
                    </li>
                  }
                  @for (skip of skippedReasonEntries(); track skip.key) {
                    <li>
                      <ng-container i18n="@@canExportSkippedReasonPrefix">スキップ</ng-container>
                      (<code lang="en">{{ skip.key }}</code
                      >): <strong>{{ skip.count }}</strong>
                    </li>
                  }
                </ul>
              } @else {
                <p class="sub m0 mt1" i18n="@@canExportConvCleanNote">
                  フレームのスキップや値の丸め・切り捨てはありません。
                </p>
              }
              @if (
                res.report.conversion.omitted_source_fields.length > 0 ||
                res.report.conversion.assumed_target_defaults.length > 0
              ) {
                <div class="sub meta-notes mt1" data-testid="can-export-conversion-meta">
                  @if (res.report.conversion.omitted_source_fields.length > 0) {
                    <div>
                      <ng-container i18n="@@canExportOmittedFieldsLabel"
                        >ASC 未保持項目:</ng-container
                      >
                      <code lang="en">{{
                        res.report.conversion.omitted_source_fields.join(', ')
                      }}</code>
                    </div>
                  }
                  @if (res.report.conversion.assumed_target_defaults.length > 0) {
                    <div>
                      <ng-container i18n="@@canExportAssumedDefaultsLabel"
                        >ASC 既定補完:</ng-container
                      >
                      <code lang="en">{{
                        res.report.conversion.assumed_target_defaults.join(', ')
                      }}</code>
                    </div>
                  }
                </div>
              }
            </div>
          </div>
        </div>
      }
    </section>
  `,
  styles: `
    :host {
      display: block;
      --b: var(--mat-sys-outline-variant);
      --m: var(--mat-sys-on-surface-variant);
      --r: var(--mat-sys-corner-small);
      --s: var(--app-space-2);
      --p: var(--pw-accent, var(--mat-sys-primary));
    }
    .m0 {
      margin: 0;
    }
    .mt1 {
      margin-block-start: var(--app-space-1);
    }
    .mt2 {
      margin-block-start: var(--s);
    }
    .gap-b {
      margin-block-end: var(--app-space-3);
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
    .box {
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      box-shadow: var(--pw-shadow-sm);
    }
    .panel {
      padding: 8px 12px;
    }
    .pad {
      padding: var(--s) var(--app-space-3);
    }
    .banner {
      margin-block-end: 0;
      border-radius: var(--r);
      font: var(--mat-sys-body-small);
      overflow-wrap: anywhere;
    }
    .t-sec {
      background: var(--mat-sys-surface-container-low);
      color: var(--mat-sys-on-surface);
    }
    .t-warn,
    .b-warn {
      background: var(--mat-sys-tertiary-container);
      color: var(--mat-sys-on-tertiary-container);
    }
    .t-err {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }
    .sub {
      font: var(--mat-sys-body-small);
      color: var(--m);
      overflow-wrap: anywhere;
    }
    .title-sep,
    .ch-pill,
    .meta-notes code {
      margin-inline-start: 4px;
    }
    .form-row {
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
      min-inline-size: 0;
    }
    .f-ms .f-in {
      inline-size: 6.5rem;
    }
    select.f-sel {
      appearance: none;
      height: 28px;
      padding: 2px 26px 2px 8px;
      background: transparent var(--pw-select-chevron) no-repeat right 8px center / 12px 8px;
      font-size: 0.78rem;
      cursor: pointer;
    }
    .f-sel option {
      background: var(--pw-surface-2, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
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
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
    }
    .tool-btn:hover:not(:disabled) {
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
    }
    .tool-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .primary-btn {
      background: var(--p);
      border-color: var(--p);
      color: var(--mat-sys-on-primary, #fff);
    }
    .primary-btn:hover:not(:disabled) {
      filter: brightness(1.06);
      background: var(--p);
    }
    .btn-sm {
      block-size: 26px;
      padding: 2px 8px;
      font-size: 0.75rem;
    }
    .pill {
      border-radius: var(--mat-sys-corner-extra-small);
      font-size: 11px;
      font-weight: 600;
      padding: 1px 6px;
      background: var(--mat-sys-surface-container-high);
    }
    .ch-pill {
      font-family: var(--app-font-mono);
    }
    .report-wrap {
      padding-block-start: var(--s);
      border-block-start: 1px solid var(--b);
    }
    .report-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: var(--s);
    }
    .report-card {
      padding: 8px 10px;
      border: 1px solid var(--pw-border-subtle, var(--b));
      border-radius: var(--r);
      background: var(--mat-sys-surface-container-low);
    }
    .card-title {
      font: var(--mat-sys-label-medium);
      font-weight: 600;
    }
    .badge {
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      padding: 1px 8px;
    }
    .b-ok {
      background: color-mix(in srgb, #2e7d32 16%, transparent);
      color: #2e7d32;
    }
    .kv {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px 10px;
      margin: 4px 0 0;
      font: var(--mat-sys-body-small);
    }
    .kv dt {
      color: var(--m);
    }
    .kv dd {
      margin: 0;
      font-weight: 600;
    }
    .detail-list {
      margin: 0;
      padding-inline-start: 1.1rem;
      font: var(--mat-sys-body-small);
    }
    .detail-list li + li {
      margin-block-start: 2px;
    }
  `,
})
export class CanExportPanel {
  readonly runId = input.required<string>();
  readonly recordingTitle = input<string | null>(null);
  readonly availableBuses = input<readonly string[]>([]);
  readonly currentBusFilter = input('');
  readonly mode = input<CanTraceMode>('raw');
  readonly hasActiveJ1939Filters = input(false);
  readonly hasActiveRawNonBusFilters = input(false);
  readonly visibleTimeSpanMs = input<{
    readonly fromMs: number | null;
    readonly toMs: number | null;
  }>({ fromMs: null, toMs: null });
  readonly busy = input(false);
  readonly result = input<CanExportCreateResponse | null>(null);
  readonly error = input<string | null>(null);

  readonly exportRequest = output<CanExportCreateRequest>();
  readonly closePanel = output<void>();

  private readonly downloadLink = viewChild<ElementRef<HTMLAnchorElement>>('downloadLink');

  protected readonly selectedBus = signal('');
  protected readonly fromMsText = signal('');
  protected readonly toMsText = signal('');
  protected readonly onUnsupported = signal<CanExportOnUnsupported>('error');
  protected readonly validationError = signal<string | null>(null);

  private busDirty = false;
  private hasInitializedResult = false;
  private lastRunId: string | null = null;
  private lastTriggeredExportId: string | null = null;

  protected readonly busOptions = computed<readonly string[]>(() => {
    const set = new Set<string>(this.availableBuses());
    const cur = this.selectedBus().trim();
    if (cur.length > 0) set.add(cur);
    return [...set].sort();
  });

  protected readonly hasVisibleSpan = computed(() => {
    const span = this.visibleTimeSpanMs();
    return span.fromMs !== null || span.toMs !== null;
  });

  protected readonly activeError = computed<string | null>(
    () => this.validationError() ?? this.error(),
  );

  protected readonly downloadHref = computed<string | null>(() => {
    const res = this.result();
    return res ? toSafeDownloadHref(res.download_url) : null;
  });

  protected readonly valueLossEntries = computed<readonly CountEntry[]>(() => {
    const res = this.result();
    return res ? toCountEntries(res.report.conversion.value_losses) : [];
  });

  protected readonly skippedReasonEntries = computed<readonly CountEntry[]>(() => {
    const res = this.result();
    return res ? toCountEntries(res.report.conversion.skipped_reasons) : [];
  });

  protected readonly channelMapEntries = computed<readonly ChannelMapEntry[]>(() => {
    const res = this.result();
    const raw = res?.report.conversion.format_metadata['channel_map'];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    return Object.entries(raw as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([channel, network]) => ({ channel, network }));
  });

  protected readonly executionTimeSpan = computed<string | null>(() => {
    const exec = this.result()?.report.execution;
    if (!exec || exec.first_at_ns === null || exec.last_at_ns === null) return null;
    const firstMs =
      typeof exec.first_at_ns === 'bigint'
        ? Number(exec.first_at_ns) / 1e6
        : exec.first_at_ns / 1e6;
    const lastMs =
      typeof exec.last_at_ns === 'bigint' ? Number(exec.last_at_ns) / 1e6 : exec.last_at_ns / 1e6;
    return `${formatTimeMs(firstMs)} – ${formatTimeMs(lastMs)} ms`;
  });

  protected readonly formatBytes = formatByteSize;
  protected readonly formatAffectedNetwork = formatAffectedNetworkGap;

  constructor() {
    // Reset form state when switching directly between exportable runs (runA -> runB),
    // carrying over ONLY the active Bus filter (never J1939 PGN/Src/Dest/data filters).
    effect(() => {
      const nextRunId = this.runId();
      if (this.lastRunId !== null && this.lastRunId !== nextRunId) {
        this.busDirty = false;
        this.lastTriggeredExportId = null;
        untracked(() => {
          this.selectedBus.set(this.currentBusFilter());
          this.fromMsText.set('');
          this.toMsText.set('');
          this.onUnsupported.set('error');
          this.validationError.set(null);
        });
      }
      this.lastRunId = nextRunId;
    });

    // Carry over ONLY the active Bus filter on initial open (never J1939 PGN/Src/Dest/data filters).
    effect(() => {
      const bus = this.currentBusFilter();
      if (!this.busDirty) {
        untracked(() => this.selectedBus.set(bus));
      }
    });

    // Trigger native browser file download once per newly completed export_id
    // (never re-trigger when remounting the panel with an existing result).
    effect(() => {
      const res = this.result();
      const href = this.downloadHref();
      const link = this.downloadLink()?.nativeElement ?? null;
      if (!this.hasInitializedResult) {
        this.hasInitializedResult = true;
        this.lastTriggeredExportId = res?.export_id ?? null;
        return;
      }
      if (!res || !href || !link) return;
      if (this.lastTriggeredExportId === res.export_id) return;
      this.lastTriggeredExportId = res.export_id;
      link.click();
    });
  }

  protected onBusChange(value: string): void {
    this.busDirty = true;
    this.selectedBus.set(value);
    this.validationError.set(null);
  }

  protected onFromMsInput(value: string): void {
    this.fromMsText.set(value);
    this.validationError.set(null);
  }

  protected onToMsInput(value: string): void {
    this.toMsText.set(value);
    this.validationError.set(null);
  }

  protected onUnsupportedChange(value: string): void {
    if (value === 'error' || value === 'skip') {
      this.onUnsupported.set(value);
    }
  }

  protected syncBusFromCurrent(): void {
    this.busDirty = true;
    this.selectedBus.set(this.currentBusFilter());
    this.validationError.set(null);
  }

  protected useVisibleWindow(): void {
    const span = this.visibleTimeSpanMs();
    this.fromMsText.set(span.fromMs !== null ? String(span.fromMs) : '');
    this.toMsText.set(span.toMs !== null ? String(span.toMs) : '');
    this.validationError.set(null);
  }

  protected resetRange(): void {
    this.fromMsText.set('');
    this.toMsText.set('');
    this.validationError.set(null);
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    if (this.busy()) return;

    const fromRaw = this.fromMsText().trim();
    const toRaw = this.toMsText().trim();
    let fromMs: number | null = null;
    let toMs: number | null = null;

    if (fromRaw.length > 0) {
      const parsed = Number(fromRaw);
      if (!Number.isFinite(parsed)) {
        this.validationError.set(
          $localize`:@@canExportInvalidFromMs:開始時刻 (ms) には有限な数値を入力してください。`,
        );
        return;
      }
      fromMs = parsed;
    }

    if (toRaw.length > 0) {
      const parsed = Number(toRaw);
      if (!Number.isFinite(parsed)) {
        this.validationError.set(
          $localize`:@@canExportInvalidToMs:終了時刻 (ms) には有限な数値を入力してください。`,
        );
        return;
      }
      toMs = parsed;
    }

    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      this.validationError.set(
        $localize`:@@canExportRangeInverted:開始時刻 (ms) は終了時刻 (ms) 以下にしてください。`,
      );
      return;
    }

    this.validationError.set(null);
    const req: CanExportCreateRequest = {
      format: 'asc',
      on_unsupported: this.onUnsupported(),
    };
    const bus = this.selectedBus().trim();
    if (bus.length > 0) {
      req.networks = [bus];
    }
    if (fromMs !== null) {
      req.from_ms = fromMs;
    }
    if (toMs !== null) {
      req.to_ms = toMs;
    }
    this.exportRequest.emit(req);
  }
}
