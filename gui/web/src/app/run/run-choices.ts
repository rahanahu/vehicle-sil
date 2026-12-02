import {
  AfterScenario,
  ConfigFile,
  Intent,
  ScenarioParamValue,
  SessionView,
  Speed,
  formatParamValue,
  isParamRecord,
} from '@vehicle-sil/gui-client';

/** 失敗後の追加記録（仮想時間 ms）の上限。 */
export const RECORD_AFTER_FAIL_MS_MAX = 600_000;
/** 自動停止（仮想時間 ms）の上限。 */
export const STOP_AT_MS_MAX = 1_000_000_000_000;

/** 実行画面（RunPage）のサブタブ。 */
export type RunSubTab = 'overview' | 'logs' | 'diagnostics';

const isSubTab = (value: unknown): value is RunSubTab =>
  value === 'overview' || value === 'logs' || value === 'diagnostics';

/**
 * 言語を変えて読み込み直すときに持ち越す、この画面の選択（サーバーにまだ送っていないもの）。外す participant と
 * 速度は、持ち越したときと同じセッション（なければ、セッションがないまま）の間だけ戻す（次の実行の値は上書きしない）。
 */
export interface RunChoices {
  session: string | null;
  chosen: string | null;
  /** 外す participant を選んだときのファイル。 */
  file: string | null;
  disable: string[];
  /** 自分で起動する participant（古い持ち越しにはない）。 */
  manual?: string[];
  /** 追加で記録する信号（古い持ち越しにはない）。 */
  record?: string[];
  /** 失敗後の追加記録（仮想時間 ms。古い持ち越しにはない）。 */
  recordAfterFailMs?: string;
  /** 仮想時刻付き ECU イベントを記録するか（古い持ち越しにはない）。 */
  recordEvents?: boolean;
  /** 仮想時刻付き CAN フレームを記録するか（古い持ち越しにはない）。 */
  recordCan?: boolean;
  speed: Speed;
  stopAt?: string;
  stopAtEdited?: boolean;
  stopSession?: string | null;
  /** 選んだバリアント（古い持ち越しにはない）。 */
  variant?: string | null;
  /** 選んだシナリオ（古い持ち越しにはない）。 */
  scenario?: string | null;
  /** 選んだケース（古い持ち越しにはない）。 */
  case?: string | null;
  /** パラメータ上書き（古い持ち越しにはない）。 */
  params?: Record<string, ScenarioParamValue>;
  /** シナリオ終了後の動作（古い持ち越しにはない）。 */
  afterScenario?: AfterScenario;
  /** 止めた状態で始めるか（古い持ち越しにはない）。 */
  startPaused?: boolean;
  /** 開いていたサブタブ（古い持ち越しにはない）。 */
  tab?: RunSubTab;
  logSource: string;
}

const isText = (value: unknown): value is string => typeof value === 'string';

/** 持ち越した値（sessionStorage から来る）を確かめる。形が違えば null（持ち越さない）。 */
export function readRunChoices(value: unknown): RunChoices | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const speedOk = v['speed'] === null || v['speed'] === 'max' || typeof v['speed'] === 'number';
  if (
    !(v['session'] === null || isText(v['session'])) ||
    !(v['chosen'] === null || isText(v['chosen'])) ||
    !(v['file'] === null || isText(v['file'])) ||
    !Array.isArray(v['disable']) ||
    !v['disable'].every(isText) ||
    !(v['manual'] === undefined || (Array.isArray(v['manual']) && v['manual'].every(isText))) ||
    !(v['record'] === undefined || (Array.isArray(v['record']) && v['record'].every(isText))) ||
    !(v['recordAfterFailMs'] === undefined || typeof v['recordAfterFailMs'] === 'string') ||
    !(v['recordEvents'] === undefined || typeof v['recordEvents'] === 'boolean') ||
    !(v['recordCan'] === undefined || typeof v['recordCan'] === 'boolean') ||
    !speedOk ||
    !(v['variant'] === undefined || v['variant'] === null || isText(v['variant'])) ||
    !(v['scenario'] === undefined || v['scenario'] === null || isText(v['scenario'])) ||
    !(v['case'] === undefined || v['case'] === null || isText(v['case'])) ||
    !(v['params'] === undefined || isParamRecord(v['params'])) ||
    !(
      v['afterScenario'] === undefined ||
      v['afterScenario'] === 'stop' ||
      v['afterScenario'] === 'pause'
    ) ||
    !(v['startPaused'] === undefined || typeof v['startPaused'] === 'boolean') ||
    !(v['tab'] === undefined || isSubTab(v['tab'])) ||
    !(v['stopAt'] === undefined || typeof v['stopAt'] === 'string') ||
    !(v['stopAtEdited'] === undefined || typeof v['stopAtEdited'] === 'boolean') ||
    !(v['stopSession'] === undefined || v['stopSession'] === null || isText(v['stopSession'])) ||
    (v['stopAtEdited'] === true && typeof v['stopAt'] !== 'string') ||
    !isText(v['logSource'])
  ) {
    return null;
  }
  return v as unknown as RunChoices;
}

