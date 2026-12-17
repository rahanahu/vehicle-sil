import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import {
  ActionError,
  CheckResult,
  DraftSpeed,
  Intent,
  LaunchDraft,
  LaunchDraftSnapshot,
  OperationName,
  RealTimeLockInfo,
  Reason,
  RunTarget,
  ScenarioParamValue,
  SessionView,
  SpeedPreference,
  SpeedPreferenceView,
  StagedParameterInput,
  VariableRef,
  VariableScalar,
  createLaunchDraft,
  createSpeedPreference,
  errorMessage,
  extractTimeLock,
  isRunActive,
} from '@vehicle-sil/gui-client';
import { GUI_FRONT, OperationFailure, lastOperation, readableSignal } from './gui-client';

export { extractTimeLock };
export type { DraftSpeed, RealTimeLockInfo };

/** Debounce delay (ms) between draft edits and automatic `POST /api/check`. */
export const CHECK_DELAY_MS = 300;
/** 失敗後の追加記録（仮想時間 ms）の上限。 */
export const RECORD_AFTER_FAIL_MS_MAX = 600_000;
/** 自動停止（仮想時間 ms）の上限。 */
export const STOP_AT_MS_MAX = 1_000_000_000_000;

/**
 * 数値テキスト欄が空でなく、1〜max の正の整数として読めないとき true（`stop-at-ms` / `record-after-fail-ms` 共通）。
 */
export function isInvalidPositiveInt(raw: string, max: number): boolean {
  const value = raw.trim();
  return value !== '' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max);
}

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

export type RunTargetField = 'file' | 'variant' | 'scenario' | 'case' | 'params';

export interface RunTargetSelection {
  file: string | null;
  variant: string | null;
  scenario: string | null;
  case: string | null;
  params: Readonly<Record<string, ScenarioParamValue>>;
}

function sameParamOverrides(
  a: Readonly<Record<string, ScenarioParamValue>> | undefined,
  b: Readonly<Record<string, ScenarioParamValue>> | undefined,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a![k] === b![k]);
}

/**
 * 現在の選択とセッションが実行した対象（ファイル・バリアント・シナリオ・ケース・パラメータ）を比べ、
 * 異なる項目の配列を返す（一致していれば空配列）。
 */
export function diffRunTarget(current: RunTargetSelection, session: SessionView): RunTargetField[] {
  const diffs: RunTargetField[] = [];
  if (current.file !== session.file) {
    diffs.push('file');
  }
  const sessionVariant = session.intent?.variant ?? session.check?.variant ?? null;
  if ((current.variant ?? null) !== sessionVariant) {
    diffs.push('variant');
  }
  const sessionScenario = session.intent?.scenario ?? session.scenario?.file ?? null;
  const currentScenario = current.scenario ?? null;
  if (currentScenario !== sessionScenario) {
    diffs.push('scenario');
  } else if (currentScenario !== null) {
    const sessionCase = session.intent?.case ?? session.scenario?.case ?? null;
    if ((current.case ?? null) !== sessionCase) {
      diffs.push('case');
    }
    if (!sameParamOverrides(current.params, session.intent?.params)) {
      diffs.push('params');
    }
  }
  return diffs;
}

/** Operation failure surfaced by `RunCommands`, optionally pre-localized for UI-side refusals. */
export type RunCommandFailure = OperationFailure & { readonly localized?: boolean };

