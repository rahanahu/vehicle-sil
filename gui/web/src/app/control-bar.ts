import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  DestroyRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { MatDialog, MatDialogRef } from '@angular/material/dialog';
import { Router, isActive } from '@angular/router';
import type { DraftSpeed, RunTarget } from '@vehicle-sil/gui-client';
import { normalizeNumberText } from '@vehicle-sil/gui-client/ui';
import { isRunActive, isScenarioHandedOver } from '@vehicle-sil/gui-client/low';
import { MeasurePipe, formatMeasure } from './core/format/measure-pipe';
import { ANSWER_TIMEOUT, type OperationFailure } from './core/session/gui-client';
import { ManualInputScreen } from './core/session/manual-input-screen';
import { RunAction } from './core/session/run-action';
import { RunCommands } from './core/session/run-commands';
import { RunInputLifetime, RunInputPin } from './core/session/run-input-lifetime';
import { ServerConnection } from './core/session/server-connection';
import { SimulationTime } from './core/session/simulation-time';
import { settledAfter } from './core/streams/stream-signals';
import { ForceStopDialog } from './run/force-stop-dialog';
import { failureLine } from './run/labels';
import { GlobalCrashAlert, extractCrashAlert } from './run/launcher-stderr';
import { blockedByDraft } from './run/run-guidance';
import { ACTION_GUARD, computeRunOutcome, stopRequestsOf } from './run/run-outcome';
import {
  WAITING_TEXT,
  controlLine,
  isCanMonitorStartBlock,
  reasonText,
} from './widgets/control-labels';

/** Only the manual scope has the batch receipt. A partial write refusal can also have a sequence number. */
export function queuedInputWarning(manual: ManualInputScreen, failure: OperationFailure | null) {
  manual.changes();
  const queued = manual.inputs.queuedFailure;
  if (!queued || queued.op !== failure?.op || queued.error.code !== failure.problem.code)
    return null;
  const { operation, outcome } = queued.error;
  if (outcome !== 'unknown' || !operation) return null;
  const action =
    queued.op === 'step' ? $localize`:@@headerStep:ステップ送り` : $localize`:@@headerResume:再開`;
  return $localize`:@@headerInputsQueued:入力は受付済みです（書き込み #${operation.seq}:seq:）。${action}:action:の完了を確認できません（${queued.error.code}:code:）。再試行する前に現在の値を確認してください。`;
}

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
 * Tier 2 persistent simulation control, telemetry, operational alerts, and status bar.
 * Single authoritative home for Start, Stop, Force stop, Pause, Resume, Step, Target speed,
 * external time-policy badge, external monitor disconnect & start, Step-0 staged parameters pill,
 * global crash alert strip with inline stderr tail, Virtual time, Actual speed, Lag, and Outcome pill
 * across all routes.
 */
export interface HeaderActionError {
  readonly key: string;
  readonly text: string;
  readonly english: boolean;
  readonly canClearStaged: boolean;
  readonly queued?: boolean;
}

