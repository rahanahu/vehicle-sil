import {
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  Injector,
  LOCALE_ID,
  afterNextRender,
  computed,
  effect,
  inject,
  resource,
  signal,
  untracked,
  viewChildren,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatMenuModule } from '@angular/material/menu';
import { MatRadioModule } from '@angular/material/radio';
import { MatSelectModule } from '@angular/material/select';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  AfterScenario,
  CaseOption,
  CheckResult,
  RetainedTimelineSummary,
  ScenarioParamValue,
  caseOptionsFor,
  checkSelectionGuidance,
  errorMessage,
  isLauncherFinishing,
  isRunActive,
  resolveDefaultFileSelection,
  severityRank,
} from '@vehicle-sil/gui-client';
import { AuthToken } from '../core/auth/auth-token';
import { parseFiniteNonNegativeMs } from '../can/can-replay';
import { shortPath } from '../core/format/short-path';
import { LanguageChoice } from '../core/i18n/language-choice';
import { CanMonitor } from '../core/session/can-monitor';
import { CHECK_DELAY_MS, RunCommands, formatDraftRefusal } from '../core/session/run-commands';
import { ServerInfo } from '../core/session/server-info';
import { SimulationTime } from '../core/session/simulation-time';
import { isCanMonitorStartBlock } from '../widgets/control-labels';
import { CheckPanel } from './check-panel';
import { FindingsList } from '../widgets/findings-list';
import { cutShort, failureLine, resultTone } from './labels';
import { launcherStderr } from './launcher-stderr';
import { LogView } from './log-view';
import { OutsideChoice, OutsideRows, connectText } from './outside-connect';
import { ParticipantStatus, countParticipantIssues } from './participant-status';
import { RecordSignals } from './record-signals';
import { RecordingPanel } from './recording-panel';
import { ResultPanel } from './result-panel';
import {
  RECORD_AFTER_FAIL_MS_MAX,
  RunChoices,
  RunSubTab,
  STOP_AT_MS_MAX,
  formatRunTargetSummary,
  isInvalidPositiveInt,
  readRunChoices,
} from './run-choices';
import {
  LAUNCHER_SOURCE,
  MANUAL_STAYS,
  blockedByDraft,
  caseDisabledReasonText,
  connectionBannerText,
  deferredCheckText,
  findManualStays,
  groupSessionProblems,
  runtimeNoteText,
} from './run-guidance';
import { RunSession } from './run-session';
import { RunStatus } from './run-status';
import { RunTimelineCompare } from './run-timeline-compare';
import { ScenarioParamsPanel } from './scenario-params';
import { ScenarioPanel, formatRetainedTimelineOption, timelinePageUrl } from './scenario-panel';
import { TimePanel } from './time-panel';
import { TimelineCompareCard } from './timeline-compare-card';
import { TimelineView } from './timeline-view';

export { CHECK_DELAY_MS, MANUAL_STAYS, RECORD_AFTER_FAIL_MS_MAX, STOP_AT_MS_MAX, readRunChoices };
export type { RunSubTab };

const SUBTABS: readonly RunSubTab[] = ['overview', 'logs', 'diagnostics'];

const ANCHOR_TABS: Readonly<Record<string, RunSubTab>> = {
  overview: 'overview',
  'run-config': 'overview',
  'run-result': 'overview',
  'run-scenario': 'overview',
  'run-timeline': 'overview',
  'run-recording': 'overview',
  logs: 'logs',
  'run-log': 'logs',
  'run-stderr': 'logs',
  'run-problems': 'logs',
  diagnostics: 'diagnostics',
  'run-check': 'diagnostics',
  'run-time': 'diagnostics',
  'run-participants': 'diagnostics',
  'run-findings': 'diagnostics',
  'run-outside': 'diagnostics',
};

/**
 * 実行の画面: アプリ全体の `LaunchDraft` と `SpeedPreference`（`RunCommands` が所有）を表示・編集し、
 * 実行の経過・ログ・結果を見る。実行中も次の実行条件をドラフトで編集できる（現行 Run には影響しない）。
 */
@Component({
  selector: 'app-run-page',
  imports: [
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatInputModule,
    MatMenuModule,
    MatRadioModule,
    MatSelectModule,
    RouterLink,
    CheckPanel,
    FindingsList,
    LogView,
    OutsideChoice,
    OutsideRows,
    ParticipantStatus,
    RecordSignals,
    RecordingPanel,
    ResultPanel,
    RunStatus,
    ScenarioPanel,
    ScenarioParamsPanel,
    TimePanel,
    TimelineCompareCard,
    TimelineView,
  ],
  providers: [RunSession, RunTimelineCompare],
  templateUrl: './run-page.html',
  styleUrl: './run-page.css',
  host: {
    '(click)': 'onHostClick($event)',
  },
})
export class RunPage {
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly auth = inject(AuthToken);
  protected readonly run = inject(RunSession);
  protected readonly compare = inject(RunTimelineCompare);
  protected readonly runCommands = inject(RunCommands);
  private readonly canMonitor = inject(CanMonitor);
  private readonly info = inject(ServerInfo);
  /** 時刻（仮想時間、一時停止、速さ）と、その操作。 */
  protected readonly time = inject(SimulationTime);
  private readonly language = inject(LanguageChoice);
  private readonly locale = inject(LOCALE_ID);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly router = inject(Router, { optional: true });

