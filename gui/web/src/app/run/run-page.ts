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
  linkedSignal,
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
  Intent,
  RetainedTimelineSummary,
  ScenarioParamValue,
  Speed,
  caseOptionsFor,
  checkSelectionGuidance,
  errorMessage,
  isLauncherFinishing,
  isRunActive,
  severityRank,
} from '@vehicle-sil/gui-client';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { AuthToken } from '../core/auth/auth-token';
import { parseFiniteNonNegativeMs } from '../can/can-replay';
import { shortPath } from '../core/format/short-path';
import { LanguageChoice } from '../core/i18n/language-choice';
import { CanMonitor } from '../core/session/can-monitor';
import { RunCommands, extractTimeLock, withoutScenarioFields } from '../core/session/run-commands';
import { ServerInfo } from '../core/session/server-info';
import { SimulationTime } from '../core/session/simulation-time';
import { isCanMonitorStartBlock } from '../widgets/control-labels';
import { CheckPanel } from './check-panel';
import { FindingsList } from '../widgets/findings-list';
import { cutShort, failureLine, resultTone } from './labels';
import { launcherStderr } from './launcher-stderr';
import { LogView } from './log-view';
import { OutsideChoice, OutsideRows, connectChoice, connectText } from './outside-connect';
import { ParticipantStatus, countParticipantIssues } from './participant-status';
import { RecordSignals } from './record-signals';
import { RecordingPanel } from './recording-panel';
import { ResultPanel } from './result-panel';
import {
  CLEARED_PAGE_INTENT,
  RECORD_AFTER_FAIL_MS_MAX,
  RunChoices,
  RunSubTab,
  STOP_AT_MS_MAX,
  buildRunIntent,
  carriedFor,
  diffRunTarget,
  formatRunTargetSummary,
  isInvalidPositiveInt,
  ownPageIntent,
  readRunChoices,
  resolveAfterScenarioSource,
  resolveCaseSource,
  resolveDisabledSource,
  resolveManualSource,
  resolveParamOverridesSource,
  resolvePreferredFile,
  resolveRecordAfterFailSource,
  resolveRecordCanSource,
  resolveRecordEventsSource,
  resolveRecordedSignalsSource,
  resolveScenarioSource,
  resolveStopAtEditSource,
  resolveStopAtSource,
  resolveVariantSource,
  sameIntent,
  selectableConfigPaths,
  simulationConfigPaths,
} from './run-choices';
import {
  LAUNCHER_SOURCE,
  MANUAL_STAYS,
  blockedByReasons,
  caseDisabledReasonText,
  connectionBannerText,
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

export { MANUAL_STAYS, RECORD_AFTER_FAIL_MS_MAX, STOP_AT_MS_MAX, readRunChoices };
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

/** 「使う」を切り替えてから照合を頼むまでの間（ミリ秒）。続けて切り替えたら、最後の組み合わせで 1 回だけ照合する。 */
export const CHECK_DELAY_MS = 300;

/** 中断できる待ち。中断されたら、その理由で失敗する（待ち終えたら、中断の受け口を外す）。 */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((name) => b.has(name));

/**
 * 実行の画面: 構成ファイルを選び、照合の結果を見て participant を外し、始めて、経過とログを見て、結果を見る。
 *
 * - 実行の状態はサーバーにあり、アプリ全体の接続（ServerConnection）が映す。この画面は RunSession を通して読む。
 * - 上の状態の帯に、操作と結果をいつも出す。詳しいカードはその下（実行した後は、結果、状態、ログを先に）。
 * - 選んだファイル、外す participant、速度は、この画面だけの signal。実行中は、実行しているセッションのものを出す。
 * - 選択から次の実行の意図（`intent`）を 1 か所で作り、照合も開始もそれを正面の口に渡す。画面の欄は `pageIntent`
 *   にも書く（部品 <vsil-connect> の照合が同じ意図になり、同じ照合を分け合う）。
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
  protected readonly configs = resource({
    params: () => (this.auth.rejected() ? undefined : true),
    loader: () => this.info.configs(),
  });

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
  /** 帯の下に出す、最後の開始か停止の失敗（正面の口の `status.problem`。時刻の命令の失敗は時刻のカード）。 */
  protected readonly actionError = computed(() => failureLine(this.run.failure()));
  /** ランチャーが動いている（設定を変えられず、照合もしない）。 */
  protected readonly running = this.run.launcherRunning;

  /** 選べる範囲（root）の短い表示。 */
  protected readonly root = computed(() => {
    if (!this.app.hasValue()) return null;
    const full = this.app.value().root;
    return { full, short: shortPath(full) };
  });
  private readonly copiedPath = signal(false);
  protected readonly copied = this.copiedPath.asReadonly();

  /** `simulation: true` の構成ファイル一覧。 */
  protected readonly simulationConfigs = computed(() =>
    this.configs.hasValue() ? simulationConfigPaths(this.configs.value().files) : [],
  );

  /** 最初に選んでおくファイル: いまのセッションのもの、起動のときに渡されたもの、一覧の最初、の順。 */
  private readonly preferredFile = computed(() =>
    resolvePreferredFile(
      this.simulationConfigs(),
      this.session()?.file ?? null,
      this.app.hasValue() ? this.app.value().initial_file : null,
    ),
  );

  /** 利用者が選んだファイル。選ぶまでは null で、preferredFile に従う。 */
  private readonly chosen = signal<string | null>(this.carried?.chosen ?? this.run.activeFile());
  /**
   * 選んでいる構成ファイル（root からの相対）。利用者が選んだら、後から届いたセッションの知らせなどで変えない。
   */
  protected readonly selected = computed(() => this.chosen() ?? this.preferredFile());
  /** 構成ファイル選択欄の候補（`simulation: true` + 選択中パスのフォールバック）。 */
  protected readonly configOptions = computed(() =>
    this.configs.hasValue()
      ? selectableConfigPaths(this.configs.value().files, this.selected())
      : [],
  );

  /** 前の実行と違う実行対象（構成ファイル・バリアント・シナリオ・ケース・パラメータ）を選んでいる。 */
  protected readonly otherSelection = computed(() => {
    const session = this.session();
    if (!session || this.running() || this.run.status().run === 'starting') return false;
    const effectiveVariant =
      this.variantChoice() ??
      (this.selected() === session.file ? (this.selectedCheck()?.variant ?? null) : null);
    const effectiveScenario = this.run.freeRunOverride() ? null : this.scenarioChoice();
    const sameTarget =
      diffRunTarget(
        {
          file: this.selected(),
          variant: effectiveVariant,
          scenario: effectiveScenario,
          case: effectiveScenario !== null ? this.caseChoice() : null,
          params: effectiveScenario !== null ? this.paramOverrides() : {},
        },
        session,
      ).length > 0;
    return sameTarget;
  });
  /** 前の実行で実際に動かした対象の短い表示（古い結果バナー用）。 */
  protected readonly sessionTargetText = computed(() => {
    const session = this.session();
    return session ? formatRunTargetSummary(session) : '';
  });

  /** 外す participant。ファイルを変えたら、そのファイルのセッションで外したもの（なければ空）に戻す。 */
  protected readonly disabled = linkedSignal<
    { file: string | null; names: readonly string[] },
    ReadonlySet<string>
  >({
    source: () => resolveDisabledSource(this.selected(), this.session(), this.carried),
    computation: ({ names }) => new Set(names),
    equal: sameStringSet,
  });

  /**
   * 画面で「自分で起動する」にした participant（構成ファイルの manual: true は照合の結果にある）。ファイルを変えたら、
   * そのファイルのセッションで指定したもの（なければ空）に戻す。
   */
  protected readonly manual = linkedSignal<
    { file: string | null; names: readonly string[] },
    ReadonlySet<string>
  >({
    source: () => resolveManualSource(this.selected(), this.session(), this.carried),
    computation: ({ names }) => new Set(names),
    equal: sameStringSet,
  });
  /**
   * 送る「自分で起動する」。外したものと重ならないのは、照合の欄（check-panel）が外すときに消すから（重なれば、
   * ランチャーが照合で断る）。
   */
  private readonly manualToSend = computed(() => [...this.manual()].sort());

  protected readonly speedRange = this.info.limits;
  /**
   * 帯に一時停止と再開を出すか: 始めてから、結果が出るかランチャーが終わるまで。止めるよう頼んだ後も、押せないまま
   * 同じ場所に残す（「待たずに止める」が、一時停止のあった場所に出ないように）。停止の後に並ぶので、出ても消えても
   * 開始と停止は動かない。
   */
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
  /** 速度。Tier 2 ヘッダーの選択（なければ前の実行のものかサーバーの既定）。 */
  private readonly defaultIdleSpeed = computed<Speed>(() => {
    const session = this.session();
    const carried = carriedFor(this.carried, session?.id ?? null);
    return (carried ? carried.speed : session?.speed) ?? this.speedRange().speed_default;
  });
  protected readonly speed = computed<Speed>(
    () => this.run.draftSpeed() ?? this.defaultIdleSpeed(),
  );
  /** 選択中のファイルとセッションを切り替えたら、その実行の上限に戻す。 */
  private readonly stopAtSource = computed(
    () => resolveStopAtSource(this.selected(), this.session(), this.carried),
    { equal: (a, b) => a.file === b.file && a.id === b.id && a.value === b.value },
  );
  /** 利用者が編集した空欄と、まだセッションの照合結果を待つ空欄を区別する。 */
  private readonly stopAtEditSource = computed(
    () => resolveStopAtEditSource(this.selected(), this.session(), this.carried),
    { equal: (a, b) => a.file === b.file && a.id === b.id && a.edited === b.edited },
  );
  protected readonly stopAtEdited = linkedSignal({
    source: this.stopAtEditSource,
    computation: ({ edited }) => edited,
  });
  /** 空欄なら自動停止せず、値があれば仮想時刻の上限にする。 */
  protected readonly stopAt = linkedSignal<
    { file: string | null; id: string | null; value: string },
    string
  >({
    source: this.stopAtSource,
    computation: (source, previous) =>
      previous &&
      previous.source.file === source.file &&
      previous.source.id === source.id &&
      this.stopAtEdited()
        ? previous.value
        : source.value,
  });
  protected readonly stopAtTouched = linkedSignal({
    source: this.stopAtEditSource,
    computation: () => false,
  });
  protected readonly stopAtInvalid = computed(() =>
    isInvalidPositiveInt(this.stopAt(), STOP_AT_MS_MAX),
  );
  /**
   * 止めた状態で始める（全員がそろったら仮想時間 0 で止まり、再開かステップ送りを待つ）。前の実行からは持ち越さない
   * （別のタブや前の人が止めて始めたことで、気づかずに止まったまま始まらないように）。この画面の中では選んだまま。
   */
  protected readonly startPaused = signal(this.carried?.startPaused ?? false);

  /** 選んだ構成ファイルの隣の scenarios のシナリオ（ランチャーが動いている間は読まない）。 */
  protected readonly scenarios = resource({
    params: () => {
      const file = this.selected();
      if (
        !this.app.hasValue() ||
        this.run.incompatible() ||
        this.auth.rejected() ||
        file === null ||
        this.running()
      )
        return undefined;
      return { file };
    },
    loader: ({ params }) => this.info.scenarios(params.file),
  });
  /**
   * 選んだバリアント。ファイルか実行が替わったら、その実行のもの（同じファイルのとき）か未選択に戻す。
   */
  private readonly variantSource = computed(
    () => resolveVariantSource(this.selected(), this.session(), this.carried),
    { equal: (a, b) => a.file === b.file && a.id === b.id },
  );
  protected readonly variantChoice = linkedSignal<{ variant: string | null }, string | null>({
    source: () => this.variantSource(),
    computation: ({ variant }) => variant,
  });

  /**
   * 選んだシナリオ。ファイルか実行が替わったら、その実行のもの（同じファイルのとき）か、なしに戻す（実行の知らせの
   * たびには戻さない）。
   */
  private readonly scenarioSource = computed(
    () => resolveScenarioSource(this.selected(), this.session(), this.carried),
    { equal: (a, b) => a.file === b.file && a.id === b.id },
  );
  protected readonly scenarioChoice = linkedSignal<{ scenario: string | null }, string | null>({
    source: () => this.scenarioSource(),
    computation: ({ scenario }) => scenario,
  });
  /** 送るシナリオ: 選んだもので、いまの一覧にあるもの（一覧を読むまでは null）。 */
  protected readonly chosenScenario = computed(() => {
    const choice = this.scenarioChoice();
    if (choice === null || !this.scenarios.hasValue()) return null;
    return this.scenarios.value().scenarios.some((s) => s.path === choice) ? choice : null;
  });

  /** 選んだシナリオのケース。ファイル・セッション・シナリオ切替時にセッションの intent から復元する。 */
  private readonly caseSource = computed(
    () => resolveCaseSource(this.selected(), this.session(), this.scenarioChoice(), this.carried),
    {
      equal: (a, b) =>
        a.file === b.file && a.id === b.id && a.scenario === b.scenario && a.value === b.value,
    },
  );
  protected readonly caseChoice = linkedSignal<
    { file: string | null; id: string | null; scenario: string | null; value: string | null },
    string | null
  >({
    source: this.caseSource,
    computation: ({ value }) => value,
  });

  /** パラメータ上書き。ファイル・セッション・シナリオ・ケース切替時に一致するセッションの intent から復元する。 */
  private readonly paramOverridesSource = computed(
    () =>
      resolveParamOverridesSource(
        this.selected(),
        this.session(),
        this.scenarioChoice(),
        this.caseChoice(),
        this.carried,
      ),
    {
      equal: (a, b) =>
        a.file === b.file &&
        a.id === b.id &&
        a.scenario === b.scenario &&
        a.scenarioCase === b.scenarioCase &&
        JSON.stringify(a.value) === JSON.stringify(b.value),
    },
  );
  protected readonly paramOverrides = linkedSignal<
    {
      file: string | null;
      id: string | null;
      scenario: string | null;
      scenarioCase: string | null;
      value: Readonly<Record<string, ScenarioParamValue>>;
    },
    Readonly<Record<string, ScenarioParamValue>>
  >({
    source: this.paramOverridesSource,
    computation: ({ value }) => value,
  });
  protected readonly paramInvalid = signal(false);

  /** 失敗後の追加記録（仮想時間 ms）。空欄で無効。構成ファイル切替時のみリセットし、シナリオ切替では維持する。 */
  private readonly recordAfterFailSource = computed(
    () => resolveRecordAfterFailSource(this.selected(), this.session(), this.carried),
    {
      equal: (a, b) => a.file === b.file && a.id === b.id && a.value === b.value,
    },
  );
  protected readonly recordAfterFailMs = linkedSignal<
    { file: string | null; id: string | null; value: string },
    string
  >({
    source: this.recordAfterFailSource,
    computation: ({ value }) => value,
  });
  protected readonly recordAfterFailTouched = linkedSignal({
    source: this.recordAfterFailSource,
    computation: () => false,
  });
  protected readonly recordAfterFailInvalid = computed(() =>
    isInvalidPositiveInt(this.recordAfterFailMs(), RECORD_AFTER_FAIL_MS_MAX),
  );
  protected readonly sessionRecordAfterFailMs = computed<number | null>(
    () => this.session()?.intent?.record_after_fail_ms ?? null,
  );
  /** 追加で記録する信号（`<participant>.<variable>`）。既定は空（全信号の自動記録はしない）。 */
  private readonly recordedSignalsSource = computed(
    () => resolveRecordedSignalsSource(this.selected(), this.session(), this.carried),
    {
      equal: (a, b) =>
        a.file === b.file &&
        a.id === b.id &&
        a.names.length === b.names.length &&
        a.names.every((n, i) => n === b.names[i]),
    },
  );
  protected readonly recordedSignals = linkedSignal<
    { file: string | null; id: string | null; names: readonly string[] },
    ReadonlySet<string>
  >({
    source: this.recordedSignalsSource,
    computation: ({ names }) => new Set(names),
    equal: sameStringSet,
  });
  protected readonly recordedSignalsList = computed(() => [...this.recordedSignals()].sort());
  protected readonly sessionRecordSignals = computed<readonly string[]>(
    () => this.session()?.intent?.record ?? [],
  );
  /** 仮想時刻付き ECU イベントを記録するか（既定はオフ。構成ファイル切替で初期化）。 */
  private readonly recordEventsSource = computed(
    () => resolveRecordEventsSource(this.selected(), this.session(), this.carried),
    {
      equal: (a, b) => a.file === b.file && a.id === b.id && a.value === b.value,
    },
  );
  protected readonly recordEvents = linkedSignal<
    { file: string | null; id: string | null; value: boolean },
    boolean
  >({
    source: this.recordEventsSource,
    computation: ({ value }) => value,
  });
  protected readonly sessionRecordEvents = computed<boolean>(
    () => this.session()?.intent?.record_events === true,
  );
  /** 仮想時刻付き CAN フレームを記録するか（既定はオフ。構成ファイル切替で初期化）。 */
  private readonly recordCanSource = computed(
    () => resolveRecordCanSource(this.selected(), this.session(), this.carried),
    {
      equal: (a, b) => a.file === b.file && a.id === b.id && a.value === b.value,
    },
  );
  protected readonly recordCan = linkedSignal<
    { file: string | null; id: string | null; value: boolean },
    boolean
  >({
    source: this.recordCanSource,
    computation: ({ value }) => value,
  });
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
  private readonly afterScenarioSource = computed(
    () =>
      resolveAfterScenarioSource(
        this.selected(),
        this.session(),
        this.scenarioChoice(),
        this.carried,
      ),
    {
      equal: (a, b) =>
        a.file === b.file && a.id === b.id && a.scenario === b.scenario && a.value === b.value,
    },
  );
  protected readonly afterScenario = linkedSignal<
    { file: string | null; id: string | null; scenario: string | null; value: AfterScenario },
    AfterScenario
  >({
    source: this.afterScenarioSource,
    computation: ({ value }) => value,
  });
  /** シナリオ終了後に一時停止して手動操作へ引き継ぐ設定か。 */
  protected readonly pauseAfterScenario = computed(
    () => this.chosenScenario() !== null && this.afterScenario() === 'pause',
  );

  /**
   * 次の実行で外につなぐ先（部品 <vsil-connect> が選ぶ。最初は空 = つながない）。同じページの間は実行の後も残り
   * （再実行も同じ先につなぐ。開始のボタンの下の 1 行がそう言う）、構成ファイルを替えると消える。言語を
   * 変えて読み込み直したときは持ち越さない（黙って実機につないで始めない）。
   */
  private readonly connect = connectChoice();
  /** 送る、外につなぐ先（なければ null で、送らない）。 */
  private readonly connectToSend = computed(() =>
    Object.keys(this.connect()).length > 0 ? { ...this.connect() } : null,
  );
  private readonly list = new Intl.ListFormat(this.locale, { type: 'conjunction' });
  /**
   * 始めると外につなぐ先の 1 行（開始のボタンの下に出す。実行中（つないだ先は <vsil-outside> のカードが言う）と、
   * つながないときは null）。
   */
  protected readonly connectSummary = computed(() =>
    this.running() ? null : connectText(this.connect(), this.list),
  );

  /**
   * 次の実行の意図: 画面の選択（外す participant、自分で起動する participant、シナリオ、速度、止めて始める）と、部品が
   * 選んだ外につなぐ先。照合も開始も、これを正面の口に渡す（照合は外につないだ実行の時刻の決まり
   * （`outside-real-time` など）に速度と止めて始めるを使うので、合わない選択は始める前に所見で出る）。
   * - 速度の倍率の欄が読めない・範囲の外の間は、速度は最後に読めた値のまま（打っている途中の値は入らない。開始は
   *   blockedBy が止める）。
   * - シナリオを選んだら止めて始めない（ランチャーは 2 つを一緒には受けない。チェックボックスも押せなくしてある）。
   */
  private readonly intent = computed<Intent>(
    () =>
      buildRunIntent({
        disabled: this.disabled(),
        manual: this.manualToSend(),
        variant: this.variantChoice(),
        scenario: this.chosenScenario(),
        scenarioCase: this.caseChoice(),
        paramOverrides: this.paramOverrides(),
        afterScenario: this.afterScenario(),
        recordedSignals: this.recordedSignalsList(),
        recordAfterFailMs: this.recordAfterFailMs(),
        recordAfterFailInvalid: this.recordAfterFailInvalid(),
        recordEvents: this.recordEvents(),
        recordCan: this.recordCan(),
        speed: this.speed(),
        stopAt: this.stopAt(),
        stopAtInvalid: this.stopAtInvalid(),
        startPaused: this.startPaused(),
        connect: this.connectToSend(),
      }),
    { equal: sameIntent },
  );

  /** 照合し直すよう頼んだ回数（同じ組み合わせでも照合し直すため）。 */
  private readonly rechecks = signal(0);
  /** 最後に送った照合の rechecks（それより後に頼んだ「照合し直す」は、新しく送る）。 */
  private checkedAgain = 0;

  /**
   * 選んだファイルを次の実行の意図で照合する。切り替えたら（速度を打ったら）CHECK_DELAY_MS 待ってから 1 回。正面の口が、
   * 前の照合の応答を待ってから送り、同じ意図の照合（部品 <vsil-connect> のもの）を分け合う。待っている間に意図が
   * 変わったら送らず（`signal`）、古い応答は捨てる。「照合し直す」の照合は、送っている最中の照合を分け合わない
   * （`fresh`。直したファイルを読む）。ランチャーが動いている間は照合しない。
   */
  protected readonly check = resource({
    params: () => {
      const file = this.selected();
      if (
        !this.app.hasValue() ||
        this.run.incompatible() ||
        this.auth.rejected() ||
        file === null ||
        this.running()
      )
        return undefined;
      const intent = this.run.freeRunOverride()
        ? withoutScenarioFields(this.intent())
        : this.intent();
      return { file, intent, again: this.rechecks() };
    },
    loader: async ({ params, abortSignal }) => {
      await wait(CHECK_DELAY_MS, abortSignal);
      const fresh = params.again !== this.checkedAgain;
      this.checkedAgain = params.again;
      const result = await this.run.check(params.intent, params.file, {
        signal: abortSignal,
        fresh,
      });
      abortSignal.throwIfAborted();
      return result;
    },
  });

  /**
   * 選んだファイルの最後の照合の結果。照合し直している間も前の結果を残す（切り替えたスイッチが消えて、フォーカスを失わないように）。
   * ファイルを変えたら残さない。
   */
  protected readonly selectedCheck = linkedSignal<
    { file: string | null; value: CheckResult | undefined },
    CheckResult | null
  >({
    source: () => ({
      file: this.selected(),
      value: this.check.hasValue() ? this.check.value() : undefined,
    }),
    computation: (source, previous) =>
      source.value ?? (previous?.source.file === source.file ? previous.value : null),
  });

  /** 見せる照合の結果: 実行中はそのセッションの照合、それ以外は選んだファイルの照合。 */
  protected readonly shownCheck = computed<CheckResult | null>(() => {
    const session = this.session();
    if (this.running() && session) return session.check;
    return this.selectedCheck();
  });

  /** 選択中の構成ファイルが持つバリアント一覧。 */
  protected readonly availableVariants = computed<readonly string[]>(
    () => this.selectedCheck()?.variants ?? [],
  );
  /** 実行中のセッションのバリアント（なければ null）。 */
  protected readonly sessionVariant = computed<string | null>(() => {
    const session = this.session();
    return session?.intent?.variant ?? session?.check?.variant ?? null;
  });
  /** 選択中シナリオのケース一覧（バリアント制限 `only` の判定つき）。 */
  protected readonly caseOptions = computed<readonly CaseOption[]>(() =>
    caseOptionsFor(
      this.selectedCheck()?.scenario,
      this.variantChoice() ?? this.selectedCheck()?.variant ?? null,
    ),
  );
  /** 選択中シナリオの照合情報（パラメータ編集欄の入力）。 */
  protected readonly editableScenario = computed(() =>
    this.chosenScenario() !== null ? (this.selectedCheck()?.scenario ?? null) : null,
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

  /** 始められない理由（なければ空）。ランチャーやサーバーが断る理由は、帯が正面の口の `controls.start` から出す。 */
  protected readonly blockedBy = computed<string[]>(() => {
    const freeRun = this.run.freeRunOverride();
    return blockedByReasons({
      selected: this.selected(),
      speedInvalid: false,
      pauseAfterScenario: freeRun ? false : this.pauseAfterScenario(),
      stopAtInvalid: this.stopAtInvalid(),
      chosenScenario: freeRun ? null : this.chosenScenario(),
      recordAfterFailInvalid: freeRun ? false : this.recordAfterFailInvalid(),
      paramInvalid: freeRun ? false : this.paramInvalid(),
      scenarioChoice: freeRun ? null : this.scenarioChoice(),
      scenariosError: this.scenarios.error(),
      scenariosHasValue: this.scenarios.hasValue(),
      scenariosIsLoading: this.scenarios.isLoading(),
      checkIsLoading: this.check.isLoading(),
      checkError: this.check.error(),
      shownCheck: this.shownCheck(),
    });
  });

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

  /**
   * サーバーの知らせを code ごとにまとめる（同じ code は数を出す）。最後に届いた文を見せる。画面がほかの場所で
   * 日本語で説明している知らせ（異常終了のカードの no-result、状態の帯の launcher-silent）は `explained` に分け、
   * 「詳細」の中にたたむ。
   */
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

  /**
   * participant の終わりが、利用者や外から止めたことによるものか（色を弱める）: 止めるよう頼んだ（セッションの写し。
   * 正面の口は、実行が終わった後は言わない）か、結果の色が中立。
   */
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
    let count = 0;
    if (!this.pauseAfterScenario() && this.stopAt().trim() !== '') count++;
    if (this.startPaused() && this.chosenScenario() === null) count++;
    if (this.connectToSend() !== null) count++;
    if (this.chosenScenario() !== null && this.recordAfterFailMs().trim() !== '') count++;
    if (this.recordEvents()) count++;
    if (this.recordCan()) count++;
    if (this.recordedSignals().size > 0) count++;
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
      if (this.check.error()) {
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
    if (this.carried?.chosen) {
      this.run.setActiveFile(this.carried.chosen);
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
        this.recordCan.set(true);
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
      (): RunChoices => ({
        session: this.session()?.id ?? null,
        chosen: this.chosen(),
        file: this.selected(),
        disable: [...this.disabled()],
        manual: [...this.manual()],
        record: this.recordedSignalsList(),
        recordAfterFailMs: this.recordAfterFailMs(),
        recordEvents: this.recordEvents(),
        recordCan: this.recordCan(),
        speed: this.speed(),
        stopAt: this.stopAt(),
        stopAtEdited: this.stopAtEdited(),
        stopSession: this.session()?.file === this.selected() ? (this.session()?.id ?? null) : null,
        variant: this.variantChoice(),
        scenario: this.scenarioChoice(),
        case: this.caseChoice(),
        ...(Object.keys(this.paramOverrides()).length > 0
          ? { params: { ...this.paramOverrides() } }
          : {}),
        afterScenario: this.afterScenario(),
        startPaused: this.startPaused(),
        tab: this.activeTab(),
        logSource: this.logSource(),
      }),
      this.destroyRef,
    );
    // 画面の欄を pageIntent に書く（外につなぐ先は部品が書く）。走行中は書かない（部品は隠れていて、照合もしない）。
    // ページを離れたら消す（ほかのページや次の読み込みに残さない）。構成ファイルを替えたら、欄はそのファイルの選択に
    // 戻り、それを書く
    const own = computed(
      () =>
        ownPageIntent(
          this.run.freeRunOverride() ? withoutScenarioFields(this.intent()) : this.intent(),
        ),
      { equal: sameIntent },
    );
    effect(() => {
      if (this.running()) return;
      const file = this.selected();
      if (file !== null && pageIntent.getFile() !== file) {
        pageIntent.setFile(file);
      }
      pageIntent.update(own());
    });
    effect(() => {
      if (!this.run.starting()) return;
      untracked(() => {
        if (!this.compare.pinnedOrCompareActive()) {
          this.clearInitialTimelineCursor();
          this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
        }
      });
    });
    effect(() => {
      const file = this.selected();
      if (this.running()) {
        this.runCommands.setOnRunPage(true);
        return;
      }
      const blocked = this.blockedBy();
      const check = this.selectedCheck();
      this.run.setLaunchDraft({
        file,
        intent: this.intent(),
        pageBlocked: blocked.length > 0,
        blockedReason: blocked[0] ?? null,
        otherSelection: this.otherSelection(),
        onRunPage: true,
        timeLock: extractTimeLock(check),
        check,
      });
    });
    this.destroyRef.onDestroy(() => {
      pageIntent.update(CLEARED_PAGE_INTENT);
      this.run.clearPageBlocking();
    });
  }

  protected selectFile(file: string): void {
    if (file !== this.selected()) {
      this.paramInvalid.set(false);
      this.run.setDraftSpeed(undefined);
    }
    this.chosen.set(file);
    this.run.setActiveFile(file);
  }

  protected selectVariant(variant: string | null): void {
    this.variantChoice.set(variant);
    const currentCase = this.caseChoice();
    if (currentCase !== null) {
      const options = caseOptionsFor(this.selectedCheck()?.scenario, variant);
      if (options.some((opt) => opt.name === currentCase && opt.disabled)) {
        this.caseChoice.set(null);
        this.paramOverrides.set({});
        this.paramInvalid.set(false);
      }
    }
  }

  protected selectScenario(scenario: string | null): void {
    this.scenarioChoice.set(scenario);
    this.caseChoice.set(null);
    this.paramOverrides.set({});
    this.paramInvalid.set(false);
    if (scenario === null) this.afterScenario.set('stop');
  }

  protected selectCase(scenarioCase: string | null): void {
    this.caseChoice.set(scenarioCase);
    this.paramOverrides.set({});
    this.paramInvalid.set(false);
  }

  protected selectAfterScenario(value: AfterScenario): void {
    this.afterScenario.set(value);
  }

  protected caseDisabledReason(option: CaseOption): string | null {
    return caseDisabledReasonText(option);
  }

  /**
   * 終了したセッションと同じ条件で単独再実行する。
   * サーバー側の `session.intent` をそのまま通常の `start(intent, file)`（`POST /api/run`）へ渡すことで、
   * `1 POST /api/run = 1 Session = 1 Timeline`、外部接続の TOCTOU 検査、ホットスタンバイ再利用をそのまま保つ。
   */
  protected rerunSession(): void {
    const session = this.session();
    if (!session?.intent || !this.rerunAllowed()) return;
    if (!this.compare.pinnedOrCompareActive()) {
      this.clearInitialTimelineCursor();
      this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    }
    this.run.start({ ...session.intent }, session.file, {
      preserveScenario: true,
      preserveIntentSpeed: true,
    });
  }

  /** Disconnects the active external CAN monitor and starts the selected simulation in one click. */
  protected disconnectMonitorAndStart(): void {
    if (!this.canDisconnectMonitorAndStart() || this.disconnectingAndStarting()) return;
    const file = this.selected();
    if (file === null) return;
    if (!this.compare.pinnedOrCompareActive()) {
      this.clearInitialTimelineCursor();
      this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    }
    void this.runCommands.disconnectMonitorAndStart(this.intent(), file);
  }

  /** 失敗後の追加記録を付けて同じセッションを再実行する。 */
  protected rerunSessionWithTail(ms: number): void {
    const session = this.session();
    if (!session?.intent || !this.rerunAllowed()) return;
    if (this.selected() === session.file) {
      this.recordAfterFailMs.set(String(ms));
    }
    if (!this.compare.pinnedOrCompareActive()) {
      this.clearInitialTimelineCursor();
      this.document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
    }
    this.run.start({ ...session.intent, record_after_fail_ms: ms }, session.file, {
      preserveScenario: true,
      preserveIntentSpeed: true,
    });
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

  /**
   * 構成ファイルとシナリオの一覧を読み直す。自動選択（`chosen() === null`）のままだった場合は
   * 先に現在の `selected()` を固定し、先頭へ新しいファイルが割り込んだり一覧再取得が一時失敗したりしても
   * 現在の選択（構成ファイル・シナリオ・ケース・パラメータ・失敗後記録など）を失わないようにする。
   */
  protected refreshLists(): void {
    const current = this.selected();
    if (this.chosen() === null && current !== null) {
      this.chosen.set(current);
    }
    this.configs.reload();
    this.scenarios.reload();
  }

  protected recheck(): void {
    this.refreshLists();
    this.rechecks.update((n) => n + 1);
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

  /**
   * 見出しへフォーカスを移す（スクロールもする）。上に貼り付いた帯の高さは幅と中身で変わるので、見出しを窓の
   * 真ん中へ送る（帯に隠れない）。サブタブを切り替えた直後は、描画後に `[hidden]` が外れてから移す。
   */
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
