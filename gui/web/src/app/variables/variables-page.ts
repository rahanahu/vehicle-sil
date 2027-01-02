import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  linkedSignal,
  resource,
  signal,
  untracked,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { RouterLink } from '@angular/router';
import type { DashboardResponse, VariableValue } from '@vehicle-sil/gui-client';
import {
  errorMessage,
  isRunActive,
  isScenarioHandedOver,
  launcherAnswer,
} from '@vehicle-sil/gui-client/low';
import { AuthToken } from '../core/auth/auth-token';
import { EcuVariables } from '../core/session/ecu-variables';
import { ServerConnection } from '../core/session/server-connection';
import { ServerInfo } from '../core/session/server-info';
import { SimulationTime } from '../core/session/simulation-time';
import { WaveformHistoryRetention } from '../core/session/waveform-history-retention';
import {
  autoDashboard,
  countItems,
  fileDashboard,
  filterDashboard,
  mappedBusNetworks,
} from '../widgets/dashboard-spec';
import { DashboardView } from '../widgets/dashboard-view';
import { EAGER_VARIABLE_WATCH, WAVEFORM_RETENTION_ALLOWED } from '../widgets/visibility';
import { TOKEN_REJECTED_TEXT } from '../widgets/control-labels';
import { launcherWriteText, monitoringTitle } from '../widgets/labels';
import { DenseObservation } from './dense-variable-row';
import { DenseWorkbenchView } from './dense-workbench-view';
import {
  WORKBENCH_DENSITIES,
  VariablesViewMode,
  WorkbenchDensity,
  WorkbenchFilter,
  buildDenseGroups,
  collectEcuNames,
  filterDashboardByPeer,
  filterDenseGroups,
  orderPeersByParticipants,
  readStoredDensity,
  readStoredPins,
  readStoredViewMode,
  storeDensity,
  storePins,
  storeViewMode,
  valuesDiffer,
} from './workbench-model';

/** 画面の上に出す、変数の機能の様子。english: 添える英語の文（サーバーの理由）。 */
interface Notice {
  text: string;
  english: string | null;
  tone: 'info' | 'warn';
}

/**
 * 変数の画面: 構成ファイルの隣にダッシュボードのファイル（`<名前>.dashboard.yaml`）があれば、そのとおりに並べる。
 * なければ（読めなければ）、いまの実行の ECU の変数を、ECU ごとに既定の部品で並べる（自動のダッシュボード）。
 * ECU ごとの切り替えピルと、大量 I/O を俯瞰・操作する高密度ワークベンチ表示を備える。
 */