  /** Authoritative `LaunchDraft` and reactive snapshot owned by `RunCommands`. */
  protected readonly draft = this.runCommands.draft;
  protected readonly draftSnapshot = this.runCommands.draftSnapshot;
  protected readonly draftSelection = computed(() => this.draftSnapshot().selection);
  protected readonly speedView = this.runCommands.speedView;

  /** クエリ引数 `?at=<ms>` で指定されたタイムライン初期カーソル時刻（なければ null）。 */
  protected readonly initialTimelineCursor = signal<number | null>(
    parseFiniteNonNegativeMs(this.route?.snapshot.queryParamMap.get('at') ?? null),
  );
  /** クエリ引数 `?recordCan=1`（`/can` からの導線）で CAN 録画有効化を待機中か。 */
  private readonly pendingRecordCan = signal(
    this.route?.snapshot.queryParamMap.get('recordCan') === '1',
  );
  /** 言語を変える前の選択（なければ null）。 */
  private readonly carried = readRunChoices(this.language.take('run'));
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('subtabBtn');
  protected readonly subtabs = SUBTABS;
  /** 実行画面で開いているサブタブ。 */
  protected readonly activeTab = signal<RunSubTab>(this.carried?.tab ?? 'overview');
  /** 詳細オプション（外部接続・停止時刻・録画）の開閉状態。非既定値が設定されたら自動で開く。 */
  protected readonly advancedOpen = signal(false);

  /** サーバーとランチャーの情報（アプリ全体で 1 つ。ほかの部品も ServerInfo から同じものを読む）。 */
  protected readonly app = this.info.app;

  /**
   * WebSocket の握手で断られたとき、その理由（ブラウザからは見えない）を api/app で確かめる。
   * 断られるたびに 1 回呼ぶ。トークンの誤りは interceptor が「断られた」にする。
   */
  protected readonly handshake = resource({
    params: () => {
      const failures = this.run.handshakeFailures();
      return failures > 0 && !this.auth.rejected() ? failures : undefined;
    },
    loader: () => this.info.fetchApp(),
  });
  protected readonly handshakeError = computed(() => {
    if (this.run.connectionState() === 'open') return null;
    const error = this.handshake.error();
    return error ? errorMessage(error) : null;
  });
  protected readonly session = this.run.session;
  /** 帯の下に出す、最後の開始か停止の失敗（正面の口の `status.problem` またはドラフト拒否理由）。 */
  protected readonly actionError = computed(() => failureLine(this.run.failure()));
  /** ランチャーが動いている（現行 Run の状態表示に使う。次の実行ドラフトは実行中も編集可能）。 */
  protected readonly running = this.run.launcherRunning;

  /** 選べる範囲（root）の短い表示。 */
  protected readonly root = computed(() => {
    if (!this.app.hasValue()) return null;
    const full = this.app.value().root;
    return { full, short: shortPath(full) };
  });
  private readonly copiedPath = signal(false);
  protected readonly copied = this.copiedPath.asReadonly();

  /** `LaunchDraft` が所有する構成ファイル一覧状態。 */
  protected readonly configsState = computed(() => this.draftSnapshot().configs);
  /** 構成ファイル選択欄の候補（一覧に確認済みの `simulation: true` のみ。一覧外は補わない）。 */
  protected readonly configOptions = computed(() => this.configsState().files);
  /** 確認済みの選択中構成ファイル（未選択・未確認・一覧外・エラー時は null）。 */
  protected readonly selected = computed(() => this.draftSnapshot().file);
  protected readonly fileStatus = computed(() => this.draftSnapshot().fileStatus);
  /** Selector モードで未確認・未選択・解除・一覧外・打ち切り未確認のときの明示理由。 */
  protected readonly fileStatusMessage = computed<string | null>(() => {
    const snap = this.draftSnapshot();
    if (
      snap.fileStatus === 'confirmed' ||
      snap.fileStatus === 'loading' ||
      snap.fileStatus === 'error' ||
      snap.fileStatus === 'empty'
    ) {
      return null;
    }
    return snap.startRefusal ? formatDraftRefusal(snap.startRefusal).text : null;
  });
  /** 既定の構成ファイルへ明示的に戻せるか（一覧が確定可能で、現在未確定のとき）。 */
  protected readonly canResetToDefault = computed<boolean>(() => {
    const snap = this.draftSnapshot();
    if (snap.fileStatus === 'confirmed' || snap.configs.status !== 'loaded') return false;
    const candidate =
      this.run.status().file ?? (this.app.hasValue() ? this.app.value().initial_file : null);
    return resolveDefaultFileSelection(snap.configs, candidate)?.confirmed === true;
  });