/** Formats a local `LaunchDraft` start refusal `Reason` into localized UI text when known. */
export function formatDraftRefusal(reason: Reason): {
  readonly text: string;
  readonly english: boolean;
} {
  switch (reason.code) {
    case 'configs-loading':
      return { text: $localize`構成ファイルの一覧を取得しています。`, english: false };
    case 'configs-error':
      return {
        text: $localize`構成ファイルの一覧を取得できませんでした。`,
        english: false,
      };
    case 'no-configs':
      return {
        text: $localize`選べるシミュレーション構成ファイルがありません。`,
        english: false,
      };
    case 'file-unselected':
      return { text: $localize`構成ファイルを選んでください。`, english: false };
    case 'file-cleared':
      return {
        text: $localize`構成ファイルの選択が解除されています。構成ファイルを選んでください。`,
        english: false,
      };
    case 'file-not-listed':
      return {
        text: $localize`選んだ構成ファイルが一覧にありません。選び直してください。`,
        english: false,
      };
    case 'file-unconfirmed':
      return {
        text: $localize`一覧が途中で打ち切られたため、構成ファイルを確認できません。一覧から選び直してください。`,
        english: false,
      };
    case 'scenarios-not-loaded':
    case 'scenarios-loading':
      return { text: $localize`シナリオの一覧を読んでいます。`, english: false };
    case 'scenarios-error':
      return {
        text: $localize`シナリオの一覧を読めないので、選んだシナリオで始められません。`,
        english: false,
      };
    case 'scenario-not-listed':
      return {
        text: $localize`選んだシナリオが一覧にありません。選び直してください。`,
        english: false,
      };
    case 'scenario-unconfirmed':
      return {
        text: $localize`シナリオの一覧が途中で打ち切られたため、選んだシナリオを確認できません。選び直してください。`,
        english: false,
      };
    case 'case-not-listed':
    case 'case-incompatible':
      return {
        text: $localize`選んだケースは現在の構成・バリアントでは実行できません。選び直してください。`,
        english: false,
      };
    case 'start-paused-with-scenario':
      return {
        text: $localize`:@@startRefusedPausedWithScenario:シナリオ実行では「止めた状態で始める」を併用できません。チェックを外すか、フリーランに切り替えてから開始してください。`,
        english: false,
      };
    case 'staged-parameters-with-scenario':
      return {
        text: $localize`:@@startRefusedStagedWithScenario:シナリオ実行では Step-0 予約済みパラメーターを併用できません。予約をクリアするか、フリーランに切り替えてから開始してください。`,
        english: false,
      };
    case 'invalid-stop-at':
      return {
        text: $localize`停止時刻は 1 から 1000000000000 までの整数にしてください。`,
        english: false,
      };
    case 'invalid-record-after-fail':
      return {
        text: $localize`失敗後の追加記録は 1 から 600000 までの整数にしてください。`,
        english: false,
      };
    case 'invalid-scenario-param':
      return {
        text: $localize`パラメータの入力値を確認してください。`,
        english: false,
      };
    case 'invalid-speed':
      return {
        text: $localize`速度の倍率が範囲の外です。`,
        english: false,
      };
    case 'check-stale':
      return { text: $localize`照合の結果を待っています。`, english: false };
    case 'check-failed':
      return {
        text: $localize`照合で誤りが見つかりました。直してから始めてください。`,
        english: false,
      };
    default:
      return { text: reason.message, english: true };
  }
}

/**
 * App-wide owner of the single `LaunchDraft`, `SpeedPreference`, and run operations
 * (`startDraft`, `disconnectMonitorAndStart`, `rerun`, `stop`, `forceStop`).
 */
@Injectable({ providedIn: 'root' })
export class RunCommands {
  private readonly front = inject(GUI_FRONT);
  private readonly control = this.front.low.run;
  private readonly session = readableSignal(this.front.low.session.session);

  /** Preferred playback speed controller (kept outside `LaunchDraft`). */
  readonly speedPref: SpeedPreference = createSpeedPreference(this.front);
  /** Authoritative launch draft for the Angular GUI (selector mode, auto check, deferred while running). */
  readonly draft: LaunchDraft = createLaunchDraft(this.front, {
    mode: 'selector',
    initialFilePolicy: 'default',
    checkMode: 'auto',
    checkDelayMs: CHECK_DELAY_MS,
    deferCheckWhileRunning: true,
    preferredSpeed: this.speedPref.preferred,
  });
  private readonly unbindIdleCheck = this.speedPref.bindIdleCheck(this.draft);

  /** Reactive snapshot of the app-level `LaunchDraft`. */
  readonly draftSnapshot = readableSignal<LaunchDraftSnapshot>(this.draft);
  /** Reactive snapshot of the app-level `SpeedPreference`. */
  readonly speedView = readableSignal<SpeedPreferenceView>(this.speedPref);
  /** One-way preferred playback speed signal (`null` when unset). */
  readonly preferredSpeed = readableSignal<DraftSpeed | null>(this.speedPref.preferred);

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