@Component({
  selector: 'app-variables-page',
  providers: [
    { provide: EAGER_VARIABLE_WATCH, useFactory: () => inject(VariablesPage).watchAll },
    {
      provide: WAVEFORM_RETENTION_ALLOWED,
      useFactory: () => inject(VariablesPage).retentionAllowed,
    },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DashboardView,
    DenseWorkbenchView,
    MatButtonModule,
    MatCardModule,
    MatFormFieldModule,
    MatInputModule,
    RouterLink,
  ],
  template: `
    <h1 class="page-title-sr-only" i18n>変数</h1>

    @if (auth.rejected() && !auth.token()) {
      <mat-card appearance="outlined" data-testid="no-token">
        <mat-card-content>
          <p i18n>
            この画面は、GUI サーバーが起動したときに表示した URL（<code>#token=</code>
            の付いたもの）から開いてください。
          </p>
        </mat-card-content>
      </mat-card>
    } @else {
      <!-- 様子の変わり目を読み上げる領域。中身が変わる前から置いておく -->
      <p
        class="notice"
        role="status"
        data-testid="variables-notice"
        [attr.data-tone]="notice()?.tone"
        [class.shown]="notice() !== null"
      >
        @if (notice(); as n) {
          @if (n.tone === 'warn') {
            <span class="mark" aria-hidden="true">⚠</span>
          }
          {{ n.text }}
          @if (n.english) {
            <span lang="en">{{ n.english }}</span>
          }
        }
      </p>

      @if (configFile()) {
        <div class="file" data-testid="dashboard-file">
          <p class="source">
            @if (fileState(); as state) {
              @switch (state.kind) {
                @case ('used') {
                  <ng-container i18n
                    >ダッシュボードのファイル
                    <code>{{ state.path }}</code> のとおりに並べています。</ng-container
                  >
                  @if (state.modules.length > 0) {
                    <span class="modules" data-testid="dashboard-modules">
                      <ng-container i18n>読み込んだパネルのモジュール:</ng-container>
                      @for (module of state.modules; track $index) {
                        <span>{{ $first ? ' ' : ', ' }}</span><code>{{ module }}</code>
                      }
                    </span>
                  }
                }
                @case ('missing') {
                  <ng-container i18n
                    >ダッシュボードのファイル
                    <code>{{ state.path }}</code>
                    がないので、変数を自動で並べています。</ng-container
                  >
                }
                @case ('errors') {
                  <ng-container i18n
                    >ダッシュボードのファイル
                    <code>{{ state.path }}</code>
                    に誤りがあるので、変数を自動で並べています。直したら「読み直す」を押してください。</ng-container
                  >
                }
                @case ('failed') {
                  <ng-container i18n
                    >ダッシュボードのファイルを読めないので、変数を自動で並べています:</ng-container
                  >
                  <span lang="en">{{ state.message }}</span>
                }
              }
            }
          </p>
          <button
            mat-stroked-button
            type="button"
            data-testid="dashboard-reload"
            [disabled]="auth.rejected() || dashboardFile.isLoading()"
            (click)="reload()"
            i18n
          >
            読み直す
          </button>
        </div>
        @if (fileErrors().length > 0) {
          <ul class="errors" data-testid="dashboard-errors">
            @for (e of fileErrors(); track $index) {
              <li>
                <span class="mark" aria-hidden="true">⚠</span>
                <ng-container i18n>{{ e.line }} 行 {{ e.column }} 桁</ng-container>
                @if (e.at) {
                  <code>{{ e.at }}</code>
                }
                <span lang="en">{{ e.message }}</span>
              </li>
            }
          </ul>
        }
        @if (dashboard().title; as title) {
          <p class="title" data-testid="dashboard-title">{{ title }}</p>
        }
      }

      @if (stagedEntries().length > 0 || (variables.canStageParameters() && hasParameters())) {
        <div class="staged-params-bar" data-testid="staged-params-bar" role="status">
          @if (stagedEntries().length > 0) {
            <span
              class="staged-count-pill"
              data-testid="variables-staged-count"
              i18n="@@variablesStagedCount"
            >
              Step-0 予約済み: {{ stagedEntries().length }} 件
            </span>
            <div class="staged-chips">
              @for (entry of stagedEntries(); track entry.key) {
                <span class="staged-chip pw-mono" data-testid="staged-param-chip">
                  <span>{{ entry.key }}={{ entry.text }}</span>
                  @if (variables.canStageParameters()) {
                    <button
                      type="button"
                      class="staged-chip-remove"
                      data-testid="staged-param-remove"
                      [attr.aria-label]="removeStagedLabel(entry.key)"
                      (click)="clearStagedParameter(entry.key)"
                    >
                      ×
                    </button>
                  }
                </span>
              }
            </div>
            @if (variables.canStageParameters()) {
              <button
                type="button"
                class="staged-clear-all"
                data-testid="variables-staged-clear"
                (click)="clearAllStagedParameters()"
                i18n="@@variablesStagedClearAll"
              >
                すべてクリア
              </button>
            }
          } @else {
            <span
              class="staged-hint"
              data-testid="variables-stage-hint"
              i18n="@@variablesStageHint"
            >
              実行開始前のパラメーター（role: parameter）は、ここから編集して Step 0
              の適用値を予約できます。
            </span>
          }
        </div>
      }

      @if (hasVariables()) {
        <div
          class="workbench-toolbar"
          [class.has-filter-chips]="viewMode() === 'workbench'"
          data-testid="workbench-toolbar"
        >
          <div class="workbench-bar">
            @if (ecuNames().length > 0) {
              <div
                class="ecu-selector"
                role="group"
                data-testid="ecu-selector"
                aria-label="ECU を選択"
                i18n-aria-label="@@variablesEcuSelectorLabel"
              >
                <button
                  type="button"
                  class="ecu-pill"
                  data-testid="ecu-pill-all"
                  [attr.aria-pressed]="selectedEcu() === null"
                  (click)="selectedEcu.set(null)"
                  i18n="@@variablesEcuAll"
                >
                  すべて
                </button>
                @for (ecu of ecuNames(); track ecu) {
                  <button
                    type="button"
                    class="ecu-pill"
                    data-testid="ecu-pill"
                    [attr.data-ecu]="ecu"
                    [attr.aria-pressed]="selectedEcu() === ecu"
                    (click)="selectedEcu.set(ecu)"
                  >
                    {{ ecu }}
                  </button>
                }
              </div>
            }

            <div class="tools">
              <mat-form-field class="filter" subscriptSizing="dynamic">
                <mat-label i18n>名前で絞り込む</mat-label>
                <input
                  #filter
                  matInput
                  type="search"
                  data-testid="variables-filter"
                  [attr.autocomplete]="'off'"
                  [value]="query()"
                  (input)="query.set(filter.value)"
                />
              </mat-form-field>
              <p class="count pw-mono" data-testid="variables-count">
                @if (isFiltered()) {
                  <ng-container i18n
                    >{{ displayTotal() }} 個中 {{ displayShown() }} 個</ng-container
                  >
                } @else {
                  <ng-container i18n>{{ displayTotal() }} 個の変数</ng-container>
                }
              </p>
            </div>

            <div class="mode-controls">
              @if (
                retention.hasRun() &&
                retention.retainedCount() > 0 &&
                !variables.isShowingOtherConfig()
              ) {
                <div
                  class="retained-bar"
                  data-testid="retained-waveforms-bar"
                  [title]="retainedTooltip"
                >
                  <span
                    class="pw-mono"
                    data-testid="retained-waveforms-count"
                    i18n="@@variablesRetainedCount"
                  >
                    保持中: {{ retention.retainedCount() }}/{{ retention.maxRetained }}
                  </span>
                  <button
                    type="button"
                    class="seg-btn"
                    data-testid="retained-waveforms-clear"
                    (click)="retention.clearAll()"
                    i18n="@@variablesRetainedClear"
                  >
                    履歴クリア
                  </button>
                </div>
              }
              <div
                class="segmented"
                role="group"
                data-testid="view-mode-toggle"
                aria-label="表示モード"
                i18n-aria-label="@@variablesViewModeLabel"
              >
                <button
                  type="button"
                  class="seg-btn"
                  data-testid="view-mode-standard"
                  [attr.aria-pressed]="viewMode() === 'standard'"
                  (click)="setViewMode('standard')"
                  i18n="@@variablesModeStandard"
                >
                  標準
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  data-testid="view-mode-workbench"
                  [attr.aria-pressed]="viewMode() === 'workbench'"
                  (click)="setViewMode('workbench')"
                  i18n="@@variablesModeWorkbench"
                >
                  ワークベンチ
                </button>
              </div>

              @if (viewMode() === 'workbench') {
                <div
                  class="segmented density-seg"
                  role="group"
                  data-testid="density-selector"
                  aria-label="表示密度"
                  i18n-aria-label="@@variablesDensityLabel"
                >
                  @for (d of densities; track d) {
                    <button
                      type="button"
                      class="seg-btn pw-mono"
                      [attr.data-testid]="'density-' + d"
                      [attr.aria-pressed]="density() === d"
                      (click)="setDensity(d)"
                    >
                      {{ d }}
                    </button>
                  }
                </div>
              }
            </div>
          </div>
        </div>
        @if (omitted() > 0) {
          <p class="hint" data-testid="variables-omitted" i18n>
            サーバーの上限を超えた {{ omitted() }} 個の変数は出していません。
          </p>
        }

        @if (viewMode() === 'workbench') {
          <app-dense-workbench-view
            [groups]="workbenchData().groups"
            [density]="density()"
            [(filter)]="workbenchFilter"
            [(showMonitoring)]="showMonitoring"
            [counts]="workbenchData().counts"
            [pins]="pins()"
            [changed]="changedKeys()"
            (togglePin)="togglePin($event)"
            (observed)="recordObservation($event)"
          />
        } @else if (!dashboardPending()) {
          @if (shown() === 0) {
            <p class="hint" data-testid="variables-none-match" i18n>名前に合う変数はありません。</p>
          }
          <app-dashboard-view [spec]="filtered()" [expandAll]="query().trim() !== ''" />
        }
      } @else if (variables.status() === 'ready' || variables.status() === 'ended') {
        <p class="hint" data-testid="variables-empty" i18n>
          この実行の ECU は、変数を宣言していません。
        </p>
      } @else if (variables.session() === null) {
        <p class="hint" data-testid="variables-no-run" i18n>
          <a routerLink="/">「実行」の画面</a>で実行を始めると、ECU の変数がここに並びます。
        </p>
      }
    }
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
    }

    h1 {
      font: var(--mat-sys-headline-small);
      margin-block: 0 var(--app-space-3);
    }

    .notice {
      margin: 0;
      padding: var(--app-space-2) var(--app-space-3);
      border-radius: var(--mat-sys-corner-small);
      background: var(--mat-sys-surface-container);
      overflow-wrap: anywhere;
    }

    .notice:not(.shown) {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      padding: 0;
    }

    .notice[data-tone='warn'] {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }

    .notice.shown {
      margin-block-end: var(--app-space-3);
    }

    .mark {
      margin-inline-end: var(--app-space-1);
    }

    .file {
      display: flex;
      flex-wrap: wrap;
      gap: var(--app-space-2) var(--app-space-3);
      align-items: center;
      margin-block-end: var(--app-space-2);
    }

    .source code {
      margin-inline: var(--app-space-1);
    }

    .source .modules code {
      margin-inline: 0;
    }

    .source {
      flex: 1 1 20rem;
      margin: 0;
      color: var(--mat-sys-on-surface-variant);
      overflow-wrap: anywhere;
    }

    .errors {
      margin: 0 0 var(--app-space-3);
      padding: var(--app-space-2) var(--app-space-3);
      list-style: none;
      border-radius: var(--mat-sys-corner-small);
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
      overflow-wrap: anywhere;
    }

    .errors li + li {
      margin-block-start: var(--app-space-1);
    }

    .errors code,
    .errors span[lang] {
      margin-inline-start: var(--app-space-1);
    }

    .title {
      font: var(--mat-sys-title-large);
      margin: 0 0 var(--app-space-3);
      overflow-wrap: anywhere;
    }

    .workbench-toolbar {
      padding: 8px 12px;
      border: 1px solid var(--pw-border);
      border-radius: var(--mat-sys-corner-medium);
      background: var(--pw-surface);
      box-shadow: var(--pw-shadow-sm);
      margin-block-end: var(--app-space-3);
      min-inline-size: 0;
    }

    .workbench-toolbar.has-filter-chips {
      margin-block-end: var(--app-space-2);
    }

    .workbench-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      min-inline-size: 0;
    }

    .ecu-selector {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      min-inline-size: 0;
    }

    .ecu-pill {
      appearance: none;
      display: inline-flex;
      align-items: center;
      min-block-size: 28px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface);
      color: var(--pw-text-muted);
      font-size: 0.8125rem;
      font-weight: 600;
      line-height: 1.25;
      padding: 4px 11px;
      cursor: pointer;
      max-inline-size: 100%;
      overflow-wrap: anywhere;
    }

    .ecu-pill:hover {
      background: var(--pw-surface-2);
      color: var(--pw-text);
    }

    .ecu-pill[aria-pressed='true'] {
      border-color: var(--pw-accent);
      background: var(--pw-accent);
      color: var(--pw-on-accent);
    }

    .mode-controls {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-inline-start: auto;
      min-inline-size: 0;
      max-inline-size: 100%;
    }

    .retained-bar {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-block-size: 30px;
      padding: 2px 6px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2);
      font-size: 0.75rem;
      color: var(--pw-text-muted);
      max-inline-size: 100%;
    }

    .segmented {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      gap: 2px;
      min-block-size: 30px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2);
      max-inline-size: 100%;
    }

    .seg-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      min-block-size: 24px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--pw-text-muted);
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1.25;
      padding: 3px 9px;
      cursor: pointer;
      white-space: nowrap;
    }

    .seg-btn:hover {
      background: var(--pw-surface-muted);
      color: var(--pw-text);
    }

    .seg-btn[aria-pressed='true'] {
      background: var(--pw-accent);
      color: var(--pw-on-accent);
    }

    .ecu-pill:focus-visible,
    .seg-btn:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: -2px;
    }

    .tools {
      display: flex;
      flex: 1 1 16rem;
      flex-wrap: wrap;
      gap: 6px 10px;
      align-items: center;
      min-inline-size: 0;
    }

    .filter {
      flex: 1 1 11rem;
      max-inline-size: 20rem;
      min-inline-size: 0;
      --mat-form-field-container-height: 36px;
      --mat-form-field-filled-with-label-container-padding-top: 14px;
      --mat-form-field-filled-with-label-container-padding-bottom: 2px;
    }

    .count,
    .hint {
      margin: 0;
      color: var(--mat-sys-on-surface-variant);
    }

    .count {
      font-size: 0.8125rem;
      white-space: nowrap;
    }

    .hint {
      margin-block-end: var(--app-space-3);
    }

    .staged-params-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 10px;
      padding: 7px 12px;
      margin-block-end: var(--app-space-3);
      border: 1px solid var(--pw-warn-border, var(--pw-border));
      border-radius: var(--mat-sys-corner-medium);
      background: var(--pw-warn-soft, var(--pw-surface-2));
      color: var(--pw-warn-ink, var(--pw-text));
      font-size: 0.8125rem;
      min-inline-size: 0;
    }

    .staged-count-pill {
      font-weight: 700;
      white-space: nowrap;
    }

    .staged-chips {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 6px;
      min-inline-size: 0;
    }

    .staged-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border: 1px solid var(--pw-warn-border, var(--pw-border));
      border-radius: 999px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font-size: 0.75rem;
      overflow-wrap: anywhere;
    }

    .staged-chip-remove,
    .staged-clear-all {
      appearance: none;
      border: 1px solid var(--pw-warn-border, var(--pw-border));
      border-radius: 999px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
    }

    .staged-chip-remove {
      border: 0;
      background: transparent;
      padding: 0 2px;
      line-height: 1;
    }

    .staged-clear-all {
      margin-inline-start: auto;
      padding: 2px 9px;
      white-space: nowrap;
    }

    .staged-clear-all:hover {
      background: var(--pw-surface-muted);
    }

    .staged-chip-remove:focus-visible,
    .staged-clear-all:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 1px;
    }

    .staged-hint {
      overflow-wrap: anywhere;
    }

    @media (forced-colors: active) {
      .ecu-pill[aria-pressed='true'],
      .seg-btn[aria-pressed='true'] {
        background: Highlight;
        color: HighlightText;
      }

      .retained-bar,
      .staged-params-bar,
      .staged-chip,
      .staged-clear-all {
        border: 1px solid CanvasText;
      }
    }
  `,
})
export class VariablesPage {
  private readonly window = inject(DOCUMENT).defaultView;
  protected readonly auth = inject(AuthToken);
  protected readonly variables = inject(EcuVariables);
  protected readonly retention = inject(WaveformHistoryRetention);
  private readonly server = inject(ServerConnection);
  private readonly info = inject(ServerInfo);
  private readonly time = inject(SimulationTime);
  protected readonly retainedTooltip = $localize`:@@variablesRetainedTooltip:直近表示した最大 ${this.retention.maxRetained}:max: 信号の波形履歴を自動保持します（上限超過時は古い順に自動退避）`;

