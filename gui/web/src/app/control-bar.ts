import { Component, computed, inject } from '@angular/core';
import { MeasurePipe, formatMeasure } from './core/format/measure-pipe';
import { RunCommands } from './core/session/run-commands';
import { ServerConnection } from './core/session/server-connection';
import { DEFAULT_STEP_MS, SimulationTime } from './core/session/simulation-time';
import { TONE_MARKS, cutShort, resultTone } from './run/labels';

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

export type RunPillTone = 'muted' | 'active' | 'running' | 'good' | 'warn' | 'bad';

export interface RunPill {
  readonly tone: RunPillTone;
  readonly mark: string;
  readonly text: string;
}

/**
 * Tier 2 persistent simulation control and telemetry bar.
 * Reads live state from the root SimulationTime, RunCommands, and ServerConnection singletons.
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
        <div class="ctrl-group">
          <div class="exec-group" role="group" [attr.aria-label]="execGroupLabel">
            <button
              type="button"
              class="exec-btn exec-primary"
              data-testid="header-start"
              [disabled]="!canStartOrResume()"
              (click)="startOrResume()"
            >
              <span class="exec-mark" aria-hidden="true">▶</span>
              <span>{{ startOrResumeLabel() }}</span>
            </button>
            <button
              type="button"
              class="exec-btn"
              data-testid="header-pause"
              [disabled]="!canPause()"
              (click)="pause()"
            >
              <span class="exec-mark" aria-hidden="true">⏸</span>
              <span>{{ pauseLabel }}</span>
            </button>
            <button
              type="button"
              class="exec-btn"
              data-testid="header-step"
              [disabled]="!canStep()"
              (click)="stepOnce()"
            >
              <span class="exec-mark" aria-hidden="true">⏭</span>
              <span>{{ stepLabel }}</span>
            </button>
            <button
              type="button"
              class="exec-btn exec-danger"
              data-testid="header-stop"
              [disabled]="!canStop()"
              (click)="stop()"
            >
              <span class="exec-mark" aria-hidden="true">■</span>
              <span>{{ stopLabel }}</span>
            </button>
          </div>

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
                (click)="selectSpeed(preset.value)"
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
                <ng-container i18n>{{ simSeconds() | measure: 3 }} s</ng-container>
              } @else {
                —
              }
            </span>
          </div>
        </div>

        <div class="status-pill" data-testid="header-run-status" [attr.data-tone]="runPill().tone">
          <span class="pill-mark" aria-hidden="true">{{ runPill().mark }}</span>
          <span class="pill-text">{{ runPill().text }}</span>
        </div>
      </div>
    </div>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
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
      justify-content: space-between;
      gap: 6px 12px;
      max-inline-size: var(--app-content-max);
      margin-inline: auto;
      min-inline-size: 0;
    }

    .ctrl-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 8px;
      min-inline-size: 0;
      max-inline-size: 100%;
    }

    .exec-group {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      max-inline-size: 100%;
    }

    .exec-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-block-size: 28px;
      padding: 4px 10px;
      border: 1px solid var(--pw-border);
      border-radius: 5px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 500;
      line-height: 1.25;
      cursor: pointer;
      white-space: nowrap;
      transition:
        background-color 120ms ease,
        border-color 120ms ease,
        opacity 120ms ease;
    }

    .exec-btn:hover:not(:disabled) {
      background: var(--pw-surface-2);
    }

    .exec-primary {
      background: var(--pw-accent);
      border-color: var(--pw-accent);
      color: var(--pw-on-accent);
      font-weight: 600;
    }

    .exec-primary:hover:not(:disabled) {
      background: var(--pw-accent);
      filter: brightness(1.07);
    }

    .exec-danger:not(:disabled) {
      color: var(--pw-error);
      border-color: var(--pw-error-border);
      background: var(--pw-error-soft);
    }

    .exec-danger:hover:not(:disabled) {
      background: var(--pw-error-soft);
      border-color: var(--pw-error);
    }

    .exec-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .exec-btn:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 2px;
    }

    .exec-mark {
      font-size: 0.6875rem;
      line-height: 1;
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

    .speed-btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }

    .speed-btn:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: -2px;
    }

    .telemetry-section {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 8px;
      min-inline-size: 0;
      max-inline-size: 100%;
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
    }

    .telemetry-item[data-behind='true'] {
      border-color: var(--pw-error-border);
      background: var(--pw-error-soft);
    }

    .telemetry-item[data-behind='true'] .telemetry-value {
      color: var(--pw-error);
    }

    .warn-mark {
      margin-inline-end: 2px;
    }

    .status-pill {
      --pill-bg: var(--pw-surface-2);
      --pill-fg: var(--pw-text-muted);
      --pill-bd: var(--pw-border);
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 999px;
      border: 1px solid var(--pill-bd);
      background: var(--pill-bg);
      color: var(--pill-fg);
      font-size: 0.72rem;
      font-weight: 700;
      line-height: 1.4;
      white-space: nowrap;
    }

    .status-pill[data-tone='running'],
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

    .pill-mark {
      font-size: 0.6875rem;
      line-height: 1;
    }

    :host-context([data-width='compact']) .speed-label {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    :host-context([data-width='compact']) .control-bar-inner {
      gap: 6px;
    }

    :host-context([data-width='compact']) .exec-group {
      gap: 4px;
    }

    :host-context([data-width='compact']) .exec-btn {
      padding: 4px 8px;
    }

    :host-context([data-width='compact']) .speed-btn {
      padding: 3px 6px;
    }

    :host-context([data-width='compact']) .telemetry-section {
      gap: 4px 6px;
    }

    @media (forced-colors: active) {
      .exec-primary:not(:disabled),
      .speed-btn[aria-pressed='true'] {
        background: Highlight;
        color: HighlightText;
      }

      .status-pill {
        border: 1px solid CanvasText;
      }
    }
  `,
})
export class ControlBar {
  protected readonly time = inject(SimulationTime);
  private readonly runCommands = inject(RunCommands);
  private readonly server = inject(ServerConnection);

  protected readonly speedPresets = SPEED_PRESETS;
  protected readonly targetSpeedLabel = $localize`目標速度`;
  protected readonly execGroupLabel = $localize`:@@headerExecGroupLabel:実行操作`;
  private readonly startLabel = $localize`:@@headerStart:開始`;
  private readonly resumeLabel = $localize`:@@headerResume:再開`;
  protected readonly pauseLabel = $localize`:@@headerPause:一時停止`;
  protected readonly stepLabel = $localize`:@@headerStep:ステップ`;
  protected readonly stopLabel = $localize`:@@headerStop:停止`;

  private readonly runControls = computed(() => this.runCommands.controls?.() ?? null);
  private readonly timeControls = computed(() => this.time.controls?.() ?? null);

  private readonly launchTarget = computed(() => {
    const draft = this.runCommands.launchDraft?.() ?? null;
    const file = draft?.file ?? this.runCommands.status().file;
    if (file === null) {
      return { file: null, intent: {}, blocked: true };
    }
    const session = this.server.session();
    const intent = draft
      ? draft.intent
      : session?.file === file && session.intent
        ? { ...session.intent }
        : {};
    const blocked = draft ? draft.pageBlocked : false;
    return { file, intent, blocked };
  });

  protected readonly isPausedState = computed(
    () =>
      this.time.paused() === true ||
      this.runCommands.status().run === 'paused' ||
      this.timeControls()?.resume?.ok === true,
  );
  protected readonly startOrResumeLabel = computed(() =>
    this.isPausedState() ? this.resumeLabel : this.startLabel,
  );
  protected readonly canStartOrResume = computed(() => {
    if (this.isPausedState()) return this.timeControls()?.resume?.ok === true;
    return (
      this.runControls()?.start?.ok === true &&
      !this.launchTarget().blocked &&
      this.launchTarget().file !== null
    );
  });
  protected readonly canPause = computed(() => this.timeControls()?.pause?.ok === true);
  protected readonly canStep = computed(() => this.timeControls()?.step?.ok === true);
  protected readonly canStop = computed(() => this.runControls()?.stop?.ok === true);

  protected startOrResume(): void {
    if (!this.canStartOrResume()) return;
    if (this.isPausedState()) {
      void this.time.resume(this.time.target());
      return;
    }
    const target = this.launchTarget();
    if (target.file !== null) this.runCommands.start(target.intent, target.file);
  }

  protected pause(): void {
    if (this.canPause()) void this.time.pause(this.time.target());
  }

  protected stepOnce(): void {
    const stepCtrl = this.timeControls()?.step;
    if (!stepCtrl?.ok) return;
    const min = typeof stepCtrl.min_ms === 'number' ? stepCtrl.min_ms : 1;
    const max = typeof stepCtrl.max_ms === 'number' ? stepCtrl.max_ms : DEFAULT_STEP_MS;
    const ms = Math.min(Math.max(DEFAULT_STEP_MS, min), max);
    void this.time.step(ms, this.time.target());
  }

  protected stop(): void {
    if (this.canStop()) this.runCommands.stop();
  }

  protected readonly simSeconds = computed(() => {
    const ms = this.time.simMs();
    return ms === null ? null : ms / 1000;
  });

  protected readonly actualSpeedText = computed(() => {
    const value = this.time.actualSpeed();
    return value === null ? '—' : `${formatMeasure(value, 2)}x`;
  });

  protected readonly lagMs = computed(() =>
    this.time.paced() || this.time.behind() ? (this.time.lateness()?.lateMs ?? null) : null,
  );
  protected readonly isBehind = this.time.behind;

  protected readonly runPill = computed<RunPill>(() => {
    const connection = this.server.connectionState();
    const { link, run, result } = this.runCommands.status();
    if (
      connection === 'closed' ||
      link === 'offline' ||
      link === 'rejected' ||
      link === 'incompatible'
    ) {
      return { tone: 'warn', mark: '○', text: $localize`未接続` };
    }
    if (connection !== 'open' || link !== 'online') {
      return { tone: 'muted', mark: '○', text: $localize`接続中` };
    }
    if (this.runCommands.starting()) {
      return { tone: 'active', mark: '●', text: $localize`起動中` };
    }
    const paused = this.time.paused();
    switch (run) {
      case 'starting':
        return { tone: 'active', mark: '●', text: $localize`起動中` };
      case 'waiting':
        return { tone: 'active', mark: '●', text: $localize`参加待ち` };
      case 'stopping':
        return { tone: 'warn', mark: '●', text: $localize`:@@headerStatusStopping:停止中` };
      case 'paused':
        return { tone: 'warn', mark: '‖', text: $localize`一時停止中` };
      case 'running':
        return paused === true
          ? { tone: 'warn', mark: '‖', text: $localize`一時停止中` }
          : { tone: 'running', mark: '●', text: $localize`実行中` };
      case 'ended': {
        if (!result)
          return { tone: 'muted', mark: '■', text: $localize`:@@headerStatusEnded:終了` };
        const tone = resultTone(result, cutShort(result, this.server.session()?.result?.result));
        if (tone === 'good') return { tone: 'good', mark: TONE_MARKS.good, text: $localize`成功` };
        if (tone === 'bad') return { tone: 'bad', mark: TONE_MARKS.bad, text: $localize`失敗` };
        return {
          tone: 'muted',
          mark: TONE_MARKS.neutral,
          text: $localize`:@@headerStatusStopped:停止`,
        };
      }
      case 'crashed':
        return { tone: 'bad', mark: '✕', text: $localize`異常終了` };
      default:
        return { tone: 'muted', mark: '○', text: $localize`待機中` };
    }
  });

  protected isSpeedSelected(value: number | 'max'): boolean {
    return this.time.speed() === value;
  }

  protected isSpeedEnabled(value: number | 'max'): boolean {
    const control = this.time.controls().speed;
    if (!control.ok) return false;
    if (value === 'max') return control.fastest;
    return value >= control.min && value <= control.max;
  }

  protected selectSpeed(value: number | 'max'): void {
    if (!this.isSpeedEnabled(value)) return;
    void this.time.setSpeed(value, this.time.target());
  }
}
