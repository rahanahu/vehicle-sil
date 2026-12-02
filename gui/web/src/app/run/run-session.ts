import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { CheckResult, Intent, RunTarget, isRunActive } from '@vehicle-sil/gui-client';
import {
  DraftSpeed,
  LaunchDraft,
  RunCommands,
  ScenarioOptionsState,
} from '../core/session/run-commands';
import { ServerConnection } from '../core/session/server-connection';

export type { StopAction } from '@vehicle-sil/gui-client';

/**
 * 実行の画面の操作（開始、停止、待たずに止める）と、そのための状態。画面の providers に置き、画面と同じ寿命。
 *
 * - セッションの状態はアプリ全体の接続（ServerConnection）に、操作とその状態は RunCommands にあり、ここはそれを
 *   まとめて読む（中身はクライアントのライブラリ）。
 * - 操作の応答（いまの要約）は、通知を待たずにセッションの写しへ当たる（押した直後に古い表示が残らない）。
 * - 開始と停止は別々に送る。開始の応答を待っている間も、止めるよう頼める。
 */
@Injectable()
export class RunSession {
  private readonly server = inject(ServerConnection);
  private readonly commands = inject(RunCommands);

  private readonly clock = signal(0);

  /** WebSocket の接続の状態。 */
  readonly connectionState = this.server.connectionState;
  /** 握手で断られた回数。 */
  readonly handshakeFailures = this.server.handshakeFailures;
  /** サーバーが「後でもう一度」で閉じた理由（つなぎ直している間だけ）。 */
  readonly tryAgainReason = this.server.tryAgainReason;
  /** サーバーと揃っている（つながっていて、再送を受け終えた）。 */
  readonly ready = this.server.ready;
  /** いまの（または最後の）セッション。 */
  readonly session = this.server.session;
  /** 常駐ランチャーの状態。 */
  readonly runtime = this.server.runtime;
  /** セッションにつながらない知らせ。 */
  readonly notices = this.server.notices;
  /** サーバーの口の版がこの画面と違うので、つながない（そのわけの英語の文）。違わなければ null。 */
  readonly incompatible = this.server.incompatible;
  /** この実行がランチャー上でまだ継続中か。止められるかはこれで決める。 */
  readonly launcherRunning = computed(() => isRunActive(this.session()));
  /** 実行がいまどうなっているか（`run`）と、終わった実行の結果（`result`）。正面の口の `status`。 */
  readonly status = this.commands.status;
  /** 実行の操作（開始、停止、待たずに止める）を押せるか、押せない理由（正面の口が言う）。 */
  readonly controls = this.commands.controls;
  /** 開始を送って、応答を待っている。 */
  readonly starting = this.commands.starting;
  /** 停止を送って、応答を待っている（どちらの停止か）。 */
  readonly stopping = this.commands.stopping;
  /** 開始の応答を待っている間に、止めるよう頼んだ。 */
  readonly stopWhileStarting = this.commands.stopWhileStarting;
  /** 最後の操作が開始か停止なら、それと正面の口の `status.problem`（RunCommands.failure）。 */
  readonly failure = this.commands.failure;

  /**
   * 経過時間（ミリ秒）。事象の t_ms から、次の事象までは時計で進める。
   * ランチャーが終わったら、またはつながっていない間は進めない。
   */
  readonly elapsedMs = computed(() => {
    const session = this.session();
    if (!session) return null;
    if (!isRunActive(session) || this.connectionState() !== 'open') return session.elapsedMs;
    this.clock();
    return session.elapsedMs + Math.max(0, Date.now() - this.server.lastEventAt());
  });

  constructor() {
    const timer = setInterval(() => this.clock.update((n) => n + 1), 1000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  /** `file` を `intent` で照合する（RunCommands.check）。 */
  check(
    intent: Intent,
    file: string,
    options: { signal?: AbortSignal; fresh?: boolean } = {},
  ): Promise<CheckResult> {
    return this.commands.check(intent, file, options);
  }

  /** `file` の実行を `intent` で始める。 */
  start(intent: Intent, file: string, options?: { preserveScenario?: boolean }): void {
    this.commands.start(intent, file, options);
  }

  /** 確認した停止先が変わっていないか調べる。 */
  readonly currentTarget = () => this.server.currentTarget();

  /** 順に止める（participant の終わりを待つ）。何度頼んでも、待たずに止めることにはならない。 */
  stop(): void {
    this.commands.stop();
  }

  /** 待たずに止める（participant を強制終了する）。 */
  forceStop(target?: RunTarget): void {
    this.commands.forceStop(target);
  }

  /** Remember the selected launch target so Tier 2 header controls can start/pause/stop cleanly. */
  setLaunchDraft(draft: LaunchDraft): void {
    this.commands.setLaunchDraft(draft);
  }

  /** Idle target speed chosen in Tier 2 header, if any. */
  readonly draftSpeed = this.commands.draftSpeed;

  /** Update or clear the Tier 2 idle target speed override. */
  setDraftSpeed(speed: DraftSpeed | undefined): void {
    this.commands.setDraftSpeed(speed);
  }

  /** Available scenarios for the active config file, shared with Tier 2 header. */
  readonly scenarioOptions = this.commands.scenarioOptions;
  /** Shared FreeRun / scenario selection from Tier 2 header or RunPage. */
  readonly draftScenario = this.commands.draftScenario;

  /** Publish scenario list for the active configuration file. */
  setScenarioOptions(options: ScenarioOptionsState | null): void {
    this.commands.setScenarioOptions(options);
  }

  /** Sync FreeRun (null) or scenario path selection with Tier 2 header. */
  setDraftScenario(scenario: string | null | undefined): void {
    this.commands.setDraftScenario(scenario);
  }

  /** Inform RunCommands whether RunPage is mounted. */
  setRunPageActive(active: boolean): void {
    this.commands.setRunPageActive(active);
  }

  /** Clear transient Run-page validation blocking on route unmount. */
  clearPageBlocking(): void {
    this.commands.clearPageBlocking();
  }

  /** 知らせを消す。 */
  dismissNotice(id: number): void {
    this.server.dismissNotice(id);
  }
}