  protected readonly densities = WORKBENCH_DENSITIES;

  /** 絞り込みの語。 */
  protected readonly query = signal('');
  /** 表示モード: 標準（既定）または高密度ワークベンチ（localStorage に保存）。 */
  protected readonly viewMode = signal<VariablesViewMode>(readStoredViewMode(this.window));
  /** ワークベンチの表示密度: S / M（既定） / L（localStorage に保存）。 */
  protected readonly density = signal<WorkbenchDensity>(readStoredDensity(this.window));
  /** ワークベンチの種別フィルターチップ。 */
  protected readonly workbenchFilter = signal<WorkbenchFilter>('all');
  /** ワークベンチで監視変数（peer.* / j1939.* / can.* / lin.* / eth.*）を展開するか。 */
  protected readonly showMonitoring = signal(false);
  /** ピン留めされた変数（`peer/name`、localStorage に保存）。 */
  protected readonly pins = signal<ReadonlySet<string>>(readStoredPins(this.window));
  /** 現在の実行で初期観測値から変化した変数（`peer/name`）。 */
  private readonly initialValues = new Map<string, VariableValue>();
  /** 初期観測値が届く前に書き込まれた変数（到着した初回の読み値で基準値を上書きしない）。 */
  private readonly preBaselineDirty = new Set<string>();
  private lastSessionKey: string | null = null;
  protected readonly changedKeys = signal<ReadonlySet<string>>(new Set());