/** 持ち越した選択。持ち越したときと同じセッションの間だけ使う。 */
export function carriedFor(
  carried: RunChoices | null,
  sessionId: string | null,
): RunChoices | null {
  return carried && carried.session === sessionId ? carried : null;
}

/** 持ち越した自動停止設定。同じ対象セッションの間だけ使う。 */
export function carriedStopFor(
  carried: RunChoices | null,
  sessionId: string | null,
): RunChoices | null {
  return carried &&
    (carried.stopSession === undefined ? carried.session : carried.stopSession) === sessionId
    ? carried
    : null;
}

/** `simulation: true` の構成ファイルパス一覧を返す。 */
export function simulationConfigPaths(files: readonly ConfigFile[]): string[] {
  return files.filter((c) => c.simulation).map((c) => c.path);
}

/**
 * 構成ファイル選択欄に出す候補一覧（`simulation: true` のもの）。
 * 既に選択中のパス（`session.file`、`initial_file`、持ち越しなど）が一覧にない場合だけ末尾に補い、
 * `<mat-select>` が空欄にならないようにする。
 */
export function selectableConfigPaths(
  files: readonly ConfigFile[],
  activePath: string | null,
): string[] {
  const paths = simulationConfigPaths(files);
  if (activePath !== null && activePath !== '' && !paths.includes(activePath)) {
    paths.push(activePath);
  }
  return paths;
}

/** 最初に選んでおくファイル: いまのセッションのもの、起動のときに渡されたもの、一覧の最初、の順。 */
export function resolvePreferredFile(
  listed: readonly string[],
  sessionFile: string | null,
  initialFile: string | null,
): string | null {
  if (sessionFile !== null && listed.includes(sessionFile)) return sessionFile;
  return initialFile ?? listed[0] ?? null;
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

/** セッションが実際に実行した対象を短い 1 行の識別文字列にまとめる（古い結果のバナー用）。 */
export function formatRunTargetSummary(session: SessionView): string {
  const variant = session.intent?.variant ?? session.check?.variant ?? null;
  const scenario = session.intent?.scenario ?? session.scenario?.file ?? null;
  const scenarioCase = session.intent?.case ?? session.scenario?.case ?? null;
  const params = session.intent?.params;
  const head = variant ? `${session.file} (variant: ${variant})` : session.file;
  if (!scenario) return head;
  const scenarioPart = scenarioCase ? `${scenario} [${scenarioCase}]` : scenario;
  const paramEntries = params
    ? Object.keys(params)
        .sort()
        .map((k) => `${k}=${formatParamValue(params[k]!)}`)
    : [];
  const tail =
    paramEntries.length > 0 ? `${scenarioPart} (${paramEntries.join(', ')})` : scenarioPart;
  return `${head} / ${tail}`;
}

function sessionScenarioFile(session: SessionView | null, file: string | null): string | null {
  return session && session.file === file
    ? (session.intent?.scenario ?? session.scenario?.file ?? null)
    : null;
}

function sessionScenarioCase(session: SessionView | null, file: string | null): string | null {
  return session && session.file === file
    ? (session.intent?.case ?? session.scenario?.case ?? null)
    : null;
}

export function resolveDisabledSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; names: readonly string[] } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    names:
      activeCarried && activeCarried.file === file
        ? activeCarried.disable
        : session && session.file === file
          ? (session.intent.disable ?? [])
          : [],
  };
}

export function resolveManualSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; names: readonly string[] } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    names:
      activeCarried && activeCarried.file === file
        ? (activeCarried.manual ?? [])
        : session && session.file === file
          ? (session.intent.manual ?? [])
          : [],
  };
}

export function resolveStopAtSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; value: string } {
  const id = session?.file === file ? session.id : null;
  const activeCarried = carriedStopFor(carried, id);
  const sessionStop = session?.file === file ? session.check?.stop_at_ms : undefined;
  return {
    file,
    id,
    value:
      activeCarried && activeCarried.file === file && activeCarried.stopAtEdited
        ? (activeCarried.stopAt ?? '')
        : String(sessionStop ?? ''),
  };
}