  /** Active confirmed configuration file from `LaunchDraft` (`null` when unconfirmed/unselected). */
  readonly activeFile = computed<string | null>(() => this.draftSnapshot().file);

  /** Latest `CheckResult` cached by `LaunchDraft`. */
  readonly lastCheck = computed<CheckResult | null>(() => this.draftSnapshot().check.result);

  /** Step-0 parameters staged in `LaunchDraft.selection.parameters`. */
  readonly stagedParameters = computed<ReadonlyMap<string, VariableScalar>>(() => {
    const out = new Map<string, VariableScalar>();
    for (const entry of this.draftSnapshot().selection.parameters) {
      out.set(`${entry.peer}.${entry.name}`, entry.value);
    }
    return out;
  });
  /** Number of staged Step-0 parameters. */
  readonly stagedParameterCount = computed(() => this.draftSnapshot().selection.parameters.length);

  /** True while chaining `stopCanMonitor()` -> `start()` through `LaunchDraft`. */
  readonly disconnectingAndStarting = computed(() => this.draftSnapshot().disconnectingMonitor);

  private readonly disconnectStartErrorState = signal<string | null>(null);
  /** Error message if `disconnectMonitorAndStart()` failed, timed out, or aborted on draft change. */
  readonly disconnectStartError = this.disconnectStartErrorState.asReadonly();

  private readonly disconnectStartErrorEnglishState = signal(true);
  /** True when `disconnectStartError()` is raw English server text (needs `lang="en"`). */
  readonly disconnectStartErrorEnglish = this.disconnectStartErrorEnglishState.asReadonly();

  private readonly localStartErrorState = signal<{
    readonly failure: RunCommandFailure;
    readonly revision: number;
  } | null>(null);

  private readonly onRunPageState = signal(false);
  /** True while `RunPage` is mounted (used by `ControlBar` only to avoid duplicate error banners). */
  readonly onRunPage = this.onRunPageState.asReadonly();

  /**
   * Raw editing text and touched state for numeric draft inputs (`stop-at-ms`, `record-after-fail-ms`).
   * Co-owned with `LaunchDraft` and its `validation` flags so route navigation never drops raw text
   * while leaving a stale validation flag behind.
   */
  readonly stopAtText = signal<string>('');
  readonly stopAtTouched = signal<boolean>(false);
  readonly recordAfterFailText = signal<string>('');
  readonly recordAfterFailTouched = signal<boolean>(false);
  private updatingTextInputs = false;

  private readonly selfRunStartedSeqState = signal(0);
  /**
   * Incremented strictly after this tab's `front.run.start(...)` promise resolves normally.
   * Never increments on pre-validation refusals, HTTP 409 / ActionError rejections, or `starting()`.
   */
  readonly selfRunStartedSeq = this.selfRunStartedSeqState.asReadonly();

  private readonly last = lastOperation(this.status, ['start', 'stop', 'force_stop']);
  private readonly speedLast = lastOperation(this.status, ['speed']);

  /**
   * 最後の操作がこのアプリの開始か停止なら、それと正面の口の `status.problem`、または UI 側の開始拒否理由
   * （ドラフト編集・実行開始で自動解消）。それ以外は null。
   */
  readonly failure = computed<RunCommandFailure | null>(() => {
    const local = this.localStartErrorState();
    if (local !== null) {
      const run = this.status().run;
      const runActive = run !== 'none' && run !== 'ended' && run !== 'crashed';
      const sameRevision = local.revision === this.draftSnapshot().revision;
      if (!runActive && sameRevision) {
        return local.failure;
      }
    }
    return this.last.failure();
  });

