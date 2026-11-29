import {
  CheckResult,
  ConnectionState,
  RuntimeStatus,
  SessionView,
  errorMessage,
  isRunActive,
} from '@vehicle-sil/gui-client';
import { STDERR_CODE } from './launcher-stderr';
import { CaseOption, checkSelectionGuidance } from './scenario-param-model';

/** 画面に出すサーバーの知らせの種類（code）の数。 */
const MAX_PROBLEM_GROUPS = 50;
/** 画面がほかの場所で日本語で説明している知らせ（no-result は異常終了のカード、launcher-silent は状態の帯）。 */
const EXPLAINED_PROBLEMS = ['no-result', 'launcher-silent'];

/** ランチャー自身のログの出どころ。 */
export const LAUNCHER_SOURCE = 'vehicle_sil_launch';
/**
 * ランチャーのログの行で、自分で起動した participant が終わった後もシミュレーションに残っていると知らせるもの
 * （`<name>` の後に続く部分。ランチャーの英語のまま）。
 */
export const MANUAL_STAYS = ' (started by you, manual) has not left the simulation';

export interface ProblemGroup {
  code: string;
  message: string;
  count: number;
}

export interface ProblemGroups {
  groups: ProblemGroup[];
  explained: ProblemGroup[];
  hidden: number;
}

/**
 * サーバーの知らせを code ごとにまとめる（同じ code は数を出す）。最後に届いた文を見せる。画面がほかの場所で
 * 日本語で説明している知らせ（異常終了のカードの no-result、状態の帯の launcher-silent）は `explained` に分け、
 * 「詳細」の中にたたむ。
 */
export function groupSessionProblems(session: SessionView | null): ProblemGroups {
  if (!session) return { groups: [], explained: [], hidden: 0 };
  const groups = new Map<string, ProblemGroup>();
  for (const problem of session.problems) {
    // ランチャーの標準エラーは、別のまとまり（stderr）で出す
    if (problem.code === STDERR_CODE) continue;
    const group = groups.get(problem.code);
    if (group) {
      group.count++;
      group.message = problem.message;
    } else {
      groups.set(problem.code, { ...problem, count: 1 });
    }
  }
  const all = [...groups.values()].slice(0, MAX_PROBLEM_GROUPS);
  const explained = new Set(EXPLAINED_PROBLEMS);
  if (session.result || isRunActive(session)) explained.delete('no-result');
  return {
    groups: all.filter((g) => !explained.has(g.code)),
    explained: all.filter((g) => explained.has(g.code)),
    hidden:
      [...groups.values()].slice(MAX_PROBLEM_GROUPS).reduce((sum, g) => sum + g.count, 0) +
      session.problemsOmitted,
  };
}

/** 自分で起動した participant のうち、終わった後も残っているとランチャーがログで知らせたもの（名前から行へ）。 */
export function findManualStays(session: SessionView | null): Map<string, string> {
  const stays = new Map<string, string>();
  if (!session?.result) return stays;
  const manual = session.participants.filter((p) => p.manual).map((p) => p.name);
  for (const log of session.logs) {
    if (log.source !== LAUNCHER_SOURCE) continue;
    const name = manual.find((n) => log.line.startsWith(n + MANUAL_STAYS));
    if (name !== undefined) stays.set(name, log.line);
  }
  return stays;
}

/** 常駐ランチャーの状態を説明する 1 行（出すべき知らせがなければ null）。 */
export function runtimeNoteText(rt: RuntimeStatus | null): string | null {
  if (!rt) return null;
  if (rt.state === 'preparing') {
    return rt.config
      ? $localize`${rt.config} 用のランチャーを準備しています。`
      : $localize`ランチャーを準備しています。`;
  }
  if (rt.state === 'resetting') return $localize`常駐ランチャーを切り替えています。`;
  if (rt.state === 'ready' && rt.mode === 'hot') {
    return rt.config
      ? $localize`${rt.config} をすぐ開始できます（常駐待機中）。`
      : $localize`常駐ランチャーが待機中です。`;
  }
  if (
    rt.mode === 'cold' &&
    rt.reason &&
    rt.reason !== 'launcher-unsupported' &&
    rt.reason !== 'one-shot-runtime'
  ) {
    if (rt.reason === 'fixed-registry')
      return $localize`固定の registry_uri があるため、実行ごとにランチャーを起動します。`;
    if (rt.reason === 'manual-participants')
      return $localize`手動起動の participant があるため、実行ごとにランチャーを起動します。`;
    if (rt.reason === 'trace-enabled')
      return $localize`トレース有効のため、実行ごとにランチャーを起動します。`;
    if (rt.reason === 'resident-failed')
      return $localize`常駐ランチャーの準備に失敗したため、実行ごとの起動へ切り替えました。`;
  }
  return null;
}