export function resolveStopAtEditSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; edited: boolean } {
  const id = session?.file === file ? session.id : null;
  const activeCarried = carriedStopFor(carried, id);
  return {
    file,
    id,
    edited: !!(activeCarried && activeCarried.file === file && activeCarried.stopAtEdited),
  };
}

export function resolveVariantSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; variant: string | null } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    id: session?.id ?? null,
    variant:
      activeCarried && activeCarried.file === file && activeCarried.variant !== undefined
        ? activeCarried.variant
        : session && session.file === file
          ? (session.intent?.variant ?? session.check?.variant ?? null)
          : null,
  };
}

export function resolveScenarioSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; scenario: string | null } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    id: session?.id ?? null,
    scenario:
      activeCarried && activeCarried.file === file && activeCarried.scenario !== undefined
        ? activeCarried.scenario
        : sessionScenarioFile(session, file),
  };
}

export function resolveCaseSource(
  file: string | null,
  session: SessionView | null,
  scenario: string | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; scenario: string | null; value: string | null } {
  const id = session?.id ?? null;
  const activeCarried = carriedFor(carried, id);
  const sessionScenario = sessionScenarioFile(session, file);
  return {
    file,
    id,
    scenario,
    value:
      scenario !== null &&
      activeCarried &&
      activeCarried.file === file &&
      activeCarried.scenario === scenario &&
      activeCarried.case !== undefined
        ? activeCarried.case
        : scenario !== null && scenario === sessionScenario
          ? sessionScenarioCase(session, file)
          : null,
  };
}

export function resolveParamOverridesSource(
  file: string | null,
  session: SessionView | null,
  scenario: string | null,
  scenarioCase: string | null,
  carried: RunChoices | null,
): {
  file: string | null;
  id: string | null;
  scenario: string | null;
  scenarioCase: string | null;
  value: Readonly<Record<string, ScenarioParamValue>>;
} {
  const id = session?.id ?? null;
  const activeCarried = carriedFor(carried, id);
  const sessionScenario = sessionScenarioFile(session, file);
  const sessionCase = sessionScenarioCase(session, file);
  const value: Readonly<Record<string, ScenarioParamValue>> =
    scenario !== null &&
    activeCarried &&
    activeCarried.file === file &&
    activeCarried.scenario === scenario &&
    (activeCarried.case ?? null) === scenarioCase &&
    activeCarried.params !== undefined
      ? { ...activeCarried.params }
      : scenario !== null &&
          scenario === sessionScenario &&
          scenarioCase === sessionCase &&
          session?.intent?.params
        ? { ...session.intent.params }
        : {};
  return { file, id, scenario, scenarioCase, value };
}

export function resolveRecordAfterFailSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; value: string } {
  const id = session?.id ?? null;
  const activeCarried = carriedFor(carried, id);
  const sessionTail =
    session && session.file === file ? session.intent?.record_after_fail_ms : undefined;
  return {
    file,
    id,
    value:
      activeCarried && activeCarried.file === file && activeCarried.recordAfterFailMs !== undefined
        ? activeCarried.recordAfterFailMs
        : sessionTail !== undefined
          ? String(sessionTail)
          : '',
  };
}

export function resolveRecordedSignalsSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; names: readonly string[] } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    id: session?.id ?? null,
    names:
      activeCarried && activeCarried.file === file && activeCarried.record !== undefined
        ? activeCarried.record
        : session && session.file === file && session.intent?.record
          ? session.intent.record
          : [],
  };
}

export function resolveRecordEventsSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; value: boolean } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    id: session?.id ?? null,
    value:
      activeCarried && activeCarried.file === file && activeCarried.recordEvents !== undefined
        ? activeCarried.recordEvents
        : !!(session && session.file === file && session.intent?.record_events === true),
  };
}

export function resolveRecordCanSource(
  file: string | null,
  session: SessionView | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; value: boolean } {
  const activeCarried = carriedFor(carried, session?.id ?? null);
  return {
    file,
    id: session?.id ?? null,
    value:
      activeCarried && activeCarried.file === file && activeCarried.recordCan !== undefined
        ? activeCarried.recordCan
        : !!(session && session.file === file && session.intent?.record_can === true),
  };
}

export function resolveAfterScenarioSource(
  file: string | null,
  session: SessionView | null,
  scenario: string | null,
  carried: RunChoices | null,
): { file: string | null; id: string | null; scenario: string | null; value: AfterScenario } {
  const id = session?.id ?? null;
  const activeCarried = carriedFor(carried, id);
  const sessionScenario = sessionScenarioFile(session, file);
  const sessionAfter =
    scenario !== null && scenario === sessionScenario ? session?.intent?.after_scenario : undefined;
  return {
    file,
    id,
    scenario,
    value:
      scenario !== null &&
      activeCarried &&
      activeCarried.file === file &&
      (activeCarried.afterScenario === 'stop' || activeCarried.afterScenario === 'pause')
        ? activeCarried.afterScenario
        : sessionAfter === 'stop' || sessionAfter === 'pause'
          ? sessionAfter
          : ('stop' as AfterScenario),
  };
}

