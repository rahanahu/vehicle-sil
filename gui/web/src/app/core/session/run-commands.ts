import { Injectable, computed, inject, signal } from '@angular/core';
import {
  ActionError,
  CheckResult,
  Intent,
  OperationName,
  RunTarget,
  Speed,
  StagedParameterInput,
  VariableRef,
  VariableScalar,
  VariableWrite,
  errorMessage,
} from '@vehicle-sil/gui-client';

export interface ParsedStagedEntry {
  readonly key: string;
  readonly ref: VariableRef;
  readonly value: VariableScalar;
}

const FORBIDDEN_PARAM_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isValidStagedScalar(value: unknown): value is VariableScalar {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function splitParamRef(rawKey: string): VariableRef {
  const dot = rawKey.indexOf('.');
  if (dot <= 0 || dot >= rawKey.length - 1) {
    throw new ActionError(
      'invalid-argument',
      `staged parameter '${rawKey}' must be in "ECU.variable" format`,
      'refused',
    );
  }
  return { peer: rawKey.slice(0, dot), name: rawKey.slice(dot + 1) };
}

/** Parses `FlatVariableWrites | readonly VariableWrite[]` for UI-local Step-0 parameter staging. */
export function parseStagedParameterEntries(writes: StagedParameterInput): ParsedStagedEntry[] {
  const entries: ParsedStagedEntry[] = [];
  if (Array.isArray(writes)) {
    for (const item of writes) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new ActionError(
          'invalid-argument',
          'each staged parameter entry must be an object with { peer, name, value } or { variable, value }',
          'refused',
        );
      }
      const record = item as Record<string, unknown>;
      const rawValue = record['value'];
      if (!isValidStagedScalar(rawValue)) {
        throw new ActionError(
          'invalid-argument',
          'staged parameter value must be a finite number, boolean, or string',
          'refused',
        );
      }
      let ref: VariableRef;
      if ('variable' in record && record['variable'] !== undefined) {
        if (typeof record['variable'] !== 'string') {
          throw new ActionError(
            'invalid-argument',
            'staged parameter variable must be a "ECU.variable" string',
            'refused',
          );
        }
        ref = splitParamRef(record['variable']);
      } else {
        const peer = record['peer'];
        const name = record['name'];
        if (
          typeof peer !== 'string' ||
          peer.length === 0 ||
          typeof name !== 'string' ||
          name.length === 0
        ) {
          throw new ActionError(
            'invalid-argument',
            'staged parameter entry requires non-empty peer and name strings (or variable)',
            'refused',
          );
        }
        ref = { peer, name };
      }
      if (FORBIDDEN_PARAM_KEYS.has(ref.peer) || FORBIDDEN_PARAM_KEYS.has(ref.name)) {
        throw new ActionError(
          'invalid-argument',
          `invalid staged parameter key '${ref.peer}.${ref.name}'`,
          'refused',
        );
      }
      entries.push({ key: `${ref.peer}.${ref.name}`, ref, value: rawValue });
    }
    return entries;
  }
  if (typeof writes !== 'object' || writes === null) {
    throw new ActionError(
      'invalid-argument',
      'parameters expects a Record<string, WriteValue> or readonly VariableWrite[]',
      'refused',
    );
  }
  for (const [rawKey, rawValue] of Object.entries(writes as Record<string, unknown>)) {
    const ref = splitParamRef(rawKey);
    if (FORBIDDEN_PARAM_KEYS.has(ref.peer) || FORBIDDEN_PARAM_KEYS.has(ref.name)) {
      throw new ActionError(
        'invalid-argument',
        `invalid staged parameter key '${rawKey}'`,
        'refused',
      );
    }
    if (!isValidStagedScalar(rawValue)) {
      throw new ActionError(
        'invalid-argument',
        `value for '${rawKey}' must be a finite number, boolean, or string`,
        'refused',
      );
    }
    entries.push({ key: `${ref.peer}.${ref.name}`, ref, value: rawValue });
  }
  return entries;
}

/** Validates parsed Step-0 parameter entries against cached `CheckResult` metadata when known. */
export function validateStagedParameterCheck(
  entries: readonly ParsedStagedEntry[],
  check: CheckResult | null | undefined,
): void {
  if (!check) return;
  for (const entry of entries) {
    const participant = check.participants.find((p) => p.name === entry.ref.peer);
    const variable = participant?.variables?.find((v) => v.name === entry.ref.name);
    if (variable && variable.causality !== 'parameter') {
      throw new ActionError(
        'not-parameter',
        `'${entry.key}' has role '${variable.causality}' and cannot be staged for t=0 (only writable role: parameter variables can be staged)`,
        'refused',
      );
    }
  }
}

export type DraftSpeed = Exclude<Speed, null>;
import { GUI_FRONT, OperationFailure, lastOperation, readableSignal } from './gui-client';

