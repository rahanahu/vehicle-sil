import type { FrontStatus } from '@vehicle-sil/gui-client';
import type { ParticipantView, SessionView } from '@vehicle-sil/gui-client/low';
import { severityRank, type ServerProblem } from '@vehicle-sil/gui-client/protocol';
import { failureReasonLabel, sanitizeCliWording } from './labels';
import { outcomeToneOf } from './run-outcome';

/** ランチャーが標準エラーに書いた行の知らせ。 */
export const STDERR_CODE = 'launcher-stderr';

/** サーバーが 1 行ずつの知らせの頭に付ける文（画面では 1 つのまとまりにするので外す）。 */
const PREFIX = 'the launcher wrote: ';

/** Maximum tail lines surfaced inline inside the global crash alert strip. */
export const MAX_ALERT_TAIL_LINES = 10;

/**
 * ランチャーの標準エラーを 1 つのまとまりにしたもの。サーバーは最初の数行をすぐに、残りは最後の数行だけを
 * 終わりに送り、間で落とした行があれば、その数の知らせ（`detail.skipped`）を間に挟む。
 */
export interface LauncherStderr {
  /** 落とした行より前の行（落とした行がなければ空）。 */
  first: readonly string[];
  /** 間で落とした行の数（なければ 0）。 */
  skipped: number;
  /** 最後の行（落とした行がなければ、すべての行）。失敗の理由はたいていここにある。 */
  last: readonly string[];
}

/** セッションの知らせから、ランチャーの標準エラーを取り出す。なければ null。 */
export function launcherStderr(problems: readonly ServerProblem[]): LauncherStderr | null {
  const lines = problems.filter((p) => p.code === STDERR_CODE);
  if (lines.length === 0) return null;
  const text = (p: ServerProblem) =>
    p.message.startsWith(PREFIX) ? p.message.slice(PREFIX.length) : p.message;
  const gap = lines.findIndex((p) => p.skipped !== undefined);
  if (gap < 0) return { first: [], skipped: 0, last: lines.map(text) };
  return {
    first: lines.slice(0, gap).map(text),
    skipped: lines[gap].skipped ?? 0,
    last: lines.slice(gap + 1).map(text),
  };
}

/** Persistent global crash/unexpected-failure alert surfaced in `app-control-bar` across all routes. */
export interface GlobalCrashAlert {
  /** Stable identifier per session + failure cause so dismiss state resets on a new run or failure. */
  readonly key: string;
  /** Localized or sanitized headline shown in the persistent strip. */
  readonly summary: string;
  /** Optional sanitized detail line (e.g. launcher finding message with CLI wording rewritten). */
  readonly detail: string | null;
  /** Recent stderr / participant log tail lines for 1-click inline disclosure. */
  readonly tailLines: readonly string[];
  /** Inline 1-line preview of the most recent non-empty tail line, if any. */
  readonly previewLine: string | null;
  /** Target fragment on `/run` (`run-stderr` when launcher stderr is present, else `run-log`). */
  readonly targetFragment: 'run-stderr' | 'run-log';
}

const FAILURE_CODE_LABELS: Record<string, string> = {
  'participant-failed': $localize`:@@crashAlertCodeParticipantFailed:参加プロセスの異常終了`,
  simulation: $localize`:@@crashAlertCodeSimulation:シミュレーション異常`,
  'connect-failed': $localize`:@@crashAlertCodeConnectFailed:外部接続の失敗`,
  'connect-lost': $localize`:@@crashAlertCodeConnectLost:外部接続の切断`,
  'before-start': $localize`:@@crashAlertCodeBeforeStart:開始前エラー`,
  'setup-failed': $localize`:@@crashAlertCodeSetupFailed:初期化エラー`,
  timeout: $localize`:@@crashAlertCodeTimeout:タイムアウト`,
  'control-error': $localize`:@@crashAlertCodeControlError:制御エラー`,
};

const NON_SCENARIO_FAILURE_CODES = new Set(Object.keys(FAILURE_CODE_LABELS));

/** Returns a localized headline reason for known launcher failure codes, or the raw code if unknown. */
export function failureCodeLabel(code: string): string {
  return Object.hasOwn(FAILURE_CODE_LABELS, code) ? FAILURE_CODE_LABELS[code] : code;
}

/** Extracts the recent stderr and failed-participant log tail for inline alert display. */
export function extractStderrTail(
  session: SessionView,
  failedParticipants: readonly ParticipantView[],
  maxLines: number = MAX_ALERT_TAIL_LINES,
): { lines: readonly string[]; hasLauncherStderr: boolean; previewLine: string | null } {
  const stderr = launcherStderr(session.problems ?? []);
  const stderrLines = stderr ? stderr.last.slice(-maxLines) : [];
  const hasLauncherStderr = stderrLines.length > 0;

  const failedNames = new Set(failedParticipants.map((p) => p.name));
  const nonGapLogs = (session.logs ?? []).filter(
    (entry) => !entry.gap && entry.line.trim().length > 0,
  );
  const matchedLogs =
    failedNames.size > 0 ? nonGapLogs.filter((entry) => failedNames.has(entry.source)) : nonGapLogs;
  const sourceLogs = matchedLogs.length > 0 ? matchedLogs : nonGapLogs;

  // Reserve budget for launcher stderr lines so routine participant logs can never evict them.
  const logBudget = Math.max(0, maxLines - stderrLines.length);
  const logLines =
    logBudget > 0
      ? sourceLogs.slice(-logBudget).map((entry) => `[${entry.source}] ${entry.line}`)
      : [];

  const lines = [...logLines, ...stderrLines];
  const previewLine =
    [...stderrLines].reverse().find((line) => line.trim().length > 0) ??
    [...logLines].reverse().find((line) => line.trim().length > 0) ??
    null;

  return {
    lines,
    hasLauncherStderr,
    previewLine,
  };
}