@Component({
  selector: 'app-control-bar-alerts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (disconnectStartError(); as err) {
      <div class="inline-alert-strip" data-testid="disconnect-monitor-error" role="alert">
        <span class="alert-mark" aria-hidden="true">✕</span>
        <span class="alert-text">
          <ng-container i18n="@@disconnectMonitorFailed"
            >外部モニターの切断に失敗しました:</ng-container
          >&ngsp;<span [attr.lang]="err.english ? 'en' : null">{{ err.text }}</span>
        </span>
        <button
          type="button"
          class="alert-dismiss"
          [attr.aria-label]="dismissAlertLabel()"
          (click)="clearDisconnectError.emit()"
        >
          ×
        </button>
      </div>
    }

    @if (actionError(); as err) {
      <div class="inline-alert-strip" data-testid="header-action-error" role="alert">
        <span class="alert-mark" aria-hidden="true">✕</span>
        <span class="alert-text">
          @if (!err.queued) {
            <ng-container i18n="@@headerActionErrorPrefix"
              >操作を受け付けられませんでした:</ng-container
            >&ngsp;
          }
          <span [attr.lang]="err.english ? 'en' : null">{{ err.text }}</span>
        </span>
        <div class="crash-alert-actions">
          @if (err.canClearStaged) {
            <button
              type="button"
              class="crash-alert-btn"
              data-testid="header-action-error-clear-staged"
              (click)="clearStagedFromAlert.emit()"
              i18n="@@headerActionErrorClearStaged"
            >
              予約をクリア
            </button>
          }
          <button
            type="button"
            class="alert-dismiss"
            data-testid="header-action-error-dismiss"
            [attr.aria-label]="dismissAlertLabel()"
            [attr.title]="dismissAlertLabel()"
            (click)="dismissActionError.emit(err.key)"
          >
            ×
          </button>
        </div>
      </div>
    }

    @if (crashAlert(); as alert) {
      <div class="crash-alert-strip" data-testid="global-crash-alert" role="alert">
        <div class="crash-alert-row">
          <span class="alert-mark" aria-hidden="true">✕</span>
          <span class="crash-alert-summary" data-testid="crash-alert-summary">{{
            alert.summary
          }}</span>
          @if (alert.detail; as detail) {
            <span class="crash-alert-detail" data-testid="crash-alert-detail" lang="en">{{
              detail
            }}</span>
          }
          @if (!crashTailOpen() && alert.previewLine; as preview) {
            <code class="crash-alert-preview" data-testid="crash-alert-preview" lang="en">{{
              preview
            }}</code>
          }
          <div class="crash-alert-actions">
            @if (alert.tailLines.length > 0) {
              <button
                type="button"
                class="crash-alert-btn"
                data-testid="crash-alert-toggle"
                [attr.aria-expanded]="crashTailOpen()"
                (click)="toggleCrashTail.emit()"
              >
                @if (crashTailOpen()) {
                  <ng-container i18n="@@crashAlertHideTail">詳細を隠す</ng-container>
                } @else {
                  <ng-container i18n="@@crashAlertShowTail">stderr / ログを表示</ng-container>
                }
              </button>
            }
            @if (canNavigateLogs()) {
              <button
                type="button"
                class="crash-alert-btn"
                data-testid="crash-alert-logs-link"
                (click)="openCrashLogs.emit(alert.targetFragment)"
                i18n="@@crashAlertOpenLogs"
              >
                ログを開く
              </button>
            }
            <button
              type="button"
              class="alert-dismiss"
              data-testid="crash-alert-dismiss"
              [attr.aria-label]="dismissAlertLabel()"
              [attr.title]="dismissAlertLabel()"
              (click)="dismissCrashAlert.emit(alert.key)"
            >
              ×
            </button>
          </div>
        </div>
        @if (crashTailOpen() && alert.tailLines.length > 0) {
          <pre class="crash-tail" data-testid="crash-alert-tail" lang="en">{{
            alert.tailLines.join(
              '
'
            )
          }}</pre>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
    }

    .inline-alert-strip,
    .crash-alert-strip {
      max-inline-size: var(--app-content-max);
      margin-inline: auto;
      margin-block-start: 6px;
      padding: 6px 10px;
      border: 1px solid var(--pw-error-border);
      border-radius: 6px;
      background: var(--pw-error-soft);
      color: var(--pw-error-ink, var(--pw-error));
      font-size: 0.78rem;
      line-height: 1.35;
      min-inline-size: 0;
      box-sizing: border-box;
    }

    .inline-alert-strip,
    .crash-alert-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
      min-inline-size: 0;
    }

    .alert-mark {
      font-weight: 700;
      flex: none;
    }

    .alert-text,
    .crash-alert-summary {
      font-weight: 700;
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }

    .crash-alert-detail {
      color: var(--pw-text);
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }

    .crash-alert-preview {
      flex: 1 1 12rem;
      min-inline-size: 0;
      max-inline-size: 100%;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--pw-surface);
      color: var(--pw-text-muted);
      font-family: var(--app-font-mono);
      font-size: 0.72rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .crash-alert-actions {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      margin-inline-start: auto;
      flex: none;
    }

    .crash-alert-btn,
    .alert-dismiss {
      appearance: none;
      border: 1px solid var(--pw-error-border);
      border-radius: 5px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font: inherit;
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 1.2;
      padding: 3px 8px;
      cursor: pointer;
      white-space: nowrap;
    }

    .alert-dismiss {
      padding: 2px 6px;
      margin-inline-start: auto;
    }

    .crash-alert-actions .alert-dismiss {
      margin-inline-start: 0;
    }

    .crash-alert-btn:hover,
    .alert-dismiss:hover {
      background: var(--pw-surface-muted);
    }

    .crash-alert-btn:focus-visible,
    .alert-dismiss:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: -2px;
    }

    .crash-tail {
      margin: 6px 0 0;
      padding: 6px 8px;
      max-block-size: 28dvh;
      overflow: auto;
      border: 1px solid var(--pw-border);
      border-radius: 4px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font-family: var(--app-font-mono);
      font-size: 0.74rem;
      line-height: 1.4;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    }

    @media (forced-colors: active) {
      .crash-alert-strip,
      .inline-alert-strip,
      .crash-alert-btn,
      .alert-dismiss {
        border: 1px solid CanvasText;
      }
    }
  `,
})
class ControlBarAlerts {
  readonly disconnectStartError = input<{ text: string; english: boolean } | null>(null);
  readonly actionError = input<HeaderActionError | null>(null);
  readonly crashAlert = input<GlobalCrashAlert | null>(null);
  readonly crashTailOpen = input<boolean>(false);
  readonly canNavigateLogs = input<boolean>(false);
  readonly dismissAlertLabel = input<string>('');
  readonly clearDisconnectError = output<void>();
  readonly dismissActionError = output<string>();
  readonly clearStagedFromAlert = output<void>();
  readonly toggleCrashTail = output<void>();
  readonly openCrashLogs = output<'run-stderr' | 'run-log'>();
  readonly dismissCrashAlert = output<string>();
}

@Component({
  selector: 'app-control-bar',
  imports: [MeasurePipe, ControlBarAlerts, RunAction],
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
          <button
            type="button"
            class="exec-btn exec-primary"
            data-testid="start"
            [attr.data-armed]="startArmed()"
            [attr.aria-disabled]="startArmed() ? null : 'true'"
            [attr.aria-describedby]="startDescribedBy()"
            [attr.title]="startBlocked() ?? startTitle()"
            appRunAction
            [appRunActionContext]="launchRevision"
            (click)="pressStart()"
          >
            <span class="btn-mark" aria-hidden="true">▶</span>
            <span>{{ startLabel() }}</span>
          </button>

          @if (canDisconnectMonitorAndStart()) {
            <button
              type="button"
              class="exec-btn exec-warn"
              data-testid="disconnect-monitor-and-start"
              [disabled]="disconnectingAndStarting()"
              [attr.aria-busy]="disconnectingAndStarting() || null"
              [attr.title]="disconnectMonitorAndStartLabel"
              appRunAction
              [appRunActionContext]="launchRevision"
              (click)="pressDisconnectMonitorAndStart()"
            >
              <span class="btn-mark" aria-hidden="true">⇄</span>
              <span>{{
                disconnectingAndStarting()
                  ? disconnectMonitorStartingLabel
                  : disconnectMonitorAndStartLabel
              }}</span>
            </button>
          }

          @if (runFile(); as file) {
            <span class="bar-label bar-detail" data-testid="header-run-file" [title]="file">
              <ng-container i18n="@@headerSharedRun">共有実行</ng-container>&ngsp;<bdi>{{
                file
              }}</bdi>
            </span>
          }

          <button
            type="button"
            class="exec-btn exec-danger"
            data-testid="stop"
            [attr.data-armed]="stopArmed()"
            [attr.aria-disabled]="stopArmed() ? null : 'true'"
            [attr.aria-describedby]="stopBlocked() === null ? null : 'run-outcome'"
            [attr.aria-label]="withRunFile(stopLabel)"
            [attr.title]="
              withRunFile(stopBlocked() ?? (stopInProgress() ? stoppingLabel : stopLabel))
            "
            appRunAction
            (click)="pressStop(target)"
          >
            <span class="btn-mark" aria-hidden="true">■</span>
            <span>{{ stopLabel }}</span>
          </button>

          <button
            type="button"
            class="transport-btn"
            data-testid="reset-run"
            [disabled]="
              target === null ||
              runCommands.status().link !== 'online' ||
              runCommands.starting() ||
              runCommands.resetting()
            "
            appRunAction
            (click)="runCommands.resetRun(target)"
            i18n="@@resetRun"
          >
            リセット
          </button>

          <button
            type="button"
            class="transport-btn freerun-toggle"
            data-testid="header-freerun"
            [attr.aria-pressed]="effectiveFreeRun()"
            [disabled]="!hasSelectedScenario() || !draftSnapshot().canEdit"
            [attr.title]="freeRunTitle()"
            (click)="toggleFreeRun()"
          >
            <span class="btn-mark" aria-hidden="true">◎</span>
            <span class="freerun-label" i18n="@@headerFreeRun">フリーラン</span>
          </button>

          <button
            type="button"
            class="transport-btn"
            data-testid="pause"
            [attr.aria-disabled]="time.controls().pause.ok ? null : 'true'"
            [attr.aria-describedby]="pauseWhy() ? 'header-pause-why' : null"
            [attr.aria-label]="withRunFile(pauseLabel)"
            [attr.title]="withRunFile(pauseWhy()?.text ?? pauseLabel)"
            appRunAction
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
            appRunAction
            (click)="resume(target)"
          >
            <span class="btn-mark" aria-hidden="true">▶</span>
            <span class="btn-label">{{ resumeLabel }}</span>
          </button>

          @if (canForce()) {
            <button
              type="button"
              class="exec-btn exec-force"
              data-testid="force-stop"
              [attr.data-armed]="forceArmed()"
              [attr.aria-disabled]="forceArmed() ? null : 'true'"
              [attr.title]="forceStopLabel"
              (focus)="forceFocus(true)"
              (blur)="forceFocus(false, $event)"
              appRunAction
              (click)="askForceStop()"
            >
              <span class="btn-mark" aria-hidden="true">✕</span>
              <span>{{ forceStopLabel }}</span>
            </button>
          }

          @if (showHandoverSpeedWarn()) {
            <span class="handover-warn" data-testid="header-handover-speed-warn" role="status">
              <span aria-hidden="true">⚠</span>
              <span class="handover-warn-text" i18n="@@headerHandoverSpeedWarn">最速のまま</span>
              <button
                type="button"
                class="handover-speed-btn"
                data-testid="header-handover-speed-1x"
                [attr.aria-label]="switchTo1xLabel"
                appRunAction
                (click)="selectSpeed(1, target)"
                i18n="@@headerHandoverSpeed1x"
              >
                1x に変更
              </button>
            </span>
          }

          <form class="step-form" appRunAction (submit)="sendStep($event, target)">
            @let stepDisabled = rejected();
            <span
              class="step-field"
              [attr.data-invalid]="stepMs() === null"
              [style.opacity]="stepDisabled ? 0.45 : null"
            >
              <input
                #stepInput
                type="text"
                inputmode="numeric"
                autocomplete="off"
                class="step-input pw-mono"
                data-testid="header-step-ms"
                [disabled]="stepDisabled"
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
              [attr.aria-describedby]="stepWhy() ? 'header-step-why' : null"
              [attr.title]="stepWhy()?.text ?? stepLabel"
            >
              <span class="btn-mark" aria-hidden="true">⇥</span>
              <span class="btn-label">{{ stepLabel }}</span>
            </button>
          </form>

          @if (stagedParameterCount() > 0) {
            <span
              class="staged-pill"
              data-testid="header-staged-params"
              role="status"
              [attr.title]="stagedParametersTooltip()"
            >
              <span class="pw-mono" data-testid="header-staged-count">
                @if (isRunActiveOrStarting()) {
                  <ng-container i18n="@@headerStagedCountActive"
                    >次回 Step-0: {{ stagedParameterCount() }} 件（ロック中）</ng-container
                  >
                } @else {
                  <ng-container i18n="@@headerStagedCount"
                    >次回 Step-0: {{ stagedParameterCount() }} 件</ng-container
                  >
                }
              </span>
              <button
                type="button"
                class="staged-clear-btn"
                data-testid="header-staged-clear"
                [disabled]="isRunActiveOrStarting()"
                [attr.aria-label]="clearStagedLabel"
                [attr.title]="clearStagedLabel"
                (click)="clearStagedParameters()"
              >
                ×
              </button>
            </span>
          }

          @if (startBlocked(); as reason) {
            <span class="sr-only" id="header-start-why">{{ startLabel() }}: {{ reason }}</span>
          }
          @if (pauseWhy(); as why) {
            <span class="sr-only" id="header-pause-why"
              >{{ pauseLabel }}:
              <span [attr.lang]="why.english ? 'en' : null">{{ why.text }}</span></span
            >
          }
          @if (resumeWhy(); as why) {
            <span class="sr-only" id="header-resume-why"
              >{{ resumeLabel }}:
              <span [attr.lang]="why.english ? 'en' : null">{{ why.text }}</span></span
            >
          }
          @if (stepWhy(); as why) {
            <span class="sr-only" id="header-step-why"
              >{{ stepLabel }}:
              <span [attr.lang]="why.english ? 'en' : null">{{ why.text }}</span></span
            >
          }
        </div>

        <div class="speed-section">
          <div
            class="speed-segmented"
            role="group"
            data-testid="header-speed-group"
            [attr.aria-label]="targetSpeedLabel"
            [attr.aria-describedby]="'header-speed-limits header-speed-reason'"
          >
            <span class="bar-label speed-label" i18n>目標速度</span>
            @for (preset of speedPresets; track preset.id) {
              @let waiting = speedWaiting() && inSpeedRange(preset.value);
              <button
                type="button"
                class="speed-btn"
                [attr.data-testid]="'header-speed-' + preset.id"
                [attr.aria-pressed]="isSpeedSelected(preset.value)"
                [disabled]="!isSpeedEnabled(preset.value)"
                [style.opacity]="waiting ? 1 : null"
                [style.cursor]="waiting ? 'progress' : null"
                appRunAction
                [appRunActionContext]="isRunActiveOrStarting"
                (click)="selectSpeed(preset.value, target)"
              >
                {{ preset.label }}
              </button>
            }
          </div>
          <span class="bar-label" data-testid="header-confirmed-speed">
            <ng-container i18n="@@confirmedTargetSpeed">確定</ng-container>:
            {{ confirmedSpeedText() }}
          </span>
          <form
            class="speed-custom"
            appRunAction
            [appRunActionContext]="isRunActiveOrStarting"
            (submit)="setCustomSpeed($event, customSpeed)"
          >
            <label for="header-custom-speed" i18n>倍率</label>
            <input
              id="header-custom-speed"
              #customSpeed
              type="number"
              [attr.step]="'any'"
              data-testid="header-custom-speed"
              [disabled]="!canEnterSpeed()"
              [attr.aria-describedby]="'header-speed-limits header-speed-reason'"
              (input)="editCustomSpeed(customSpeed)"
              (focus)="beginCustomSpeedFocus()"
              (pointerdown)="beginCustomSpeedFocus()"
            />
            <button
              type="submit"
              [disabled]="!canEnterSpeed()"
              data-testid="header-custom-speed-apply"
              i18n="@@applyCustomSpeed"
            >
              適用
            </button>
          </form>
          <span
            class="bar-label bar-detail"
            id="header-speed-limits"
            data-testid="header-speed-limits"
            >{{ speedLimitsText() }}</span
          >
          <span
            class="bar-label bar-detail"
            id="header-speed-reason"
            [class.sr-only]="speedWaiting()"
            data-testid="header-speed-reason"
            role="status"
            [attr.lang]="speedWhy()?.english ? 'en' : null"
            >{{ speedWhy()?.text }}</span
          >
          @if (realTimeLock(); as lock) {
            <span
              class="realtime-lock-badge"
              data-testid="header-realtime-lock"
              role="status"
              [attr.title]="lock.title"
            >
              <span aria-hidden="true">🔒</span>
              <span>{{ lock.label }}</span>
            </span>
          }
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

      @if (discarded()) {
        <div
          class="bar-label"
          role="status"
          data-testid="header-input-discarded"
          i18n="@@headerInputsDiscarded"
        >
          一時停止の位置が変わったため、このタブの未送信の入力を破棄しました。必要な値は再入力してください。
        </div>
      }

      <app-control-bar-alerts
        [disconnectStartError]="disconnectStartError()"
        [actionError]="actionError()"
        [crashAlert]="crashAlert()"
        [crashTailOpen]="crashTailOpen()"
        [canNavigateLogs]="canNavigateLogs"
        [dismissAlertLabel]="dismissAlertLabel"
        (clearDisconnectError)="runCommands.clearDisconnectStartError?.()"
        (dismissActionError)="dismissActionError($event)"
        (clearStagedFromAlert)="clearStagedParameters()"
        (toggleCrashTail)="toggleCrashTail()"
        (openCrashLogs)="openCrashLogs($event)"
        (dismissCrashAlert)="dismissCrashAlert($event)"
      />
    </div>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
    }

    .sr-only,
    :host-context([data-width='compact']) .speed-label,
    :host-context([data-width='compact']) .transport-btn .btn-label {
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
    .transport-btn:hover:not(:disabled):not([aria-disabled='true']) {
      background-color: var(--pw-surface-muted);
    }

    .exec-primary,
    .freerun-toggle[aria-pressed='true'] {
      background: var(--pw-accent);
      border-color: var(--pw-accent);
      color: var(--pw-on-accent);
    }

    .exec-primary:hover:not([aria-disabled='true']),
    .transport-btn.freerun-toggle[aria-pressed='true']:hover:not(:disabled) {
      background: var(--pw-accent);
      filter: brightness(1.07);
    }

    .exec-warn {
      background: var(--pw-warn-soft);
      border-color: var(--pw-warn-border, var(--pw-warn));
      color: var(--pw-warn-ink, var(--pw-text));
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

    .exec-force {
      color: var(--mat-sys-on-error, #fff);
      border-color: var(--pw-error);
      background: var(--pw-error);
    }

    .exec-warn:hover:not(:disabled),
    .exec-force:hover:not([aria-disabled='true']) {
      filter: brightness(1.06);
    }

    .exec-btn:disabled,
    .exec-btn[aria-disabled='true'],
    .transport-btn:disabled,
    .transport-btn[aria-disabled='true'],
    .speed-btn:disabled,
    .staged-clear-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .exec-btn:focus-visible,
    .transport-btn:focus-visible,
    .handover-speed-btn:focus-visible,
    .speed-btn:focus-visible,
    .status-pill:focus-visible,
    .staged-clear-btn:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: -2px;
    }

    .freerun-toggle[aria-pressed='true'] {
      box-shadow:
        0 0 10px var(--pw-accent-soft),
        0 0 0 1px var(--pw-accent);
    }

    .transport-btn.freerun-toggle[aria-pressed='true']:disabled {
      opacity: 0.95;
      cursor: not-allowed;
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
      border: 1px solid var(--pw-input-border);
      border-radius: 6px;
      background: var(--pw-input-bg);
      box-shadow: var(--pw-input-shadow);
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

    .handover-warn,
    .realtime-lock-badge,
    .staged-pill {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--pw-warn-border, var(--pw-warn));
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 1.25;
      max-inline-size: 100%;
      overflow-wrap: anywhere;
    }

    .handover-speed-btn,
    .staged-clear-btn {
      appearance: none;
      cursor: pointer;
      color: inherit;
    }

    .handover-speed-btn {
      border: 1px solid var(--pw-warn);
      border-radius: 999px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font-size: 0.7rem;
      font-weight: 600;
      line-height: 1.2;
      padding: 2px 7px;
      white-space: nowrap;
    }

    .handover-speed-btn:hover {
      background: var(--pw-surface-muted);
    }

    .staged-clear-btn {
      border: 0;
      background: transparent;
      font: inherit;
      line-height: 1;
      padding: 0 2px;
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

    .bar-detail {
      max-inline-size: 100%;
      overflow-wrap: anywhere;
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

    .speed-btn:where(:hover:enabled) {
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
      .freerun-toggle[aria-pressed='true'],
      .speed-btn[aria-pressed='true'] {
        background: Highlight;
        color: HighlightText;
      }

      .status-pill,
      .status-tooltip,
      .exec-btn,
      .transport-btn,
      .handover-warn,
      .handover-speed-btn,
      .realtime-lock-badge,
      .staged-pill {
        border: 1px solid CanvasText;
      }
    }
  `,
})
export class ControlBar {
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dialog = inject(MatDialog);
  private readonly router = inject(Router, { optional: true });
  protected readonly time = inject(SimulationTime);
  private readonly manual = inject(ManualInputScreen);
  protected readonly runCommands = inject(RunCommands);
  private readonly server = inject(ServerConnection);
  private readonly guardMs = inject(ACTION_GUARD);
  private readonly inputLifetime = inject(RunInputLifetime);

