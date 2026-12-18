import { InjectionToken } from '@angular/core';
import type { FrontControls, FrontResult, FrontStatus } from '@vehicle-sil/gui-client';
import {
  isRunActive,
  isScenarioHandedOver,
  type ConnectionState,
  type SessionView,
} from '@vehicle-sil/gui-client/low';
import { TONE_MARKS, cutShort, resultLine, resultTone } from './labels';

/**
 * 操作のボタンが押せるようになってから、押せるようになるまで待つ時間（ミリ秒）。その間も `aria-disabled="true"`
 * （`disabledInteractive`）で押せないことを伝えつつフォーカスは保ち、ダブルクリックの 2 回目や Enter の連打が
 * 押せるようになったばかりの次の操作に届かないようにする（キーボードの Enter と Space も同じ）。
 */
export const ACTION_GUARD_MS = 800;

/** ACTION_GUARD_MS を差し替える口（単体試験が短くする）。 */
export const ACTION_GUARD = new InjectionToken<number>('ACTION_GUARD', {
  factory: () => ACTION_GUARD_MS,
});

export type RunOutcomeTone = 'plain' | 'muted' | 'active' | 'good' | 'neutral' | 'warn' | 'bad';

export interface RunOutcome {
  readonly tone: RunOutcomeTone;
  readonly mark: string;
  readonly text: string;
  readonly english?: boolean;
  readonly before?: string;
  readonly after?: string;
}

/** 結果の言葉を入れた文を、結果の言葉の前と後に分ける（英語の結果の文にだけ `lang` を付けるため。訳の文はそのまま）。 */
function around(
  sentence: (outcome: string) => string,
  line: { text: string; english: boolean },
): { before: string; text: string; english: boolean; after: string } {
  const mark = '\u0000';
  const [before = '', after = ''] = sentence(mark).split(mark);
  return { before, text: line.text, english: line.english, after };
}

/** 結果の色（正面の口の `status.result`。シナリオの途中で止めたかだけは、ランチャーの結果の名前から）。 */
export function outcomeToneOf(
  result: FrontResult,
  session: SessionView | null,
): 'good' | 'neutral' | 'bad' {
  return resultTone(result, cutShort(result, session?.result?.result));
}

export function stopRequestsOf(
  session: SessionView | null,
  controls: FrontControls,
  starting: boolean,
): number {
  if (starting || controls.stop.reason?.code === 'starting') return 0;
  const confirmed = controls.stop.reason?.code === 'already-stopping' ? 1 : 0;
  return Math.max(session?.stopRequests ?? 0, confirmed);
}

export interface RunOutcomeInput {
  readonly connection: ConnectionState;
  readonly status: FrontStatus;
  readonly session: SessionView | null;
  readonly controls: FrontControls;
  readonly starting: boolean;
  readonly stopWhileStarting: boolean;
  readonly paused: boolean | null;
  readonly otherSelection: boolean;
}

/** Computes the unified Tier 2 status/outcome pill from connection, session, and front-door state. */
export function computeRunOutcome(input: RunOutcomeInput): RunOutcome {
  const { connection, status, session, controls, starting, stopWhileStarting, otherSelection } =
    input;
  const { link, run, result } = status;
  if (
    connection === 'closed' ||
    link === 'offline' ||
    link === 'rejected' ||
    link === 'incompatible'
  ) {
    return { tone: 'warn', mark: '○', text: $localize`未接続` };
  }
  if (connection !== 'open' || link !== 'online') {
    return { tone: 'muted', mark: '○', text: $localize`接続中` };
  }
  if (starting) {
    return {
      tone: 'active',
      mark: '●',
      text: stopWhileStarting
        ? $localize`開始をやめます（ランチャーが起動したところで止めます）`
        : $localize`始めています…`,
    };
  }
  const running = isRunActive(session);
  const stopRequests = stopRequestsOf(session, controls, starting);
  switch (run) {
    case 'none':
      return { tone: 'plain', mark: '', text: $localize`まだ実行していません。` };
    case 'starting':
      // ほかの画面の開始が届くのを待っている（ランチャーが動き出したら、実行中と言う）
      if (!running) return { tone: 'active', mark: '●', text: $localize`始めています…` };
      break;
    case 'stopping':
      // 止めるよう頼んだときだけ。ランチャーが自分で止めている間（stop_at_ms に着いた、など）は実行中と言う
      if (stopRequests >= 2)
        return {
          tone: 'active',
          mark: '●',
          text: $localize`:@@runOutcomeForcingParticipants:残っている参加プロセスの強制終了を待っています`,
        };
      if (stopRequests >= 1)
        return {
          tone: 'active',
          mark: '●',
          text: $localize`:@@runOutcomeWaitingParticipants:参加プロセスの終了を待っています`,
        };
      break;
    case 'ended': {
      if (!result) break;
      const tone = outcomeToneOf(result, session);
      const line = resultLine(result, session?.result?.result);
      // 結果は出たが、ランチャーはまだ動いている（正面の口にはないので、セッションの写しから）
      const sentence = running
        ? (outcome: string) => $localize`${outcome}:outcome:（ランチャーが終わるのを待っています）`
        : otherSelection
          ? (outcome: string) => $localize`前の実行: ${outcome}:outcome:`
          : (outcome: string) => outcome;
      return { tone, mark: TONE_MARKS[tone], ...around(sentence, line) };
    }
    case 'crashed': {
      if (!session) break;
      const { exitCode, signal } = session.launcher;
      const how =
        exitCode !== null
          ? $localize`終了コード ${exitCode}:code:`
          : signal !== null
            ? $localize`シグナル ${signal}:signal:`
            : $localize`終わり方は不明`;
      const text = $localize`異常終了（${how}:how:）`;
      return {
        tone: 'bad',
        mark: '✕',
        text: otherSelection ? $localize`前の実行: ${text}:outcome:` : text,
      };
    }
  }
  // 始まって動いている（参加を待つ、実行、一時停止。ランチャーが自分で止めている間も）
  const paused = input.paused === true || session?.launcherState?.paused === true;
  const handedOver = running && !session!.result && isScenarioHandedOver(session);
  if (handedOver) {
    const atMs = session?.scenario?.overAtMs ?? session?.launcherState?.scenario_over_at_ms ?? null;
    if (paused) {
      return {
        tone: 'good',
        mark: '‖',
        text:
          atMs !== null
            ? $localize`一時停止中（${atMs}:ms: ms でシナリオ完了・手動操作へ引き継ぎ）`
            : $localize`一時停止中（シナリオ完了・手動操作へ引き継ぎ）`,
      };
    }
    return {
      tone: 'good',
      mark: '●',
      text:
        atMs !== null
          ? $localize`実行中（${atMs}:ms: ms で手動操作へ引き継ぎ済み）`
          : $localize`実行中（手動操作へ引き継ぎ済み）`,
    };
  }
  return paused
    ? { tone: 'active', mark: '‖', text: $localize`一時停止中` }
    : { tone: 'active', mark: '●', text: $localize`実行中` };
}
