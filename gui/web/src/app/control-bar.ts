import { Component, DOCUMENT, computed, effect, inject } from '@angular/core';
import { RunTarget, Speed, isRunActive, isScenarioHandedOver } from '@vehicle-sil/gui-client';
import { MeasurePipe, formatMeasure } from './core/format/measure-pipe';
import { numberText } from './core/format/number-text';
import { ANSWER_TIMEOUT } from './core/session/gui-client';
import { RunCommands, applyScenarioDraftToIntent } from './core/session/run-commands';
import { ServerConnection } from './core/session/server-connection';
import { ServerInfo } from './core/session/server-info';
import { SimulationTime } from './core/session/simulation-time';
import { settledAfter } from './core/streams/stream-signals';
import { failureLine } from './run/labels';
import { ACTION_GUARD, computeRunOutcome, stopRequestsOf } from './run/run-outcome';
import { WAITING_TEXT, controlLine, reasonText } from './widgets/control-labels';

export interface SpeedPreset {
  readonly id: string;
  readonly value: number | 'max';
  readonly label: string;
}

export const SPEED_PRESETS: readonly SpeedPreset[] = [
  { id: '0.5', value: 0.5, label: '0.5x' },
  { id: '1', value: 1, label: '1x' },
  { id: '2', value: 2, label: '2x' },
  { id: '5', value: 5, label: '5x' },
  { id: 'max', value: 'max', label: 'Max' },
];

/**
 * Tier 2 persistent simulation control, telemetry, and status bar.
 * Single authoritative home for Start, Stop, Pause, Resume, Step, Target speed,
 * Virtual time, Actual speed, Lag, and Outcome pill across all routes.
 */