  /** 前の実行と違う実行対象を選んでいる（`LaunchDraft` の正規 intent で比較）。 */
  protected readonly otherSelection = this.run.otherSelection;
  /** 前の実行で実際に動かした対象の短い表示（古い結果バナー用）。 */
  protected readonly sessionTargetText = computed(() => {
    const session = this.session();
    return session ? formatRunTargetSummary(session) : '';
  });

  /** 外す participant（`LaunchDraft.selection.disable` の読み出し）。 */
  protected readonly disabled = computed<ReadonlySet<string>>(
    () => new Set(this.draftSelection().disable),
  );
  /** 自分で起動する participant（`LaunchDraft.selection.manual` の読み出し）。 */
  protected readonly manual = computed<ReadonlySet<string>>(
    () => new Set(this.draftSelection().manual),
  );

  protected readonly launcherFinishing = isLauncherFinishing;
  protected readonly runActive = isRunActive;
  protected readonly runtimeNote = computed<string | null>(() =>
    runtimeNoteText(this.run.runtime()),
  );

  /** 「時刻」のカードを出すか: 実行中（結果が出るかランチャーが終わるまで）。 */
  protected readonly timeCardShown = computed(() => {
    const session = this.session();
    return isRunActive(session) && !session!.result;
  });

  /** 停止時刻のテキスト入力値（不正値入力中も入力欄の文字を保つ）。 */
  protected readonly stopAtText = signal<string>(
    this.draftSelection().stop_at_ms !== null ? String(this.draftSelection().stop_at_ms) : '',
  );
  protected readonly stopAtTouched = signal(false);
  protected readonly stopAtInvalid = computed(() => this.draftSnapshot().validation.stopAtInvalid);

  /** 止めた状態で始める（`LaunchDraft.selection.start_paused`）。 */
  protected readonly startPaused = computed(() => this.draftSelection().start_paused);

  /** `LaunchDraft` が所有するシナリオ一覧状態。 */
  protected readonly scenariosState = computed(() => this.draftSnapshot().scenarios);
  protected readonly variantChoice = computed(() => this.draftSelection().variant);
  /** ドラフトに保持されたシナリオ（FreeRun ON でも保持される）。 */
  protected readonly scenarioChoice = computed(() => this.draftSelection().scenario);
  /** 実効シナリオ（FreeRun ON または未確認時は null）。 */
  protected readonly effectiveScenario = computed(() => this.draftSnapshot().scenario);
  /** ドラフト上でシナリオが有効か（FreeRun ON では false -> `start-paused` が有効になる）。 */
  protected readonly scenarioActive = computed(
    () => !this.draftSelection().freeRun && this.draftSelection().scenario !== null,
  );
  /** シナリオの未確認・エラー・一覧外などの明示理由（FreeRun OFF 時）。 */
  protected readonly scenarioStatusMessage = computed<string | null>(() => {
    const snap = this.draftSnapshot();
    if (
      snap.scenarioStatus === 'none' ||
      snap.scenarioStatus === 'confirmed' ||
      snap.scenarioStatus === 'idle' ||
      snap.scenarioStatus === 'loading' ||
      snap.scenarioStatus === 'error'
    ) {
      return null;
    }
    return snap.startRefusal ? formatDraftRefusal(snap.startRefusal).text : null;
  });

  protected readonly caseChoice = computed(() => this.draftSelection().case);
  protected readonly paramOverrides = computed(() => this.draftSelection().params);

  /** 失敗後の追加記録（仮想時間 ms）のテキスト入力値。 */
  protected readonly recordAfterFailMs = signal<string>(
    this.draftSelection().record_after_fail_ms !== null
      ? String(this.draftSelection().record_after_fail_ms)
      : '',
  );
  protected readonly recordAfterFailTouched = signal(false);
  protected readonly recordAfterFailInvalid = computed(
    () => this.draftSnapshot().validation.recordAfterFailInvalid,
  );
  protected readonly sessionRecordAfterFailMs = computed<number | null>(
    () => this.session()?.intent?.record_after_fail_ms ?? null,
  );

  protected readonly recordedSignals = computed<ReadonlySet<string>>(
    () => new Set(this.draftSelection().record),
  );
  protected readonly sessionRecordSignals = computed<readonly string[]>(
    () => this.session()?.intent?.record ?? [],
  );
  protected readonly recordEvents = computed(() => this.draftSelection().record_events);
  protected readonly sessionRecordEvents = computed<boolean>(
    () => this.session()?.intent?.record_events === true,
  );
  protected readonly recordCan = computed(() => this.draftSelection().record_can);
  protected readonly sessionRecordCan = computed<boolean>(
    () => this.session()?.intent?.record_can === true,
  );
  protected readonly canSummary = computed(
    () => this.canMonitor.summary() ?? this.session()?.can ?? null,
  );
  protected readonly canOffReason = computed<'no-can-networks' | 'unsupported' | null>(() => {
    const can = this.canSummary();
    if (!can || can.state !== 'off') return null;
    if (can.reason === 'unsupported') return 'unsupported';
    if (
      (can.reason === 'no-can-networks' || can.reason === 'no_can_networks') &&
      (this.running() || this.selected() === this.session()?.file)
    ) {
      return 'no-can-networks';
    }
    return null;
  });
  protected readonly showCanChip = computed(() => {
    const can = this.canSummary();
    if (can && can.state !== 'off') return true;
    return this.running() ? this.sessionRecordCan() : this.recordCan();
  });

