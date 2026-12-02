import { Injectable, computed, inject, signal } from '@angular/core';
import {
  ActionError,
  CheckResult,
  Intent,
  OperationName,
  RunTarget,
  ScenarioFile,
  Speed,
} from '@vehicle-sil/gui-client';

export type DraftSpeed = Exclude<Speed, null>;
import { GUI_FRONT, lastOperation, readableSignal } from './gui-client';

/** Scenario list loaded for a specific configuration file, shared between RunPage and ControlBar. */
export interface ScenarioOptionsState {
  readonly file: string;
  readonly scenarios: readonly ScenarioFile[];
}

/**
 * Applies the Tier 2 FreeRun / Scenario draft selection (`undefined` = defer to base intent,
 * `null` = FreeRun, `string` = scenario path) to a launch intent.
 */
export function applyScenarioDraftToIntent(
  intent: Intent,
  draftScenario: string | null | undefined,
): Intent {
  if (draftScenario === undefined) return intent;
  if (draftScenario === null) {
    const next: Intent = { ...intent };
    delete next.scenario;
    delete next.case;
    delete next.params;
    delete next.after_scenario;
    delete next.record_after_fail_ms;
    return next;
  }
  if (draftScenario === intent.scenario) return intent;
  const next: Intent = { ...intent, scenario: draftScenario };
  delete next.case;
  delete next.params;
  delete next.start_paused;
  return next;
}

/** Active Run-page launch target and validation state shared with Tier 2 header controls. */
export interface LaunchDraft {
  readonly file: string | null;
  readonly intent: Intent;
  readonly pageBlocked: boolean;
  readonly blockedReason?: string | null;
  readonly otherSelection?: boolean;
  readonly onRunPage?: boolean;
}

/**
 * 実行の照合と操作（開始、順に止める、待たずに止める）の、Angular の包み。アプリ全体で 1 つ。操作の可否と理由は
 * 正面の口の `controls`、照合と操作は正面の口の `check` と `run`（Promise）で、ここは自分で可否を推測せず、意図を
 * 組み直さない。応答の要約は、ライブラリがセッションの写しに当てる。
 */
@Injectable({ providedIn: 'root' })
export class RunCommands {
  private readonly front = inject(GUI_FRONT);
  private readonly control = this.front.low.run;

  /** 各操作を押せるか、押せない理由（正面の口が言う）。 */
  readonly controls = readableSignal(this.front.controls);
  /** 実行の状態と、終わった実行の結果（正面の口の `status`）。 */
  readonly status = readableSignal(this.front.status);

  /** 開始を送って、応答を待っている。 */
  readonly starting = readableSignal(this.control.starting);
  /** 停止を送って、応答を待っている（どちらの停止か）。 */
  readonly stopping = readableSignal(this.control.currentStopping);
  /** 開始の応答を待っている間に、止めるよう頼んだ。 */
  readonly stopWhileStarting = computed(() => this.starting() && this.stopping() !== null);

  private readonly draftState = signal<LaunchDraft | null>(null);
  /** Latest configuration file and intent selected on the Run page, if any. */
  readonly launchDraft = this.draftState.asReadonly();

  private readonly draftSpeedState = signal<DraftSpeed | undefined>(undefined);
  /** Target speed chosen in Tier 2 while idle (controls initial launch speed on and off /). */
  readonly draftSpeed = this.draftSpeedState.asReadonly();

  private readonly scenarioOptionsState = signal<ScenarioOptionsState | null>(null);
  /** Available scenarios for the active configuration file, shared across routes. */
  readonly scenarioOptions = this.scenarioOptionsState.asReadonly();

  private readonly draftScenarioState = signal<string | null | undefined>(undefined);
  /** FreeRun (null) or scenario path chosen in Tier 2 or synced from RunPage; undefined defers to session/draft. */
  readonly draftScenario = this.draftScenarioState.asReadonly();

  private readonly runPageActiveState = signal(false);
  /** True while RunPage is mounted and actively managing scenario fetching. */
  readonly runPageActive = this.runPageActiveState.asReadonly();

  private readonly last = lastOperation(this.status, ['start', 'stop', 'force_stop']);
  /**
   * 最後の操作がこのアプリの開始か停止なら、それと正面の口の `status.problem`（いつ消えるかは正面の口が決める: 次の
   * 操作か、`status.run` が変わったとき）。それ以外は null。
   */
  readonly failure = this.last.failure;

  /**
   * `file` を `intent` で照合する（正面の口の `check`: 1 つずつ送り、同じ意図の照合は分け合う。`signal` が中断した
   * 照合は、待っている間なら送らない。`fresh` なら、送っている最中の照合は分け合わない）。失敗は呼んだ側のもの
   * （`status.problem` には出ない）。
   */
  check(
    intent: Intent,
    file: string,
    options: { signal?: AbortSignal; fresh?: boolean } = {},
  ): Promise<CheckResult> {
    return this.front.check(intent, { file, ...options });
  }

  /** `file` の実行を `intent` で始める。断られたら `status.problem` に出る。 */
  start(intent: Intent, file: string, options: { preserveScenario?: boolean } = {}): void {
    const draftSpeed = this.draftSpeedState();
    let effective =
      draftSpeed !== undefined && intent.speed === undefined
        ? { ...intent, speed: draftSpeed }
        : intent;
    if (!options.preserveScenario) {
      effective = applyScenarioDraftToIntent(effective, this.draftScenarioState());
    }
    this.draftSpeedState.set(undefined);
    this.send('start', () => this.front.run.start(effective, { file }));
  }

  /** 順に止める（participant の終わりを待つ）。 */
  stop(): void {
    this.send('stop', () => this.front.run.stop());
  }

  /** 待たずに止める（participant を強制終了する）。 */
  forceStop(target?: RunTarget): void {
    this.send('force_stop', () => this.front.run.forceStop(target));
  }

  /** Publish the Run page's selected file, intent, and whether page validation currently blocks start. */
  setLaunchDraft(draft: LaunchDraft): void {
    this.draftState.set(draft);
  }

  /** Set or clear the Tier 2 idle target speed override used for the next launch. */
  setDraftSpeed(speed: DraftSpeed | undefined): void {
    this.draftSpeedState.set(speed);
  }

  /** Publish the available scenarios for a configuration file. */
  setScenarioOptions(options: ScenarioOptionsState | null): void {
    this.scenarioOptionsState.set(options);
  }

  /** Set the shared FreeRun (null) / scenario path selection, or undefined to defer to session/draft. */
  setDraftScenario(scenario: string | null | undefined): void {
    this.draftScenarioState.set(scenario);
  }

  /** Mark whether RunPage is mounted so ControlBar avoids duplicate scenario fetches. */
  setRunPageActive(active: boolean): void {
    this.runPageActiveState.set(active);
  }

  /** Clear transient page-level check/validation blocking when leaving the Run page. */
  clearPageBlocking(): void {
    this.draftState.update((current) =>
      current ? { ...current, pageBlocked: false, blockedReason: null, onRunPage: false } : current,
    );
  }

  private send(op: OperationName, operation: () => Promise<void>): void {
    this.last.sending(op);
    operation().catch((error: unknown) => {
      // 失敗は正面の口が `status.problem` に置く
      if (!(error instanceof ActionError)) throw error;
    });
  }
}
