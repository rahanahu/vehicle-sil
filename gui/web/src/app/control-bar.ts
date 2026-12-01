import { Component, computed, inject } from '@angular/core';
import { MeasurePipe, formatMeasure } from './core/format/measure-pipe';
import { RunCommands } from './core/session/run-commands';
import { ServerConnection } from './core/session/server-connection';
import { SimulationTime } from './core/session/simulation-time';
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
        <div class="speed-section">
          <span class="bar-label speed-label" i18n>目標速度</span>
          <div
            class="speed-segmented"
            role="group"
            data-testid="header-speed-group"
            [attr.aria-label]="targetSpeedLabel"
          >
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
      background: var(--pw-control-bg);
      color: var(--pw-text);
      border-block-end: 1px solid var(--pw-border-subtle);
      padding: 6px var(--app-gutter);
      min-inline-size: 0;
    }

    .control-bar-inner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 16px;
      max-inline-size: var(--app-content-max);
      margin-inline: auto;
      min-inline-size: 0;
    }

    .speed-section {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex: none;
      max-inline-size: 100%;
    }

    .speed-segmented {
      display: inline-flex;
      align-items: center;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-subtle);
      overflow: hidden;
      max-inline-size: 100%;
    }

    .speed-btn {
      appearance: none;
      border: 0;
      border-inline-end: 1px solid var(--pw-border-subtle);
      background: transparent;
      color: var(--pw-text-muted);
      font-family: var(--app-font-mono);
      font-variant-numeric: tabular-nums;
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1;
      padding: 5px 8px;
      min-block-size: 26px;
      cursor: pointer;
      white-space: nowrap;
    }

    .speed-btn:last-child {
      border-inline-end: 0;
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
      gap: 4px 16px;
      min-inline-size: 0;
    }

    .telemetry-item {
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      white-space: nowrap;
    }

    .bar-label {
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--pw-text-muted);
      letter-spacing: 0.02em;
    }

    .telemetry-value {
      font-size: 0.8125rem;
      font-weight: 600;
      color: var(--pw-text);
    }

    .telemetry-item[data-behind='true'] .telemetry-value {
      color: var(--pw-error);
    }

    .warn-mark {
      margin-inline-end: 2px;
    }

    .status-pill {
      --pill-bg: var(--pw-surface-subtle);
      --pill-fg: var(--pw-text-muted);
      --pill-bd: var(--pw-border-subtle);
      display: inline-flex;
      align-items: center;
      gap: 5px;
      margin-inline-start: auto;
      padding: 2px 10px;
      border-radius: 999px;
      border: 1px solid var(--pill-bd);
      background: var(--pill-bg);
      color: var(--pill-fg);
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1.4;
      white-space: nowrap;
    }

    .status-pill[data-tone='running'] {
      --pill-bg: var(--pw-accent-soft);
      --pill-fg: var(--pw-accent-ink);
      --pill-bd: var(--pw-accent);
    }

    .status-pill[data-tone='active'] {
      --pill-bg: var(--pw-accent-soft);
      --pill-fg: var(--pw-accent-ink);
      --pill-bd: var(--pw-border);
    }

    .status-pill[data-tone='good'] {
      --pill-bg: var(--pw-teal-soft);
      --pill-fg: var(--pw-teal-ink);
      --pill-bd: var(--pw-teal);
    }

    .status-pill[data-tone='warn'] {
      --pill-bg: var(--pw-warn-soft);
      --pill-fg: var(--pw-warn-ink);
      --pill-bd: var(--pw-warn);
    }

    .status-pill[data-tone='bad'] {
      --pill-bg: var(--pw-error-soft);
      --pill-fg: var(--pw-error-ink);
      --pill-bd: var(--pw-error);
    }

    .pill-mark {
      font-size: 0.7rem;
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
      gap: 6px 10px;
    }

    :host-context([data-width='compact']) .speed-btn {
      padding: 5px 6px;
    }

    :host-context([data-width='compact']) .telemetry-section {
      gap: 4px 10px;
    }

    :host-context([data-width='compact']) .status-pill {
      margin-inline-start: 0;
    }

    @media (forced-colors: active) {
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