function failedParticipantHeadline(p: ParticipantView): string {
  if (p.exitCode !== null) {
    return $localize`:@@crashAlertParticipantExitCode:participant '${p.name}:name:' が終了コード ${p.exitCode}:code: で異常終了しました`;
  }
  if (p.signal !== null) {
    return $localize`:@@crashAlertParticipantSignal:participant '${p.name}:name:' がシグナル ${p.signal}:signal: で異常終了しました`;
  }
  if (p.failure) {
    const reason = failureReasonLabel(p.failure);
    return $localize`:@@crashAlertParticipantFailedReason:participant '${p.name}:name:' が失敗しました（${reason}:reason:）`;
  }
  return $localize`:@@crashAlertParticipantFailed:participant '${p.name}:name:' が異常終了しました`;
}

/**
 * Derives a persistent global crash/unexpected-failure alert from the current session and front status.
 * Returns null for idle, normal running, passed, operator-stopped, and normal scenario assertion failures
 * (when no participant crashed or unexpected infrastructure error occurred).
 */
export function extractCrashAlert(
  session: SessionView | null,
  status: FrontStatus,
): GlobalCrashAlert | null {
  if (!session) return null;
  if (status.run === 'starting') return null;
  if (status.run_id !== null && status.run_id !== session.id) return null;

  const failedParticipants = (session.participants ?? []).filter(
    (p) => p.failure !== null || p.state === 'failed',
  );
  const crashed = status.run === 'crashed';

  const resultFindings = session.result?.findings ?? [];
  const activeFindings = session.result ? [] : (session.findings ?? []);
  const allFindings = [...resultFindings, ...activeFindings];
  const worstErrorFinding =
    [...allFindings]
      .filter((f) => severityRank(f.severity) === 0)
      .sort((a, b) => severityRank(a.severity) - severityRank(b.severity))[0] ?? null;

  const isBadEnded =
    status.run === 'ended' &&
    status.result !== null &&
    outcomeToneOf(status.result, session) === 'bad';
  const isPureScenarioAssertionFail =
    isBadEnded &&
    status.result?.scenario === 'failed' &&
    failedParticipants.length === 0 &&
    !allFindings.some(
      (f) => severityRank(f.severity) === 0 && NON_SCENARIO_FAILURE_CODES.has(f.code),
    ) &&
    launcherStderr(session.problems ?? []) === null;

  const hasActiveErrorFinding =
    !session.result &&
    activeFindings.some(
      (f) => severityRank(f.severity) === 0 && NON_SCENARIO_FAILURE_CODES.has(f.code),
    );

  const triggered =
    crashed ||
    failedParticipants.length > 0 ||
    (isBadEnded && !isPureScenarioAssertionFail) ||
    hasActiveErrorFinding;

  if (!triggered) return null;

  let summary: string;
  let detail: string | null;
  let kindKey: string;

  if (failedParticipants.length > 0) {
    const primary = failedParticipants[0];
    summary = failedParticipantHeadline(primary);
    kindKey = `participant:${primary.name}:${primary.exitCode ?? primary.signal ?? primary.failure ?? 'failed'}`;
    const rawDetail = primary.message ?? worstErrorFinding?.message ?? null;
    detail = rawDetail ? sanitizeCliWording(rawDetail) : null;
  } else if (crashed) {
    const { exitCode, signal } = session.launcher;
    summary =
      exitCode !== null
        ? $localize`:@@crashAlertLauncherExitCode:ランチャーが異常終了しました（終了コード ${exitCode}:code:）`
        : signal !== null
          ? $localize`:@@crashAlertLauncherSignal:ランチャーが異常終了しました（シグナル ${signal}:signal:）`
          : $localize`:@@crashAlertLauncherUnknown:ランチャーが異常終了しました`;
    kindKey = `crashed:${exitCode ?? signal ?? 'unknown'}`;
    const rawDetail = worstErrorFinding?.message ?? status.result?.message ?? null;
    detail = rawDetail ? sanitizeCliWording(rawDetail) : null;
  } else if (worstErrorFinding) {
    const reason = failureCodeLabel(worstErrorFinding.code);
    summary = $localize`:@@crashAlertUnexpectedFailure:実行が予期せず失敗しました（${reason}:reason:）`;
    kindKey = `finding:${worstErrorFinding.code}`;
    detail = sanitizeCliWording(worstErrorFinding.message);
  } else {
    summary = $localize`:@@crashAlertRunFailed:実行が予期せず失敗しました`;
    kindKey = `ended:${status.result?.end ?? 'failed'}`;
    detail = status.result?.message ? sanitizeCliWording(status.result.message) : null;
  }

  const { lines, hasLauncherStderr, previewLine } = extractStderrTail(session, failedParticipants);

  return {
    key: `${session.id}:${kindKey}`,
    summary,
    detail,
    tailLines: lines,
    previewLine,
    targetFragment: hasLauncherStderr ? 'run-stderr' : 'run-log',
  };
}