  /**
   * True when an ended session differs from the current `LaunchDraft` canonical target.
   * Compares strictly against `LaunchDraft`'s canonical `intent` (never re-stripping scenario fields).
   */
  readonly otherSelection = computed<boolean>(() => {
    const session = this.session();
    const status = this.status();
    if (!session || isRunActive(session) || status.run === 'starting') return false;
    const snap = this.draftSnapshot();
    const canonicalIntent = snap.startRequest?.intent ?? snap.checkRequest?.intent ?? null;
    const effectiveVariant =
      canonicalIntent?.variant ??
      (snap.file === session.file ? (snap.check.result?.variant ?? null) : null);
    return (
      diffRunTarget(
        {
          file: snap.file,
          variant: effectiveVariant,
          scenario: canonicalIntent?.scenario ?? null,
          case: canonicalIntent?.case ?? null,
          params: canonicalIntent?.params ?? {},
        },
        session,
      ).length > 0
    );
  });

  constructor() {
    // If api/configs finishes before the initial WebSocket hello delivers the active/last session file,
    // align the untouched initial default (revision === 0) once when the link first comes online.
    let initialOnlineSynced = this.front.status.get().link === 'online';
    const unsubInitialSync = this.front.status.subscribe((st) => {
      if (initialOnlineSynced || st.link !== 'online') return;
      initialOnlineSynced = true;
      const snap = this.draft.get();
      const serverFile = st.file;
      if (
        snap.revision === 0 &&
        snap.configs.status === 'loaded' &&
        serverFile !== null &&
        snap.file !== serverFile &&
        snap.configs.files.includes(serverFile)
      ) {
        this.draft.resetToDefault();
      }
    });

    // Keep raw numeric editing text aligned with LaunchDraft validation and selection resets
    // across file/scenario/case switches and external draft updates (even while RunPage is unmounted).
    let lastTextSyncFile: string | null = this.draft.get().file;
    const syncTextInputsFromDraft = (snap: LaunchDraftSnapshot): void => {
      if (this.updatingTextInputs) return;
      const { file, selection, validation } = snap;
      if (file !== lastTextSyncFile) {
        lastTextSyncFile = file;
        if (!validation.stopAtInvalid) this.stopAtTouched.set(false);
        if (!validation.recordAfterFailInvalid) this.recordAfterFailTouched.set(false);
      }
      if (!validation.stopAtInvalid) {
        const expectedStop = selection.stop_at_ms !== null ? String(selection.stop_at_ms) : '';
        const rawStop = this.stopAtText().trim();
        const stopMatches =
          selection.stop_at_ms === null
            ? rawStop === ''
            : rawStop !== '' &&
              !isInvalidPositiveInt(rawStop, STOP_AT_MS_MAX) &&
              Number(rawStop) === selection.stop_at_ms;
        if (!stopMatches) {
          this.stopAtText.set(expectedStop);
          this.stopAtTouched.set(false);
        }
      }
      if (!validation.recordAfterFailInvalid) {
        const expectedTail =
          selection.record_after_fail_ms !== null ? String(selection.record_after_fail_ms) : '';
        const rawTail = this.recordAfterFailText().trim();
        const tailMatches =
          selection.record_after_fail_ms === null
            ? rawTail === ''
            : rawTail !== '' &&
              !isInvalidPositiveInt(rawTail, RECORD_AFTER_FAIL_MS_MAX) &&
              Number(rawTail) === selection.record_after_fail_ms;
        if (!tailMatches) {
          this.recordAfterFailText.set(expectedTail);
          this.recordAfterFailTouched.set(false);
        }
      }
    };
    syncTextInputsFromDraft(this.draft.get());
    const unsubTextSync = this.draft.subscribe(syncTextInputsFromDraft);

    inject(DestroyRef).onDestroy(() => {
      unsubTextSync();
      unsubInitialSync();
      this.unbindIdleCheck();
      this.draft.dispose();
      this.speedPref.dispose();
    });
  }