  protected readonly afterScenario = computed(() => this.draftSelection().after_scenario);
  /** シナリオ終了後に一時停止して手動操作へ引き継ぐ設定か（FreeRun ON のときは無効）。 */
  protected readonly pauseAfterScenario = computed(
    () => this.effectiveScenario() !== null && this.afterScenario() === 'pause',
  );

  /** 次の実行で外につなぐ先（`LaunchDraft.selection.connect`）。 */
  protected readonly connect = computed(() => this.draftSelection().connect);
  private readonly list = new Intl.ListFormat(this.locale, { type: 'conjunction' });
  protected readonly connectSummary = computed(() =>
    this.running() ? null : connectText(this.connect(), this.list),
  );

  /** `LaunchDraft` の照合状態。 */
  protected readonly draftCheck = computed(() => this.draftSnapshot().check);
  protected readonly selectedCheck = computed<CheckResult | null>(() => this.draftCheck().result);
  /** 実行中の保留チェックなど、照合が保留されているときの明示テキスト。 */
  protected readonly checkDeferredText = computed<string | null>(() => {
    const chk = this.draftCheck();
    return chk.status === 'deferred' && chk.reason ? deferredCheckText(chk.reason) : null;
  });
  /** 見せる照合の結果: ドラフトの照合があればそれを優先、なければ同一ファイル実行中のセッション照合。 */
  protected readonly shownCheck = computed<CheckResult | null>(() => {
    const draftResult = this.selectedCheck();
    if (draftResult !== null) return draftResult;
    const session = this.session();
    if (this.running() && session && this.selected() === session.file) return session.check;
    return null;
  });

  /** 選択中の構成ファイルが持つバリアント一覧。 */
  protected readonly availableVariants = computed<readonly string[]>(
    () => this.shownCheck()?.variants ?? [],
  );
  /** 実行中のセッションのバリアント（なければ null）。 */
  protected readonly sessionVariant = computed<string | null>(() => {
    const session = this.session();
    return session?.intent?.variant ?? session?.check?.variant ?? null;
  });
  /** 選択中シナリオのケース一覧（バリアント制限 `only` の判定つき）。 */
  protected readonly caseOptions = computed<readonly CaseOption[]>(() =>
    caseOptionsFor(
      this.shownCheck()?.scenario,
      this.variantChoice() ?? this.shownCheck()?.variant ?? null,
    ),
  );
  /** 選択中シナリオの照合情報（パラメータ編集欄の入力）。 */
  protected readonly editableScenario = computed(() =>
    this.effectiveScenario() !== null ? (this.shownCheck()?.scenario ?? null) : null,
  );
  /** シナリオ終了後の「同じ条件で再実行」ボタンが押せるか。 */
  protected readonly rerunAllowed = computed(
    () =>
      !this.running() &&
      !this.run.starting() &&
      this.run.controls().start.ok &&
      this.session()?.scenario != null &&
      this.session()?.intent != null,
  );
  /** 失敗したシナリオで「失敗後も +500 ms 記録して再実行」を出せるか（出せるときは 500、それ以外は null）。 */
  protected readonly recordAfterFailRerunMs = computed<number | null>(() => {
    const session = this.session();
    if (
      this.running() ||
      !this.rerunAllowed() ||
      session?.scenario?.status !== 'failed' ||
      session.intent?.record_after_fail_ms != null ||
      !this.app.hasValue() ||
      !this.app.value().launcher.features.includes('record-after-fail')
    ) {
      return null;
    }
    return 500;
  });

  /** 始められない理由（なければ空）。すべての判定は `LaunchDraft` が所有し、ここは表示整形のみ。 */
  protected readonly blockedBy = computed<string[]>(() => blockedByDraft(this.draftSnapshot()));

  /** True when Start is blocked by an active standalone external CAN monitor and 1-click disconnect & start is ready. */
  protected readonly canDisconnectMonitorAndStart = computed(
    () =>
      !this.running() &&
      isCanMonitorStartBlock(this.run.controls().start.reason) &&
      this.selected() !== null &&
      this.blockedBy().length === 0,
  );
  protected readonly disconnectingAndStarting = this.runCommands.disconnectingAndStarting;
  protected readonly disconnectStartError = this.runCommands.disconnectStartError;
  protected readonly disconnectStartErrorEnglish = this.runCommands.disconnectStartErrorEnglish;

  protected readonly connectionText = computed(() =>
    connectionBannerText({
      incompatible: this.run.incompatible(),
      connectionState: this.run.connectionState(),
      tryAgainReason: this.run.tryAgainReason(),
    }),
  );

  protected readonly problemGroups = computed(() => groupSessionProblems(this.session()));