@Component({
  selector: 'app-control-bar',
  imports: [MeasurePipe],
  template: `
    <div
      class="control-bar"
      data-testid="control-bar"
      role="region"
      aria-label="シミュレーション制御"
      i18n-aria-label
    >
      <div class="control-bar-inner">
        @let target = time.target();
        <div
          class="transport-section"
          role="group"
          data-testid="header-transport-group"
          [attr.aria-label]="transportLabel"
        >
          <select
            class="header-scenario-select f-sel"
            data-testid="header-scenario"
            [attr.aria-label]="scenarioModeLabel"
            [attr.title]="headerScenarioTitle()"
            [disabled]="scenarioSelectDisabled()"
            (change)="onHeaderScenarioChange($event)"
          >
            <option value="" [selected]="selectedHeaderScenario() === ''">
              {{ freeRunLabel }}
            </option>
            @for (entry of availableScenarios(); track entry.path) {
              <option [value]="entry.path" [selected]="selectedHeaderScenario() === entry.path">
                {{ entry.title ? entry.name + ' — ' + entry.title : entry.name }}
              </option>
            }
          </select>

          <button
            type="button"
            class="exec-btn exec-primary"
            data-testid="start"
            [attr.data-armed]="startArmed()"
            [attr.aria-disabled]="startArmed() ? null : 'true'"
            [attr.aria-describedby]="startDescribedBy()"
            [attr.title]="startBlocked() ?? startLabel"
            (click)="pressStart()"
          >
            <span class="btn-mark" aria-hidden="true">▶</span>
            <span>{{ startLabel }}</span>
          </button>

          <button
            type="button"
            class="exec-btn exec-danger"
            data-testid="stop"
            [attr.data-armed]="stopArmed()"
            [attr.aria-disabled]="stopArmed() ? null : 'true'"
            [attr.aria-describedby]="stopBlocked() === null ? null : 'run-outcome'"
            [attr.title]="stopBlocked() ?? stopText()"
            (click)="pressStop()"
          >
            <span class="btn-mark" aria-hidden="true">■</span>
            <span>{{ stopText() }}</span>
          </button>

          <button
            type="button"
            class="transport-btn"
            data-testid="pause"
            [attr.aria-disabled]="time.controls().pause.ok ? null : 'true'"
            [attr.aria-describedby]="pauseWhy() ? 'header-pause-why' : null"
            [attr.aria-label]="pauseLabel"
            [attr.title]="pauseWhy()?.text ?? pauseLabel"
            (click)="pause(target)"
          >
            <span class="btn-mark" aria-hidden="true">‖</span>
            <span class="btn-label">{{ pauseLabel }}</span>
          </button>

          <button
            type="button"
            class="transport-btn"
            data-testid="resume"
            [attr.aria-disabled]="time.controls().resume.ok ? null : 'true'"
            [attr.aria-describedby]="resumeWhy() ? 'header-resume-why' : null"
            [attr.aria-label]="resumeLabel"
            [attr.title]="resumeWhy()?.text ?? resumeLabel"
            (click)="resume(target)"
          >
            <span class="btn-mark" aria-hidden="true">▶</span>
            <span class="btn-label">{{ resumeLabel }}</span>
          </button>

          @if (showHandoverSpeedWarn()) {
            <span class="handover-warn" data-testid="header-handover-speed-warn" role="status">
              <span aria-hidden="true">⚠</span>
              <span class="handover-warn-text" i18n="@@headerHandoverSpeedWarn">最速のまま</span>
              <button
                type="button"
                class="handover-speed-btn"
                data-testid="header-handover-speed-1x"
                [attr.aria-label]="switchTo1xLabel"
                (click)="selectSpeed(1, target)"
                i18n="@@headerHandoverSpeed1x"
              >
                1x に変更
              </button>
            </span>
          }

          <form class="step-form" (submit)="sendStep($event, target)">
            <span class="step-field" [attr.data-invalid]="stepMs() === null">
              <input
                #stepInput
                type="text"
                inputmode="numeric"
                autocomplete="off"
                class="step-input pw-mono"
                data-testid="header-step-ms"
                [value]="time.stepText()"
                [attr.aria-label]="stepMsLabel"
                [attr.aria-invalid]="stepMs() === null"
                [attr.title]="stepMs() === null ? stepError() : stepMsLabel"
                (input)="time.stepText.set(stepInput.value)"
              />
              <span class="step-unit pw-mono" aria-hidden="true">{{ stepUnit }}</span>
            </span>
            <button
              type="submit"
              class="transport-btn"
              data-testid="header-step"
              [disabled]="!canStep()"
              [attr.aria-label]="stepLabel"
              [attr.title]="stepLabel"
            >
              <span class="btn-mark" aria-hidden="true">⇥</span>
              <span class="btn-label">{{ stepLabel }}</span>
            </button>
          </form>

          <span class="sr-only" id="header-start-why">{{ startBlocked() }}</span>
          <span
            class="sr-only"
            id="header-pause-why"
            [attr.lang]="pauseWhy()?.english ? 'en' : null"
            >{{ pauseWhy()?.text }}</span
          >
          <span
            class="sr-only"
            id="header-resume-why"
            [attr.lang]="resumeWhy()?.english ? 'en' : null"
            >{{ resumeWhy()?.text }}</span
          >
        </div>

        <div class="speed-section">
          <div
            class="speed-segmented"
            role="group"
            data-testid="header-speed-group"
            [attr.aria-label]="targetSpeedLabel"
          >
            <span class="bar-label speed-label" i18n>目標速度</span>
            @for (preset of speedPresets; track preset.id) {
              <button
                type="button"
                class="speed-btn"
                [attr.data-testid]="'header-speed-' + preset.id"
                [attr.aria-pressed]="isSpeedSelected(preset.value)"
                [disabled]="!isSpeedEnabled(preset.value)"
                (click)="selectSpeed(preset.value, target)"
              >
                {{ preset.label }}
              </button>
            }
          </div>
        </div>

        <div class="telemetry-section">
          <div class="telemetry-item" data-testid="header-actual-speed">
            <span class="bar-label" i18n>実速度</span>
            <span class="telemetry-value pw-mono">{{ actualSpeedText() }}</span>
          </div>

          <div class="telemetry-item" data-testid="header-lag" [attr.data-behind]="isBehind()">
            <span class="bar-label" i18n>遅延</span>
            <span class="telemetry-value pw-mono">
              @if (lagMs() !== null) {
                @if (isBehind()) {
                  <span class="warn-mark" aria-hidden="true">⚠</span>
                }
                <ng-container i18n>{{ lagMs() }} ms</ng-container>
              } @else {
                —
              }
            </span>
          </div>

          <div class="telemetry-item" data-testid="header-sim-time">
            <span class="bar-label" i18n>仮想時刻</span>
            <span class="telemetry-value pw-mono">
              @if (simSeconds() !== null) {
                <span data-testid="sim-time" i18n>{{ simSeconds() | measure: 3 }} s</span>
                @if (timeOmitted(); as omittedText) {
                  <span
                    class="omitted"
                    role="img"
                    [attr.aria-label]="omittedText"
                    [title]="omittedText"
                    >※</span
                  >
                }
              } @else {
                —
              }
            </span>
          </div>
        </div>

        <div
          id="run-outcome"
          class="status-pill"
          role="status"
          tabindex="0"
          data-testid="outcome"
          [attr.data-tone]="outcome().tone"
          [attr.title]="outcomeFullText()"
        >
          <span class="pill-mark" aria-hidden="true">{{ outcomeGlyph() }}</span><span
            class="sr-only"
            >{{ outcome().before
            }}<span [attr.lang]="outcome().english ? 'en' : null">{{ outcome().text }}</span
            >{{ outcome().after }}</span
          ><span class="status-tooltip" aria-hidden="true">{{ outcomeFullText() }}</span>
        </div>
      </div>
    </div>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
    }

    .sr-only {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .control-bar {
      background: var(--pw-surface);
      color: var(--pw-text);
      border-block-end: 1px solid var(--pw-border);
      padding: 6px var(--app-gutter);
      min-inline-size: 0;
    }

    .control-bar-inner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 12px;
      max-inline-size: var(--app-content-max);
      margin-inline: auto;
      min-inline-size: 0;
    }

    .transport-section,
    .speed-section,
    .telemetry-section {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      min-inline-size: 0;
      max-inline-size: 100%;
    }

    .exec-btn,
    .transport-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2);
      color: var(--pw-text);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1;
      padding: 4px 9px;
      min-block-size: 27px;
      cursor: pointer;
      white-space: nowrap;
      transition:
        opacity 150ms ease-out,
        background-color 120ms ease,
        border-color 120ms ease;
    }

    .exec-btn:hover:not(:disabled):not([aria-disabled='true']),
    .transport-btn:hover:not(:disabled):not([aria-disabled='true']),
    .header-scenario-select:hover:not(:disabled) {
      background-color: var(--pw-surface-muted);
    }

    .exec-primary {
      background: var(--pw-accent);
      border-color: var(--pw-accent);
      color: var(--pw-on-accent);
    }

    .exec-primary:hover:not([aria-disabled='true']) {
      background: var(--pw-accent);
      filter: brightness(1.07);
    }

    .exec-danger:not([aria-disabled='true']) {
      color: var(--pw-error);
      border-color: var(--pw-error-border);
      background: var(--pw-error-soft);
    }

    .exec-danger:hover:not([aria-disabled='true']) {
      background: var(--pw-error-soft);
      border-color: var(--pw-error);
    }

    .exec-btn[aria-disabled='true'],
    .transport-btn:disabled,
    .transport-btn[aria-disabled='true'],
    .header-scenario-select:disabled,
    .speed-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .exec-btn:focus-visible,
    .transport-btn:focus-visible,
    .header-scenario-select:focus-visible,
    .handover-speed-btn:focus-visible,
    .speed-btn:focus-visible,
    .status-pill:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: -2px;
    }

    .header-scenario-select {
      appearance: none;
      block-size: 27px;
      inline-size: 10rem;
      max-inline-size: 10rem;
      padding: 0 22px 0 8px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2) var(--pw-select-chevron) no-repeat right 7px center / 10px 7px;
      color: var(--pw-text);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 600;
      text-overflow: ellipsis;
      cursor: pointer;
    }

    .header-scenario-select option {
      background: var(--pw-surface-2);
      color: var(--pw-text);
    }

    [dir='rtl'] .header-scenario-select {
      padding: 0 8px 0 22px;
      background-position: left 7px center;
    }

    .btn-mark,
    .pill-mark {
      font-size: 0.7rem;
      line-height: 1;
    }

    .step-form {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin: 0;
      max-inline-size: 100%;
    }

    .step-field {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2);
      padding: 0 6px;
      min-block-size: 27px;
      box-sizing: border-box;
    }

    .step-field[data-invalid='true'] {
      border-color: var(--pw-error);
    }

    .step-field:focus-within {
      outline: 2px solid var(--pw-accent);
      outline-offset: -1px;
    }

    .step-input {
      inline-size: 4.5ch;
      min-inline-size: 3.5ch;
      border: 0;
      background: transparent;
      color: var(--pw-text);
      font-size: 0.75rem;
      font-weight: 600;
      text-align: end;
      padding: 0;
      outline: none;
    }

    .step-unit {
      font-size: 0.7rem;
      color: var(--pw-text-muted);
      user-select: none;
    }

    .handover-warn {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      padding: 2px 6px;
      border-radius: 999px;
      border: 1px solid var(--pw-warn);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 1.2;
      max-inline-size: 100%;
    }

    .handover-speed-btn {
      appearance: none;
      border: 1px solid var(--pw-warn);
      border-radius: 999px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font-size: 0.7rem;
      font-weight: 600;
      line-height: 1.2;
      padding: 2px 7px;
      cursor: pointer;
      white-space: nowrap;
    }

    .handover-speed-btn:hover {
      background: var(--pw-surface-muted);
    }

    .speed-segmented {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      gap: 2px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2);
      max-inline-size: 100%;
    }

    .speed-label {
      padding-inline: 6px;
      white-space: nowrap;
    }

    .speed-btn {
      appearance: none;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--pw-text-muted);
      font-family: var(--app-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 1.25;
      padding: 3px 8px;
      min-block-size: 22px;
      cursor: pointer;
      white-space: nowrap;
    }

    .speed-btn:hover:not(:disabled) {
      background: var(--pw-surface-muted);
      color: var(--pw-text);
    }

    .speed-btn[aria-pressed='true'] {
      background: var(--pw-accent);
      color: var(--pw-on-accent);
    }

    .telemetry-item {
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 5px;
      border: 1px solid var(--pw-border);
      background: var(--pw-surface-2);
      white-space: nowrap;
    }

    .bar-label {
      font-size: 0.6875rem;
      font-weight: 600;
      color: var(--pw-text-muted);
      letter-spacing: 0.01em;
    }

    .telemetry-value {
      font-size: 0.75rem;
      font-weight: 700;
      color: var(--pw-text);
      text-align: end;
    }

    [data-testid='header-actual-speed'] .telemetry-value,
    [data-testid='header-lag'] .telemetry-value {
      min-inline-size: 5ch;
    }

    [data-testid='header-sim-time'] .telemetry-value {
      min-inline-size: 7ch;
    }

    .telemetry-item[data-behind='true'] {
      border-color: var(--pw-error-border);
      background: var(--pw-error-soft);
    }

    .telemetry-item[data-behind='true'] .telemetry-value {
      color: var(--pw-error);
    }

    .warn-mark,
    .omitted {
      margin-inline-start: 3px;
    }

    .status-pill {
      --pill-bg: var(--pw-surface-2);
      --pill-fg: var(--pw-text-muted);
      --pill-bd: var(--pw-border);
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      inline-size: 28px;
      block-size: 27px;
      margin-inline-start: auto;
      padding: 0;
      border-radius: 999px;
      border: 1px solid var(--pill-bd);
      background: var(--pill-bg);
      color: var(--pill-fg);
      font-size: 0.78rem;
      font-weight: 700;
      line-height: 1;
      cursor: default;
    }

    .status-tooltip {
      display: none;
      position: absolute;
      top: calc(100% + 6px);
      inset-inline-end: 0;
      z-index: 50;
      pointer-events: none;
      background: var(--pw-surface-raised, var(--pw-surface));
      color: var(--pw-text);
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      padding: 5px 9px;
      box-shadow: var(--pw-shadow-md);
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 1.35;
      white-space: normal;
      inline-size: max-content;
      max-inline-size: min(26rem, 80vw);
      text-align: start;
    }

    .status-pill:hover .status-tooltip,
    .status-pill:focus-visible .status-tooltip {
      display: block;
    }

    .status-pill[data-tone='good'] {
      --pill-bg: var(--pw-ok-soft);
      --pill-fg: var(--pw-ok);
      --pill-bd: var(--pw-ok-border);
    }

    .status-pill[data-tone='active'] {
      --pill-bg: var(--pw-accent-soft);
      --pill-fg: var(--pw-accent-ink);
      --pill-bd: var(--pw-accent);
    }

    .status-pill[data-tone='warn'] {
      --pill-bg: var(--pw-warn-soft);
      --pill-fg: var(--pw-warn);
      --pill-bd: var(--pw-warn-border);
    }

    .status-pill[data-tone='bad'] {
      --pill-bg: var(--pw-error-soft);
      --pill-fg: var(--pw-error);
      --pill-bd: var(--pw-error-border);
    }

    :host-context([data-width='compact']) .speed-label,
    :host-context([data-width='compact']) .transport-btn .btn-label {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    :host-context([data-width='compact']) .transport-btn {
      padding: 4px 7px;
      min-inline-size: 28px;
      justify-content: center;
      gap: 0;
    }

    :host-context([data-width='compact']) .control-bar-inner {
      gap: 5px;
    }

    :host-context([data-width='compact']) .speed-btn {
      padding: 3px 6px;
    }

    :host-context([data-width='compact']) .status-pill {
      margin-inline-start: 0;
    }

    @media (forced-colors: active) {
      .exec-primary:not([aria-disabled='true']),
      .speed-btn[aria-pressed='true'] {
        background: Highlight;
        color: HighlightText;
      }

      .status-pill,
      .status-tooltip,
      .header-scenario-select,
      .exec-btn,
      .transport-btn,
      .handover-warn,
      .handover-speed-btn {
        border: 1px solid CanvasText;
      }
    }
  `,
})
export class ControlBar {
  private readonly document = inject(DOCUMENT);
  protected readonly time = inject(SimulationTime);
  protected readonly runCommands = inject(RunCommands);
  private readonly server = inject(ServerConnection);
  private readonly info = inject(ServerInfo, { optional: true });
  private readonly guardMs = inject(ACTION_GUARD);

