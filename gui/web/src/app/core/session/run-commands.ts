import { Injectable, computed, inject, signal } from '@angular/core';
import {
  ActionError,
  CheckResult,
  Intent,
  OperationName,
  RunTarget,
  Speed,
  StagedParameterInput,
  VariableScalar,
  errorMessage,
} from '@vehicle-sil/gui-client';

export type DraftSpeed = Exclude<Speed, null>;
import { GUI_FRONT, lastOperation, readableSignal } from './gui-client';

/** Real-time lock metadata extracted from `check.raw.time_lock`. */
export interface RealTimeLockInfo {
  readonly locked: boolean;
  readonly because: readonly string[];
}

/** Extracts `time_lock` (`{ locked, because }`) from a `CheckResult`'s raw payload, if present. */
export function extractTimeLock(check: CheckResult | null | undefined): RealTimeLockInfo | null {
  const raw: unknown = check?.raw?.['time_lock'];
  if (typeof raw !== 'object' || raw === null) return null;
  const locked = Reflect.get(raw, 'locked');
  if (typeof locked !== 'boolean') return null;
  const rawBecause = Reflect.get(raw, 'because');
  const because = Array.isArray(rawBecause)
    ? rawBecause.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  return { locked, because };
}

/** Removes scenario-specific fields from an intent when Tier 2 FreeRun override is active. */
export function withoutScenarioFields(intent: Intent): Intent {
  const next: Intent = { ...intent };
  delete next.scenario;
  delete next.case;
  delete next.params;
  delete next.after_scenario;
  delete next.record_after_fail_ms;
  return next;
}

/** Options controlling whether Tier 2 idle overrides apply to a start request. */
export interface StartOptions {
  /** Keep scenario fields even when Tier 2 FreeRun override is active (e.g. exact session rerun). */
  readonly preserveScenario?: boolean;
  /** Keep `intent.speed` and leave `draftSpeed` untouched (e.g. exact session rerun). */
  readonly preserveIntentSpeed?: boolean;
}

/** Active Run-page launch target and validation state shared with Tier 2 header controls. */
export interface LaunchDraft {
  readonly file: string | null;
  readonly intent: Intent;
  readonly pageBlocked: boolean;
  readonly blockedReason?: string | null;
  readonly otherSelection?: boolean;
  readonly onRunPage?: boolean;
  readonly timeLock?: RealTimeLockInfo | null;
  readonly check?: CheckResult | null;
}

