import {
  CUSTOM_ELEMENTS_SCHEMA,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import {
  connect,
  watch,
  type AfterScenario,
  type CheckResult,
  type Front,
  type FrontClock,
  type FrontControls,
  type FrontScenario,
  type FrontStatus,
  type Intent,
  type ManualInputs,
  type RunInputLifetime,
  type RunInputPin,
  type ScenarioFile,
  type ScenarioParamValue,
  type SpeedPreference,
  type SpeedPreferenceView,
  type VariableInfo,
} from '@vehicle-sil/gui-client';
import {
  getLowClient,
  isRunActive,
  isScenarioHandedOver,
  takeToken,
  type GuiClient,
  type SessionView,
  type VariableWatch,
  type VariablesState,
  type WatchValues,
} from '@vehicle-sil/gui-client/low';
import {
  buildScenarioParamRows,
  caseOptionsFor,
  checkSelectionGuidance,
  createWaveforms,
  formatParamValue,
  parseScenarioParamText,
  type CaseOption,
  type ParamProvenance,
  type ParamRow,
  type Waveforms,
  type WaveformSeries,
} from '@vehicle-sil/gui-client/ui';
import '@vehicle-sil/gui-client/timeline';
import {
  addNetwork,
  open,
  removeNetwork,
  text,
  view,
  wire,
  type ChannelView,
  type DesignerModel,
} from '../../src/app/design/designer-model';
import { IoRow } from './io-row';
import {
  canPickFolder,
  downloadScenarioYaml,
  listScenarioFilesInFolder,
  readFallbackFolder,
  readFolderScenarioFile,
  readScenarioYamlFile,
  validateScenarioForSave,
  writeScenarioToFolder,
  type FallbackFolder,
  type Folder,
  type FolderPicker,
} from './workbench-folder';
import {
  TAB_NAMES,
  buildWorkbenchIntent,
  filterAndSortVariables,
  filterWorkbenchLogs,
  formatActionError,
  formatActiveStopAt,
  formatProvenanceLabel,
  formatWorkbenchStatusText,
  groupVariablesIntoLanes,
  isValidWorkbenchStopAt,
  resolvePeerChoice,
  type Tab,
} from './workbench-state';
import {
  PIN_STORAGE,
  WAVE_HISTORY_LIMIT,
  WAVE_STORAGE,
  WorkbenchWaveGapTracker,
  buildWaveTracks,
  computeWaveDomain,
  computeWaveX,
  createWaveHeadPromoter,
  emptyInheritedWaves,
  isPin,
  isTrace,
  mergeScopedInheritedWaves,
  mergeWaveEntriesMap,
  mergeWaveHistories,
  readScopedInheritedWaves,
  readStored,
  refKey,
  restoreTraces,
  saveStored,
  savedArray,
  waveStorageKey,
  type ScopedInheritedWaves,
  type WaveEntry,
  type WaveMessage,
  type WavePoint,
  type WaveSelection,
} from './workbench-waves';

const locationQuery = new URLSearchParams(location.search);
// Retain the URL token in memory as well: storage can be unavailable or not copied to a new tab.
const pageToken = takeToken(window);

@Component({
  selector: 'app-workbench',
  imports: [DecimalPipe, IoRow],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  templateUrl: './workbench.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Workbench {
  readonly tabs = TAB_NAMES;
  readonly fixedPeer = locationQuery.get('ecu');
  readonly detachedWave = locationQuery.get('view') === 'wave';
  readonly tab = signal<Tab>(this.detachedWave ? 'Waveforms' : 'ECU I/O');
  readonly front = signal<Front | null>(null);
  readonly status = signal<FrontStatus | null>(null);
  readonly clock = signal<FrontClock | null>(null);
  readonly controls = signal<FrontControls | null>(null);
  readonly runScenario = signal<FrontScenario | null>(null);
  readonly timelineUrl = signal<string | null>(null);
  readonly session = signal<SessionView | null>(null);
  readonly sessionReady = signal(false);
  readonly runActive = isRunActive;
  readonly variables = signal<VariablesState | null>(null);
  readonly canRecord = signal(false);
  readonly files = signal<string[]>([]);
  readonly scenarios = signal<ScenarioFile[]>([]);
  readonly selectedFile = signal('');
  readonly selectedVariant = signal('');
  readonly selectedScenario = signal('');
  readonly selectedCase = signal('');
  readonly paramOverrides = signal<Readonly<Record<string, ScenarioParamValue>>>({});
  readonly paramDrafts = signal<Readonly<Record<string, string>>>({});
  readonly paramUnsetValue = '\u0000__unset__';
  readonly afterScenario = signal<AfterScenario>('stop');
  readonly handoverSelected = computed(() =>
    Boolean(this.selectedScenario() && this.afterScenario() === 'pause'),
  );
  private speedPreference: SpeedPreference | null = null;
  readonly speedView = signal<SpeedPreferenceView | null>(null);
  readonly speed = computed(() => String(this.speedView()?.preferred ?? ''));
  readonly speedChoices = computed(() => {
    const view = this.speedView();
    if (!view) return [];
    const factors = [0.1, 0.5, 1, 2, 5].filter(
      (factor) => factor >= view.limits.min && factor <= view.limits.max,
    );
    if (typeof view.effective === 'number' && !factors.includes(view.effective))
      factors.push(view.effective);
    const choices = factors.sort((a, b) => a - b).map(String);
    if (view.limits.fastest || view.effective === 'max') choices.push('max');
    return choices;
  });
  readonly manual = signal<ManualInputs | null>(null);
  readonly advancing = signal(false);
  private inputLifetime: RunInputLifetime | null = null;
  // Key the native controls by input lifetime so their focus, presses and text
  // drafts cannot carry over to a replacement run or connection.
  readonly operationPins = signal<readonly RunInputPin[]>([]);
  readonly stopAt = signal('');
  readonly activeStopAt = computed(() => formatActiveStopAt(this.session()));
  readonly validStopAt = computed(() =>
    isValidWorkbenchStopAt(this.stopAt(), this.handoverSelected()),
  );
  readonly startPaused = signal(false);
  readonly pending = signal(false);
  readonly recordNext = signal(false);
  readonly recordedRun = signal<string | null>(null);
  readonly recordingMeta = signal<{
    runId: string;
    writes: number;
    steps: number;
    endMs: number | null;
    state: string;
  } | null>(null);
  readonly notice = signal('');
  readonly check = signal<CheckResult | null>(null);
  readonly selectionCheck = signal<CheckResult | null>(null);
  readonly activeCheck = computed(() => this.check() ?? this.selectionCheck());
  readonly availableVariants = computed<readonly string[]>(
    () => this.activeCheck()?.variants ?? [],
  );
  readonly caseOptions = computed<readonly CaseOption[]>(() =>
    this.selectedScenario()
      ? caseOptionsFor(
          this.activeCheck()?.scenario,
          this.selectedVariant() || this.activeCheck()?.variant || null,
        )
      : [],
  );
  readonly paramRows = computed<readonly ParamRow[]>(() =>
    this.selectedScenario()
      ? buildScenarioParamRows(
          this.activeCheck()?.scenario,
          this.paramOverrides(),
          this.paramDrafts(),
        )
      : [],
  );
  readonly validParams = computed(() => !this.paramRows().some((row) => row.invalid));
  readonly hasParamOverrides = computed(
    () =>
      Object.keys(this.paramOverrides()).length > 0 || Object.keys(this.paramDrafts()).length > 0,
  );
  readonly selectionGuidance = computed(() => checkSelectionGuidance(this.activeCheck()));
  readonly String = String;
  readonly designerFile = signal('');
  readonly configText = signal('');
  readonly savedConfigText = signal('');
  readonly configStamp = signal<string | null>(null);
  readonly configAnswer = signal<{ text: string; result: CheckResult } | null>(null);
  readonly configBusy = signal(false);
  readonly configDirty = computed(() => this.configText() !== this.savedConfigText());
  readonly configCheck = computed(() => this.configAnswer()?.result ?? null);
  readonly design = computed(() => {
    const answer = this.configAnswer();
    return answer ? view(open(answer.text), answer.result) : null;
  });
  readonly configLocked = computed(() => {
    const active = this.session();
    return (
      (this.pending() && this.designerFile() === this.selectedFile()) ||
      (active !== null && this.live() && active.file === this.designerFile())
    );
  });
  readonly designCurrent = computed(
    () =>
      this.configAnswer()?.text === this.configText() && !this.configBusy() && !this.configLocked(),
  );
  readonly folder = signal<Folder | null>(null);
  readonly fallbackFolder = signal<FallbackFolder | null>(null);
  readonly folderFiles = signal<string[]>([]);
  readonly yaml = signal('');
  readonly yamlName = signal('');
  readonly logQuery = signal('');
  readonly ecuQuery = signal('');
  readonly pinnedOnly = signal(false);
  readonly pins = signal<string[]>(readStored(PIN_STORAGE, isPin));
  readonly traces = signal<WaveSelection[]>([]);
  private readonly waveformFeed = signal<Waveforms | null>(null);
  private readonly waveformSeries = signal<readonly WaveformSeries[]>([]);
  private readonly waveReadings = signal<WatchValues>({});
  private activeReadingWatch: VariableWatch | null = null;
  private readonly connectionEpoch = signal(0);
  readonly liveHistories = computed(
    () => new Map(this.waveformSeries().map(({ ref, points }) => [refKey(ref), points])),
  );
  readonly inheritedWaves = signal<ScopedInheritedWaves>(emptyInheritedWaves());
  private readonly waveGapTracker = new WorkbenchWaveGapTracker();
  private lowClient(): GuiClient | null {
    const front = this.front();
    return front ? getLowClient(front) : null;
  }
  readonly runTarget = computed(() => {
    // SessionFeed updates its authenticated target before notifying subscribers.
    this.session();
    return this.lowClient()?.session.currentTarget() ?? null;
  });
  readonly authenticatedInstance = computed(() => {
    // Readiness changes after hello even when the server has no session.
    this.sessionReady();
    this.session();
    return this.lowClient()?.session.currentInstance() ?? null;
  });
  readonly waveSession = computed(() => this.runTarget()?.run_id ?? null);
  readonly waveRunKey = computed(() =>
    this.currentWaveRunKey(this.status()?.target ?? this.runTarget()),
  );
  readonly inheritedHistories = computed(
    () => readScopedInheritedWaves(this.inheritedWaves(), this.waveRunKey()).histories,
  );
  readonly inheritedBreaks = computed(
    () => readScopedInheritedWaves(this.inheritedWaves(), this.waveRunKey()).breaks,
  );
  readonly histories = computed(() =>
    mergeWaveHistories(this.traces(), this.liveHistories(), this.inheritedHistories()),
  );
  readonly cursorA = signal<number | null>(null);
  readonly cursorB = signal<number | null>(null);
  readonly peerChoice = linkedSignal({
    source: () => ({
      peers: this.variables()?.peers.map((peer) => peer.name) ?? [],
      participants: this.session()?.check?.participants,
    }),
    computation: ({ peers, participants }, previous: { value: string } | undefined): string =>
      resolvePeerChoice(peers, participants, this.fixedPeer, previous?.value),
  });
  readonly peer = computed(() =>
    this.variables()?.peers.find((peer) => peer.name === this.peerChoice()),
  );
  readonly run = computed(() => this.status()?.run ?? 'none');
  readonly paused = computed(() => this.run() === 'paused');
  readonly live = computed(
    () =>
      this.pending() ||
      ['starting', 'waiting', 'running', 'paused', 'stopping'].includes(this.run()),
  );
  readonly handedOver = computed(() => {
    const s = this.session();
    return (
      !!s && isRunActive(s) && !s.result && this.run() !== 'stopping' && isScenarioHandedOver(s)
    );
  });
  readonly handoverOverAtMs = computed(() =>
    this.handedOver()
      ? (this.session()?.scenario?.overAtMs ??
        this.session()?.launcherState?.scenario_over_at_ms ??
        this.clock()?.sim_ms ??
        null)
      : null,
  );
  readonly scenarioWriteLocked = computed(() => {
    const s = this.session();
    return (
      !!s &&
      isRunActive(s) &&
      !s.result &&
      this.run() !== 'stopping' &&
      !this.handedOver() &&
      (s.scenario !== null || s.launcherState?.scenario === true)
    );
  });
  readonly statusText = computed(() =>
    formatWorkbenchStatusText(this.status(), this.handedOver(), this.handoverOverAtMs()),
  );
  readonly rows = computed(() =>
    filterAndSortVariables(this.peer(), this.ecuQuery(), this.pinnedOnly(), this.pins()),
  );
  readonly groups = computed(() => groupVariablesIntoLanes(this.peerChoice(), this.rows()));
  readonly logs = computed(() => filterWorkbenchLogs(this.session()?.logs, this.logQuery()));
  readonly networks = computed(
    () => this.session()?.check?.networks ?? this.check()?.networks ?? [],
  );
  readonly result = computed(() => this.session()?.result);
  readonly canChooseFolder = canPickFolder();
  readonly late = computed(() =>
    this.clock()?.pacing !== 'not-paced' && this.clock()?.actual_speed != null
      ? (this.session()?.time?.lateMs ?? null)
      : null,
  );
  readonly waveDomain = computed(() => computeWaveDomain(this.histories()));
  readonly waveBreaks = computed(() => this.observeWaveBreaks());
  readonly waveTracks = computed(() =>
    buildWaveTracks(this.traces(), this.histories(), this.waveDomain(), this.waveBreaks()),
  );

  private readonly destroy = inject(DestroyRef);
  private waveChannel: BroadcastChannel | null = null;
  private readonly waveActor = crypto.randomUUID();
  private waveRevision = 0;
  private waveInstanceSeen: string | null = null;
  private readonly waveHeadPromoter = createWaveHeadPromoter({
    currentInstance: () => this.lowClient()?.session.currentInstance() ?? null,
    pageToken,
  });
  private readonly waveEntries = new Map<string, WaveEntry>();
  private listRevision = 0;
  private inspectAbort: AbortController | null = null;

  constructor() {
    this.destroy.onDestroy(() => {
      this.waveHeadPromoter.destroy();
      this.inspectAbort?.abort();
    });
    if (this.fixedPeer) document.title = `${this.fixedPeer} · vehicle-sil`;
    if (this.detachedWave) document.title = 'Waveforms · vehicle-sil';
    const storage = (event: StorageEvent) => {
      const instance = this.authenticatedInstance() ?? this.waveInstanceSeen;
      if (instance && event.key === waveStorageKey(instance) && !this.waveChannel) {
        const traces = savedArray(event.newValue, isTrace);
        this.waveEntries.clear();
        for (const trace of traces) {
          const key = refKey(trace);
          this.waveEntries.set(key, { key, trace, revision: 0, actor: '' });
        }
        this.applyTraces(traces);
      }
      if (event.key === PIN_STORAGE) this.pins.set(savedArray(event.newValue, isPin));
    };
    window.addEventListener('storage', storage);
    this.destroy.onDestroy(() => window.removeEventListener('storage', storage));
    const channel =
      typeof BroadcastChannel === 'function' ? new BroadcastChannel(WAVE_STORAGE) : null;
    this.waveChannel = channel;
    if (channel) {
      channel.onmessage = ({ data }: MessageEvent<WaveMessage>) => {
        const low = this.lowClient();
        const target = low?.session.currentTarget();
        const instance = low?.session.currentInstance() ?? this.waveInstanceSeen;
        if (!data || !instance || data.instance !== instance) return;
        this.ensureWaveInstance(instance);
        if (data.kind === 'request') {
          if (typeof data.requester === 'string' && this.waveEntries.size) {
            channel.postMessage({
              kind: 'snapshot',
              instance,
              target: data.requester,
              entries: [...this.waveEntries.values()],
            } satisfies WaveMessage);
          }
          if (target && data.session === target.run_id) {
            const ownerKey = this.currentWaveRunKey(target);
            const scoped = readScopedInheritedWaves(this.inheritedWaves(), ownerKey);
            const currentHistories = this.liveWaveHistories(target, this.variables(), ownerKey);
            const histories = this.traces().map((trace, i): [string, WavePoint[]] => [
              refKey(trace),
              currentHistories[i],
            ]);
            const breaks = this.waveGapTracker.exportBreaks(this.traces(), scoped.breaks, ownerKey);
            channel.postMessage({
              kind: 'history',
              instance,
              session: target.run_id,
              histories,
              ...(breaks.length > 0 ? { breaks } : {}),
            } satisfies WaveMessage);
          }
        } else if (
          (data.kind === 'selection' ||
            (data.kind === 'snapshot' && data.target === this.waveActor)) &&
          Array.isArray(data.entries)
        ) {
          this.mergeWaveEntries(data.entries);
        } else if (data.kind === 'history' && target && data.session === target.run_id) {
          const ownerKey = this.currentWaveRunKey(target);
          this.inheritedWaves.update((current) =>
            mergeScopedInheritedWaves(current, ownerKey, data.histories, data.breaks),
          );
        }
      };
      this.destroy.onDestroy(() => channel.close());
    }
    effect(() => {
      const instance = this.authenticatedInstance();
      const session = this.waveSession();
      const ownerKey = this.waveRunKey();
      if (instance) this.ensureWaveInstance(instance);
      this.inheritedWaves.update((current) =>
        current.ownerKey === ownerKey ? current : emptyInheritedWaves(),
      );
      if (channel && instance)
        channel.postMessage({
          kind: 'request',
          instance,
          session,
          requester: this.waveActor,
        } satisfies WaveMessage);
    });
    effect((cleanup) => {
      const front = this.front();
      if (!front) return;
      const feed = createWaveforms(front, { periodMs: 20, history: 600 });
      this.waveformFeed.set(feed);
      const release = watch(feed.series, (series) => this.waveformSeries.set(series));
      cleanup(() => {
        release();
        feed.close();
        this.waveformFeed.set(null);
        this.waveformSeries.set([]);
      });
    });
    effect(() => this.waveformFeed()?.setSignals(this.traces()));
    effect((cleanup) => {
      const front = this.front();
      const traces = this.traces();
      if (!front || traces.length === 0) {
        this.activeReadingWatch = null;
        this.waveReadings.set({});
        return;
      }
      const low = getLowClient(front);
      const readingWatch = low.variables.watch(
        traces.map(({ peer, name }) => ({ peer, name })),
        { periodMs: 20, history: WAVE_HISTORY_LIMIT },
      );
      this.activeReadingWatch = readingWatch;
      this.waveReadings.set(readingWatch.values.get());
      const release = watch(readingWatch.values, (values) => {
        this.waveReadings.set(values);
        this.observeWaveBreaks(true);
      });
      cleanup(() => {
        release();
        if (this.activeReadingWatch === readingWatch) this.activeReadingWatch = null;
        readingWatch.close();
      });
    });
    void this.action(async () => {
      const front = pageToken
        ? await connect({ baseUrl: new URL('/', location.href).href, token: pageToken })
        : await connect();
      const low = getLowClient(front);
      const speedPreference = front.createSpeedPreference();
      const manual = front.createManualInputs();
      const lifetime = front.createRunInputLifetime();
      this.inputLifetime = lifetime;
      let wasActive: boolean | undefined;
      const refreshPin = () => {
        const active = ['starting', 'waiting', 'running', 'paused', 'stopping'].includes(
          front.status.get().run,
        );
        if (active !== wasActive || !lifetime.isCurrent(this.operationPins()[0] ?? null, 'point')) {
          wasActive = active;
          this.operationPins.set([lifetime.capture()]);
        }
      };
      this.speedPreference = speedPreference;
      this.manual.set(manual);
      this.front.set(front);
      this.destroy.onDestroy(() => {
        manual.close();
        speedPreference.dispose();
        front.close();
      });
      const releases = [
        watch(speedPreference, (value) => this.speedView.set(value)),
        watch(manual.changes, () => this.advancing.set(manual.busy)),
        watch(front.status, (value) => {
          this.status.set(value);
          this.observeWaveBreaks(true);
          refreshPin();
        }),
        watch(low.connection.epoch, (epoch) => {
          this.connectionEpoch.set(epoch);
          this.observeWaveBreaks(true);
          refreshPin();
        }),
        watch(front.clock, (value) => this.clock.set(value)),
        watch(front.controls, (value) => this.controls.set(value)),
        watch(front.scenario, (value) => this.runScenario.set(value)),
        watch(front.timeline_url, (value) => this.timelineUrl.set(value)),
        watch(low.session.session, (value) => {
          this.session.set(value);
          this.observeWaveBreaks(true);
          refreshPin();
        }),
        watch(low.session.ready, (value) => {
          this.sessionReady.set(value);
          refreshPin();
        }),
        watch(low.variables.state, (value) => {
          this.variables.set(value);
          this.observeWaveBreaks(true);
        }),
        watch(low.app, (value) => {
          // Protocol 7: every GUI-server run has a Control Server, so recording needs only a known server
          this.canRecord.set(value !== null);
        }),
      ];
      this.destroy.onDestroy(() => releases.forEach((release) => release()));
      const { files } = await front.configs();
      const initial = this.session()?.file ?? low.app.get()?.initial_file ?? '';
      const paths = files
        .filter(
          ({ simulation, path }) =>
            simulation === true || (simulation === undefined && path === initial),
        )
        .map(({ path }) => path);
      this.files.set(paths);
      await this.selectFile(paths.includes(initial) ? initial : (paths[0] ?? ''));
    });
  }

  async action(work: () => Promise<unknown>) {
    this.notice.set('');
    try {
      await work();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      this.notice.set(formatActionError(error));
    }
  }

  changeNetwork(select: HTMLSelectElement) {
    if (this.configDirty() && !window.confirm('Discard unsaved changes to this network?')) {
      select.value = this.selectedFile();
      return;
    }
    void this.action(async () => {
      await this.selectFile(select.value);
      if (this.tab() === 'Network Designer') await this.readConfig();
    });
  }

  showTab(tab: Tab) {
    this.tab.set(tab);
    if (tab === 'Network Designer' && this.designerFile() && !this.configStamp()) {
      void this.action(() => this.readConfig());
    }
  }

  private async selectFile(file: string) {
    this.cancelInspect();
    this.selectedFile.set(file);
    this.selectedVariant.set('');
    this.selectedScenario.set('');
    this.selectedCase.set('');
    this.paramOverrides.set({});
    this.paramDrafts.set({});
    this.afterScenario.set('stop');
    this.scenarios.set([]);
    this.resetDesigner(file);
    this.check.set(null);
    this.selectionCheck.set(null);
    if (!this.live() && file) {
      void this.front()
        ?.prepare({ file })
        .catch(() => undefined);
    }
    await this.refreshScenarios();
    void this.inspectSelection();
  }

  async refreshScenarios() {
    const revision = ++this.listRevision;
    const file = this.selectedFile();
    if (!file) return;
    const scenarios = (await this.front()!.scenarios({ file })).filter(
      (scenario) => !this.files().includes(scenario.path),
    );
    if (revision === this.listRevision) {
      this.scenarios.set(scenarios);
      if (!scenarios.some(({ path }) => path === this.selectedScenario())) {
        this.selectedScenario.set('');
        this.selectedCase.set('');
        this.paramOverrides.set({});
        this.paramDrafts.set({});
        this.afterScenario.set('stop');
      }
    }
  }

  selectVariant(value: string) {
    this.selectedVariant.set(value);
    const currentCase = this.selectedCase();
    if (currentCase) {
      const options = caseOptionsFor(this.activeCheck()?.scenario, value || null);
      if (options.some((opt) => opt.name === currentCase && opt.disabled)) {
        this.selectedCase.set('');
        this.paramOverrides.set({});
        this.paramDrafts.set({});
      }
    }
    this.check.set(null);
    const file = this.selectedFile();
    if (!this.live() && file) {
      void this.front()
        ?.prepare({ file, ...(value ? { variant: value } : {}) })
        .catch(() => undefined);
    }
    void this.inspectSelection();
  }

  selectScenario(value: string) {
    this.selectedScenario.set(value);
    this.selectedCase.set('');
    this.paramOverrides.set({});
    this.paramDrafts.set({});
    if (!value) this.afterScenario.set('stop');
    this.check.set(null);
    void this.inspectSelection();
  }

  selectCase(value: string) {
    this.selectedCase.set(value);
    this.paramOverrides.set({});
    this.paramDrafts.set({});
    this.check.set(null);
    void this.inspectSelection();
  }

  selectAfterScenario(value: string) {
    this.cancelInspect();
    this.afterScenario.set(value === 'pause' ? 'pause' : 'stop');
    this.check.set(null);
  }

  onStopAtInput(value: string) {
    this.cancelInspect();
    this.stopAt.set(value);
    this.check.set(null);
  }

  onStartPausedChange(checked: boolean) {
    this.cancelInspect();
    this.startPaused.set(checked);
    this.check.set(null);
  }

  onParamSelect(row: ParamRow, value: string) {
    if (value === this.paramUnsetValue) return;
    const parsed = parseScenarioParamText(value, 'select', row.type, row.resolvedValue);
    if (parsed.ok) {
      this.clearParamDraft(row.name);
      this.paramOverrides.update((current) => ({ ...current, [row.name]: parsed.value }));
      this.check.set(null);
    } else {
      this.cancelInspect();
      this.paramDrafts.update((current) => ({ ...current, [row.name]: value }));
      this.check.set(null);
    }
  }

  onParamBoolean(row: ParamRow, value: string) {
    if (value !== 'true' && value !== 'false') return;
    this.clearParamDraft(row.name);
    this.paramOverrides.update((current) => ({ ...current, [row.name]: value === 'true' }));
    this.check.set(null);
  }

  onParamTextInput(row: ParamRow, raw: string) {
    this.paramDrafts.update((current) => ({ ...current, [row.name]: raw }));
    const parsed = parseScenarioParamText(raw, row.control, row.type, row.resolvedValue);
    if (parsed.ok) {
      this.paramOverrides.update((current) => ({ ...current, [row.name]: parsed.value }));
      this.check.set(null);
    } else {
      this.cancelInspect();
      this.check.set(null);
    }
  }

  resetParam(name: string) {
    this.clearParamDraft(name);
    this.paramOverrides.update((current) => {
      if (!Object.hasOwn(current, name)) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
    this.check.set(null);
  }

  resetAllParams() {
    this.paramDrafts.set({});
    this.paramOverrides.set({});
    this.check.set(null);
  }

  hasParamDraft(name: string): boolean {
    return Object.hasOwn(this.paramDrafts(), name);
  }

  provenanceLabel(provenance: ParamProvenance, rawFrom: string | null): string {
    return formatProvenanceLabel(provenance, rawFrom);
  }

  formatParamScalar(value: ScenarioParamValue): string {
    return formatParamValue(value);
  }

  private clearParamDraft(name: string) {
    this.paramDrafts.update((current) => {
      if (!Object.hasOwn(current, name)) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  }

  private cancelInspect() {
    this.inspectAbort?.abort();
    this.inspectAbort = null;
  }

  private async inspectSelection() {
    this.cancelInspect();
    const front = this.front();
    const file = this.selectedFile();
    if (
      !front ||
      !file ||
      this.live() ||
      this.fixedPeer ||
      this.detachedWave ||
      !this.validParams()
    )
      return;
    const variant = this.selectedVariant();
    const scenario = this.selectedScenario();
    const scenarioCase = this.selectedCase();
    const controller = new AbortController();
    this.inspectAbort = controller;
    try {
      const result = await front.check(this.intent(), { file, signal: controller.signal });
      if (
        controller.signal.aborted ||
        file !== this.selectedFile() ||
        variant !== this.selectedVariant() ||
        scenario !== this.selectedScenario() ||
        scenarioCase !== this.selectedCase()
      ) {
        return;
      }
      this.selectionCheck.set(result);
    } catch {
      // Background metadata inspection ignores aborts and transient check errors; explicit check/start reports them.
    } finally {
      if (this.inspectAbort === controller) this.inspectAbort = null;
    }
  }

  intent(): Intent {
    return buildWorkbenchIntent({
      variant: this.selectedVariant(),
      scenario: this.selectedScenario(),
      scenarioCase: this.selectedCase(),
      paramOverrides: this.paramOverrides(),
      handoverSelected: this.handoverSelected(),
      speed: this.speed(),
      stopAt: this.stopAt(),
      startPaused: this.startPaused(),
    });
  }

  async start(record: boolean, pin: RunInputPin) {
    if (!this.isCurrent(pin)) return;
    const front = this.front()!;
    if (
      this.pending() ||
      !this.controls()?.start?.ok ||
      !this.selectedFile() ||
      !this.validStopAt() ||
      !this.validParams() ||
      (this.selectedScenario() && this.startPaused()) ||
      this.selectionGuidance() !== null
    )
      return;
    this.pending.set(true);
    this.recordNext.set(record);
    this.recordingMeta.set(null);
    try {
      const intent = this.intent();
      const started = await front.run.start(intent, {
        file: this.selectedFile(),
      });
      this.recordedRun.set(record ? started.run_id : null);
    } finally {
      this.pending.set(false);
      this.recordNext.set(false);
    }
  }

  isCurrent(pin: RunInputPin): boolean {
    return this.operationPins()[0] === pin && this.inputLifetime?.isCurrent(pin) === true;
  }

  chooseSpeed(select: HTMLSelectElement, pin: RunInputPin) {
    const value = select.value;
    select.value = String(this.speedView()?.effective ?? '');
    void this.action(() => this.setSpeed(value, pin));
  }

  async setSpeed(value: string, pin: RunInputPin) {
    if (!this.isCurrent(pin)) return;
    const previous = this.speed();
    await this.speedPreference?.set(
      value === 'max' ? value : Number(value),
      this.live() ? { target: pin.target } : undefined,
    );
    if (previous !== this.speed()) {
      this.cancelInspect();
      this.check.set(null);
    }
  }

  async assess() {
    this.cancelInspect();
    if (!this.selectedFile() || !this.validStopAt() || !this.validParams() || this.live()) return;
    const file = this.selectedFile();
    const variant = this.selectedVariant();
    const scenario = this.selectedScenario();
    const scenarioCase = this.selectedCase();
    const params = JSON.stringify(this.paramOverrides());
    const drafts = JSON.stringify(this.paramDrafts());
    const afterScenario = this.afterScenario();
    const stopAt = this.stopAt();
    const speed = this.speed();
    const paused = this.startPaused();
    const check = await this.front()!.check(this.intent(), { file, fresh: true });
    if (
      this.validParams() &&
      file === this.selectedFile() &&
      variant === this.selectedVariant() &&
      scenario === this.selectedScenario() &&
      scenarioCase === this.selectedCase() &&
      params === JSON.stringify(this.paramOverrides()) &&
      drafts === JSON.stringify(this.paramDrafts()) &&
      afterScenario === this.afterScenario() &&
      stopAt === this.stopAt() &&
      speed === this.speed() &&
      paused === this.startPaused()
    ) {
      this.check.set(check);
      this.selectionCheck.set(check);
    }
  }

  detach(view: 'ecu' | 'wave', ecu?: string) {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('view', view);
    if (ecu) url.searchParams.set('ecu', ecu);
    // The new tab consumes and removes the fragment immediately, even when sessionStorage is blocked.
    if (pageToken) url.hash = `token=${encodeURIComponent(pageToken)}`;
    const tab = window.open('about:blank', '_blank');
    if (!tab) return this.notice.set('Allow pop-ups to open another view.');
    tab.opener = null;
    tab.location.replace(url.href);
  }

  isPinned(peer: string, item: VariableInfo) {
    return this.pins().includes(refKey({ peer, name: item.name }));
  }

  pin(peer: string, item: VariableInfo) {
    const key = refKey({ peer, name: item.name });
    this.pins.update((pins) =>
      pins.includes(key) ? pins.filter((pin) => pin !== key) : [...pins, key],
    );
    saveStored(PIN_STORAGE, this.pins());
  }

  addTrace(peer: string, item: VariableInfo) {
    const trace = { peer, name: item.name, type: item.type, unit: item.unit };
    if (this.traces().some((value) => refKey(value) === refKey(trace))) return;
    this.changeTrace(refKey(trace), trace);
  }

  removeTrace(trace: WaveSelection) {
    this.changeTrace(refKey(trace), null);
  }

  private changeTrace(key: string, trace: WaveSelection | null) {
    const instance = this.lowClient()?.session.currentInstance() ?? this.waveInstanceSeen;
    if (!instance) return;
    this.ensureWaveInstance(instance);
    const entry = { key, trace, revision: ++this.waveRevision, actor: this.waveActor };
    this.mergeWaveEntries([entry]);
    if (this.waveChannel)
      this.waveChannel.postMessage({
        kind: 'selection',
        instance,
        entries: [entry],
      } satisfies WaveMessage);
  }

  private mergeWaveEntries(entries: WaveEntry[]) {
    const merged = mergeWaveEntriesMap(this.waveEntries, entries, this.waveRevision);
    this.waveRevision = merged.revision;
    if (merged.changed) {
      this.applyTraces(merged.traces);
      if (this.waveInstanceSeen && saveStored(waveStorageKey(this.waveInstanceSeen), merged.traces))
        this.waveHeadPromoter.promote(this.waveInstanceSeen);
    }
  }

  private ensureWaveInstance(instance: string) {
    if (this.waveInstanceSeen === instance) return;
    this.waveHeadPromoter.reset();
    this.waveInstanceSeen = instance;
    this.waveRevision = 0;
    this.waveEntries.clear();
    const { traces, persisted } = restoreTraces(instance);
    for (const trace of traces) {
      const key = refKey(trace);
      this.waveEntries.set(key, { key, trace, revision: 0, actor: '' });
    }
    this.applyTraces(traces);
    if (persisted) this.waveHeadPromoter.promote(instance);
  }

  private applyTraces(traces: WaveSelection[]) {
    // A selection can arrive through both localStorage and BroadcastChannel. Avoid restarting
    // the history watch when they describe the same signals.
    if (JSON.stringify(this.traces()) !== JSON.stringify(traces)) this.traces.set(traces);
  }

  private currentWaveRunKey(
    target: { instance: string; run_id: string } | null = this.status()?.target ?? this.runTarget(),
  ): string | null {
    if (!target) return null;
    const runSeq = this.lowClient()?.session.runSwitchSeq() ?? 0;
    return `${runSeq}:${target.instance}:${target.run_id}`;
  }

  private liveWaveHistories(
    target: { instance: string; run_id: string } | null,
    vars: VariablesState | null,
    ownerKey: string | null,
  ): WavePoint[][] {
    const scoped = readScopedInheritedWaves(this.inheritedWaves(), ownerKey);
    const activeWatch = this.activeReadingWatch;
    if (!activeWatch) {
      return mergeWaveHistories(this.traces(), this.liveHistories(), scoped.histories);
    }
    const sameRun = target !== null && vars?.run_id === target.run_id;
    const live = new Map<string, readonly WavePoint[]>();
    for (const trace of this.traces()) {
      live.set(
        refKey(trace),
        sameRun ? activeWatch.history({ peer: trace.peer, name: trace.name }) : [],
      );
    }
    return mergeWaveHistories(this.traces(), live, scoped.histories);
  }

  private observeWaveBreaks(useLiveHistory = false): Map<string, ReadonlySet<number>> {
    const status = this.status();
    const target = status?.target ?? this.runTarget();
    const ownerKey = this.currentWaveRunKey(target);
    const runKey = ownerKey ?? `${this.lowClient()?.session.runSwitchSeq() ?? 0}:`;
    const vars = this.variables();
    const sameRun = target !== null && vars?.run_id === target.run_id;
    const scoped = readScopedInheritedWaves(this.inheritedWaves(), ownerKey);
    const histories = useLiveHistory
      ? this.liveWaveHistories(target, vars, ownerKey)
      : this.histories();
    const readings = !sameRun
      ? {}
      : useLiveHistory && this.activeReadingWatch
        ? this.activeReadingWatch.values.get()
        : this.waveReadings();
    return this.waveGapTracker.observe({
      runKey,
      online: status?.link === 'online',
      runState: status?.run ?? 'none',
      connectionEpoch: this.connectionEpoch(),
      variablesStatus: sameRun ? (vars?.status ?? 'unknown') : 'unknown',
      peers: sameRun ? (vars?.peers ?? []) : [],
      readings,
      traces: this.traces(),
      histories,
      inheritedBreaks: scoped.breaks,
    });
  }

  waveX(time: number, domain = this.waveDomain()) {
    return computeWaveX(time, domain);
  }

  async loadRecording() {
    const recording = await this.front()!.recording();
    if (!recording?.yaml || recording.run_id !== this.recordedRun()) {
      throw new Error(recording?.reason ?? 'No applied I/O writes were recorded in this run.');
    }
    this.yamlName.set(`run-${recording.run_id}.yaml`);
    this.yaml.set(recording.yaml);
    this.recordingMeta.set({
      runId: recording.run_id,
      writes: recording.writes,
      steps: recording.steps,
      endMs: recording.end_ms,
      state: recording.state,
    });
    if (recording.omitted)
      this.notice.set(`${recording.omitted} writes were omitted from the recording.`);
  }

  async chooseFolder() {
    const picker = window as FolderPicker;
    if (!picker.showDirectoryPicker) return;
    const folder = await picker.showDirectoryPicker({ mode: 'readwrite' });
    this.folderFiles.set([]);
    this.fallbackFolder.set(null);
    this.folder.set(folder);
    await this.listFolder();
  }

  async chooseReadOnlyFolder(files: FileList | null) {
    const fallback = readFallbackFolder(files);
    if (!fallback) return;
    this.folderFiles.set([]);
    this.folder.set(null);
    this.fallbackFolder.set(fallback);
    await this.listFolder();
  }

  forgetFolder() {
    this.folder.set(null);
    this.fallbackFolder.set(null);
    this.folderFiles.set([]);
  }

  async listFolder() {
    const folder = this.folder();
    const fallback = this.fallbackFolder();
    const names = await listScenarioFilesInFolder(folder, fallback);
    if (folder === this.folder() && fallback === this.fallbackFolder()) {
      this.folderFiles.set(names);
    }
  }

  async openFolderFile(name: string) {
    const file = await readFolderScenarioFile(this.folder(), this.fallbackFolder(), name);
    await this.openYaml(file);
  }

  async openYaml(file: File | null) {
    if (!file) return;
    const opened = await readScenarioYamlFile(file);
    this.yaml.set(opened.yaml);
    this.yamlName.set(opened.name);
  }

  async saveYaml() {
    const folder = this.folder();
    const name = this.yamlName();
    const yaml = this.yaml();
    validateScenarioForSave(name, yaml);
    if (folder) {
      const wrote = await writeScenarioToFolder(folder, name, yaml, (fileName, folderName) =>
        window.confirm(`Replace ${fileName} in ${folderName}?`),
      );
      if (!wrote) return;
      await this.listFolder();
      await this.refreshScenarios();
    } else {
      downloadScenarioYaml(name, yaml);
    }
  }

  private resetDesigner(file: string) {
    this.designerFile.set(file);
    this.configStamp.set(null);
    this.configText.set('');
    this.savedConfigText.set('');
    this.configAnswer.set(null);
  }

  async changeDesignerFile(select: HTMLSelectElement) {
    const file = select.value;
    select.value = this.designerFile();
    if (this.configBusy() || file === this.designerFile()) return;
    if (this.configDirty() && !window.confirm('Switch and discard unsaved network changes?'))
      return;
    this.resetDesigner(file);
    await this.readConfig();
  }

  onConfigInput(input: HTMLTextAreaElement) {
    if (this.configLocked()) {
      input.value = this.configText();
      return;
    }
    this.configText.set(input.value);
  }

  async readConfig() {
    const file = this.designerFile();
    if (!file || this.configBusy()) return;
    if (this.configDirty() && !window.confirm('Reload and discard unsaved network changes?'))
      return;
    this.configBusy.set(true);
    try {
      const config = await this.front()!.readConfig({ file });
      this.configText.set(config.text);
      this.savedConfigText.set(config.text);
      this.configStamp.set(config.stamp);
      this.configAnswer.set(null);
    } finally {
      this.configBusy.set(false);
    }
    await this.checkConfig();
  }

  async checkConfig() {
    if (this.configBusy()) return;
    const file = this.designerFile();
    const text = this.configText();
    this.configBusy.set(true);
    try {
      const result = await this.front()!.check({}, { file, text });
      this.configAnswer.set({ text, result });
    } finally {
      this.configBusy.set(false);
    }
  }

  async editNetwork(change: (model: DesignerModel) => void) {
    if (!this.designCurrent()) return;
    const model = open(this.configText());
    if (!model.editable) return;
    change(model);
    this.configText.set(text(model));
    await this.checkConfig();
  }

  async addBus(name: string, kind: string) {
    name = name.trim();
    if (!name) return;
    return this.editNetwork((model) => addNetwork(model, name, kind));
  }

  removeBus(name: string) {
    return this.editNetwork((model) => removeNetwork(model, name));
  }

  changeChannel(participant: string, channel: ChannelView, select: HTMLSelectElement) {
    const bus = select.value;
    select.value = channel.network;
    void this.action(() =>
      this.editNetwork((model) => wire(model, participant, channel.from, bus)),
    );
  }

  async refreshChannels() {
    this.configBusy.set(true);
    try {
      await this.front()!.describeAgain({ file: this.designerFile() });
    } finally {
      this.configBusy.set(false);
    }
    await this.checkConfig();
  }

  async saveConfig() {
    if (this.configLocked() || this.configBusy() || !this.controls()?.save.ok) return;
    const file = this.designerFile();
    const text = this.configText();
    this.configBusy.set(true);
    try {
      const saved = await this.front()!.saveConfig({ file, text, stamp: this.configStamp() });
      this.configStamp.set(saved.stamp);
      this.savedConfigText.set(text);
      this.check.set(null);
    } finally {
      this.configBusy.set(false);
    }
  }
}