  protected readonly speedPresets = SPEED_PRESETS;
  protected readonly stepUnit = 'ms';
  protected readonly startLabel = $localize`開始`;
  protected readonly freeRunLabel = $localize`:@@headerScenarioFreeRun:フリーラン`;
  protected readonly scenarioModeLabel = $localize`:@@headerScenarioModeAria:実行モード・シナリオ`;
  protected readonly targetSpeedLabel = $localize`目標速度`;
  protected readonly transportLabel = $localize`:@@headerTransportGroup:シミュレーション操作`;
  protected readonly pauseLabel = $localize`:@@headerPause:一時停止`;
  protected readonly resumeLabel = $localize`:@@headerResume:再開`;
  protected readonly stepLabel = $localize`:@@headerStep:ステップ`;
  protected readonly stepMsLabel = $localize`:@@headerStepMsLabel:ステップ送りの量（ms）`;
  protected readonly stopLabel = $localize`:@@headerStop:停止`;
  protected readonly switchTo1xLabel = $localize`:@@headerHandoverSpeed1xAria:目標速度を 1x に変更`;

  private readonly speedRange = computed(() => {
    const infoLimits = this.info?.app.hasValue() ? this.info.app.value().limits : null;
    const ctrl = this.time.controls().speed;
    return {
      min: infoLimits?.speed_min ?? ctrl.min ?? 0.000001,
      max: infoLimits?.speed_max ?? ctrl.max ?? 1000000,
      defaultSpeed: (infoLimits?.speed_default ?? 1) as Speed,
    };
  });