  /** サーバー再起動（新 instance + 同じ run_id）や終了後の別構成ファイル切替を識別する実行キー。 */
  private readonly sessionKey = computed(() => {
    const sessionId = this.variables.session();
    // server.session() を購読し、同じ run_id でも instance が替わったときに再評価させる
    this.server.session();
    const otherConfig = this.variables.isShowingOtherConfig()
      ? (this.variables.activeConfigFile() ?? '')
      : '';
    if (sessionId === null && !otherConfig) return null;
    const instance = this.server.currentTarget()?.instance ?? '';
    return otherConfig
      ? `${instance}:${sessionId ?? ''}:${otherConfig}`
      : `${instance}:${sessionId}`;
  });

  /** ダッシュボードのファイルを探す構成ファイル: 実行中または終了後に選択中の構成ファイル、なければ起動時のファイル。 */
  protected readonly configFile = computed(
    () => this.variables.activeConfigFile() ?? this.info.initialFile() ?? null,
  );
  /** 現在の実行の識別子（instance・run_id・切替世代。同一実行内の状態変化では変えない）。 */
  private readonly dashboardSession = computed(() => {
    const session = this.server.session();
    if (!session) return null;
    const target = this.server.currentTarget();
    const rev = this.retention.runRevision();
    return target
      ? `${target.instance}\u0000${target.run_id}\u0000${rev}`
      : `\u0000${session.id}\u0000${rev}`;
  });
  private readonly reloads = signal(0);
  /** ダッシュボードのファイル（構成ファイルが変わったとき、実行が替わったとき、「読み直す」で読み直す）。 */
  protected readonly dashboardFile = resource({
    params: () => {
      const file = this.configFile();
      if (this.auth.rejected() || !file) return undefined;
      return { file, session: this.dashboardSession(), reloads: this.reloads() };
    },
    loader: ({ params }) => this.info.dashboard(params.file),
  });
  /** 最後に読み終えた結果（同じ構成ファイル・実行の読み直し中のみ前の結果を保ち、別のファイルや実行へは引き継がない）。 */
  private readonly loaded = linkedSignal<
    {
      file: string | null;
      session: string | null;
      rejected: boolean;
      status: string;
      value: DashboardResponse | undefined;
      error: unknown;
    },
    {
      file: string;
      session: string | null;
      value: DashboardResponse | null;
      error: unknown;
    } | null
  >({
    source: () => ({
      file: this.configFile(),
      session: this.dashboardSession(),
      rejected: this.auth.rejected(),
      status: this.dashboardFile.status(),
      value: this.dashboardFile.hasValue() ? this.dashboardFile.value() : undefined,
      error: this.dashboardFile.error(),
    }),
    computation: (now, previous) => {
      if (!now.file) return null;
      const prev = previous?.value ?? null;
      const sameTarget = prev !== null && prev.file === now.file && prev.session === now.session;
      if (now.status === 'loading' || now.status === 'reloading') {
        return sameTarget ? prev : null;
      }
      if (now.status === 'idle') {
        return now.rejected && sameTarget ? prev : null;
      }
      return {
        file: now.file,
        session: now.session,
        value: now.value ?? null,
        error: now.error ?? null,
      };
    },
  });
  /** 現在の構成ファイルのダッシュボード定義が未確定（初回読み込み・ファイル切替・実行切替の待ち中）か。 */
  protected readonly dashboardPending = computed(
    () => this.configFile() !== null && !this.auth.rejected() && this.loaded() === null,
  );
  /** 現在のダッシュボード定義が確定しており、表示中グラフを背景保持へ登録してよいか。 */
  readonly retentionAllowed = computed(() => {
    if (this.configFile() === null) return true;
    const loaded = this.loaded();
    return loaded !== null && loaded.error === null && loaded.value !== null;
  });
  /** ファイルの様子（まだ読んでいなければ null）。 */
  protected readonly fileState = computed<
    | { kind: 'used'; path: string; modules: string[] }
    | { kind: 'missing' | 'errors'; path: string }
    | { kind: 'failed'; message: string }
    | null
  >(() => {
    const loaded = this.loaded();
    if (loaded?.error) return { kind: 'failed', message: errorMessage(loaded.error) };
    const response = loaded?.value;
    if (!response) return null;
    if (!response.found) return { kind: 'missing', path: response.path };
    if (!response.dashboard) return { kind: 'errors', path: response.path };
    // パネルは画面の中でトークンを持って動く: どのモジュールを読み込んだかを見せる
    return {
      kind: 'used',
      path: response.path,
      modules: response.dashboard.panels.map((p) => p.module),
    };
  });
  protected readonly fileErrors = computed(() => this.loaded()?.value?.errors ?? []);
  /** 選択中構成ファイルの `check.participants`（`simulation.yaml` 記載順）の participant 名一覧。 */
  private readonly participantOrder = computed(
    () =>
      this.variables
        .selectedCheck()
        ?.participants.map((p) => p.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0) ?? [],
  );
  /** `simulation.yaml` 記載順を優先し、含まれない接続先のみ接続順フォールバックとした peer 一覧。 */
  private readonly orderedPeers = computed(() =>
    orderPeersByParticipants(this.variables.catalogPeers(), this.participantOrder()),
  );
  /** Whether any displayed peer declares a writable `role: parameter` variable. */
  protected readonly hasParameters = computed(() =>
    this.orderedPeers().some((peer) =>
      peer.variables.some((v) => v.role === 'parameter' && v.writable),
    ),
  );
  /** Staged Step-0 parameter entries formatted for the summary bar. */
  protected readonly stagedEntries = computed(() =>
    [...this.variables.stagedParameters().entries()].map(([key, value]) => ({
      key,
      text: String(value),
    })),
  );
  /** 描くダッシュボード: ファイルがあればそのとおり、なければ変数の一覧から自動で（一覧が変わったときだけ作り直す）。 */
  protected readonly dashboard = computed(() => {
    const file = this.loaded()?.value?.dashboard;
    const peers = this.orderedPeers();
    return file
      ? fileDashboard(file, peers, monitoringTitle)
      : autoDashboard(peers, monitoringTitle);
  });
  /** ピルに並べる ECU の名前一覧。 */
  protected readonly ecuNames = computed(() =>
    collectEcuNames(this.orderedPeers(), this.dashboard()),
  );
  /** 選択中の ECU（null は「すべて」）。一覧から消えたら「すべて」へ戻す。 */
  protected readonly selectedEcu = linkedSignal<readonly string[], string | null>({
    source: this.ecuNames,
    computation: (names, previous) => {
      const current = previous?.value ?? null;
      return current !== null && names.includes(current) ? current : null;
    },
  });