/** Operation failure surfaced by `RunCommands`, optionally pre-localized for UI-side refusals. */
export type RunCommandFailure = OperationFailure & { readonly localized?: boolean };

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

  private readonly stagedEntriesState = signal<ReadonlyMap<string, ParsedStagedEntry>>(new Map());
  /** Step-0 parameters staged in UI-local state for automatic passing via `run.start(..., { parameters })`. */
  readonly stagedParameters = computed<ReadonlyMap<string, VariableScalar>>(() => {
    const out = new Map<string, VariableScalar>();
    for (const [key, entry] of this.stagedEntriesState()) {
      out.set(key, entry.value);
    }
    return out;
  });
  /** Number of staged Step-0 parameters. */
  readonly stagedParameterCount = computed(() => this.stagedEntriesState().size);

  private readonly lastCheckState = signal<CheckResult | null>(null);
  /** Latest successful `check()` result cached for pre-run variable metadata and time-lock visibility. */
  readonly lastCheck = this.lastCheckState.asReadonly();

  private readonly disconnectingAndStartingState = signal(false);
  /** True while chaining `stopCanMonitor()` -> `start()` from a 1-click action. */
  readonly disconnectingAndStarting = this.disconnectingAndStartingState.asReadonly();

  private readonly disconnectStartErrorState = signal<string | null>(null);
  /** Error message if `stopCanMonitor()` failed or timed out during 1-click disconnect & start. */
  readonly disconnectStartError = this.disconnectStartErrorState.asReadonly();

  private readonly disconnectStartErrorEnglishState = signal(true);
  /** True when `disconnectStartError()` is raw English server text (needs `lang="en"`). */
  readonly disconnectStartErrorEnglish = this.disconnectStartErrorEnglishState.asReadonly();

  private readonly localStartErrorState = signal<RunCommandFailure | null>(null);

  private readonly selfRunStartedSeqState = signal(0);
  /**
   * Incremented strictly after this tab's `front.run.start(...)` promise resolves normally.
   * Never increments on pre-validation refusals, HTTP 409 / ActionError rejections, or `starting()`.
   */
  readonly selfRunStartedSeq = this.selfRunStartedSeqState.asReadonly();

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
   * 最後の操作がこのアプリの開始か停止なら、それと正面の口の `status.problem`、または UI 側の開始拒否理由
   * （いつ消えるかは正面の口または解消条件が決める）。それ以外は null。
   */
  readonly failure = computed<RunCommandFailure | null>(() => {
    const local = this.localStartErrorState();
    if (local !== null) {
      const run = this.status().run;
      const runActive = run !== 'none' && run !== 'ended' && run !== 'crashed';
      const stagedCleared =
        local.problem.code === 'staged-parameters-with-scenario' &&
        this.stagedParameterCount() === 0;
      if (!runActive && !stagedCleared) {
        return local;
      }
    }
    return this.last.failure();
  });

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

  /** `file` の実行を `intent` で始める。断られたら `status.problem` または `failure()` に出る。 */
  start(intent: Intent, file: string, options: StartOptions = {}): void {
    this.disconnectStartErrorState.set(null);
    this.localStartErrorState.set(null);
    const effective = this.applyLaunchOverrides(intent, options);
    const stagedEntries = this.stagedEntriesState();
    if (stagedEntries.size > 0 && Boolean(effective.scenario)) {
      this.localStartErrorState.set({
        op: 'start',
        problem: {
          code: 'staged-parameters-with-scenario',
          message: $localize`:@@startRefusedStagedWithScenario:シナリオ実行では Step-0 予約済みパラメーターを併用できません。予約をクリアするか、フリーランに切り替えてから開始してください。`,
        },
        localized: true,
      });
      return;
    }
    if (!options.preserveIntentSpeed) {
      this.draftSpeedState.set(undefined);
    }
    const parameters: readonly VariableWrite[] | undefined =
      stagedEntries.size > 0
        ? [...stagedEntries.values()].map((entry) => ({
            peer: entry.ref.peer,
            name: entry.ref.name,
            value: entry.value,
          }))
        : undefined;
    this.send('start', () =>
      this.front.run
        .start(effective, parameters !== undefined ? { file, parameters } : { file })
        .then(() => {
          this.selfRunStartedSeqState.update((n) => n + 1);
        }),
    );
  }

  /**
   * Disconnects the active standalone external CAN monitor and immediately starts the simulation.
   * Guards against double-clicks and in-flight starts; surfaces monitor stop errors or timeout without starting.
   */
  async disconnectMonitorAndStart(
    intent: Intent,
    file: string,
    options: StartOptions = {},
  ): Promise<void> {
    if (this.disconnectingAndStartingState() || this.starting()) return;
    this.disconnectingAndStartingState.set(true);
    this.disconnectStartErrorState.set(null);
    this.localStartErrorState.set(null);
    try {
      await this.front.stopCanMonitor();
      const cleared = await this.waitUntilMonitorCleared();
      if (!cleared) {
        const currentStart = this.front.controls.get().start;
        if (isMonitorBlockReason(currentStart.reason)) {
          this.disconnectStartErrorState.set(
            $localize`:@@disconnectMonitorTimeout:外部 CAN モニターの切断を確認できませんでした。もう一度試してください。`,
          );
          this.disconnectStartErrorEnglishState.set(false);
        } else {
          this.disconnectStartErrorState.set(
            currentStart.reason?.message ??
              $localize`:@@disconnectMonitorStartBlocked:外部モニター切断後にシミュレーションを開始できませんでした。`,
          );
          this.disconnectStartErrorEnglishState.set(Boolean(currentStart.reason?.message));
        }
        return;
      }
      if (!this.starting()) {
        this.start(intent, file, options);
      }
    } catch (error: unknown) {
      this.disconnectStartErrorState.set(errorMessage(error));
      this.disconnectStartErrorEnglishState.set(true);
    } finally {
      this.disconnectingAndStartingState.set(false);
    }
  }

  private waitUntilMonitorCleared(timeoutMs = 2000): Promise<boolean> {
    const initial = this.front.controls.get().start;
    if (!isMonitorBlockReason(initial.reason)) {
      return Promise.resolve(initial.ok);
    }
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (cleared: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(cleared);
      };
      const unsubscribe = this.front.controls.subscribe((ctrl) => {
        if (!isMonitorBlockReason(ctrl.start.reason)) {
          finish(ctrl.start.ok);
        }
      });
      const timer = setTimeout(() => {
        const current = this.front.controls.get().start;
        finish(!isMonitorBlockReason(current.reason) && current.ok);
      }, timeoutMs);
    });
  }

  /** Clears any error message left by a failed disconnect-monitor-and-start attempt. */
  clearDisconnectStartError(): void {
    this.disconnectStartErrorState.set(null);
  }

  /** Clears any local UI-side start refusal error. */
  clearLocalStartError(): void {
    this.localStartErrorState.set(null);
  }

  /** Stages one or more `role: parameter` writes for automatic Step-0 application on `start()`. */
  stageParameters(writes: StagedParameterInput): void {
    const entries = parseStagedParameterEntries(writes);
    validateStagedParameterCheck(
      entries,
      this.lastCheckState() ??
        this.draftState()?.check ??
        this.front.low.session.session.get()?.check,
    );
    if (entries.length === 0) return;
    this.stagedEntriesState.update((prev) => {
      const next = new Map(prev);
      for (const entry of entries) next.set(entry.key, entry);
      return next;
    });
  }

  /** Clears all staged Step-0 parameters, or only the named `"Peer.variable"` keys. */
  clearStagedParameters(keys?: readonly string[]): void {
    this.stagedEntriesState.update((prev) => {
      if (keys === undefined) {
        return prev.size === 0 ? prev : new Map();
      }
      let changed = false;
      const next = new Map(prev);
      for (const key of keys) {
        if (next.delete(key)) changed = true;
      }
      return changed ? next : prev;
    });
    if (this.stagedParameterCount() === 0) {
      this.localStartErrorState.set(null);
    }
  }

  /** 順に止める（participant の終わりを待つ）。 */
  stop(): void {
    this.localStartErrorState.set(null);
    this.send('stop', () => this.front.run.stop());
  }

  /** 強制停止（participant の終わりを待たずに強制終了する）。 */
  forceStop(target?: RunTarget): void {
    this.localStartErrorState.set(null);
    this.send('force_stop', () =>
      this.front.run.forceStop(target !== undefined ? { target } : undefined),
    );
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
    if (
      !draft.intent.scenario &&
      this.localStartErrorState()?.problem.code === 'staged-parameters-with-scenario'
    ) {
      this.localStartErrorState.set(null);
    }
  }

  /** Mark whether the Run page is currently mounted even while a run is active. */
  setOnRunPage(onRunPage: boolean): void {
    this.draftState.update((current) =>
      current
        ? { ...current, onRunPage }
        : onRunPage
          ? { file: this.status().file, intent: {}, pageBlocked: false, onRunPage: true }
          : current,
    );
  }

  /** Set or clear the Tier 2 idle target speed override used for the next launch. */
  setDraftSpeed(speed: DraftSpeed | undefined): void {
    this.draftSpeedState.set(speed);
  }

  /** Enable or disable Tier 2 FreeRun launch override. */
  setFreeRunOverride(enabled: boolean): void {
    this.freeRunOverrideState.set(enabled);
    if (
      enabled &&
      this.localStartErrorState()?.problem.code === 'staged-parameters-with-scenario'
    ) {
      this.localStartErrorState.set(null);
    }
  }

  /** Toggle Tier 2 FreeRun launch override. */
  toggleFreeRunOverride(): void {
    this.setFreeRunOverride(!this.freeRunOverrideState());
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