  private loadingScenariosFor: string | null = null;
  private attemptedScenariosFor: string | null = null;

  constructor() {
    effect(() => {
      const target = this.launchTarget();
      const file = target.file;
      if (this.attemptedScenariosFor !== file) this.attemptedScenariosFor = null;
      if (!this.info || !file) return;
      if (this.runCommands.scenarioOptions?.()?.file === file) {
        this.attemptedScenariosFor = file;
        return;
      }
      if (this.runCommands.runPageActive?.() || target.onRunPage) return;
      if (this.loadingScenariosFor === file || this.attemptedScenariosFor === file) return;
      this.loadingScenariosFor = file;
      void this.info
        .scenarios(file)
        .then((list) => {
          if (this.loadingScenariosFor === file) this.loadingScenariosFor = null;
          this.attemptedScenariosFor = file;
          if (this.launchTarget().file === file) {
            this.runCommands.setScenarioOptions?.({ file, scenarios: list.scenarios });
          }
        })
        .catch(() => {
          if (this.loadingScenariosFor === file) this.loadingScenariosFor = null;
          this.attemptedScenariosFor = file;
        });
    });
  }

  private readonly launchTarget = computed(() => {
    const draft = this.runCommands.launchDraft?.() ?? null;
    const initialFile = this.info?.app.hasValue() ? this.info.app.value().initial_file : null;
    const file = draft ? draft.file : (this.runCommands.status().file ?? initialFile);
    const session = this.server.session();
    const baseIntent = draft
      ? draft.intent
      : session?.file === file && session?.intent
        ? { ...session.intent }
        : {};
    const draftSpeed = this.runCommands.draftSpeed?.();
    let intent =
      draftSpeed !== undefined && baseIntent.speed === undefined
        ? { ...baseIntent, speed: draftSpeed }
        : baseIntent;
    const draftScenario = this.runCommands.draftScenario?.();
    intent = applyScenarioDraftToIntent(intent, draftScenario);
    const sessionDiffersOffRunPage =
      session !== null &&
      !isRunActive(session) &&
      this.runCommands.status().run !== 'starting' &&
      draftScenario !== undefined &&
      (session.file !== file || (session.scenario?.file ?? null) !== (intent.scenario ?? null));
    return {
      file,
      intent,
      hasDraftOrServerFile: draft !== null || file !== null || !this.info,
      pageBlocked: draft?.pageBlocked ?? false,
      blockedReason: draft?.blockedReason ?? null,
      otherSelection: (draft?.otherSelection ?? false) || sessionDiffersOffRunPage,
      onRunPage: draft?.onRunPage ?? false,
    };
  });