  /** Starts a new simulation from the confirmed `LaunchDraft`. Never clears `SpeedPreference`. */
  async startDraft(options?: { readonly requirePassingCheck?: boolean }): Promise<boolean> {
    this.disconnectStartErrorState.set(null);
    this.localStartErrorState.set(null);
    const snap = this.draftSnapshot();
    this.last.sending('start');
    try {
      await this.draft.start({
        requirePassingCheck: options?.requirePassingCheck ?? true,
      });
      this.selfRunStartedSeqState.update((n) => n + 1);
      return true;
    } catch (error: unknown) {
      if (!(error instanceof ActionError)) throw error;
      const problem = this.status().problem;
      if (problem?.code !== error.code || problem.message !== error.message) {
        const formatted = formatDraftRefusal({ code: error.code, message: error.message });
        this.localStartErrorState.set({
          revision: snap.revision,
          failure: {
            op: 'start',
            problem: { code: error.code, message: formatted.text },
            localized: !formatted.english,
          },
        });
      }
      return false;
    }
  }

  /**
   * Disconnects the active standalone external CAN monitor and starts the confirmed `LaunchDraft`.
   * Automatically aborts with 0 `POST /api/run` if the draft mutates while awaiting monitor disconnect.
   */
  async disconnectMonitorAndStart(options?: {
    readonly requirePassingCheck?: boolean;
    readonly monitorTimeoutMs?: number;
  }): Promise<boolean> {
    if (this.disconnectingAndStarting() || this.starting()) return false;
    this.disconnectStartErrorState.set(null);
    this.localStartErrorState.set(null);
    this.last.sending('start');
    try {
      await this.draft.disconnectMonitorAndStart({
        requirePassingCheck: options?.requirePassingCheck ?? true,
        ...(options?.monitorTimeoutMs !== undefined
          ? { monitorTimeoutMs: options.monitorTimeoutMs }
          : {}),
      });
      this.selfRunStartedSeqState.update((n) => n + 1);
      return true;
    } catch (error: unknown) {
      if (error instanceof ActionError) {
        if (error.code === 'busy') return false;
        if (error.code === 'draft-changed') {
          this.disconnectStartErrorState.set(
            $localize`:@@disconnectMonitorDraftChanged:外部モニターの切断待ち中に開始条件が変更されたため、開始を中止しました。`,
          );
          this.disconnectStartErrorEnglishState.set(false);
          return false;
        }
        if (error.code === 'can-monitor-active') {
          this.disconnectStartErrorState.set(
            $localize`:@@disconnectMonitorTimeout:外部 CAN モニターの切断を確認できませんでした。もう一度試してください。`,
          );
          this.disconnectStartErrorEnglishState.set(false);
          return false;
        }
        const formatted = formatDraftRefusal({ code: error.code, message: error.message });
        this.disconnectStartErrorState.set(formatted.text);
        this.disconnectStartErrorEnglishState.set(formatted.english);
        return false;
      }
      this.disconnectStartErrorState.set(errorMessage(error));
      this.disconnectStartErrorEnglishState.set(true);
      return false;
    }
  }

  /**
   * Reruns a previous session with its registered launch conditions directly via `front.run.start()`.
   * Never mutates `LaunchDraft` and never clears `SpeedPreference`.
   */
  rerun(intent: Intent, file: string): void {
    this.disconnectStartErrorState.set(null);
    this.localStartErrorState.set(null);
    this.send('start', () =>
      this.front.run.start(intent, { file }).then(() => {
        this.selfRunStartedSeqState.update((n) => n + 1);
      }),
    );
  }

  /**
   * Updates the operator's preferred playback speed via `SpeedPreference`.
   * When a run is active, also sends `front.time.setSpeed(value, { target })`.
   */
  async setSpeed(value: DraftSpeed, target?: RunTarget | null): Promise<void> {
    if (isRunActive(this.session())) {
      this.speedLast.sending('speed');
    }
    try {
      await this.speedPref.set(value, target !== undefined ? { target } : undefined);
    } catch (error: unknown) {
      if (!(error instanceof ActionError)) throw error;
    }
  }

  /**
   * Saves or restores preferred playback speed for future runs without sending
   * `POST /api/time` to any active run.
   */
  setPreferredSpeed(value: DraftSpeed | null): void {
    try {
      this.speedPref.setPreferred(value);
    } catch (error: unknown) {
      if (!(error instanceof ActionError)) throw error;
    }
  }