  private forceDialog: MatDialogRef<ForceStopDialog, boolean> | null = null;
  private forceHadFocus = false;

  protected readonly speedPresets = SPEED_PRESETS;
  protected readonly stepUnit = 'ms';
  protected readonly canNavigateLogs = this.router !== null;
  private readonly onDesign = this.router?.parseUrl ? isActive('/design', this.router) : null;
  protected readonly startLabel = computed(() =>
    this.onDesign?.() ? $localize`:@@headerStartSaved:保存済みの構成で開始` : $localize`開始`,
  );
  protected readonly startTitle = computed(() => {
    const file = this.draftSnapshot().file;
    return file ? `${this.startLabel()} — ${file}` : this.startLabel();
  });
  protected readonly runFile = computed(() => {
    const session = this.server.session();
    return session && isRunActive(session) && !session.result ? session.file : null;
  });
  protected withRunFile(label: string): string {
    const file = this.runFile();
    return file ? `${label} — ${file}` : label;
  }
  private readonly freeRunNoScenarioTitle = $localize`:@@headerFreeRunNoScenarioTitle:フリーラン（シナリオ未選択）`;
  private readonly freeRunOverrideTitle = $localize`:@@headerFreeRunOverrideTitle:フリーラン上書き中 — クリックでシナリオに戻す`;
  private readonly freeRunScenarioTitle = $localize`:@@headerFreeRunScenarioTitle:シナリオ選択中 — クリックでフリーランに切り替え`;
  protected readonly targetSpeedLabel = $localize`目標速度`;
  protected readonly transportLabel = $localize`:@@headerTransportGroup:シミュレーション操作`;
  protected readonly pauseLabel = $localize`:@@headerPause:一時停止`;
  protected readonly resumeLabel = $localize`:@@headerResume:再開`;
  protected readonly stepLabel = $localize`:@@headerStep:ステップ送り`;
  protected readonly stepMsLabel = $localize`:@@headerStepMsLabel:ステップ送りの量（ms）`;
  protected readonly stopLabel = $localize`:@@headerStop:停止`;
  protected readonly stoppingLabel = $localize`止めています…`;
  protected readonly forceStopLabel = $localize`:@@forceStopLabel:強制停止`;
  protected readonly disconnectMonitorAndStartLabel = $localize`:@@disconnectMonitorAndStart:外部モニターを切断して開始`;
  protected readonly disconnectMonitorStartingLabel = $localize`:@@disconnectMonitorStarting:切断して開始中…`;
  protected readonly clearStagedLabel = $localize`:@@headerStagedClear:予約済みパラメーターをクリア`;
  protected readonly dismissAlertLabel = $localize`:@@crashAlertDismiss:アラートを閉じる`;
  protected readonly switchTo1xLabel = $localize`:@@headerHandoverSpeed1xAria:目標速度を 1x に変更`;