  protected readonly availableScenarios = computed(() => {
    const file = this.launchTarget().file;
    const options = this.runCommands.scenarioOptions?.() ?? null;
    return file !== null && options?.file === file ? options.scenarios : [];
  });

  protected readonly selectedHeaderScenario = computed(() => {
    const chosen = this.launchTarget().intent.scenario ?? null;
    if (!chosen) return '';
    return this.availableScenarios().some((entry) => entry.path === chosen) ? chosen : '';
  });

  protected readonly scenarioSelectDisabled = computed(
    () =>
      this.launchTarget().file === null || this.timeButtonsShown() || this.runCommands.starting(),
  );

  protected readonly headerScenarioTitle = computed(() => {
    const selected = this.selectedHeaderScenario();
    if (!selected) return this.freeRunLabel;
    const entry = this.availableScenarios().find((item) => item.path === selected);
    return entry?.title ? `${entry.name} — ${entry.title}` : (entry?.name ?? selected);
  });

  protected readonly timeButtonsShown = computed(() => {
    if (this.runCommands.starting()) return true;
    const session = this.server.session();
    if (session) return isRunActive(session) && !session.result;
    const run = this.runCommands.status().run;
    return (
      run === 'starting' ||
      run === 'waiting' ||
      run === 'running' ||
      run === 'paused' ||
      run === 'stopping'
    );
  });