/** 空欄以外が `1..max` の十進整数でないか。 */
export function isInvalidPositiveInt(raw: string, max: number): boolean {
  const value = raw.trim();
  return value !== '' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max);
}

/** 2 つの意図が同じか（JSON で比べる。画面が作る意図は、欄がいつも同じ順）。 */
export const sameIntent = (a: Intent, b: Intent): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export interface RunIntentInput {
  disabled: ReadonlySet<string>;
  manual: readonly string[];
  variant: string | null;
  scenario: string | null;
  scenarioCase: string | null;
  paramOverrides: Readonly<Record<string, ScenarioParamValue>>;
  afterScenario: AfterScenario;
  recordedSignals: readonly string[];
  recordAfterFailMs: string;
  recordAfterFailInvalid: boolean;
  recordEvents: boolean;
  recordCan: boolean;
  speed: Speed;
  stopAt: string;
  stopAtInvalid: boolean;
  startPaused: boolean;
  connect: Record<string, string> | null;
}

/** 画面の選択から、照合と開始の両方で正面の口へ渡す `Intent` を組み立てる。 */
export function buildRunIntent(input: RunIntentInput): Intent {
  const scenarioCase = input.scenario !== null ? input.scenarioCase : null;
  const paramKeys = input.scenario !== null ? Object.keys(input.paramOverrides).sort() : [];
  const params: Record<string, ScenarioParamValue> | null =
    paramKeys.length > 0
      ? Object.fromEntries(paramKeys.map((k) => [k, input.paramOverrides[k]!]))
      : null;
  const pauseAfter = input.scenario !== null && input.afterScenario === 'pause';
  const record = input.recordedSignals;
  const recordAfterFail = input.scenario !== null ? input.recordAfterFailMs.trim() : '';
  const recordEvents = input.recordEvents;
  const recordCan = input.recordCan;
  const paused = input.scenario === null && input.startPaused;
  const stopAt = pauseAfter ? '' : input.stopAt.trim();
  return {
    disable: [...input.disabled].sort(),
    manual: [...input.manual],
    ...(input.variant !== null ? { variant: input.variant } : {}),
    ...(input.scenario !== null ? { scenario: input.scenario } : {}),
    ...(scenarioCase !== null ? { case: scenarioCase } : {}),
    ...(params !== null ? { params } : {}),
    ...(pauseAfter ? { after_scenario: 'pause' as const } : {}),
    ...(record.length > 0 ? { record: [...record] } : {}),
    ...(recordAfterFail !== '' && !input.recordAfterFailInvalid
      ? { record_after_fail_ms: Number(recordAfterFail) }
      : {}),
    ...(recordEvents ? { record_events: true } : {}),
    ...(recordCan ? { record_can: true } : {}),
    ...(input.speed !== null ? { speed: input.speed } : {}),
    ...(!pauseAfter && !input.stopAtInvalid && stopAt !== '' ? { stop_at_ms: Number(stopAt) } : {}),
    ...(paused ? { start_paused: true } : {}),
    ...(input.connect !== null ? { connect: input.connect } : {}),
  };
}

/** `pageIntent` へ同期する、画面側が管理する欄（`connect` は部品 `<vsil-connect>` が書く）。 */
export function ownPageIntent(intent: Intent): Omit<Intent, 'connect'> {
  const {
    disable,
    manual,
    variant,
    scenario,
    case: scenarioCase,
    params,
    after_scenario,
    record,
    record_after_fail_ms,
    record_events,
    record_can,
    speed,
    start_paused,
    stop_at_ms,
  } = intent;
  return {
    disable,
    manual,
    variant,
    scenario,
    case: scenarioCase,
    params,
    after_scenario,
    record,
    record_after_fail_ms,
    record_events,
    record_can,
    speed,
    start_paused,
    stop_at_ms,
  };
}

/** ページを離れるときに `pageIntent` から消す欄。 */
export const CLEARED_PAGE_INTENT: Omit<Intent, 'connect'> = {
  disable: undefined,
  manual: undefined,
  variant: undefined,
  scenario: undefined,
  case: undefined,
  params: undefined,
  after_scenario: undefined,
  record: undefined,
  record_after_fail_ms: undefined,
  record_events: undefined,
  record_can: undefined,
  speed: undefined,
  start_paused: undefined,
  stop_at_ms: undefined,
};