  private readonly mappedNetworks = computed(() =>
    mappedBusNetworks(this.variables.selectedCheck()),
  );
  private readonly ecuFilteredDashboard = computed(() =>
    filterDashboardByPeer(this.dashboard(), this.selectedEcu()),
  );
  protected readonly filtered = computed(() =>
    filterDashboard(this.ecuFilteredDashboard(), this.query(), this.mappedNetworks()),
  );
  protected readonly total = computed(() => countItems(this.dashboard()));
  protected readonly shown = computed(() => countItems(this.filtered()));

  // Count the full catalog (including grouped bus controls) and repeated dashboard widgets.
  // Filtering a large page must not change its watch policy.
  readonly watchAll = computed(() => {
    const limit = 64;
    return (
      this.total() <= limit &&
      this.orderedPeers().reduce((sum, peer) => sum + peer.variables.length, 0) <= limit
    );
  });
  protected readonly omitted = computed(() => this.variables.omitted());

  private readonly denseGroups = computed(() => buildDenseGroups(this.orderedPeers()));
  protected readonly workbenchData = computed(() =>
    filterDenseGroups(this.denseGroups(), {
      selectedEcu: this.selectedEcu(),
      mappedNetworks: this.mappedNetworks(),
      query: this.query(),
      filter: this.workbenchFilter(),
      showMonitoring: this.showMonitoring(),
      pins: this.pins(),
      changed: this.changedKeys(),
    }),
  );