  private readonly stopRequestCount = computed(() =>
    stopRequestsOf(this.server.session(), this.runCommands.controls(), this.runCommands.starting()),
  );

  protected readonly stopInProgress = computed(
    () =>
      (this.timeButtonsShown() || this.runCommands.starting()) &&
      (this.stopRequestCount() >= 1 ||
        (this.runCommands.stopping?.() ?? null) !== null ||
        (this.runCommands.stopWhileStarting?.() ?? false)),
  );

  protected readonly stopApplies = computed(
    () => isRunActive(this.server.session()) || this.runCommands.starting(),
  );

  protected readonly startBlocked = computed<string | null>(() => {
    const control = this.runCommands.controls().start;
    if (control.reason) return reasonText('start', control.reason);
    const target = this.launchTarget();
    if (target.pageBlocked) return target.blockedReason ?? $localize`設定を確認してください。`;
    if (target.file === null && target.hasDraftOrServerFile && this.info) {
      return $localize`実行の画面で構成ファイルを選んでください。`;
    }
    return null;
  });

  protected readonly stopBlocked = computed<string | null>(() => {
    const reason = this.runCommands.controls().stop.reason;
    return reason ? reasonText('stop', reason) : null;
  });

  protected readonly startArmed = settledAfter(
    computed(() => this.startBlocked() === null),
    this.guardMs,
  );
  protected readonly stopArmed = settledAfter(
    computed(() => this.stopBlocked() === null),
    this.guardMs,
  );