  /** ランチャーが標準エラーに書いた行（最初の行、落とした数、最後の行）。 */
  protected readonly stderr = computed(() => {
    const session = this.session();
    return session ? launcherStderr(session.problems) : null;
  });

  protected readonly hasProblems = computed(
    () => this.problemGroups().groups.length + this.problemGroups().explained.length > 0,
  );

  /** ランチャーが結果を出さずに終わった（participant の最後の状態は古いかもしれない）。 */
  protected readonly launcherGone = computed(() => this.run.status().run === 'crashed');

  protected readonly interrupted = computed(() => {
    const session = this.session();
    const result = this.run.status().result;
    return (
      !!session &&
      (session.stopRequests > 0 ||
        (result !== null &&
          resultTone(result, cutShort(result, session.result?.result)) === 'neutral'))
    );
  });

  /** 自分で起動した participant のうち、終わった後も残っているとランチャーがログで知らせたもの（名前から行へ）。 */
  protected readonly manualStays = computed(() => findManualStays(this.session()));

  /** ログで絞る出どころ（「ランチャーのログを見る」で選ぶ）。 */
  protected readonly logSource = signal(this.carried?.logSource ?? '');
  protected readonly copyLabel = $localize`選べる範囲のパスをコピー`;
  protected readonly subtabsLabel = $localize`実行画面のセクション`;

  /** 起動したランチャーの詳細オプションに非既定値がある件数。1 件以上なら詳細オプションを自動で開く。 */
  protected readonly activeAdvancedCount = computed(() => {
    const sel = this.draftSelection();
    const hasScenario = this.effectiveScenario() !== null;
    let count = 0;
    if (!this.pauseAfterScenario() && this.stopAtText().trim() !== '') count++;
    if (sel.start_paused && !hasScenario) count++;
    if (Object.keys(sel.connect).length > 0) count++;
    if (hasScenario && this.recordAfterFailMs().trim() !== '') count++;
    if (sel.record_events) count++;
    if (sel.record_can) count++;
    if (sel.record.length > 0) count++;
    return count;
  });
  protected readonly hasActiveAdvancedOptions = computed(() => this.activeAdvancedCount() > 0);

  /** 「ログ」タブのバッジ件数（標準エラーとサーバーの知らせがあるとき）。 */
  protected readonly logsAlertCount = computed(() => {
    const stderrCount = this.stderr() !== null ? 1 : 0;
    const problems = this.problemGroups();
    return stderrCount + problems.groups.length + problems.explained.length;
  });

  /** 「チェック・状態」タブの警告・エラーバッジ（照合・participant・実行中所見・遅延の問題があるとき）。 */
  protected readonly diagnosticsBadge = computed<{ tone: 'error' | 'warn'; count: number } | null>(
    () => {
      let errors = 0;
      let warnings = 0;
      if (this.draftCheck().status === 'error') {
        errors++;
      } else {
        const check = this.shownCheck();
        if (check) {
          const guidance = checkSelectionGuidance(check);
          if (guidance !== null) {
            warnings++;
          } else {
            errors += check.errors;
            warnings += check.warnings;
          }
        }
      }
      const session = this.session();
      if (session) {
        const participantIssues = countParticipantIssues(session.participants, {
          interrupted: this.interrupted(),
          launcherGone: this.launcherGone(),
          stays: this.manualStays(),
        });
        errors += participantIssues.errors;
        warnings += participantIssues.warnings;
        if (!session.result) {
          for (const f of session.findings) {
            const rank = severityRank(f.severity);
            if (rank === 0) errors++;
            else if (rank === 1) warnings++;
          }
          if (this.timeCardShown() && this.time.behind()) {
            warnings++;
          }
        }
      }
      const count = errors + warnings;
      if (count === 0) return null;
      return { tone: errors > 0 ? 'error' : 'warn', count };
    },
  );