  protected readonly hasVariables = computed(
    () => this.total() > 0 || this.denseGroups().length > 0,
  );
  protected readonly displayTotal = computed(() =>
    this.viewMode() === 'workbench' ? this.workbenchData().total : this.total(),
  );
  protected readonly displayShown = computed(() =>
    this.viewMode() === 'workbench' ? this.workbenchData().shown : this.shown(),
  );
  protected readonly isFiltered = computed(() => {
    if (this.query().trim() !== '' || this.selectedEcu() !== null) return true;
    return (
      this.viewMode() === 'workbench' &&
      (this.workbenchFilter() !== 'all' ||
        (!this.showMonitoring() && this.workbenchData().counts.monitoring > 0))
    );
  });

  constructor() {
    this.lastSessionKey = this.sessionKey();
    effect(() => {
      this.syncSession(this.sessionKey());
    });
  }

  private syncSession(current: string | null): void {
    if (current === this.lastSessionKey) return;
    this.lastSessionKey = current;
    this.initialValues.clear();
    this.preBaselineDirty.clear();
    this.changedKeys.set(new Set());
  }

  protected reload(): void {
    if (this.auth.rejected()) return;
    this.reloads.update((n) => n + 1);
  }

  protected clearAllStagedParameters(): void {
    this.variables.clearStagedParameters();
  }