  protected readonly startDescribedBy = computed(() => {
    if (this.startBlocked() === null) return null;
    if (this.stopApplies()) return 'run-outcome';
    return this.launchTarget().onRunPage ? 'run-reason' : 'header-start-why';
  });

  protected readonly stopText = computed(() =>
    this.stopInProgress() ? $localize`止めています…` : this.stopLabel,
  );

  protected readonly pauseWhy = computed(() => this.timeWhy('pause'));
  protected readonly resumeWhy = computed(() => this.timeWhy('resume'));

  protected readonly stepMs = computed(() => {
    const text = numberText(this.time.stepText());
    const ms = Number(text);
    const { min_ms, max_ms } = this.time.controls().step;
    return /^\d+$/.test(text) && ms >= min_ms && ms <= max_ms ? ms : null;
  });

  protected readonly stepError = computed(() => {
    const { min_ms, max_ms } = this.time.controls().step;
    return $localize`ステップ送りの量は ${min_ms}:min: から ${max_ms}:max: までの整数（ミリ秒）にしてください。`;
  });

  protected readonly canStep = computed(
    () => this.time.controls().step.ok && this.stepMs() !== null,
  );

  protected readonly showHandoverSpeedWarn = computed(() => {
    const session = this.server.session();
    return (
      isRunActive(session) &&
      !session!.result &&
      isScenarioHandedOver(session) &&
      this.time.paused() === true &&
      this.time.speed() === 'max' &&
      this.isSpeedEnabled(1)
    );
  });

  protected readonly simSeconds = computed(() => {
    const ms = this.time.simMs();
    return ms === null ? null : ms / 1000;
  });

  protected readonly timeOmitted = computed(() => {
    const fields = this.server.session()?.time?.omittedFields ?? [];
    return fields.length === 0 ? null : $localize`時刻の補足欄の一部を省いています`;
  });