  /** Atomically updates raw `stop-at-ms` text, `stopAtInvalid`, and `draft.selection.stop_at_ms`. */
  setStopAtInput(raw: string): void {
    const trimmed = raw.trim();
    const invalid = isInvalidPositiveInt(raw, STOP_AT_MS_MAX);
    this.updatingTextInputs = true;
    try {
      this.stopAtText.set(raw);
      this.draft.setValidation({ stopAtInvalid: invalid });
      this.draft.update({ stop_at_ms: trimmed === '' || invalid ? null : Number(trimmed) });
    } finally {
      this.updatingTextInputs = false;
    }
  }

  /**
   * Atomically updates raw `record-after-fail-ms` text, `recordAfterFailInvalid`,
   * and `draft.selection.record_after_fail_ms`.
   */
  setRecordAfterFailInput(raw: string): void {
    const trimmed = raw.trim();
    const invalid = isInvalidPositiveInt(raw, RECORD_AFTER_FAIL_MS_MAX);
    this.updatingTextInputs = true;
    try {
      this.recordAfterFailText.set(raw);
      this.draft.setValidation({ recordAfterFailInvalid: invalid });
      this.draft.update({
        record_after_fail_ms: trimmed === '' || invalid ? null : Number(trimmed),
      });
    } finally {
      this.updatingTextInputs = false;
    }
  }

  /**
   * Restores carried raw numeric text inputs together with their validation flags
   * (used during language reload after `draft.update(...)`).
   */
  restoreDraftTextInputs(rawStopAt: string, rawRecordAfterFail: string): void {
    const stopAtInvalid = isInvalidPositiveInt(rawStopAt, STOP_AT_MS_MAX);
    const tailInvalid = isInvalidPositiveInt(rawRecordAfterFail, RECORD_AFTER_FAIL_MS_MAX);
    this.updatingTextInputs = true;
    try {
      this.stopAtText.set(rawStopAt);
      this.stopAtTouched.set(stopAtInvalid);
      this.recordAfterFailText.set(rawRecordAfterFail);
      this.recordAfterFailTouched.set(tailInvalid);
      this.draft.setValidation({
        stopAtInvalid,
        recordAfterFailInvalid: tailInvalid,
      });
    } finally {
      this.updatingTextInputs = false;
    }
  }

  /** Clears any error message left by a failed disconnect-monitor-and-start attempt. */
  clearDisconnectStartError(): void {
    this.disconnectStartErrorState.set(null);
  }

  /** Clears any local UI-side start refusal error. */
  clearLocalStartError(): void {
    this.localStartErrorState.set(null);
  }

  /** Stages one or more `role: parameter` writes in `LaunchDraft` for Step-0 application on `startDraft()`. */
  stageParameters(writes: StagedParameterInput): void {
    const entries = parseStagedParameterEntries(writes);
    validateStagedParameterCheck(entries, this.lastCheck() ?? this.session()?.check);
    if (entries.length === 0) return;
    this.draft.stageParameters(writes);
  }

  /** Clears all staged Step-0 parameters in `LaunchDraft`, or only the named `"Peer.variable"` keys. */
  clearStagedParameters(keys?: readonly string[]): void {
    this.draft.clearStagedParameters(keys);
    if (this.stagedParameterCount() === 0) {
      this.localStartErrorState.set(null);
    }
  }

  /** 順に止める（participant の終わりを待つ）。 */
  stop(target?: RunTarget): void {
    this.localStartErrorState.set(null);
    this.send('stop', () => this.front.run.stop(target ? { target } : undefined));
  }

  /** 強制停止（participant の終わりを待たずに強制終了する）。 */
  forceStop(target?: RunTarget): void {
    this.localStartErrorState.set(null);
    this.send('force_stop', () =>
      this.front.run.forceStop(target !== undefined ? { target } : undefined),
    );
  }

  /** Update the shared active configuration file on `LaunchDraft` (Run & Design views). */
  setActiveFile(file: string | null): void {
    if (file !== null && file.length > 0) {
      this.draft.setFile(file);
    } else {
      this.draft.clearFile();
    }
  }

  /** Mark whether `RunPage` is currently mounted (for header alert deduplication). */
  setOnRunPage(onRunPage: boolean): void {
    this.onRunPageState.set(onRunPage);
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
