import {
  Component,
  DestroyRef,
  Injector,
  LOCALE_ID,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import type {
  CheckParticipant,
  Front,
  FrontControls,
  FrontScenario,
  FrontStatus,
  PeerStartOptions,
  RunTarget,
  WriteTargetRef,
} from '@vehicle-sil/gui-client';
import {
  getLowClient,
  runOutcome,
  type GuiClient,
  type ParticipantView,
  type SessionView,
} from '@vehicle-sil/gui-client/low';
import {
  createPeerOpTracker,
  parseExplicitInitialInputs,
  type PeerOpPhase,
  type PeerOpTracker,
} from '@vehicle-sil/gui-client/ui';
import { EcuVariables } from '../core/session/ecu-variables';
import { GUI_FRONT } from '../core/session/gui-client';
import { RunAction } from '../core/session/run-action';
import { peerErrorMessage } from './diagnostic-peer-errors';
import { controlLabel, failureReasonLabel, participantStateLabel } from './labels';

/** 終わりが決まった状態。ほかの状態は、ランチャーが先に終わると、その後どうなったかわからない。 */
const SETTLED: ReadonlySet<string> = new Set([
  'ended',
  'killed',
  'disabled',
  'not_started',
  'failed',
]);

/** 制御エージェントを持たない／プロトコル不一致が確定しているリンク状態。 */
const UNCONTROLLABLE_LINK_STATES: ReadonlySet<string> = new Set([
  'not_offered',
  'none',
  'version_mismatch',
]);

type RestartInputMode = 'reset' | 'keep' | 'explicit';

function stopContext(incarnation: string, connectionId: number): string {
  return `stop:${incarnation}:${connectionId}`;
}

interface PeerRowNote {
  readonly text: string;
  readonly outcome: 'local-error' | 'refused' | 'unknown' | 'blocked';
  readonly alert: boolean;
}

interface PeerRowControl {
  readonly runTarget: RunTarget | null;
  readonly op: 'start' | 'stop' | null;
  readonly peerTarget: WriteTargetRef | null;
  readonly phase: PeerOpPhase;
  readonly canAct: boolean;
  readonly showToggle: boolean;
  readonly buttonLabel: string;
  readonly buttonAriaLabel: string;
  readonly showStartInputs: boolean;
  readonly inputsDisabled: boolean;
  readonly mode: RestartInputMode;
  readonly modeAriaLabel: string;
  readonly writableNames: string;
  readonly explicitText: string;
  readonly explicitAriaLabel: string;
  readonly note: PeerRowNote | null;
  readonly actionContext: () => object;
}

export interface ParticipantIssueCounts {
  errors: number;
  warnings: number;
}

function isRunActiveStatus(run: string): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

/** Real launcher participant states where a peer process is launching/joined before live variables connect. */
function isParticipantLaunching(state: string | null): boolean {
  return state === 'started' || state === 'joined';
}

function rawRecordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Known ineligible check entry (`manual`, `bridge`/`test`, `describe: false`, empty `command`, `failed`/`skipped`). */
function isIneligibleCheckParticipant(cp: CheckParticipant): boolean {
  if (cp.name === 'SimulationController') return true;
  if (cp.manual) return true;
  if (cp.role === 'bridge' || cp.role === 'test') return true;
  if (cp.status === 'failed' || cp.status === 'skipped') return true;
  const raw = rawRecordOf(cp.raw);
  if (raw?.['describe'] === false) return true;
  if (Array.isArray(raw?.['command']) && raw['command'].length === 0) return true;
  return false;
}

/**
 * Positive same-run `session.check` evidence (`role === 'ecu'`, `manual === false`,
 * `describe === true`, non-empty `command`) that a defined `enabled: false` (`status: 'disabled'`)
 * participant is an eligible standby ECU.
 */
function isPositiveStandbyCheckParticipant(cp: CheckParticipant): boolean {
  if (!cp.name || cp.name === 'SimulationController') return false;
  if (cp.enabled !== false || cp.status !== 'disabled') return false;
  if (cp.manual || cp.role !== 'ecu') return false;
  const raw = rawRecordOf(cp.raw);
  if (raw?.['describe'] !== true) return false;
  const cmd = raw['command'];
  return (
    Array.isArray(cmd) &&
    cmd.length > 0 &&
    cmd.every((word) => typeof word === 'string' && word.length > 0)
  );
}

function isControllableParticipant(
  p: ParticipantView,
  checkByName: ReadonlyMap<string, CheckParticipant>,
  livePeerNames: ReadonlySet<string>,
  hasCheck: boolean,
): boolean {
  if (p.manual || p.name === 'SimulationController') return false;
  const cp = checkByName.get(p.name);
  if (cp && isIneligibleCheckParticipant(cp)) return false;
  if (p.state === 'disabled' || (cp && (cp.enabled === false || cp.status === 'disabled'))) {
    if (!cp || !isPositiveStandbyCheckParticipant(cp)) return false;
  }
  if (livePeerNames.has(p.name)) return true;
  if (hasCheck && !cp) return false;
  if (p.controlLink && UNCONTROLLABLE_LINK_STATES.has(p.controlLink.state)) return false;
  return true;
}

function classifyParticipantOutcome(
  p: ParticipantView,
  interrupted: boolean,
  launcherGone: boolean,
): 'bad' | 'stopped' | 'unknown' | 'good' | 'plain' {
  if (launcherGone && !SETTLED.has(p.state ?? '')) return 'unknown';
  if (isParticipantLaunching(p.state)) return p.state === 'joined' ? 'good' : 'plain';
  const decided = p.failure !== null;
  const failed =
    decided ||
    p.state === 'killed' ||
    (p.state === 'ended' && (p.exitCode ?? 0) !== 0) ||
    (p.state === 'not_started' && p.message !== null) ||
    p.signal !== null;
  const stopped =
    failed &&
    !decided &&
    (p.stopRequested || (interrupted && !(p.state === 'ended' && (p.exitCode ?? 0) !== 0)));
  if (stopped) return 'stopped';
  if (failed) return 'bad';
  return 'plain';
}

/** participant の失敗・不明・制御リンク異常・終了後残留の件数を集計する（サブタブのバッジ用）。 */
export function countParticipantIssues(
  participants: readonly ParticipantView[],
  options: {
    interrupted: boolean;
    launcherGone: boolean;
    stays: ReadonlyMap<string, string>;
  },
): ParticipantIssueCounts {
  let errors = 0;
  let warnings = 0;
  for (const p of participants) {
    const tone = classifyParticipantOutcome(p, options.interrupted, options.launcherGone);
    if (tone === 'bad') errors++;
    else if (tone === 'unknown') warnings++;
    if (p.controlLink && controlLabel(p.controlLink).trouble) warnings++;
    if (p.manual && options.stays.has(p.name)) warnings++;
  }
  return { errors, warnings };
}

/** 実行中の participant ごとの状態（起動、参加、終了と終了コード）と、操作対象 peer の個別開始・停止。 */
@Component({
  selector: 'app-participant-status',
  imports: [MatButtonModule, RunAction],
  template: `
    @if (hasUnknown()) {
      <p class="unknown-hint" data-testid="participants-unknown" i18n>
        ランチャーが先に終わったので、終わりを知らせてこなかった participant
        がどうなったかはわかりません。
      </p>
    }
    <ul class="list" aria-label="participant の状態" i18n-aria-label>
      @for (row of rows(); track row.name; let i = $index) {
        <li
          class="item"
          [attr.data-state]="row.tone"
          [attr.data-peer-op]="row.control?.phase ?? null"
          [attr.data-testid]="'status-' + row.name"
        >
          <span class="name">{{ row.name }}</span>
          <span class="state" [title]="row.raw">
            <span class="mark" aria-hidden="true">{{ row.mark }}</span>
            {{ row.label }}
          </span>
          @if (row.failure) {
            <span class="exit" [title]="row.failureRaw">{{ row.failure }}</span>
          }
          @if (row.exit !== null) {
            <span class="exit" i18n>終了コード {{ row.exit }}</span>
          }
          @if (row.signal) {
            <span class="exit" i18n>シグナル {{ row.signal }}</span>
          }
          @if (row.lastKnown) {
            <span class="exit" i18n>最後の知らせ: {{ row.lastKnown }}</span>
          }
          @if (row.controlLink; as control) {
            <span
              class="control"
              [class.trouble]="control.trouble"
              [title]="control.raw"
              [attr.data-testid]="'control-' + row.name"
            >
              @if (control.trouble) {
                <span class="mark" aria-hidden="true">⚠</span>
              }
              {{ control.text }}
            </span>
          }
          @if (row.required === false) {
            <span class="optional" i18n>任意</span>
          }
          @if (row.control; as ctrl) {
            <div class="peer-controls" [attr.data-testid]="'peer-controls-' + row.name">
              @if (ctrl.showToggle) {
                <button
                  matButton="tonal"
                  type="button"
                  [attr.data-testid]="'peer-toggle-' + row.name"
                  [attr.data-action]="ctrl.op ?? 'none'"
                  [disabled]="!ctrl.canAct"
                  disabledInteractive
                  [attr.aria-label]="ctrl.buttonAriaLabel"
                  [attr.aria-describedby]="ctrl.note ? 'peer-note-' + i : null"
                  appRunAction
                  [appRunActionContext]="ctrl.actionContext"
                  (click)="onTogglePeer(row.name, ctrl)"
                >
                  {{ ctrl.buttonLabel }}
                </button>
              }
              @if (ctrl.showStartInputs) {
                <select
                  class="peer-mode"
                  [attr.data-testid]="'peer-mode-' + row.name"
                  [attr.aria-label]="ctrl.modeAriaLabel"
                  [value]="ctrl.mode"
                  [disabled]="ctrl.inputsDisabled"
                  (change)="onModeChange(row.name, $event)"
                >
                  <option value="reset">{{ modeResetLabel }}</option>
                  <option value="keep">{{ modeKeepLabel }}</option>
                  <option value="explicit">{{ modeExplicitLabel }}</option>
                </select>
                @if (ctrl.mode === 'explicit') {
                  <input
                    type="text"
                    class="peer-inputs"
                    [placeholder]="explicitPlaceholder"
                    [attr.data-testid]="'peer-inputs-' + row.name"
                    [attr.aria-label]="ctrl.explicitAriaLabel"
                    [attr.aria-describedby]="'peer-help-' + i"
                    [value]="ctrl.explicitText"
                    [disabled]="ctrl.inputsDisabled"
                    (input)="onExplicitInput(row.name, $event)"
                  />
                  <span class="peer-note" [id]="'peer-help-' + i">
                    <span i18n>変数名=値 の形式で、複数ある場合はカンマで区切ります。</span>
                    @if (ctrl.writableNames) {
                      <span i18n>書き込める変数: {{ ctrl.writableNames }}</span>
                    }
                  </span>
                }
              }
              @if (ctrl.note; as note) {
                <span
                  class="peer-note"
                  [id]="'peer-note-' + i"
                  [attr.data-testid]="'peer-note-' + row.name"
                  [attr.data-outcome]="note.outcome"
                  [attr.role]="note.alert ? 'alert' : 'status'"
                  >{{ note.text }}</span
                >
              }
            </div>
          }
          @if (row.command; as command) {
            <div class="manual" [attr.data-testid]="'manual-command-' + row.name">
              @if (command.environment.length > 0) {
                <div [attr.data-testid]="'manual-environment-' + row.name">
                  <span i18n>
                    起動する前に、次の環境変数を設定します（設定の書き方は、シェルや IDE
                    によって違います）:
                  </span>
                  <ul class="environment">
                    @for (variable of command.environment; track variable.name) {
                      <li [attr.data-testid]="'manual-variable-' + variable.name">
                        <span i18n>名前</span>
                        <code class="variable-name">{{ variable.name }}</code>
                        <span i18n>値</span>
                        <code class="variable-value">{{ variable.value }}</code>
                        <button
                          matButton
                          type="button"
                          (click)="copy(row.name + '/' + variable.name, variable.assignment)"
                          [attr.aria-label]="copyVariableLabel(variable.name)"
                          [title]="variable.assignment"
                        >
                          @if (copied() === row.name + '/' + variable.name) {
                            <ng-container i18n>コピーしました</ng-container>
                          } @else {
                            <ng-container i18n>名前=値 をコピー</ng-container>
                          }
                        </button>
                      </li>
                    }
                  </ul>
                </div>
              }
              @if (command.directory) {
                <span i18n>ディレクトリ</span>
                <code class="directory">{{ command.directory }}</code>
                <span i18n>で、次のコマンドを実行します:</span>
              } @else {
                <span i18n>次のコマンドを実行します:</span>
              }
              <pre class="command"><code>{{ command.line }}</code></pre>
              <button
                matButton
                type="button"
                (click)="copy(row.name, command.line)"
                [attr.aria-label]="copyLabel(row.name)"
              >
                @if (copied() === row.name) {
                  <ng-container i18n>コピーしました</ng-container>
                } @else {
                  <ng-container i18n>コピー</ng-container>
                }
              </button>
            </div>
          }
          @if (row.stays; as stays) {
            <span
              class="stays"
              [title]="stays"
              [attr.data-testid]="'manual-stays-' + row.name"
              i18n
            >
              シミュレーションが終わっても残っています。ランチャーは終わらせないので、自分で終わらせてください。
            </span>
          }
          @if (row.omitted) {
            <span class="omitted" i18n>大きすぎて省いた欄: {{ row.omitted }}</span>
          }
        </li>
      } @empty {
        <li class="optional" i18n>まだ participant の知らせがありません。</li>
      }
    </ul>
  `,
  styles: `
    .list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 14em), 1fr));
      gap: var(--app-space-2);
    }
    .item {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0 var(--app-space-2);
      padding: var(--app-space-2);
      border-radius: var(--mat-sys-corner-small);
      background: var(--mat-sys-surface-container-low);
      min-inline-size: 0;
      overflow-wrap: anywhere;
    }
    .name {
      font: var(--mat-sys-title-small);
      flex-basis: 100%;
    }
    .item[data-state='bad'] .state,
    .item[data-state='bad'] .exit {
      color: var(--mat-sys-error);
    }
    .item[data-state='stopped'] .state,
    .item[data-state='stopped'] .exit {
      color: var(--mat-sys-on-surface-variant);
    }
    .item[data-state='good'] .state {
      color: var(--mat-sys-primary);
    }
    .item[data-state='unknown'] .state {
      color: var(--mat-sys-on-surface-variant);
    }
    .unknown-hint {
      margin: 0 0 var(--app-space-2);
      color: var(--mat-sys-on-surface-variant);
    }
    .exit,
    .optional,
    .omitted,
    .control {
      color: var(--mat-sys-on-surface-variant);
    }
    .control.trouble {
      color: var(--mat-sys-error);
    }
    .peer-controls {
      flex-basis: 100%;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--app-space-1) var(--app-space-2);
      margin-top: var(--app-space-1);
    }
    .peer-mode,
    .peer-inputs {
      font: var(--mat-sys-body-small);
      padding: 2px var(--app-space-1);
      border: 1px solid var(--mat-sys-outline-variant);
      border-radius: var(--mat-sys-corner-extra-small);
      background: var(--mat-sys-surface);
      color: var(--mat-sys-on-surface);
      max-inline-size: 100%;
    }
    .peer-note {
      flex-basis: 100%;
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-on-surface-variant);
    }
    .peer-note[data-outcome='refused'],
    .peer-note[data-outcome='unknown'],
    .peer-note[data-outcome='local-error'] {
      color: var(--mat-sys-error);
    }
    .omitted {
      flex-basis: 100%;
      font: var(--mat-sys-body-small);
    }
    .manual {
      flex-basis: 100%;
      min-inline-size: 0;
    }
    .command {
      margin: var(--app-space-1) 0;
      padding: var(--app-space-2);
      border-radius: var(--mat-sys-corner-extra-small);
      background: var(--mat-sys-surface-container-high);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      user-select: all;
    }
    .environment {
      margin: var(--app-space-1) 0;
      padding: 0;
      list-style: none;
    }
    .environment li {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0 var(--app-space-2);
    }
    .stays {
      flex-basis: 100%;
      color: var(--mat-sys-error);
    }
  `,
})
export class ParticipantStatus implements OnInit {
  private readonly list = new Intl.ListFormat(inject(LOCALE_ID), { type: 'conjunction' });
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  readonly participants = input.required<readonly ParticipantView[]>();
  /** 利用者が止めた実行か。止めたことによるシグナルや強制終了は、失敗の色にしない。 */
  readonly interrupted = input(false);
  /**
   * ランチャーが結果を出さずに終わった。終わりを知らせてこなかった participant は、最後に届いた状態（「参加した」
   * など）のままでは誤りなので「不明」にする。
   */
  readonly launcherGone = input(false);
  /** 実行が終わった（結果が出た）。参加しなかった、自分で起動する participant をそう出す。 */
  readonly ended = input(false);
  /**
   * 自分で起動した participant のうち、終わった後もシミュレーションに残っているとランチャーが知らせたもの（名前から
   * ランチャーのログの行へ）。
   */
  readonly stays = input<ReadonlyMap<string, string>>(new Map());
  /** 実行中画面から有効化したときだけ、操作可能な participant に個別 Start/Stop を表示する。 */
  readonly peerControls = input(false);

  /** 最後に押したコピーのボタン（copy の key）。 */
  protected readonly copied = signal<string | null>(null);

  protected readonly modeResetLabel = $localize`:@@peerControlModeReset:入力をリセット`;
  protected readonly modeKeepLabel = $localize`:@@peerControlModeKeep:GUI の入力を保持`;
  protected readonly modeExplicitLabel = $localize`:@@peerControlModeExplicit:初期値を明示指定`;
  protected readonly explicitPlaceholder = $localize`:@@peerControlExplicitExample:例: engine.throttle=85`;

  private front: Front | null = null;
  private low: GuiClient | null = null;
  private ecuVariables: EcuVariables | null = null;
  private opTracker: PeerOpTracker | null = null;
  private readonly peerControlsReady = signal(false);
  private readonly frontStatus = signal<FrontStatus | null>(null);
  private readonly frontControls = signal<FrontControls | null>(null);
  private readonly frontScenario = signal<FrontScenario | null>(null);
  private readonly sessionView = signal<SessionView | null>(null);
  private readonly opVersion = signal(0);
  private readonly modes = signal<ReadonlyMap<string, RestartInputMode>>(new Map());
  private readonly explicitTexts = signal<ReadonlyMap<string, string>>(new Map());
  // Tie a refusal to the state at dispatch, even if the peer changed before HTTP settled.
  private readonly noteContexts = new Map<
    string,
    { state: ParticipantView['state']; connected: boolean }
  >();
  private readonly localErrors = signal<ReadonlyMap<string, string>>(new Map());

  /**
   * Reference-identity tokens for `RunAction` (`Object.is`): invalidated synchronously whenever
   * that peer's own live context changes (including pre-render round-trips and tracker busy),
   * while untouched by unrelated notifications.
   */
  private readonly peerContextTokens = new Map<string, { readonly value: string }>();

  constructor() {
    effect(() => {
      if (this.peerControls()) this.ensurePeerControls();
    });
    effect(() => {
      this.opVersion();
      const localErrors = this.localErrors();
      if (!this.opTracker || !this.ecuVariables) return;
      for (const p of this.participants()) {
        const context = this.noteContexts.get(p.name);
        if (!context) continue;
        const { busy, problem } = this.opTracker.get(p.name);
        const connected = this.ecuVariables.peerConnected(p.name);
        if (busy) {
          // Started/joined before a Start reply does not establish a live connection.
          if (!context.connected && isParticipantLaunching(p.state)) context.state = p.state;
          continue;
        }
        if (
          p.state !== context.state ||
          (connected !== context.connected &&
            this.ecuVariables.ready() &&
            (connected || problem?.outcome !== 'unknown'))
        ) {
          this.clearLocalError(p.name);
          this.opTracker.clearProblem(p.name);
          this.noteContexts.delete(p.name);
        } else if (!problem && !localErrors.has(p.name)) {
          this.noteContexts.delete(p.name);
        }
      }
    });
    effect(() => {
      this.participants();
      this.ended();
      this.launcherGone();
      this.invalidateChangedPeerContexts();
    });
  }

  ngOnInit(): void {
    if (this.peerControls()) this.ensurePeerControls();
  }

  private ensurePeerControls(): void {
    if (this.opTracker) return;
    const front = this.injector.get(GUI_FRONT);
    const low = getLowClient(front);
    const ecuVariables = this.injector.get(EcuVariables);
    const tracker = createPeerOpTracker(front);
    this.front = front;
    this.low = low;
    this.ecuVariables = ecuVariables;
    this.opTracker = tracker;
    this.frontStatus.set(front.status.get());
    this.frontControls.set(front.controls.get());
    this.frontScenario.set(front.scenario.get());
    this.sessionView.set(low.session.session.get());
    this.peerControlsReady.set(true);

    const isActiveNow = (): boolean => {
      const sess = low.session.session.get();
      if (sess !== null && runOutcome(sess) !== 'running') return false;
      return isRunActiveStatus(front.status.get().run);
    };
    const currentTarget = (): RunTarget | null =>
      low.session.currentTarget() ?? front.status.get().target;

    let lastTarget: RunTarget | null = isActiveNow()
      ? (() => {
          const t = currentTarget();
          return t ? { instance: t.instance, run_id: t.run_id } : null;
        })()
      : null;
    let lastSwitchSeq = low.session.runSwitchSeq();

    const checkRunBoundary = () => {
      const target = currentTarget();
      const switchSeq = low.session.runSwitchSeq();
      const active = isActiveNow();
      const switchSeqChanged = switchSeq !== lastSwitchSeq;
      const targetSwitched =
        target !== null &&
        lastTarget !== null &&
        (target.instance !== lastTarget.instance || target.run_id !== lastTarget.run_id);
      const changed = !active || switchSeqChanged || targetSwitched;

      if (active) {
        if (target !== null) lastTarget = { instance: target.instance, run_id: target.run_id };
        else if (switchSeqChanged) lastTarget = null;
      } else {
        lastTarget = null;
      }
      lastSwitchSeq = switchSeq;

      if (changed) {
        if (this.localErrors().size > 0) this.localErrors.set(new Map());
        if (this.modes().size > 0) this.modes.set(new Map());
        if (this.explicitTexts().size > 0) this.explicitTexts.set(new Map());
        this.noteContexts.clear();
        this.peerContextTokens.clear();
      }
    };

    const unsubs = [
      front.status.subscribe((status) => {
        this.frontStatus.set(status);
        checkRunBoundary();
        this.invalidateChangedPeerContexts();
      }),
      front.controls.subscribe((controls) => {
        this.frontControls.set(controls);
        this.invalidateChangedPeerContexts();
      }),
      front.scenario.subscribe((scenario) => {
        this.frontScenario.set(scenario);
        this.invalidateChangedPeerContexts();
      }),
      low.session.session.subscribe((session) => {
        this.sessionView.set(session);
        checkRunBoundary();
        this.invalidateChangedPeerContexts();
      }),
      low.session.onMessages((batch) => {
        if (this.peerContextTokens.size === 0) return;
        const activeRunId = low.session.session.get()?.id ?? null;
        for (const msg of batch) {
          if (
            msg.type !== 'event' ||
            (activeRunId !== null && msg.run_id !== activeRunId) ||
            msg.event.event !== 'participant' ||
            !isParticipantLaunching(msg.event.state)
          ) {
            continue;
          }
          const token = this.peerContextTokens.get(msg.event.name);
          if (token && (token.value === 'start' || msg.event.state === 'started')) {
            this.peerContextTokens.delete(msg.event.name);
          }
        }
      }),
      low.variables.state.subscribe(() => {
        this.invalidateChangedPeerContexts();
      }),
      tracker.subscribe(() => {
        this.invalidateChangedPeerContexts();
        this.opVersion.update((v) => v + 1);
      }),
    ];
    this.destroyRef.onDestroy(() => {
      for (const off of unsubs) off();
      tracker.close();
      this.peerContextTokens.clear();
      this.opTracker = null;
      this.front = null;
      this.low = null;
      this.ecuVariables = null;
      this.peerControlsReady.set(false);
    });
  }

  private isLiveBlocked(): boolean {
    if (!this.front || !this.low) return true;
    const status = this.front.status.get();
    if (status.link !== 'online') return true;
    if (this.ended() || this.launcherGone() || !isRunActiveStatus(status.run) || !status.target) {
      return true;
    }
    const session = this.low.session.session.get();
    if (session !== null && runOutcome(session) !== 'running') return true;
    if (this.low.variables.state.get().status !== 'ready') return true;
    const controls = this.front.controls.get();
    const scenario = this.front.scenario.get();
    const scenarioActive =
      scenario !== null &&
      !scenario.handed_over &&
      (scenario.status === null || scenario.status === 'running');
    return scenarioActive || controls.write.reason?.code === 'scenario-running';
  }

  private liveParticipantOf(peer: string): ParticipantView | undefined {
    return (
      this.low?.session.session.get()?.participants.find((entry) => entry.name === peer) ??
      this.participants().find((entry) => entry.name === peer)
    );
  }

  private isPeerControllableNow(peer: string): boolean {
    if (!this.low) return false;
    const part = this.liveParticipantOf(peer);
    if (!part) return false;
    const check = this.low.session.session.get()?.check ?? null;
    const checkByName = new Map<string, CheckParticipant>();
    for (const cp of check?.participants ?? []) {
      if (cp.name) checkByName.set(cp.name, cp);
    }
    const livePeerNames = new Set(
      this.low.variables.state
        .get()
        .peers.filter((entry) => entry.connected)
        .map((entry) => entry.name),
    );
    return isControllableParticipant(part, checkByName, livePeerNames, check !== null);
  }

  private peerActionContextValue(peer: string): string {
    if (!this.front || !this.low || !this.opTracker) return 'blocked';
    if (this.isLiveBlocked()) return 'blocked';
    if (this.opTracker.isBusy(peer)) return 'busy';
    if (!this.isPeerControllableNow(peer)) return 'blocked';
    const livePeer = this.low.variables.state.get().peers.find((entry) => entry.name === peer);
    if (livePeer?.connected) {
      return typeof livePeer.incarnation === 'string' &&
        livePeer.incarnation.length > 0 &&
        typeof livePeer.connection_id === 'number' &&
        Number.isSafeInteger(livePeer.connection_id) &&
        livePeer.connection_id >= 1
        ? stopContext(livePeer.incarnation, livePeer.connection_id)
        : 'blocked';
    }
    const part = this.liveParticipantOf(peer);
    if (part && isParticipantLaunching(part.state)) {
      return 'blocked';
    }
    return 'start';
  }

  private invalidateChangedPeerContexts(): void {
    if (this.peerContextTokens.size === 0) return;
    for (const [peer, token] of [...this.peerContextTokens]) {
      if (this.peerActionContextValue(peer) !== token.value) {
        this.peerContextTokens.delete(peer);
      }
    }
  }

  private peerContextFn(
    peer: string,
    run: RunTarget | null,
    op: PeerRowControl['op'],
    target: WriteTargetRef | null,
  ): () => object {
    const rendered =
      op === 'stop' && target ? stopContext(target.incarnation, target.connection_id) : op;
    return () => {
      const liveRun = this.front?.status.get().target;
      const value = this.peerActionContextValue(peer);
      // Rows reuse buttons by name. A press on an outdated render must never match
      // a later RunAction read, even if the same button has caught up by click time.
      if (
        !run ||
        run.instance !== liveRun?.instance ||
        run.run_id !== liveRun.run_id ||
        rendered !== value
      ) {
        return {};
      }
      const existing = this.peerContextTokens.get(peer);
      if (existing?.value === value) return existing;
      const fresh = { value };
      this.peerContextTokens.set(peer, fresh);
      return fresh;
    };
  }

  private readonly globalBlockReason = computed<{ code: string; text: string } | null>(() => {
    if (!this.peerControlsReady() || !this.ecuVariables) return null;
    const status = this.frontStatus();
    if (!status) return null;
    if (status.link !== 'online') {
      return {
        code: status.link,
        text:
          status.link === 'connecting'
            ? $localize`:@@peerControlBlockedConnecting:サーバーへ接続しているため操作できません`
            : $localize`:@@peerControlBlockedOffline:サーバーとの接続が切れているため操作できません`,
      };
    }
    const session = this.sessionView();
    if (
      this.ended() ||
      this.launcherGone() ||
      !isRunActiveStatus(status.run) ||
      !status.target ||
      (session !== null && runOutcome(session) !== 'running')
    ) {
      return {
        code: 'not-running',
        text: $localize`:@@peerControlBlockedNotRunning:実行中のシミュレーションがありません`,
      };
    }
    if (!this.ecuVariables.ready()) {
      return {
        code: 'not-ready',
        text: $localize`:@@peerControlBlockedNotReady:変数の準備ができていないため個別の開始・停止はできません`,
      };
    }
    const controls = this.frontControls();
    const scenario = this.frontScenario();
    const scenarioActive =
      scenario !== null &&
      !scenario.handed_over &&
      (scenario.status === null || scenario.status === 'running');
    if (scenarioActive || controls?.write.reason?.code === 'scenario-running') {
      return {
        code: 'scenario-running',
        text: $localize`:@@peerControlBlockedScenario:シナリオ実行中は個別の開始・停止はできません（全体の停止は使えます）`,
      };
    }
    return null;
  });

  private buildPeerControl(
    p: ParticipantView,
    checkByName: ReadonlyMap<string, CheckParticipant>,
    livePeerNames: ReadonlySet<string>,
    hasCheck: boolean,
    blocked: { code: string; text: string } | null,
  ): PeerRowControl | null {
    if (
      !this.peerControls() ||
      !this.peerControlsReady() ||
      !this.opTracker ||
      !this.ecuVariables
    ) {
      return null;
    }
    if (this.ended() || this.launcherGone()) return null;

    const opState = this.opTracker.get(p.name);
    const controllable = isControllableParticipant(p, checkByName, livePeerNames, hasCheck);
    if (!controllable && !opState.busy && opState.problem === null) return null;

    const connected = this.ecuVariables.peerConnected(p.name);
    const peerTarget = this.ecuVariables.peerTarget(p.name);
    const launchingBeforeLive = !connected && isParticipantLaunching(p.state);

    let op: 'start' | 'stop' | null;
    if (connected) {
      op = peerTarget ? 'stop' : null;
    } else if (launchingBeforeLive || !controllable) {
      op = null;
    } else {
      op = 'start';
    }
    const canAct = blocked === null && !opState.busy && op !== null;

    let buttonLabel: string;
    if (opState.phase === 'starting' || (launchingBeforeLive && opState.phase === 'idle')) {
      buttonLabel = $localize`:@@peerControlStarting:起動中…`;
    } else if (opState.phase === 'stopping') {
      buttonLabel = $localize`:@@peerControlStopping:停止中…`;
    } else if (connected) {
      buttonLabel = $localize`:@@peerControlStop:停止`;
    } else {
      buttonLabel = $localize`:@@peerControlStart:開始`;
    }

    const buttonAriaLabel = connected
      ? $localize`:@@peerControlStopAria:${p.name}:name: を停止`
      : $localize`:@@peerControlStartAria:${p.name}:name: を開始`;

    const mode = this.modes().get(p.name) ?? 'reset';
    const explicitText = this.explicitTexts().get(p.name) ?? '';
    const localError = this.localErrors().get(p.name) ?? null;

    let note: PeerRowNote | null = null;
    if (localError !== null) {
      note = { text: localError, outcome: 'local-error', alert: true };
    } else if (opState.problem !== null) {
      const detail = peerErrorMessage(opState.problem.code, opState.problem.message);
      note =
        opState.problem.outcome === 'unknown'
          ? {
              text: $localize`:@@peerControlOutcomeUnknown:成否不明: ${detail}:detail:`,
              outcome: 'unknown',
              alert: true,
            }
          : { text: detail, outcome: 'refused', alert: false };
    } else if (blocked !== null) {
      note = { text: blocked.text, outcome: 'blocked', alert: false };
    }

    const statusTarget = this.frontStatus()?.target ?? null;
    const renderedRunTarget = statusTarget
      ? { instance: statusTarget.instance, run_id: statusTarget.run_id }
      : null;
    const renderedPeerTarget =
      connected && peerTarget
        ? { incarnation: peerTarget.incarnation, connection_id: peerTarget.connection_id }
        : null;

    return {
      runTarget: renderedRunTarget,
      op,
      peerTarget: renderedPeerTarget,
      phase: opState.phase,
      canAct,
      showToggle: controllable,
      buttonLabel,
      buttonAriaLabel,
      showStartInputs: !connected && !launchingBeforeLive && controllable,
      inputsDisabled: blocked !== null || opState.busy,
      mode,
      modeAriaLabel: $localize`:@@peerControlModeAria:${p.name}:name: の再起動時の入力設定`,
      writableNames:
        mode === 'explicit'
          ? (this.ecuVariables
              .catalogPeers()
              .find((peer) => peer.name === p.name)
              ?.variables.filter((v) => v.writable)
              .map((v) => v.name)
              .join(', ') ?? '')
          : '',
      explicitText,
      explicitAriaLabel: $localize`:@@peerControlExplicitAria:${p.name}:name: の初期入力 (var=value)`,
      note,
      actionContext: this.peerContextFn(p.name, renderedRunTarget, op, renderedPeerTarget),
    };
  }

  protected readonly rows = computed(() => {
    this.opVersion();
    const controlsActive = this.peerControls() && this.peerControlsReady() && !!this.ecuVariables;
    const livePeers = controlsActive ? this.ecuVariables!.peers() : [];
    const livePeerNames = new Set(
      livePeers.filter((peer) => peer.connected).map((peer) => peer.name),
    );
    const check = controlsActive ? (this.sessionView()?.check ?? null) : null;
    const checkByName = new Map<string, CheckParticipant>();
    if (controlsActive) {
      for (const cp of check?.participants ?? []) {
        if (cp.name) checkByName.set(cp.name, cp);
      }
    }
    const blocked = controlsActive ? this.globalBlockReason() : null;

    return this.participants().map((p) => {
      const omitted = p.omittedFields.length > 0 ? this.list.format(p.omittedFields) : null;
      // ECU の変数との接続（ランチャーの英語の状態は title に）
      // The live event feed and final result can still include fields from an earlier connection.
      const live = isParticipantLaunching(p.state);
      const staleLink =
        p.controlLink?.state === 'connected' &&
        (SETTLED.has(p.state ?? '') ||
          this.launcherGone() ||
          (controlsActive && this.ecuVariables!.ready() && !livePeerNames.has(p.name)));
      const controlLink =
        p.controlLink && !staleLink
          ? { ...controlLabel(p.controlLink), raw: p.controlLink.state }
          : null;
      const tone = classifyParticipantOutcome(p, this.interrupted(), this.launcherGone());
      if (tone === 'unknown') {
        return {
          name: p.name,
          label: $localize`不明`,
          mark: '?',
          tone,
          exit: null,
          signal: null,
          lastKnown: p.state === null ? null : participantStateLabel(p.state),
          required: p.required,
          omitted,
          raw: p.state ?? '',
          failure: null,
          failureRaw: null,
          controlLink,
          control: null as PeerRowControl | null,
          command: null,
          stays: null,
        };
      }
      // ランチャーが失敗と決めた participant は、プロセスが終わる前でもすぐに失敗として出す（後の ended でも残す）
      const decided = !live && p.failure !== null;
      // 自分で起動する participant: 待っている間は、起動するコマンドを出す（ランチャーのままの文字列。テキストとして出す）
      const waiting = p.manual && p.state === 'manual' && !decided;
      return {
        name: p.name,
        label: decided
          ? participantStateLabel('failed')
          : waiting && this.ended()
            ? $localize`参加しなかった（自分で起動）`
            : p.manual && p.state === 'joined'
              ? $localize`参加した（自分で起動）`
              : participantStateLabel(p.state),
        // 色だけで伝えないための形
        mark:
          tone === 'stopped'
            ? '■'
            : tone === 'bad'
              ? '✕'
              : p.state === 'joined'
                ? '●'
                : p.state === 'ended'
                  ? '✓'
                  : '○',
        tone,
        exit: live ? null : p.exitCode,
        signal: live ? null : p.signal,
        lastKnown: null,
        required: p.required,
        omitted,
        raw: p.state === 'not_started' && p.message ? `${p.state}: ${p.message}` : (p.state ?? ''),
        // 理由は日本語で、ランチャーの英語（reason と message）は title に
        failure: decided ? (p.failure ? failureReasonLabel(p.failure) : null) : null,
        failureRaw: decided ? [p.failure, p.message].filter(Boolean).join(': ') : null,
        controlLink,
        control: this.buildPeerControl(p, checkByName, livePeerNames, check !== null, blocked),
        command:
          waiting && !this.ended() && p.commandLine !== null
            ? {
                line: p.commandLine,
                directory: p.workingDirectory,
                // ランチャーが言う環境変数（registry がネットワークで待ち受けるとき）。設定の書き方はシェルや IDE
                // ごとに違うので、名前と値を分けて出し、コピーは多くの場所でそのまま使える 名前=値 にする
                environment: Object.entries(p.environment).map(([name, value]) => ({
                  name,
                  value,
                  assignment: `${name}=${value}`,
                })),
              }
            : null,
        stays: p.manual ? (this.stays().get(p.name) ?? null) : null,
      };
    });
  });

  protected onModeChange(peer: string, event: Event): void {
    const value = (event.target as HTMLSelectElement).value as RestartInputMode;
    this.modes.update((prev) => {
      const next = new Map(prev);
      next.set(peer, value);
      return next;
    });
    this.clearLocalError(peer);
  }

  protected onExplicitInput(peer: string, event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.explicitTexts.update((prev) => {
      const next = new Map(prev);
      next.set(peer, value);
      return next;
    });
    this.clearLocalError(peer);
  }

  private clearLocalError(peer: string): void {
    if (!this.localErrors().has(peer)) return;
    this.localErrors.update((prev) => {
      const next = new Map(prev);
      next.delete(peer);
      return next;
    });
  }

  protected onTogglePeer(
    peer: string,
    rendered?: Pick<PeerRowControl, 'runTarget' | 'op' | 'peerTarget'>,
  ): void {
    if (!this.front || !this.low || !this.ecuVariables || !this.opTracker) return;
    if (this.isLiveBlocked()) return;
    if (this.opTracker.isBusy(peer)) return;
    const runTarget = this.front.status.get().target;
    if (!runTarget) return;

    if (rendered !== undefined) {
      if (rendered.op === null || rendered.runTarget === null) return;
      if (
        rendered.runTarget.instance !== runTarget.instance ||
        rendered.runTarget.run_id !== runTarget.run_id
      ) {
        return;
      }
    }

    const livePeer = this.low.variables.state.get().peers.find((entry) => entry.name === peer);
    const liveConnected = livePeer?.connected === true;
    const livePeerTarget: WriteTargetRef | null =
      liveConnected &&
      typeof livePeer?.incarnation === 'string' &&
      livePeer.incarnation.length > 0 &&
      typeof livePeer.connection_id === 'number' &&
      Number.isSafeInteger(livePeer.connection_id) &&
      livePeer.connection_id >= 1
        ? { incarnation: livePeer.incarnation, connection_id: livePeer.connection_id }
        : null;

    const state = this.participants().find((p) => p.name === peer)?.state ?? null;
    if (rendered?.op === 'stop') {
      if (!livePeerTarget || !rendered.peerTarget) return;
      if (
        livePeerTarget.incarnation !== rendered.peerTarget.incarnation ||
        livePeerTarget.connection_id !== rendered.peerTarget.connection_id
      ) {
        return;
      }
    }
    if (liveConnected) {
      if (rendered?.op === 'start' || !livePeerTarget) return;
      this.noteContexts.set(peer, { state, connected: true });
      this.clearLocalError(peer);
      void this.opTracker.stop(peer, runTarget, livePeerTarget).catch(() => undefined);
      return;
    }

    if (!this.isPeerControllableNow(peer)) return;

    const part = this.liveParticipantOf(peer);
    if (part && isParticipantLaunching(part.state)) return;

    this.noteContexts.set(peer, { state, connected: false });
    this.clearLocalError(peer);

    const mode = this.modes().get(peer) ?? 'reset';
    let startOpts: PeerStartOptions | undefined;
    if (mode === 'keep') {
      startOpts = { keepInputs: 'all' };
    } else if (mode === 'explicit') {
      const parsed = parseExplicitInitialInputs(this.explicitTexts().get(peer) ?? '');
      if (!parsed.ok) {
        this.localErrors.update((prev) => {
          const next = new Map(prev);
          next.set(peer, parsed.message);
          return next;
        });
        return;
      }
      startOpts = Object.keys(parsed.inputs).length > 0 ? { initialInputs: parsed.inputs } : {};
    }
    void this.opTracker.start(peer, runTarget, startOpts).catch(() => undefined);
  }

  protected copyLabel(name: string): string {
    return $localize`${name}:name: を起動するコマンドをコピー`;
  }

  protected copyVariableLabel(name: string): string {
    return $localize`環境変数 ${name}:name: を 名前=値 の形でコピー`;
  }

  /** key: コマンドは participant の名前、環境変数は「participant/変数」。押したボタンだけを「コピーしました」にする。 */
  protected copy(key: string, text: string): void {
    void navigator.clipboard?.writeText(text).then(() => this.copied.set(key));
  }

  protected readonly hasUnknown = computed(() => this.rows().some((row) => row.tone === 'unknown'));
}