  protected readonly actualSpeedText = computed(() => {
    const value = this.time.actualSpeed();
    return value === null ? '—' : `${formatMeasure(value, 2)}x`;
  });

  protected readonly lagMs = computed(() =>
    this.time.paced() || this.time.behind() ? (this.time.lateness()?.lateMs ?? null) : null,
  );
  protected readonly isBehind = this.time.behind;

  protected readonly outcome = computed(() =>
    computeRunOutcome({
      connection: this.server.connectionState(),
      status: this.runCommands.status(),
      session: this.server.session(),
      controls: this.runCommands.controls(),
      starting: this.runCommands.starting(),
      stopWhileStarting: this.runCommands.stopWhileStarting?.() ?? false,
      paused: this.time.paused(),
      otherSelection: this.launchTarget().otherSelection,
    }),
  );

  protected readonly outcomeFullText = computed(() => {
    const o = this.outcome();
    return `${o.before ?? ''}${o.text}${o.after ?? ''}`;
  });

  protected readonly outcomeGlyph = computed(() => {
    const { mark, tone } = this.outcome();
    if (mark) return mark;
    return tone === 'active' || tone === 'good' || tone === 'warn' || tone === 'bad' ? '●' : '○';
  });

  private timeWhy(op: 'pause' | 'resume'): { text: string; english: boolean } | null {
    if (this.time.waiting?.()) return { text: WAITING_TEXT, english: false };
    const failure = failureLine(
      this.time.failure?.() ?? null,
      this.time.answerTimeoutMs ?? ANSWER_TIMEOUT,
    );
    if (failure) return failure;
    return controlLine(op, this.time.controls()[op]);
  }

  protected onHeaderScenarioChange(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.runCommands.setDraftScenario?.(value === '' ? null : value);
  }

  protected pressStart(): void {
    if (this.startBlocked() !== null || !this.startArmed()) return;
    const { file, intent } = this.launchTarget();
    if (file === null) return;
    this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    this.runCommands.start(intent, file);
  }

  protected pressStop(): void {
    if (this.stopBlocked() === null && this.stopArmed()) this.runCommands.stop();
  }

  protected isSpeedSelected(value: number | 'max'): boolean {
    if (this.timeButtonsShown()) return this.time.speed() === value;
    const draft = this.runCommands.draftSpeed?.();
    if (draft !== undefined) return draft === value;
    const draftIntentSpeed = this.runCommands.launchDraft?.()?.intent.speed;
    if (draftIntentSpeed !== undefined) return draftIntentSpeed === value;
    return (this.server.session()?.speed ?? this.speedRange().defaultSpeed) === value;
  }

  protected isSpeedEnabled(value: number | 'max'): boolean {
    if (!this.timeButtonsShown()) {
      if (this.runCommands.status().link !== 'online' || this.runCommands.starting()) return false;
      if (value === 'max') return true;
      const { min, max } = this.speedRange();
      return value >= min && value <= max;
    }
    const control = this.time.controls().speed;
    if (!control.ok) return false;
    if (value === 'max') return control.fastest;
    return value >= control.min && value <= control.max;
  }

  protected selectSpeed(
    value: number | 'max',
    target: RunTarget | null = this.time.target(),
  ): void {
    if (!this.isSpeedEnabled(value)) return;
    if (!this.timeButtonsShown()) {
      this.runCommands.setDraftSpeed?.(value);
      return;
    }
    void this.time.setSpeed(value, target);
  }

  protected pause(target: RunTarget | null): void {
    if (this.time.controls().pause.ok) void this.time.pause(target);
  }

  protected resume(target: RunTarget | null): void {
    if (this.time.controls().resume.ok) void this.time.resume(target);
  }

  protected sendStep(event: Event, target: RunTarget | null): void {
    event.preventDefault();
    const ms = this.stepMs();
    if (ms !== null && this.canStep()) void this.time.step(ms, target);
  }
}