  constructor() {
    this.runCommands.setOnRunPage(true);
    this.destroyRef.onDestroy(() => {
      this.runCommands.setOnRunPage(false);
    });

    // Restore carried selections across JA <-> EN language reload
    if (this.carried) {
      this.applyCarriedChoices(this.carried);
    }

    this.route?.queryParamMap?.pipe(takeUntilDestroyed()).subscribe((params) => {
      this.initialTimelineCursor.set(parseFiniteNonNegativeMs(params.get('at')));
      if (params.get('recordCan') === '1') {
        this.pendingRecordCan.set(true);
      }
    });
    this.route?.fragment?.pipe(takeUntilDestroyed()).subscribe((fragment) => {
      if (fragment && !fragment.startsWith('token=')) this.jumpTo(fragment);
    });
    const view = this.document.defaultView;
    if (view) {
      const onHashChange = () => {
        const hash = view.location.hash.replace(/^#/, '');
        if (hash && !hash.startsWith('token=')) this.jumpTo(hash);
      };
      if (view.location.hash) {
        const initialHash = view.location.hash.replace(/^#/, '');
        if (initialHash && !initialHash.startsWith('token=')) this.jumpTo(initialHash);
      }
      view.addEventListener('hashchange', onHashChange);
      this.destroyRef.onDestroy(() => view.removeEventListener('hashchange', onHashChange));
    }

    // Sync local numeric text inputs when LaunchDraft clears/resets or updates values externally,
    // without clobbering active invalid input or resetting stopAtTouched while stopAtInvalid holds.
    let lastFileKey: string | null = this.selected();
    effect(() => {
      const file = this.selected();
      const selection = this.draftSelection();
      const stopInvalid = this.stopAtInvalid();
      const tailInvalid = this.recordAfterFailInvalid();
      untracked(() => {
        if (file !== lastFileKey) {
          lastFileKey = file;
          if (!stopInvalid) this.stopAtTouched.set(false);
          if (!tailInvalid) this.recordAfterFailTouched.set(false);
        }
        if (!stopInvalid) {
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
        if (!tailInvalid) {
          const expectedTail =
            selection.record_after_fail_ms !== null ? String(selection.record_after_fail_ms) : '';
          const rawTail = this.recordAfterFailMs().trim();
          const tailMatches =
            selection.record_after_fail_ms === null
              ? rawTail === ''
              : rawTail !== '' &&
                !isInvalidPositiveInt(rawTail, RECORD_AFTER_FAIL_MS_MAX) &&
                Number(rawTail) === selection.record_after_fail_ms;
          if (!tailMatches) {
            this.recordAfterFailMs.set(expectedTail);
            this.recordAfterFailTouched.set(false);
          }
        }
      });
    });

    let lastAdvancedFile: string | null | undefined = undefined;
    let prevHasAdvanced = false;
    effect(() => {
      const file = this.selected();
      const active = this.hasActiveAdvancedOptions();
      untracked(() => {
        if (file !== lastAdvancedFile) {
          lastAdvancedFile = file;
          this.advancedOpen.set(active);
        } else if (active && !prevHasAdvanced) {
          this.advancedOpen.set(true);
        }
        prevHasAdvanced = active;
      });
    });

    effect(() => {
      if (!this.pendingRecordCan()) return;
      if (!this.run.ready()) return;
      const file = this.selected();
      if (this.running()) {
        untracked(() => {
          this.pendingRecordCan.set(false);
          this.clearRecordCanQueryParam();
        });
        return;
      }
      if (file === null) return;
      untracked(() => {
        this.activeTab.set('overview');
        this.draft.update({ record_can: true });
        this.advancedOpen.set(true);
        this.pendingRecordCan.set(false);
        this.clearRecordCanQueryParam();
      });
    });

    let lastSessionId: string | null = null;
    effect(() => {
      const id = this.session()?.id ?? null;
      if (id !== null && lastSessionId !== null && id !== lastSessionId) {
        untracked(() => {
          if (!this.compare.pinnedOrCompareActive()) {
            this.clearInitialTimelineCursor();
          }
        });
      }
      if (id !== null) lastSessionId = id;
    });

    let lastSelfStartSeq = this.runCommands.selfRunStartedSeq();
    effect(() => {
      const seq = this.runCommands.selfRunStartedSeq();
      if (seq === lastSelfStartSeq) return;
      lastSelfStartSeq = seq;
      untracked(() => {
        this.initialTimelineCursor.set(null);
        this.compare.clearForSelfRunStart();
        this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
      });
    });

    this.language.keep(
      'run',
      (): RunChoices => {
        const sel = this.draftSelection();
        const fileSel = sel.file.kind === 'explicit' ? sel.file.file : this.selected();
        return {
          session: this.session()?.id ?? null,
          chosen: fileSel,
          file: fileSel,
          disable: [...sel.disable],
          manual: [...sel.manual],
          record: [...sel.record],
          recordAfterFailMs: this.recordAfterFailMs(),
          recordEvents: sel.record_events,
          recordCan: sel.record_can,
          speed: this.speedView().preferred,
          stopAt: this.stopAtText(),
          stopAtEdited: this.stopAtText().trim() !== '',
          stopSession:
            this.session()?.file === this.selected() ? (this.session()?.id ?? null) : null,
          variant: sel.variant,
          scenario: sel.scenario,
          case: sel.case,
          ...(Object.keys(sel.params).length > 0 ? { params: { ...sel.params } } : {}),
          afterScenario: sel.after_scenario,
          startPaused: sel.start_paused,
          freeRun: sel.freeRun,
          tab: this.activeTab(),
          logSource: this.logSource(),
        };
      },
      this.destroyRef,
    );

    effect(() => {
      if (!this.run.starting()) return;
      untracked(() => {
        if (!this.compare.pinnedOrCompareActive()) {
          this.clearInitialTimelineCursor();
          this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
        }
      });
    });
  }

  private applyCarriedChoices(carried: RunChoices): void {
    const targetFile = carried.chosen ?? carried.file;
    if (targetFile !== null && targetFile.length > 0) {
      this.draft.setFile(targetFile);
    }
    const rawStopAt = carried.stopAt ?? '';
    const stopAtInvalid = isInvalidPositiveInt(rawStopAt, STOP_AT_MS_MAX);
    const stopAtMs = rawStopAt.trim() !== '' && !stopAtInvalid ? Number(rawStopAt.trim()) : null;
    this.stopAtText.set(rawStopAt);

    const rawTail = carried.recordAfterFailMs ?? '';
    const tailInvalid = isInvalidPositiveInt(rawTail, RECORD_AFTER_FAIL_MS_MAX);
    const tailMs = rawTail.trim() !== '' && !tailInvalid ? Number(rawTail.trim()) : null;
    this.recordAfterFailMs.set(rawTail);

    this.draft.update({
      disable: carried.disable,
      ...(carried.manual !== undefined ? { manual: carried.manual } : {}),
      ...(carried.record !== undefined ? { record: carried.record } : {}),
      ...(carried.recordEvents !== undefined ? { record_events: carried.recordEvents } : {}),
      ...(carried.recordCan !== undefined ? { record_can: carried.recordCan } : {}),
      ...(carried.variant !== undefined ? { variant: carried.variant } : {}),
      ...(carried.scenario !== undefined ? { scenario: carried.scenario } : {}),
      ...(carried.case !== undefined ? { case: carried.case } : {}),
      ...(carried.params !== undefined ? { params: carried.params } : {}),
      ...(carried.afterScenario !== undefined ? { after_scenario: carried.afterScenario } : {}),
      ...(carried.startPaused !== undefined ? { start_paused: carried.startPaused } : {}),
      ...(carried.freeRun !== undefined ? { freeRun: carried.freeRun } : {}),
      stop_at_ms: stopAtMs,
      record_after_fail_ms: tailMs,
    });
    this.draft.setValidation({
      stopAtInvalid,
      recordAfterFailInvalid: tailInvalid,
    });
    if (carried.speed !== null) {
      void this.runCommands.setSpeed(carried.speed);
    }
  }

  protected selectFile(file: string): void {
    this.draft.setFile(file);
  }

  protected resetToDefaultFile(): void {
    this.draft.resetToDefault();
  }

  protected selectVariant(variant: string | null): void {
    this.draft.update({ variant });
  }

  protected selectScenario(scenario: string | null): void {
    this.draft.update({ scenario });
  }

  protected selectCase(scenarioCase: string | null): void {
    this.draft.update({ case: scenarioCase });
  }

  protected setParamOverrides(params: Readonly<Record<string, ScenarioParamValue>>): void {
    this.draft.update({ params });
  }

  protected setParamInvalid(invalid: boolean): void {
    this.draft.setValidation({ paramInvalid: invalid });
  }

  protected selectAfterScenario(value: AfterScenario): void {
    this.draft.update({ after_scenario: value });
  }

  protected setDisabled(names: ReadonlySet<string>): void {
    this.draft.update({ disable: [...names].sort() });
  }

  protected setManual(names: ReadonlySet<string>): void {
    this.draft.update({ manual: [...names].sort() });
  }

  protected setRecordedSignals(names: ReadonlySet<string>): void {
    this.draft.update({ record: [...names].sort() });
  }

  protected setStartPaused(checked: boolean): void {
    this.draft.update({ start_paused: checked });
  }

  protected setRecordEvents(checked: boolean): void {
    this.draft.update({ record_events: checked });
  }

  protected setRecordCan(checked: boolean): void {
    this.draft.update({ record_can: checked });
  }

  protected onStopAtInput(raw: string): void {
    this.stopAtText.set(raw);
    const trimmed = raw.trim();
    const invalid = isInvalidPositiveInt(raw, STOP_AT_MS_MAX);
    this.draft.setValidation({ stopAtInvalid: invalid });
    this.draft.update({ stop_at_ms: trimmed === '' || invalid ? null : Number(trimmed) });
  }

  protected onRecordAfterFailInput(raw: string): void {
    this.recordAfterFailMs.set(raw);
    const trimmed = raw.trim();
    const invalid = isInvalidPositiveInt(raw, RECORD_AFTER_FAIL_MS_MAX);
    this.draft.setValidation({ recordAfterFailInvalid: invalid });
    this.draft.update({
      record_after_fail_ms: trimmed === '' || invalid ? null : Number(trimmed),
    });
  }

  protected caseDisabledReason(option: CaseOption): string | null {
    return caseDisabledReasonText(option);
  }

  /**
   * 終了したセッションと同じ条件で単独再実行する（ドラフトと希望速度は変更しない）。
   */
  protected rerunSession(): void {
    const session = this.session();
    if (!session?.intent || !this.rerunAllowed()) return;
    if (!this.compare.pinnedOrCompareActive()) {
      this.clearInitialTimelineCursor();
      this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    }
    this.run.rerun({ ...session.intent }, session.file);
  }

  /** Disconnects the active external CAN monitor and starts the confirmed `LaunchDraft`. */
  protected disconnectMonitorAndStart(): void {
    if (!this.canDisconnectMonitorAndStart() || this.disconnectingAndStarting()) return;
    if (!this.compare.pinnedOrCompareActive()) {
      this.clearInitialTimelineCursor();
      this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    }
    void this.runCommands.disconnectMonitorAndStart();
  }

  /** 失敗後の追加記録を付けて同じセッションを再実行する（ドラフトと希望速度は変更しない）。 */
  protected rerunSessionWithTail(ms: number): void {
    const session = this.session();
    if (!session?.intent || !this.rerunAllowed()) return;
    if (!this.compare.pinnedOrCompareActive()) {
      this.clearInitialTimelineCursor();
      this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    }
    this.run.rerun({ ...session.intent, record_after_fail_ms: ms }, session.file);
  }

  private clearInitialTimelineCursor(): void {
    if (this.initialTimelineCursor() !== null) {
      this.initialTimelineCursor.set(null);
    }
    if (this.route?.snapshot.queryParamMap.has('at')) {
      void this.router?.navigate([], {
        relativeTo: this.route,
        queryParams: { at: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  private clearRecordCanQueryParam(): void {
    if (this.route?.snapshot.queryParamMap.has('recordCan')) {
      void this.router?.navigate([], {
        relativeTo: this.route,
        queryParams: { recordCan: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  /** 手動実行のタイムラインを別タブの時間の軸ページで開く URL。 */
  protected manualTimelineHref(url: string): string {
    return timelinePageUrl(url, this.language.current);
  }

  /** 手動タイムラインカードの「比較…」メニューに表示する候補（新しい順、表示中自身を除く）。 */
  protected readonly manualCompareCandidates = computed(() => {
    const current = this.session()?.timelineUrl ?? null;
    return [...this.compare.retainedTimelines()]
      .reverse()
      .filter((item) => item.timeline_url !== current);
  });

  protected formatCompareCandidate(item: RetainedTimelineSummary): string {
    return formatRetainedTimelineOption(item);
  }

  protected onManualCompareFile(currentUrl: string, event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0] ?? null;
    inputEl.value = '';
    if (file) {
      void this.compare.startCompareWithLocalFile(currentUrl, file);
    }
  }

  /** この実行の操作をシナリオとして保存できるか（変数を読み書きできる実行で、シナリオの実行でない）。 */
  protected readonly recordable = computed(() => {
    const session = this.session();
    return !!session && session.scenario === null && !!this.info.variables()?.available;
  });

  /** 構成ファイルとシナリオの一覧を `LaunchDraft` から読み直す。 */
  protected refreshLists(): void {
    void this.draft
      .reloadConfigs()
      .then(() => {
        if (this.selected() !== null) {
          void this.draft.reloadScenarios().catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }

  protected recheck(): void {
    void this.draft
      .reloadConfigs()
      .then(() => {
        if (this.selected() !== null) {
          void this.draft.reloadScenarios().catch(() => undefined);
          void this.draft.check({ fresh: true }).catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }

  protected selectTab(tab: RunSubTab, focusButton = false): void {
    this.activeTab.set(tab);
    if (focusButton) {
      const idx = SUBTABS.indexOf(tab);
      const btn = this.tabButtons()[idx]?.nativeElement;
      if (btn) {
        btn.focus();
        btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
    }
  }

  protected onTabKeydown(event: KeyboardEvent, index: number): void {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % SUBTABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + SUBTABS.length) % SUBTABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = SUBTABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    this.selectTab(SUBTABS[nextIndex], true);
  }

  protected onAdvancedToggle(event: Event): void {
    if (event.target instanceof HTMLDetailsElement) {
      this.advancedOpen.set(event.target.open);
    }
  }

  protected onHostClick(event: Event): void {
    const target = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    const href = target?.getAttribute('href');
    if (href && ANCHOR_TABS[href.slice(1)]) {
      event.preventDefault();
      this.jumpTo(href.slice(1));
    }
  }

  /** フラグメント・見出し ID に対応するサブタブへ切り替え、見出しへフォーカス・スクロールする。 */
  protected jumpTo(targetId: string): void {
    const id = targetId.replace(/^#/, '');
    const tab = ANCHOR_TABS[id];
    if (!tab) return;
    const switched = this.activeTab() !== tab;
    if (switched) {
      this.activeTab.set(tab);
    }
    if (id !== tab) {
      this.reveal(id, switched);
    }
  }

  /** 結果（または異常終了）のカードへ移る。 */
  protected showDetails(): void {
    this.jumpTo('run-result');
  }

  /** ランチャー自身のログに絞って、ログへ移る。 */
  protected showLauncherLog(): void {
    this.logSource.set(LAUNCHER_SOURCE);
    this.jumpTo('run-log');
  }

  protected showProblems(): void {
    this.jumpTo('run-problems');
  }

  protected showStderr(): void {
    this.jumpTo('run-stderr');
  }

  protected copyRoot(path: string): void {
    void navigator.clipboard?.writeText(path).then(() => this.copiedPath.set(true));
  }

  private reveal(id: string, deferForRender = false): void {
    const focusTarget = () => {
      const heading = this.document.getElementById(id);
      if (!heading || heading.closest('[hidden]')) return false;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'center' });
      return true;
    };
    if (!deferForRender && focusTarget()) return;
    afterNextRender(
      () => {
        focusTarget();
      },
      { injector: this.injector },
    );
  }
}