  protected clearStagedParameter(key: string): void {
    this.variables.clearStagedParameters([key]);
  }

  protected removeStagedLabel(key: string): string {
    return $localize`:@@variablesStagedRemove:${key}:name: の Step-0 予約を解除`;
  }

  protected setViewMode(mode: VariablesViewMode): void {
    if (this.viewMode() === mode) return;
    this.viewMode.set(mode);
    storeViewMode(this.window, mode);
  }

  protected setDensity(density: WorkbenchDensity): void {
    if (this.density() === density) return;
    this.density.set(density);
    storeDensity(this.window, density);
  }

  protected togglePin(key: string): void {
    this.pins.update((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      storePins(this.window, next);
      return next;
    });
  }

  protected recordObservation(event: DenseObservation): void {
    this.syncSession(untracked(this.sessionKey));
    const effective = event.pending ?? event.reading;
    if (
      event.reading === undefined &&
      event.pending === null &&
      (event.writeRejected || event.staging)
    ) {
      this.preBaselineDirty.delete(event.key);
    } else if (
      event.reading === undefined &&
      event.pending !== null &&
      !event.staging &&
      !this.initialValues.has(event.key)
    ) {
      this.preBaselineDirty.add(event.key);
    } else if (
      event.reading !== undefined &&
      !this.initialValues.has(event.key) &&
      !this.preBaselineDirty.has(event.key)
    ) {
      this.initialValues.set(event.key, event.reading);
    }

    const isChanged =
      this.preBaselineDirty.has(event.key) ||
      (effective !== undefined &&
        (this.initialValues.has(event.key)
          ? valuesDiffer(this.initialValues.get(event.key)!, effective)
          : event.pending !== null));

    const currentlyChanged = this.changedKeys().has(event.key);
    if (isChanged === currentlyChanged) return;
    this.changedKeys.update((current) => {
      const next = new Set(current);
      if (isChanged) next.add(event.key);
      else next.delete(event.key);
      return next;
    });
  }