export interface BlockedByInput {
  selected: string | null;
  speedInvalid: boolean;
  pauseAfterScenario: boolean;
  stopAtInvalid: boolean;
  chosenScenario: string | null;
  recordAfterFailSupported: boolean;
  recordAfterFailInvalid: boolean;
  paramInvalid: boolean;
  scenarioChoice: string | null;
  scenariosError: unknown;
  scenariosHasValue: boolean;
  scenariosIsLoading: boolean;
  checkIsLoading: boolean;
  checkError: unknown;
  shownCheck: CheckResult | null;
}

/** 始められない理由（なければ空）。ランチャーやサーバーが断る理由は、帯が正面の口の `controls.start` から出す。 */
export function blockedByReasons(input: BlockedByInput): string[] {
  if (input.selected === null) return [$localize`構成ファイルを選んでください。`];
  if (input.speedInvalid) {
    return [$localize`速度の倍率が範囲の外です。`];
  }
  if (!input.pauseAfterScenario && input.stopAtInvalid)
    return [$localize`停止時刻は 1 から 1000000000000 までの整数にしてください。`];
  if (
    input.chosenScenario !== null &&
    input.recordAfterFailSupported &&
    input.recordAfterFailInvalid
  ) {
    return [$localize`失敗後の追加記録は 1 から 600000 までの整数にしてください。`];
  }
  if (input.chosenScenario !== null && input.paramInvalid) {
    return [$localize`パラメータの入力値を確認してください。`];
  }
  // 選んだシナリオを送れないうちは始めない（シナリオなしの実行が始まらないように）
  const scenario = input.scenarioChoice;
  if (scenario !== null && input.chosenScenario === null) {
    if (input.scenariosError) {
      return [$localize`シナリオの一覧を読めないので、選んだシナリオで始められません。`];
    }
    if (!input.scenariosHasValue || input.scenariosIsLoading) {
      return [$localize`シナリオの一覧を読んでいます。`];
    }
    return [$localize`選んだシナリオ ${scenario}:file: が一覧にありません。選び直してください。`];
  }
  if (input.checkIsLoading) return [$localize`照合しています。`];
  if (input.checkError)
    return [$localize`照合できませんでした: ${errorMessage(input.checkError)}:reason:`];
  const check = input.shownCheck;
  if (!check) return [$localize`照合の結果を待っています。`];
  const guidance = checkSelectionGuidance(check);
  if (guidance === 'variant') return [$localize`バリアントを選んでください。`];
  if (guidance === 'case') return [$localize`シナリオのケースを選んでください。`];
  if (check.result !== 'passed') {
    const missing = check.scenario?.missing_params;
    if (missing && missing.length > 0) {
      return [
        $localize`未指定の必須パラメータ（${missing.join(', ')}:names:）を入力してください。`,
      ];
    }
    return [
      $localize`照合で誤りが見つかりました（誤り ${check.errors}:count: 件）。直してから始めてください。`,
    ];
  }
  return [];
}

export interface ConnectionBannerInput {
  incompatible: string | null;
  connectionState: ConnectionState;
  tryAgainReason: string | null;
}

/** サーバーとの WebSocket 接続状態を知らせる帯の文（問題がなければ null）。 */
export function connectionBannerText(input: ConnectionBannerInput): string | null {
  // 版が合わずにつながないときは、つなぎ直していない（理由は別の帯）
  if (input.incompatible !== null) return null;
  if (input.connectionState !== 'open') {
    switch (input.tryAgainReason) {
      case null:
        break;
      case 'too-many-connections':
        return $localize`この GUI サーバーにつないでいる画面が多すぎます。使わないタブを閉じてください。間を置いてつなぎ直しています…`;
      default:
        return $localize`サーバーが混んでいて、接続を後回しにしました。間を置いてつなぎ直しています…`;
    }
  }
  switch (input.connectionState) {
    case 'connecting':
      return $localize`サーバーにつないでいます…`;
    case 'closed':
      return $localize`サーバーとの接続が切れました。つなぎ直しています…`;
    default:
      return null;
  }
}

/** バリアント制限で選べないケースの理由文。 */
export function caseDisabledReasonText(option: CaseOption): string | null {
  if (!option.disabled || !option.only) return null;
  return $localize`バリアント ${option.only.join(', ')}:variants: のみ対象`;
}
