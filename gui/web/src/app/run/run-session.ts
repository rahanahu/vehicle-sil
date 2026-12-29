import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { RunTarget } from '@vehicle-sil/gui-client';
import { isRunActive } from '@vehicle-sil/gui-client/low';
import { RunCommands } from '../core/session/run-commands';
import { ServerConnection } from '../core/session/server-connection';

export type { StopAction } from '@vehicle-sil/gui-client/low';

/**
 * 実行の画面の操作（開始、停止、待たずに止める）と、そのための状態。画面の providers に置き、画面と同じ寿命。
 *
 * - セッションの状態はアプリ全体の接続（ServerConnection）に、ドラフトと操作は RunCommands にあり、ここはそれを
 *   まとめて読む（中身はクライアントのライブラリ）。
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

  /** アプリ全体の `LaunchDraft` と、その reactive snapshot。 */
  readonly draft = this.commands.draft;
  readonly draftSnapshot = this.commands.draftSnapshot;
  /** アプリ全体の `SpeedPreference` と、その reactive snapshot。 */
  readonly speedView = this.commands.speedView;
  /** 前の終了済み実行と、現在のドラフトの正規対象が異なるか。 */
  readonly otherSelection = this.commands.otherSelection;
  /** Active configuration file shared across Run and Design views. */
  readonly activeFile = this.commands.activeFile;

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

  /** 確認済みの `LaunchDraft` で新しい実行を始める。 */
  startDraft(options?: { readonly requirePassingCheck?: boolean }): Promise<boolean> {
    return this.commands.startDraft(options);
  }

  /** 確認した停止先が変わっていないか調べる。 */
  readonly currentTarget = () => this.server.currentTarget();

  /** Keep the target reactive even when one active Run replaces another. */
  readonly activeTarget = computed(() =>
    isRunActive(this.session()) ? this.currentTarget() : null,
  );

  /** 順に止める（participant の終わりを待つ）。何度頼んでも、待たずに止めることにはならない。 */
  stop(): void {
    this.commands.stop();
  }

  /** 待たずに止める（participant を強制終了する）。 */
  forceStop(target?: RunTarget): void {
    this.commands.forceStop(target);
  }

  /** Update the shared active configuration file. */
  setActiveFile(file: string | null): void {
    this.commands.setActiveFile(file);
  }

  /** 知らせを消す。 */
  dismissNotice(id: number): void {
    this.server.dismissNotice(id);
  }
}
