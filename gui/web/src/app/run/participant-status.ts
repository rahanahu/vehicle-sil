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
import type { Front, PeerStartOptions, RunTarget, WriteTargetRef } from '@vehicle-sil/gui-client';
import {
  getLowClient,
  runOutcome,
  type GuiClient,
  type ParticipantView,
} from '@vehicle-sil/gui-client/low';
import {
  createPeerControlView,
  createPeerOpTracker,
  parseExplicitInitialInputs,
  type PeerActionPin,
  type PeerControlRow,
  type PeerControlSnapshot,
  type PeerControlView,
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

type RestartInputMode = 'reset' | 'keep' | 'explicit';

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

/** Real launcher participant states where a peer process is launching/joined before live variables connect. */
function isParticipantLaunching(state: string | null): boolean {
  return state === 'started' || state === 'joined';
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
  private peerView: PeerControlView | null = null;
  private readonly controlSnapshot = signal<PeerControlSnapshot | null>(null);
  private readonly opVersion = signal(0);
  private readonly modes = signal<ReadonlyMap<string, RestartInputMode>>(new Map());
  private readonly explicitTexts = signal<ReadonlyMap<string, string>>(new Map());
  // Tie a refusal to the state at dispatch, even if the peer changed before HTTP settled.
  private readonly noteContexts = new Map<
    string,
    { state: ParticipantView['state']; connected: boolean }
  >();
  private readonly localErrors = signal<ReadonlyMap<string, string>>(new Map());
  // Cached execution pins returned to `RunAction` (`Object.is`): invalidated automatically by
  // `PeerControlView.isActionCurrent()` across peer swaps, round-trips, and transient launches.
  private readonly cachedPins = new Map<string, PeerActionPin>();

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
      const parts = this.participants();
      if (this.ended() || this.launcherGone()) {
        this.cachedPins.clear();
        return;
      }
      const view = this.peerView;
      if (!view || this.cachedPins.size === 0) return;
      const snap = view.state.get();
      for (const p of parts) {
        const cached = this.cachedPins.get(p.name);
        if (!cached) continue;
        const row = this.resolvePeerRow(p, snap);
        if (!view.isActionCurrent(cached) || row.action !== cached.action) {
          this.cachedPins.delete(p.name);
        }
      }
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
    const view = createPeerControlView(front, { tracker });
    this.front = front;
    this.low = low;
    this.ecuVariables = ecuVariables;
    this.opTracker = tracker;
    this.peerView = view;
    this.controlSnapshot.set(view.state.get());

    const isActiveNow = (): boolean => {
      const sess = low.session.session.get();
      if (sess !== null && runOutcome(sess) !== 'running') return false;
      const run = front.status.get().run;
      return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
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
        this.cachedPins.clear();
        this.opVersion.update((v) => v + 1);
      }
    };

    const unsubs = [
      view.state.subscribe((snap) => this.controlSnapshot.set(snap)),
      front.status.subscribe(checkRunBoundary),
      low.session.session.subscribe(checkRunBoundary),
      tracker.subscribe(() => this.opVersion.update((v) => v + 1)),
    ];
    this.destroyRef.onDestroy(() => {
      for (const off of unsubs) off();
      view.close();
      tracker.close();
      this.cachedPins.clear();
      this.peerView = null;
      this.opTracker = null;
      this.front = null;
      this.low = null;
      this.ecuVariables = null;
      this.controlSnapshot.set(null);
    });
  }

  private resolvePeerRow(p: ParticipantView, snap: PeerControlSnapshot): PeerControlRow {
    const row = snap.peer(p.name);
    const session = this.low?.session.session.get();
    const sessionPart = session?.participants.find((entry) => entry.name === p.name);
    if (
      sessionPart &&
      sessionPart.state === p.state &&
      sessionPart.manual === p.manual &&
      sessionPart.controlLink?.state === p.controlLink?.state
    ) {
      return row;
    }
    // Fallback when a host supplies ParticipantView entries differing from `session.participants`.
    const cp = session?.check?.participants.find((entry) => entry.name === p.name);
    const disabledWithoutStandbyEvidence =
      p.state === 'disabled' && !(cp && cp.enabled === false && cp.status === 'disabled');
    const lastConnected =
      row.connected ||
      (row.state === 'offline' && this.ecuVariables?.peerConnected(p.name) === true);
    const uncontrollableLink =
      p.controlLink?.state === 'not_offered' ||
      p.controlLink?.state === 'none' ||
      p.controlLink?.state === 'version_mismatch';
    if (
      p.manual ||
      p.state === 'manual' ||
      disabledWithoutStandbyEvidence ||
      (!lastConnected && uncontrollableLink)
    ) {
      return {
        ...row,
        controllable: false,
        state: row.state === 'offline' ? 'offline' : 'uncontrollable',
        action: null,
        canAct: false,
      };
    }
    if (row.state !== 'offline' && !row.connected && isParticipantLaunching(p.state)) {
      return { ...row, launching: true, state: 'launching', action: null, canAct: false };
    }
    return row;
  }

  private peerContextFn(
    peer: string,
    run: RunTarget | null,
    op: PeerRowControl['op'],
    target: WriteTargetRef | null,
  ): () => object {
    return () => {
      const view = this.peerView;
      if (!view || !run || !op || this.ended() || this.launcherGone()) return {};
      const part = this.participants().find((entry) => entry.name === peer);
      const matchesRendered = (pin: PeerActionPin): boolean =>
        pin.action === op &&
        pin.target.instance === run.instance &&
        pin.target.run_id === run.run_id &&
        (op === 'start' ||
          (pin.stopTarget !== null &&
            target !== null &&
            pin.stopTarget.incarnation === target.incarnation &&
            pin.stopTarget.connection_id === target.connection_id));

      if (part && this.resolvePeerRow(part, view.state.get()).action !== op) {
        this.cachedPins.delete(peer);
        return {};
      }
      const existing = this.cachedPins.get(peer);
      if (existing && view.isActionCurrent(existing) && matchesRendered(existing)) {
        return existing;
      }
      const fresh = view.captureAction(peer);
      if (!fresh || !matchesRendered(fresh)) {
        this.cachedPins.delete(peer);
        return {};
      }
      this.cachedPins.set(peer, fresh);
      return fresh;
    };
  }

  private readonly globalBlockReason = computed<{ code: string; text: string } | null>(() => {
    const snap = this.controlSnapshot();
    if (!snap) return null;
    if (this.ended() || this.launcherGone()) {
      return {
        code: 'not-running',
        text: $localize`:@@peerControlBlockedNotRunning:実行中のシミュレーションがありません`,
      };
    }
    const blocked = snap.blocked;
    if (!blocked) return null;
    switch (blocked.code) {
      case 'connecting':
        return {
          code: 'connecting',
          text: $localize`:@@peerControlBlockedConnecting:サーバーへ接続しているため操作できません`,
        };
      case 'offline':
      case 'rejected':
      case 'incompatible':
        return {
          code: blocked.code,
          text: $localize`:@@peerControlBlockedOffline:サーバーとの接続が切れているため操作できません`,
        };
      case 'not-running':
        return {
          code: 'not-running',
          text: $localize`:@@peerControlBlockedNotRunning:実行中のシミュレーションがありません`,
        };
      case 'not-ready':
        return {
          code: 'not-ready',
          text: $localize`:@@peerControlBlockedNotReady:変数の準備ができていないため個別の開始・停止はできません`,
        };
      case 'scenario-running':
        return {
          code: 'scenario-running',
          text: $localize`:@@peerControlBlockedScenario:シナリオ実行中は個別の開始・停止はできません（全体の停止は使えます）`,
        };
      default:
        return { code: blocked.code, text: blocked.message };
    }
  });

  private buildPeerControl(
    p: ParticipantView,
    row: PeerControlRow,
    blocked: { code: string; text: string } | null,
  ): PeerRowControl | null {
    if (!this.peerControls() || !this.opTracker || !this.ecuVariables) return null;
    if (this.ended() || this.launcherGone()) return null;

    const { op: opState, controllable, connected, launching, stopTarget } = row;
    if (!controllable && !opState.busy && opState.problem === null) return null;

    const offline = row.state === 'offline';
    // Keep the last known connected/launching UI slot while offline so a connected ECU does not
    // flip to Start and pop open restart-input controls on a transient WebSocket drop.
    const displayConnected = offline ? this.ecuVariables.peerConnected(p.name) : connected;
    const displayLaunching = offline
      ? !displayConnected && isParticipantLaunching(p.state)
      : launching;

    const op = row.action;
    const canAct = blocked === null && row.canAct;

    let buttonLabel: string;
    if (opState.phase === 'starting' || (displayLaunching && opState.phase === 'idle')) {
      buttonLabel = $localize`:@@peerControlStarting:起動中…`;
    } else if (opState.phase === 'stopping') {
      buttonLabel = $localize`:@@peerControlStopping:停止中…`;
    } else if (displayConnected) {
      buttonLabel = $localize`:@@peerControlStop:停止`;
    } else {
      buttonLabel = $localize`:@@peerControlStart:開始`;
    }

    const buttonAriaLabel = displayConnected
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

    const statusTarget =
      this.low?.session.currentTarget() ?? this.front?.status.get().target ?? null;
    const renderedRunTarget = statusTarget
      ? { instance: statusTarget.instance, run_id: statusTarget.run_id }
      : null;
    const renderedPeerTarget = stopTarget
      ? { incarnation: stopTarget.incarnation, connection_id: stopTarget.connection_id }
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
      showStartInputs: !displayConnected && !displayLaunching && controllable,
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
    const snap = this.peerControls() ? this.controlSnapshot() : null;
    const controlsActive = snap !== null && !!this.ecuVariables;
    const blocked = controlsActive ? this.globalBlockReason() : null;

    return this.participants().map((p) => {
      const omitted = p.omittedFields.length > 0 ? this.list.format(p.omittedFields) : null;
      // ECU の変数との接続（ランチャーの英語の状態は title に）
      // The live event feed and final result can still include fields from an earlier connection.
      const live = isParticipantLaunching(p.state);
      const controlRow = controlsActive ? this.resolvePeerRow(p, snap) : null;
      const staleLink =
        p.controlLink?.state === 'connected' &&
        (SETTLED.has(p.state ?? '') ||
          this.launcherGone() ||
          (controlRow !== null &&
            (controlRow.state === 'offline' ||
              (this.ecuVariables!.ready() && !controlRow.connected))));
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
        control: controlRow ? this.buildPeerControl(p, controlRow, blocked) : null,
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
    const view = this.peerView;
    if (!view || !this.opTracker || this.ended() || this.launcherGone()) return;
    const part = this.participants().find((p) => p.name === peer);
    if (part && !this.resolvePeerRow(part, view.state.get()).canAct) return;
    const pin = view.captureAction(peer);
    if (!pin) return;

    if (rendered !== undefined) {
      if (rendered.op !== pin.action || rendered.runTarget === null) return;
      if (
        rendered.runTarget.instance !== pin.target.instance ||
        rendered.runTarget.run_id !== pin.target.run_id
      ) {
        return;
      }
      if (
        pin.action === 'stop' &&
        (!rendered.peerTarget ||
          pin.stopTarget.incarnation !== rendered.peerTarget.incarnation ||
          pin.stopTarget.connection_id !== rendered.peerTarget.connection_id)
      ) {
        return;
      }
    }

    const state = part?.state ?? null;
    if (pin.action === 'stop') {
      this.noteContexts.set(peer, { state, connected: true });
      this.clearLocalError(peer);
      void this.opTracker.stop(peer, pin.target, pin.stopTarget).catch(() => undefined);
      return;
    }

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
    void this.opTracker.start(peer, pin.target, startOpts).catch(() => undefined);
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
