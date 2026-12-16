import {
  AfterScenario,
  ConfigFile,
  ScenarioParamValue,
  SessionView,
  Speed,
  formatParamValue,
  isParamRecord,
} from '@vehicle-sil/gui-client';
import {
  type RunTargetField,
  type RunTargetSelection,
  diffRunTarget,
} from '../core/session/run-commands';

export { diffRunTarget };
export type { RunTargetField, RunTargetSelection };

/** 失敗後の追加記録（仮想時間 ms）の上限。 */
export const RECORD_AFTER_FAIL_MS_MAX = 600_000;
/** 自動停止（仮想時間 ms）の上限。 */
export const STOP_AT_MS_MAX = 1_000_000_000_000;

/** 実行画面（RunPage）のサブタブ。 */
export type RunSubTab = 'overview' | 'logs' | 'diagnostics';

const isSubTab = (value: unknown): value is RunSubTab =>
  value === 'overview' || value === 'logs' || value === 'diagnostics';

/**
 * 言語を変えて読み込み直すときに持ち越す、この画面の選択（サーバーにまだ送っていないもの）。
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
  /** フリーラン上書き中か（古い持ち越しにはない）。 */
  freeRun?: boolean;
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
    !(v['freeRun'] === undefined || typeof v['freeRun'] === 'boolean') ||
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

/** `simulation: true` の構成ファイルパス一覧を返す。 */
export function simulationConfigPaths(files: readonly ConfigFile[]): string[] {
  return files.filter((c) => c.simulation).map((c) => c.path);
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

/** 空欄以外が `1..max` の十進整数でないか。 */
export function isInvalidPositiveInt(raw: string, max: number): boolean {
  const value = raw.trim();
  return value !== '' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max);
}