  protected readonly notice = computed<Notice | null>(() => {
    if (this.auth.rejected()) {
      return {
        text: TOKEN_REJECTED_TEXT,
        english: null,
        tone: 'warn',
      };
    }
    if (this.server.connectionState() === 'closed') {
      return {
        text: $localize`サーバーとの接続が切れています。値は古いかもしれず、書けません。`,
        english: null,
        tone: 'warn',
      };
    }
    const status = this.variables.status();
    const reason = this.variables.reason();
    const session = this.server.session();
    // 書けるかどうかはランチャーが言う。client が読んだまま（launcherAnswer。部品の bind と同じ値）を写す
    const write = launcherAnswer(session?.launcherState ?? null, 'write').reason;
    switch (status) {
      case 'ready':
        // ready のまま理由があるのは、値の読み取りが失敗し続けているとき（出ている値は最後に読めたもの）
        if (reason !== null) {
          return {
            text: $localize`値を読めていません。出している値は最後に読めたもので、古いかもしれません:`,
            english: reason,
            tone: 'warn',
          };
        }
        if (write) {
          const line = launcherWriteText(write);
          return line.english
            ? { text: '', english: line.text, tone: 'info' }
            : { text: line.text, english: null, tone: 'info' };
        }
        if (this.time.beforeStart()) {
          return {
            text: $localize`:@@variablesBeforeStartNotice:最初のステップの前で止まっています。ここで書いた値（パラメーターを含む）は、時刻 0 のステップで反映されます。上部のバーからステップ送りや再開ができます。`,
            english: null,
            tone: 'info',
          };
        }
        if (this.time.paused()) {
          if (isRunActive(session) && !session!.result && isScenarioHandedOver(session)) {
            const overAtMs =
              session!.scenario?.overAtMs ?? session!.launcherState?.scenario_over_at_ms ?? null;
            const base =
              overAtMs !== null
                ? $localize`:@@variablesHandoverPausedAtNotice:シナリオは ${overAtMs}:ms: ms で完了し、手動操作のため一時停止しています。変数を書き換えて、上部のバーからステップ送りや再開ができます。`
                : $localize`:@@variablesHandoverPausedNotice:シナリオが完了し、手動操作のため一時停止しています。変数を書き換えて、上部のバーからステップ送りや再開ができます。`;
            const speedControl = this.time.controls().speed;
            const canSwitchTo1x = speedControl.ok && 1 >= speedControl.min && 1 <= speedControl.max;
            const text =
              this.time.speed() === 'max' && canSwitchTo1x
                ? $localize`:@@variablesNoticeJoin:${base}:first:${$localize`:@@variablesHandoverMaxSpeedNote:目標速度が最速 (Max) のままです。実時間で観察する場合は、再開前に上部のバーで 1x に変更してください。`}:second:`
                : base;
            return {
              text,
              english: null,
              tone: 'info',
            };
          }
          return {
            text: $localize`:@@variablesPausedNotice:一時停止しています。値は止まっている時刻のものです。上部のバーからステップ送りや再開ができます。`,
            english: null,
            tone: 'info',
          };
        }
        if (isRunActive(session) && !session!.result && isScenarioHandedOver(session)) {
          return {
            text: $localize`シナリオ完了後、手動操作で実行中です。変数を書き換えられます。`,
            english: null,
            tone: 'info',
          };
        }
        return null;
      case 'ended':
        if (this.variables.isShowingOtherConfig()) return null;
        return {
          text: $localize`実行は終わりました。最後に読めた値を出しています。書くことはできません。`,
          english: reason,
          tone: 'info',
        };
      case 'connecting':
        return {
          text: $localize`ランチャーにつないでいます。`,
          english: reason,
          tone: 'info',
        };
      case 'failed':
        return {
          text: $localize`ランチャーにつながらないので、変数を読み書きできません:`,
          english: reason,
          tone: 'warn',
        };
      default:
        // 実行がない、またはこの実行の変数の状態をまだ聞いていない（unknown）。知らない状態も準備完了として扱わない
        return null;
    }
  });
}