  private readonly draftSnapshot = this.runCommands.draftSnapshot;
  private readonly speedView = this.runCommands.speedView;
  protected readonly rejected = computed(() => this.runCommands.status().link === 'rejected');

  protected readonly hasSelectedScenario = computed(
    () => this.draftSnapshot().selection.scenario !== null,
  );

  private readonly draftFreeRun = computed(() => this.draftSnapshot().selection.freeRun);

  protected readonly effectiveFreeRun = computed(
    () => this.draftFreeRun() || !this.hasSelectedScenario(),
  );

  protected readonly freeRunTitle = computed(() => {
    if (!this.effectiveFreeRun()) return this.freeRunScenarioTitle;
    return this.hasSelectedScenario() && this.draftFreeRun()
      ? this.freeRunOverrideTitle
      : this.freeRunNoScenarioTitle;
  });

  protected readonly isRunActiveOrStarting = computed(() => {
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
      this.isRunActiveOrStarting() &&
      (this.stopRequestCount() >= 1 ||
        (this.runCommands.stopping?.() ?? null) !== null ||
        (this.runCommands.stopWhileStarting?.() ?? false)),
  );

  protected readonly stopApplies = computed(
    () => isRunActive(this.server.session()) || this.runCommands.starting(),
  );

  private readonly hasActiveManualParticipant = computed(() => {
    const session = this.server.session();
    if (!isRunActive(session)) return false;
    return (session!.participants ?? []).some(
      (p) =>
        p.manual && (p.state === 'manual' || p.state === 'joined' || p.state === 'stop_requested'),
    );
  });

  /**
   * Expose direct `Force stop` (`強制停止`) in `app-control-bar` while stopping is waiting on
   * participants or manual participants remain active (without requiring navigation back to `/run`).
   */
  protected readonly canForce = computed(() => {
    if (!this.stopApplies() || this.runCommands.starting()) return false;
    const force = this.runCommands.controls().force_stop;
    if (!force) return false;
    const waitingForStop =
      this.stopRequestCount() >= 1 && (force.ok || force.reason?.code === 'busy');
    const manualActive =
      this.hasActiveManualParticipant() &&
      (force.ok || force.reason?.code === 'not-stopping' || force.reason?.code === 'busy');
    return waitingForStop || manualActive;
  });

  private readonly forceEnabled = computed(() => {
    const force = this.runCommands.controls().force_stop;
    if (!force) return false;
    if (force.ok) return true;
    return this.hasActiveManualParticipant() && force.reason?.code === 'not-stopping';
  });

  protected readonly forceArmed = this.forceEnabled;

  protected readonly startBlocked = computed<string | null>(() => {
    const control = this.runCommands.controls().start;
    if (control.reason) return reasonText('start', control.reason);
    const snap = this.draftSnapshot();
    // Off /run, keep Start clickable when the only draft refusal is staged-parameters-with-scenario
    // so clicking Start refuses locally with 0 POST /api/run and opens the alert strip with 1-click clear.
    if (
      !(this.runCommands.onRunPage?.() ?? false) &&
      snap.file !== null &&
      snap.startRefusal?.code === 'staged-parameters-with-scenario'
    ) {
      return null;
    }
    const blocked = blockedByDraft(snap);
    return blocked[0] ?? null;
  });

  protected readonly canDisconnectMonitorAndStart = computed(() => {
    if (this.isRunActiveOrStarting()) return false;
    if (!isCanMonitorStartBlock(this.runCommands.controls().start.reason)) return false;
    const snap = this.draftSnapshot();
    return snap.file !== null && blockedByDraft(snap).length === 0;
  });

  protected readonly disconnectingAndStarting = computed(
    () => this.runCommands.disconnectingAndStarting?.() ?? false,
  );
  protected readonly disconnectStartError = computed<{ text: string; english: boolean } | null>(
    () => {
      if (this.runCommands.onRunPage?.() ?? false) return null;
      const text = this.runCommands.disconnectStartError?.() ?? null;
      if (!text) return null;
      const english = this.runCommands.disconnectStartErrorEnglish?.() ?? true;
      return { text, english };
    },
  );
  protected readonly discarded = computed(() => {
    this.manual.changes();
    return this.manual.inputs.discarded;
  });
  private readonly queuedWarning = computed(() =>
    queuedInputWarning(this.manual, this.time.failure?.() ?? null),
  );
  private readonly dismissedActionErrorKey = signal<string | null>(null);
  protected readonly actionError = computed<HeaderActionError | null>(() => {
    if (this.runCommands.onRunPage?.() ?? false) return null;
    const runFailure = this.runCommands.failure?.() ?? null;
    const warning = this.queuedWarning();
    if (!runFailure && warning) {
      const key = `${this.manual.inputs.queuedFailure?.error.operation?.run_id}:${warning}`;
      if (key === this.dismissedActionErrorKey()) return null;
      return { key, text: warning, english: false, queued: true, canClearStaged: false };
    }
    const timeFailure = this.time.failure?.() ?? null;
    const failure = runFailure ?? timeFailure;
    const line = failureLine(failure, timeFailure ? this.time.answerTimeoutMs : undefined);
    if (!failure || !line) return null;
    const key = `${failure.op}:${failure.problem.code}:${line.text}`;
    if (key === this.dismissedActionErrorKey()) return null;
    return {
      key,
      text: line.text,
      english: line.english,
      canClearStaged:
        failure.problem.code === 'staged-parameters-with-scenario' &&
        this.stagedParameterCount() > 0 &&
        !this.isRunActiveOrStarting(),
    };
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
    if (this.stopApplies()) return 'header-start-why run-outcome';
    return (this.runCommands.onRunPage?.() ?? false) ? 'run-reason' : 'header-start-why';
  });

  protected readonly stepWhy = computed(() =>
    this.stepMs() === null
      ? { text: this.stepError(), english: false }
      : controlLine('step', this.time.controls().step),
  );
  protected readonly pauseWhy = computed(() => this.timeWhy('pause'));
  protected readonly resumeWhy = computed(() => this.timeWhy('resume'));

  protected readonly stepMs = computed(() => {
    const text = normalizeNumberText(this.time.stepText());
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

  /** Display the real-time lock reported by SpeedPreference. */
  protected readonly realTimeLock = computed<{ label: string; title: string } | null>(() => {
    const speedLock = this.speedView().realTimeLock;
    if (!speedLock?.locked) return null;
    const because = speedLock.because;
    const label =
      because.length > 0
        ? $localize`:@@headerRealTimeLockBecause:一時停止・ステップ不可 (${because.join(', ')}:because:)`
        : $localize`:@@headerRealTimeLock:一時停止・ステップ不可`;
    const title =
      speedLock.reason?.message ??
      $localize`:@@headerRealTimeLockTitle:外部接続の実時間ポリシーでは一時停止とステップ送りは使えません`;
    return { label, title };
  });

  protected readonly stagedParameterCount = computed(
    () => this.runCommands.stagedParameters?.().size ?? 0,
  );

  protected readonly stagedParametersTooltip = computed(() => {
    const map = this.runCommands.stagedParameters?.();
    if (!map || map.size === 0) return '';
    const summary = [...map.entries()].map(([k, v]) => `${k}=${String(v)}`).join(', ');
    if (this.isRunActiveOrStarting()) {
      return $localize`:@@headerStagedTooltipActive:次回実行時の t=0 に自動適用されます（実行中は変更・クリアできません）: ${summary}:params:`;
    }
    return $localize`:@@headerStagedTooltipIdle:次回実行時の t=0 に自動適用されます: ${summary}:params:`;
  });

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
    if (this.rejected()) return null;
    const ms = this.time.simMs();
    return ms === null ? null : ms / 1000;
  });

  protected readonly timeOmitted = computed(() => {
    if (this.rejected()) return null;
    const fields = this.server.session()?.time?.omittedFields ?? [];
    return fields.length === 0 ? null : $localize`時刻の補足欄の一部を省いています`;
  });

  protected readonly actualSpeedText = computed(() => {
    const value = this.time.paused() ? null : this.time.actualSpeed();
    return value === null ? '—' : `${formatMeasure(value, 2)}x`;
  });

  protected readonly lagMs = computed(() =>
    !this.rejected() && (this.time.paced() || this.time.behind())
      ? (this.time.lateness()?.lateMs ?? null)
      : null,
  );
  protected readonly isBehind = computed(() => !this.rejected() && this.time.behind());

  protected readonly outcome = computed(() =>
    computeRunOutcome({
      connection: this.server.connectionState(),
      status: this.runCommands.status(),
      session: this.server.session(),
      controls: this.runCommands.controls(),
      starting: this.runCommands.starting(),
      stopWhileStarting: this.runCommands.stopWhileStarting?.() ?? false,
      paused: this.time.paused(),
      otherSelection: this.runCommands.otherSelection?.() ?? false,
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

  private readonly rawCrashAlert = computed(() => {
    if (this.rejected() || this.runCommands.starting()) return null;
    return extractCrashAlert(this.server.session(), this.runCommands.status());
  });
  private readonly dismissedCrashKey = signal<string | null>(null);
  protected readonly crashAlert = computed(() => {
    const alert = this.rawCrashAlert();
    if (!alert || alert.key === this.dismissedCrashKey()) return null;
    return alert;
  });
  protected readonly crashTailOpen = linkedSignal({
    source: () => this.rawCrashAlert()?.key ?? null,
    computation: () => false,
  });

  private forcePin: RunInputPin | null = null;
  protected readonly launchRevision = () => this.runCommands.draft.get().revision;

  private readonly customSpeedPin = signal<
    | {
        pin: RunInputPin;
        active: boolean;
        input: HTMLInputElement;
      }
    | 'invalid'
    | null
  >(null);

  constructor() {
    effect(() => {
      const edit = this.customSpeedPin();
      if (
        edit &&
        edit !== 'invalid' &&
        (!this.inputLifetime.isCurrent(edit.pin) || edit.active !== this.isRunActiveOrStarting())
      ) {
        this.customSpeedPin.set('invalid');
        edit.input.value = '';
      }
    });
    effect(() => {
      const canForce = this.canForce();
      const current = this.inputLifetime.isCurrent(this.forcePin);
      if (!canForce || !current) this.forceDialog?.close(false);
    });
    afterRenderEffect(() => {
      if (this.canForce() || !this.forceHadFocus) return;
      this.forceHadFocus = false;
      const active = this.document.activeElement;
      if (!active || active === this.document.body) this.focusOutcome();
    });
    this.destroyRef.onDestroy(() => {
      this.forceDialog?.close(false);
    });
  }

  private focusOutcome(): void {
    const outcome = this.document.getElementById('run-outcome');
    if (outcome instanceof HTMLElement) outcome.focus();
  }

  private timeWhy(op: 'pause' | 'resume'): { text: string; english: boolean } | null {
    if (this.time.waiting?.()) return { text: WAITING_TEXT, english: false };
    const failure = this.time.failure?.();
    if (failure?.op === op && !this.queuedWarning()) {
      const line = failureLine(failure, this.time.answerTimeoutMs ?? ANSWER_TIMEOUT);
      if (line) return line;
    }
    return controlLine(op, this.time.controls()[op]);
  }

  protected toggleFreeRun(): void {
    if (!this.hasSelectedScenario()) return;
    this.runCommands.draft.setFreeRun(!this.draftFreeRun());
  }

  protected pressStart(): void {
    if (this.startBlocked() !== null || !this.startArmed()) return;
    this.dismissedActionErrorKey.set(null);
    this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    void this.runCommands.startDraft();
  }

  protected pressDisconnectMonitorAndStart(): void {
    if (!this.canDisconnectMonitorAndStart() || this.disconnectingAndStarting()) return;
    this.dismissedActionErrorKey.set(null);
    this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    void this.runCommands.disconnectMonitorAndStart?.();
  }

  protected pressStop(target: RunTarget | null): void {
    if (
      (target || this.runCommands.starting()) &&
      this.stopBlocked() === null &&
      this.stopArmed()
    ) {
      this.dismissedActionErrorKey.set(null);
      this.runCommands.stop(target ?? undefined);
    }
  }

  protected forceFocus(focused: boolean, event?: FocusEvent): void {
    if (focused) this.forceHadFocus = true;
    else if (event?.relatedTarget) this.forceHadFocus = false;
  }

  protected askForceStop(): void {
    if (!this.forceEnabled() || !this.forceArmed() || this.forceDialog) return;
    const pin = this.inputLifetime.capture();
    if (!pin.target) return;
    this.forcePin = pin;
    this.forceDialog = this.dialog.open<ForceStopDialog, void, boolean>(ForceStopDialog);
    this.forceDialog.afterClosed().subscribe((confirmed) => {
      this.forceDialog = null;
      this.forcePin = null;
      if (confirmed && this.forceEnabled() && pin.target && this.inputLifetime.isCurrent(pin)) {
        this.runCommands.forceStop?.(pin.target);
      }
      if (!this.canForce()) this.focusOutcome();
    });
  }

  protected clearStagedParameters(): void {
    if (this.isRunActiveOrStarting()) return;
    this.dismissedActionErrorKey.set(null);
    this.runCommands.clearStagedParameters?.();
  }

  protected dismissActionError(key: string): void {
    this.dismissedActionErrorKey.set(key);
    this.runCommands.clearLocalStartError?.();
  }

  protected toggleCrashTail(): void {
    this.crashTailOpen.update((open) => !open);
  }

  protected dismissCrashAlert(key: string): void {
    this.dismissedCrashKey.set(key);
  }

  protected openCrashLogs(fragment: 'run-stderr' | 'run-log'): void {
    void this.router?.navigate(['/'], { fragment });
  }

  protected readonly speedWhy = computed(() =>
    this.isRunActiveOrStarting() ? controlLine('speed', this.time.controls().speed) : null,
  );
  protected readonly speedLimitsText = computed(() => {
    const limits = this.speedLimits();
    return limits.fastest
      ? $localize`倍率は ${limits.min}:min: から ${limits.max}:max:、または Max`
      : $localize`倍率は ${limits.min}:min: から ${limits.max}:max:`;
  });

  protected readonly confirmedSpeedText = computed(() => {
    const speed = this.speedView().effective;
    return speed === null ? '—' : speed === 'max' ? 'Max' : `${speed}x`;
  });

  protected isSpeedSelected(value: DraftSpeed): boolean {
    return this.speedView().effective === value;
  }

  private readonly speedLimits = computed(() =>
    this.isRunActiveOrStarting() ? this.time.controls().speed : this.speedView().limits,
  );
  private readonly canChangeSpeed = computed(() =>
    this.isRunActiveOrStarting()
      ? this.time.controls().speed.ok
      : this.runCommands.status().link === 'online',
  );
  protected readonly canEnterSpeed = computed(
    () => this.canChangeSpeed() && this.speedLimits().min !== this.speedLimits().max,
  );

  protected readonly speedWaiting = computed(
    () =>
      this.isRunActiveOrStarting() &&
      this.runCommands.status().link === 'online' &&
      this.time.controls().speed.reason?.code === 'busy',
  );

  protected inSpeedRange(value: DraftSpeed): boolean {
    const limits = this.speedLimits();
    return value === 'max' ? limits.fastest : value >= limits.min && value <= limits.max;
  }

  protected isSpeedEnabled(value: DraftSpeed): boolean {
    return this.canChangeSpeed() && this.inSpeedRange(value);
  }

  protected beginCustomSpeedFocus(): void {
    if (this.customSpeedPin() === 'invalid') this.customSpeedPin.set(null);
  }

  protected editCustomSpeed(input: HTMLInputElement): void {
    const edit = this.customSpeedPin();
    if (!edit) {
      this.customSpeedPin.set({
        pin: this.inputLifetime.capture(),
        active: this.isRunActiveOrStarting(),
        input,
      });
    } else if (
      edit === 'invalid' ||
      !this.inputLifetime.isCurrent(edit.pin) ||
      edit.active !== this.isRunActiveOrStarting()
    ) {
      input.value = '';
      this.customSpeedPin.set('invalid');
    }
  }

  protected setCustomSpeed(event: Event, input: HTMLInputElement): void {
    event.preventDefault();
    const edit = this.customSpeedPin();
    const raw = input.value;
    input.value = '';
    if (!edit || edit === 'invalid') return;
    this.customSpeedPin.set(null);
    if (!this.inputLifetime.isCurrent(edit.pin) || edit.active !== this.isRunActiveOrStarting())
      return;
    const value = Number(raw);
    if (raw.trim() && Number.isFinite(value) && value > 0 && this.isSpeedEnabled(value)) {
      void this.runCommands.setSpeed(value, edit.active ? edit.pin.target : undefined);
    }
  }

  protected selectSpeed(value: DraftSpeed, target: RunTarget | null = this.time.target()): void {
    if (!this.isSpeedEnabled(value)) return;
    void this.runCommands.setSpeed(value, this.isRunActiveOrStarting() ? target : undefined);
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