/**
 * 実行の照合と操作（開始、順に止める、強制停止）の、Angular の包み。アプリ全体で 1 つ。操作の可否と理由は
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

  /** Step-0 parameters staged for automatic application on the next `run.start()`. */
  readonly stagedParameters = readableSignal(this.front.stagedParameters);
  /** Number of staged Step-0 parameters. */
  readonly stagedParameterCount = computed(() => this.stagedParameters().size);

  private readonly lastCheckState = signal<CheckResult | null>(null);
  /** Latest successful `check()` result cached for pre-run variable metadata and time-lock visibility. */
  readonly lastCheck = this.lastCheckState.asReadonly();

  private readonly disconnectingAndStartingState = signal(false);
  /** True while chaining `stopCanMonitor()` -> `start()` from a 1-click action. */
  readonly disconnectingAndStarting = this.disconnectingAndStartingState.asReadonly();

  private readonly disconnectStartErrorState = signal<string | null>(null);
  /** Error message if `stopCanMonitor()` failed during 1-click disconnect & start. */
  readonly disconnectStartError = this.disconnectStartErrorState.asReadonly();

  private readonly activeFileState = signal<string | null>(null);
  /** Active configuration file selected on the Run or Design page, shared across routes. */
  readonly activeFile = this.activeFileState.asReadonly();

  private readonly draftState = signal<LaunchDraft | null>(null);
  /** Latest configuration file and intent selected on the Run page, if any. */
  readonly launchDraft = this.draftState.asReadonly();

  private readonly draftSpeedState = signal<DraftSpeed | undefined>(undefined);
  /** Target speed chosen in Tier 2 while idle (controls initial launch speed on and off /). */
  readonly draftSpeed = this.draftSpeedState.asReadonly();

  private readonly freeRunOverrideState = signal(false);
  /** Whether Tier 2 FreeRun override strips scenario fields on Start without altering / selection. */
  readonly freeRunOverride = this.freeRunOverrideState.asReadonly();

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
    return this.front.check(intent, { file, ...options }).then((result) => {
      this.lastCheckState.set(result);
      return result;
    });
  }

  /** Apply active Tier 2 idle overrides (`draftSpeed`, `freeRunOverride`) to a launch intent. */
  applyLaunchOverrides(intent: Intent, options: StartOptions = {}): Intent {
    const draftSpeed = this.draftSpeedState();
    let effective =
      !options.preserveIntentSpeed && draftSpeed !== undefined
        ? { ...intent, speed: draftSpeed }
        : intent;
    if (!options.preserveScenario && this.freeRunOverrideState()) {
      effective = withoutScenarioFields(effective);
    }
    return effective;
  }

  /** `file` の実行を `intent` で始める。断られたら `status.problem` に出る。 */
  start(intent: Intent, file: string, options: StartOptions = {}): void {
    this.disconnectStartErrorState.set(null);
    const effective = this.applyLaunchOverrides(intent, options);
    if (!options.preserveIntentSpeed) {
      this.draftSpeedState.set(undefined);
    }
    this.send('start', () => this.front.run.start(effective, { file }));
  }

  /**
   * Disconnects the active standalone external CAN monitor and immediately starts the simulation.
   * Guards against double-clicks and in-flight starts; surfaces monitor stop errors without starting.
   */
  async disconnectMonitorAndStart(
    intent: Intent,
    file: string,
    options: StartOptions = {},
  ): Promise<void> {
    if (this.disconnectingAndStartingState() || this.starting()) return;
    this.disconnectingAndStartingState.set(true);
    this.disconnectStartErrorState.set(null);
    try {
      await this.front.stopCanMonitor();
      await this.waitUntilMonitorCleared();
      if (!this.starting()) {
        this.start(intent, file, options);
      }
    } catch (error: unknown) {
      this.disconnectStartErrorState.set(errorMessage(error));
    } finally {
      this.disconnectingAndStartingState.set(false);
    }
  }

  private waitUntilMonitorCleared(timeoutMs = 2000): Promise<void> {
    if (!isMonitorBlockReason(this.front.controls.get().start.reason)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const unsubscribe = this.front.controls.subscribe((ctrl) => {
        if (!isMonitorBlockReason(ctrl.start.reason)) finish();
      });
      const timer = setTimeout(finish, timeoutMs);
    });
  }

  /** Clears any error message left by a failed disconnect-monitor-and-start attempt. */
  clearDisconnectStartError(): void {
    this.disconnectStartErrorState.set(null);
  }

  /** Stages one or more `role: parameter` writes for automatic Step-0 application on `start()`. */
  stageParameters(writes: StagedParameterInput): void {
    this.front.stageParameters(writes);
  }

  /** Clears all staged Step-0 parameters, or only the named `"Peer.variable"` keys. */
  clearStagedParameters(keys?: readonly string[]): void {
    this.front.clearStagedParameters(keys);
  }

  /** 順に止める（participant の終わりを待つ）。 */
  stop(): void {
    this.send('stop', () => this.front.run.stop());
  }

  /** 強制停止（participant の終わりを待たずに強制終了する）。 */
  forceStop(target?: RunTarget): void {
    this.send('force_stop', () => this.front.run.forceStop(target));
  }

  /** Update the shared active configuration file selected across Run and Design views. */
  setActiveFile(file: string | null): void {
    this.activeFileState.set(file);
  }

  /** Publish the Run page's selected file, intent, and whether page validation currently blocks start. */
  setLaunchDraft(draft: LaunchDraft): void {
    this.draftState.set(draft);
    if (draft.check !== undefined && draft.check !== null) {
      this.lastCheckState.set(draft.check);
    }
  }

  /** Set or clear the Tier 2 idle target speed override used for the next launch. */
  setDraftSpeed(speed: DraftSpeed | undefined): void {
    this.draftSpeedState.set(speed);
  }

  /** Enable or disable Tier 2 FreeRun launch override. */
  setFreeRunOverride(enabled: boolean): void {
    this.freeRunOverrideState.set(enabled);
  }

  /** Toggle Tier 2 FreeRun launch override. */
  toggleFreeRunOverride(): void {
    this.freeRunOverrideState.update((value) => !value);
  }

  /** Clear transient page-level check/validation blocking when leaving the Run page. */
  clearPageBlocking(): void {
    this.draftState.update((current) =>
      current ? { ...current, pageBlocked: false, blockedReason: null, onRunPage: false } : current,
    );
  }

  /** Returns the current staged parameter entries as `[key, value]` pairs for display. */
  stagedParameterEntries(): readonly (readonly [string, VariableScalar])[] {
    return [...this.stagedParameters().entries()];
  }

  private send(op: OperationName, operation: () => Promise<void>): void {
    this.last.sending(op);
    operation().catch((error: unknown) => {
      // 失敗は正面の口が `status.problem` に置く
      if (!(error instanceof ActionError)) throw error;
    });
  }
}

function isMonitorBlockReason(
  reason: { readonly code: string; readonly message: string } | null | undefined,
): boolean {
  if (!reason) return false;
  if (reason.code === 'can-monitor-active') return true;
  return reason.code === 'already-running' && /external CAN monitor/i.test(reason.message);
}
