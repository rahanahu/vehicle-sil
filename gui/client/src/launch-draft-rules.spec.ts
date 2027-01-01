import { ActionError } from './front-types';
import {
  DEFAULT_LAUNCH_DRAFT_SELECTION,
  FILE_SCOPED_FIELDS,
  SCENARIO_SCOPED_FIELDS,
  buildCanonicalLaunchRequest,
  createInitialLaunchDraftState,
  evaluateFileStatus,
  evaluateScenarioStatus,
  extractTimeLock,
  isSpeedWithinLimits,
  reduceLaunchDraft,
  resolveDefaultFileSelection,
  resolveEffectiveTimeLock,
  type CanonicalLaunchBuildContext,
  type ConfigsListState,
  type ScenariosListState,
} from './launch-draft-rules';
import type { CheckResult, CheckScenario } from './protocol';

const DEFAULT_LIMITS = {
  min: 0.1,
  max: 100,
  defaultSpeed: 1 as const,
  fastest: true,
};

function loadedConfigs(files: readonly string[], truncated = false): ConfigsListState {
  return { status: 'loaded', files, truncated, error: null };
}

function loadedScenarios(
  file: string,
  paths: readonly string[],
  truncated = false,
): ScenariosListState {
  return {
    status: 'loaded',
    file,
    items: paths.map((path) => ({ path, name: path, title: null })),
    truncated,
    error: null,
  };
}

function makeCheckResult(overrides: Partial<CheckResult> = {}): CheckResult {
  return {
    result: 'passed',
    file: 'sim-a.yaml',
    variant: null,
    variants: [],
    errors: 0,
    warnings: 0,
    notes: 0,
    stop_at_ms: null,
    participants: [],
    networks: [],
    findings: [],
    scenario: null,
    raw: {},
    ...overrides,
  };
}

function baseCtx(
  overrides: Partial<CanonicalLaunchBuildContext> = {},
): CanonicalLaunchBuildContext {
  return {
    mode: 'selector',
    configs: loadedConfigs(['sim-a.yaml', 'sim-b.yaml']),
    scenarios: loadedScenarios('sim-a.yaml', ['scenarios/brake.yaml', 'scenarios/idle.yaml']),
    statusFile: 'sim-a.yaml',
    preferredSpeed: null,
    speedLimits: DEFAULT_LIMITS,
    ...overrides,
  };
}

describe('launch-draft-rules (pure core)', () => {
  it('distinguishes an explicit SIL-only selection named __proto__ from a different network', () => {
    const state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    const selected = reduceLaunchDraft(state, {
      type: 'set-connect',
      network: '__proto__',
      target: {},
    }).state;
    expect(Object.keys(selected.selection.connect)).toEqual(['__proto__']);

    const next = reduceLaunchDraft(selected, { type: 'update', patch: { connect: { ETH2: {} } } });
    expect(next.changed).toBe(true);
    expect(next.state.selection.connect).toEqual({ ETH2: {} });
  });

  it('exposes FILE_SCOPED_FIELDS and SCENARIO_SCOPED_FIELDS as single sources of truth', () => {
    expect(FILE_SCOPED_FIELDS).toEqual([
      'variant',
      'scenario',
      'case',
      'params',
      'after_scenario',
      'disable',
      'enable',
      'manual',
      'record',
      'connect',
      'expect_xl',
      'parameters',
    ]);
    expect(SCENARIO_SCOPED_FIELDS).toEqual([
      'scenario',
      'case',
      'params',
      'after_scenario',
      'record_after_fail_ms',
    ]);
  });

  it('invalidates every FILE_SCOPED_FIELD and clears scenario validation flags on file change while preserving independent fields', () => {
    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'update',
      patch: {
        variant: 'v1',
        scenario: 'scenarios/brake.yaml',
        case: 'nominal',
        params: { target_kph: 80 },
        after_scenario: 'pause',
        record_after_fail_ms: 5000,
        disable: ['Body'],
        enable: ['Aux'],
        manual: ['Engine'],
        record: ['Engine.rpm'],
        record_events: true,
        record_can: true,
        can_max_bytes: 1_048_576,
        start_paused: true,
        stop_at_ms: 12_000,
        late_tolerance_ms: 50,
        strict: true,
        connect: { CAN1: 'vcan0' },
        time_policy: 'free',
        freeRun: true,
      },
    }).state;
    state = reduceLaunchDraft(state, {
      type: 'stage-parameters',
      writes: [{ peer: 'ecu.a', name: 'gain', value: 2 }],
    }).state;
    state = reduceLaunchDraft(state, {
      type: 'set-validation',
      validation: { stopAtInvalid: true, recordAfterFailInvalid: true, paramInvalid: true },
    }).state;

    // Switching to same file is a no-op
    const sameRes = reduceLaunchDraft(state, { type: 'set-file', file: 'sim-a.yaml' });
    expect(sameRes.changed).toBe(false);
    expect(sameRes.fileChanged).toBe(false);

    // Switching A -> B resets all FILE_SCOPED_FIELDS and preserves all independent fields
    const nextRes = reduceLaunchDraft(state, { type: 'set-file', file: 'sim-b.yaml' });
    expect(nextRes.changed).toBe(true);
    expect(nextRes.fileChanged).toBe(true);
    const next = nextRes.state;

    for (const field of FILE_SCOPED_FIELDS) {
      expect(next.selection[field]).toEqual(DEFAULT_LAUNCH_DRAFT_SELECTION[field]);
    }
    expect(next.selection.file).toEqual({ kind: 'explicit', file: 'sim-b.yaml' });
    // Independent fields preserved
    expect(next.selection.start_paused).toBe(true);
    expect(next.selection.record_can).toBe(true);
    expect(next.selection.can_max_bytes).toBe(1_048_576);
    expect(next.selection.record_events).toBe(true);
    expect(next.selection.stop_at_ms).toBe(12_000);
    expect(next.selection.late_tolerance_ms).toBe(50);
    expect(next.selection.strict).toBe(true);
    expect(next.selection.time_policy).toBe('free');
    expect(next.selection.record_after_fail_ms).toBe(5000);
    expect(next.selection.freeRun).toBe(true);
    // Validation flags: scenario-scoped cleared, stopAtInvalid preserved
    expect(next.validation).toEqual({
      stopAtInvalid: true,
      recordAfterFailInvalid: false,
      paramInvalid: false,
    });
  });

  it('rejects empty string in set-file and treats clear-file idempotently', () => {
    const state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    expect(() => reduceLaunchDraft(state, { type: 'set-file', file: '' })).toThrow(ActionError);

    const cleared = reduceLaunchDraft(state, { type: 'clear-file' });
    expect(cleared.changed).toBe(true);
    expect(cleared.fileChanged).toBe(true);
    expect(cleared.state.selection.file).toEqual({ kind: 'cleared' });

    const again = reduceLaunchDraft(cleared.state, { type: 'clear-file' });
    expect(again.changed).toBe(false);
  });

  it('applies atomic multi-field update precedence (variant -> scenario -> case -> params -> after_scenario)', () => {
    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'update',
      patch: {
        variant: 'v1',
        scenario: 'scenarios/brake.yaml',
        case: 'fast',
        params: { target_kph: 100 },
        after_scenario: 'pause',
      },
    }).state;
    state = reduceLaunchDraft(state, {
      type: 'set-validation',
      validation: { paramInvalid: true, recordAfterFailInvalid: true },
    }).state;

    // Atomic switch scenario + case + params in one call
    const swapped = reduceLaunchDraft(state, {
      type: 'update',
      patch: {
        scenario: 'scenarios/idle.yaml',
        case: 'cold',
        params: { rpm: 700 },
      },
    }).state;
    expect(swapped.selection.scenario).toBe('scenarios/idle.yaml');
    expect(swapped.selection.case).toBe('cold');
    expect(swapped.selection.params).toEqual({ rpm: 700 });
    expect(swapped.selection.after_scenario).toBe('pause');
    expect(swapped.validation.paramInvalid).toBe(false);
    expect(swapped.validation.recordAfterFailInvalid).toBe(false);

    // Changing case alone clears params & validation flags
    const withInvalid = reduceLaunchDraft(swapped, {
      type: 'set-validation',
      validation: { paramInvalid: true, recordAfterFailInvalid: true },
    }).state;
    const newCase = reduceLaunchDraft(withInvalid, {
      type: 'update',
      patch: { case: 'warm' },
    }).state;
    expect(newCase.selection.case).toBe('warm');
    expect(newCase.selection.params).toEqual({});
    expect(newCase.validation.paramInvalid).toBe(false);
    expect(newCase.validation.recordAfterFailInvalid).toBe(false);

    // Clearing scenario forces case=null, params={}, after_scenario='stop' even if case was passed in same patch
    const clearedScenario = reduceLaunchDraft(newCase, {
      type: 'update',
      patch: { scenario: null, case: 'should-ignore', params: { x: 1 }, after_scenario: 'pause' },
    }).state;
    expect(clearedScenario.selection.scenario).toBeNull();
    expect(clearedScenario.selection.case).toBeNull();
    expect(clearedScenario.selection.params).toEqual({});
    expect(clearedScenario.selection.after_scenario).toBe('stop');
  });

  it('revalidates case on variant change using checkScenario and against check.result in canonical builder', () => {
    const checkScenario: CheckScenario = {
      file: 'scenarios/brake.yaml',
      name: 'Brake',
      steps: 2,
      end_ms: null,
      cases: [
        { name: 'v1_only', only: ['v1'] },
        { name: 'shared', only: ['v1', 'v2'] },
      ],
    };

    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'update',
      patch: {
        variant: 'v1',
        scenario: 'scenarios/brake.yaml',
        case: 'v1_only',
        params: { target_kph: 80 },
      },
    }).state;
    state = reduceLaunchDraft(state, {
      type: 'set-validation',
      validation: { paramInvalid: true, recordAfterFailInvalid: true },
    }).state;

    // Switching to v2 with checkScenario clears incompatible v1_only case & params & validation flags
    const switched = reduceLaunchDraft(
      state,
      { type: 'update', patch: { variant: 'v2' } },
      { checkScenario },
    ).state;
    expect(switched.selection.variant).toBe('v2');
    expect(switched.selection.case).toBeNull();
    expect(switched.selection.params).toEqual({});
    expect(switched.validation.paramInvalid).toBe(false);
    expect(switched.validation.recordAfterFailInvalid).toBe(false);

    // Switching variant BEFORE checkResult exists keeps case, then canonical builder catches incompatibility once checkResult arrives
    const switchedWithoutCheck = reduceLaunchDraft(state, {
      type: 'update',
      patch: { variant: 'v2' },
    }).state;
    expect(switchedWithoutCheck.selection.case).toBe('v1_only');

    const built = buildCanonicalLaunchRequest(
      switchedWithoutCheck,
      baseCtx({
        checkResult: makeCheckResult({ scenario: checkScenario }),
        checkResultScenario: 'scenarios/brake.yaml',
      }),
    );
    expect(built.startRefusal?.code).toBe('case-incompatible');
    expect(built.startRequest).toBeNull();

    // Stale checkResult from a different scenario does NOT falsely reject a new scenario's case
    const builtOtherScenario = buildCanonicalLaunchRequest(
      reduceLaunchDraft(switchedWithoutCheck, {
        type: 'update',
        patch: { scenario: 'scenarios/idle.yaml', case: 'idle_case' },
      }).state,
      baseCtx({
        checkResult: makeCheckResult({ scenario: checkScenario }),
        checkResultScenario: 'scenarios/brake.yaml',
      }),
    );
    expect(builtOtherScenario.startRefusal).toBeNull();
    expect(builtOtherScenario.startRequest?.intent.case).toBe('idle_case');
  });

  it('preserves dotted peer names in Step-0 parameters, dedupes by (peer, name), and never leaks into checkRequest', () => {
    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'stage-parameters',
      writes: [
        { peer: 'ecu.a', name: 'gain', value: 1 },
        { peer: 'ecu.a', name: 'offset', value: 0.5 },
        { peer: 'ecu.a', name: 'gain', value: 2 },
        { variable: 'Engine.throttle', value: 50 },
      ],
    }).state;

    expect(state.selection.parameters).toEqual([
      { peer: 'ecu.a', name: 'gain', value: 2 },
      { peer: 'ecu.a', name: 'offset', value: 0.5 },
      { peer: 'Engine', name: 'throttle', value: 50 },
    ]);

    const built = buildCanonicalLaunchRequest(state, baseCtx());
    expect(built.checkRequest).not.toBeNull();
    expect('parameters' in built.checkRequest!).toBe(false);
    expect('if_current' in built.checkRequest!.intent).toBe(false);
    expect(built.startRequest?.parameters).toEqual([
      { peer: 'ecu.a', name: 'gain', value: 2 },
      { peer: 'ecu.a', name: 'offset', value: 0.5 },
      { peer: 'Engine', name: 'throttle', value: 50 },
    ]);

    // Clear by VariableRef preserves dotted peer distinction
    const afterPartialClear = reduceLaunchDraft(state, {
      type: 'clear-staged-parameters',
      targets: [{ peer: 'ecu.a', name: 'gain' }],
    }).state;
    expect(afterPartialClear.selection.parameters).toEqual([
      { peer: 'ecu.a', name: 'offset', value: 0.5 },
      { peer: 'Engine', name: 'throttle', value: 50 },
    ]);

    const afterClearAll = reduceLaunchDraft(afterPartialClear, {
      type: 'clear-staged-parameters',
    }).state;
    expect(afterClearAll.selection.parameters).toEqual([]);
  });

  it('enforces FreeRun stripping, validation masking, and mutual exclusion rules in one canonical builder', () => {
    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'update',
      patch: {
        scenario: 'scenarios/brake.yaml',
        case: 'nominal',
        params: { target_kph: 80 },
        after_scenario: 'pause',
        record_after_fail_ms: 4000,
        start_paused: true,
        stop_at_ms: 9000,
        record_can: false,
        can_max_bytes: 2_000_000,
      },
    }).state;
    state = reduceLaunchDraft(state, {
      type: 'stage-parameters',
      writes: [{ peer: 'ecu.a', name: 'gain', value: 3 }],
    }).state;
    state = reduceLaunchDraft(state, {
      type: 'set-validation',
      validation: { paramInvalid: true, recordAfterFailInvalid: true, stopAtInvalid: true },
    }).state;

    // With scenario active (and valid scenario params):
    // - start_paused is NOT silently stripped and blocks start with start-paused-with-scenario
    // - stop_at_ms omitted (because after_scenario='pause'), can_max_bytes omitted (record_can=false)
    // - stopAtInvalid is masked by pauseAfter; start-paused-with-scenario, staged-parameters-with-scenario,
    //   recordAfterFailInvalid block start while checkRequest remains available
    const withValidParam = buildCanonicalLaunchRequest(
      reduceLaunchDraft(state, {
        type: 'set-validation',
        validation: { paramInvalid: false },
      }).state,
      baseCtx(),
    );
    expect(withValidParam.checkRequest).not.toBeNull();
    expect(withValidParam.checkRequest?.intent.scenario).toBe('scenarios/brake.yaml');
    expect(withValidParam.checkRequest?.intent.after_scenario).toBe('pause');
    expect(withValidParam.checkRequest?.intent.start_paused).toBe(true);
    expect(withValidParam.checkRequest?.intent.stop_at_ms).toBeUndefined();
    expect(withValidParam.checkRequest?.intent.can_max_bytes).toBeUndefined();

    // With paramInvalid: true and scenario active, checkRequest is null so no consumer can dispatch stale params
    const withScenario = buildCanonicalLaunchRequest(state, baseCtx());
    expect(withScenario.checkRequest).toBeNull();
    expect(withScenario.blockingReasons.map((r) => r.code)).toEqual([
      'start-paused-with-scenario',
      'staged-parameters-with-scenario',
      'invalid-record-after-fail',
      'invalid-scenario-param',
    ]);
    expect(withScenario.startRequest).toBeNull();

    // Toggle FreeRun ON: preserves selection.*, strips SCENARIO_SCOPED_FIELDS, masks paramInvalid & recordAfterFailInvalid,
    // allows start_paused & stop_at_ms & Step-0 parameters (and stopAtInvalid now applies because pauseAfter is false!)
    const freeRunState = reduceLaunchDraft(state, { type: 'set-free-run', enabled: true }).state;
    expect(freeRunState.selection.scenario).toBe('scenarios/brake.yaml');
    expect(freeRunState.selection.case).toBe('nominal');

    const freeBlockedByStopAt = buildCanonicalLaunchRequest(freeRunState, baseCtx());
    expect(freeBlockedByStopAt.blockingReasons.map((r) => r.code)).toEqual(['invalid-stop-at']);

    const freeValid = buildCanonicalLaunchRequest(
      reduceLaunchDraft(freeRunState, {
        type: 'set-validation',
        validation: { stopAtInvalid: false },
      }).state,
      baseCtx(),
    );
    expect(freeValid.startRefusal).toBeNull();
    expect(freeValid.scenario).toBeNull();
    expect(freeValid.scenarioStatus).toBe('none');
    for (const field of SCENARIO_SCOPED_FIELDS) {
      expect(field in freeValid.checkRequest!.intent).toBe(false);
      expect(field in freeValid.startRequest!.intent).toBe(false);
    }
    expect(freeValid.startRequest?.intent.start_paused).toBe(true);
    expect(freeValid.startRequest?.intent.stop_at_ms).toBe(9000);
    expect(freeValid.startRequest?.parameters).toEqual([{ peer: 'ecu.a', name: 'gain', value: 3 }]);
  });

  it('evaluates all 8 DraftFileStatus states and truncated default resolution without silent fallback', () => {
    const err = new ActionError('network', 'boom', 'unknown');
    expect(
      evaluateFileStatus(
        'selector',
        { status: 'loading', files: [], truncated: false, error: null },
        { kind: 'explicit', file: 'a.yaml' },
        'a.yaml',
      ),
    ).toEqual({ file: null, status: 'loading' });
    expect(
      evaluateFileStatus(
        'selector',
        { status: 'error', files: [], truncated: false, error: err },
        { kind: 'explicit', file: 'a.yaml' },
        'a.yaml',
      ),
    ).toEqual({ file: null, status: 'error' });
    expect(evaluateFileStatus('selector', loadedConfigs([]), { kind: 'unset' }, 'a.yaml')).toEqual({
      file: null,
      status: 'empty',
    });
    expect(
      evaluateFileStatus('selector', loadedConfigs(['a.yaml']), { kind: 'unset' }, 'a.yaml'),
    ).toEqual({ file: null, status: 'unselected' });
    expect(
      evaluateFileStatus('selector', loadedConfigs(['a.yaml']), { kind: 'cleared' }, 'a.yaml'),
    ).toEqual({ file: null, status: 'cleared' });
    expect(
      evaluateFileStatus(
        'selector',
        loadedConfigs(['a.yaml']),
        { kind: 'explicit', file: 'b.yaml' },
        'a.yaml',
      ),
    ).toEqual({ file: null, status: 'out-of-list' });
    expect(
      evaluateFileStatus(
        'selector',
        loadedConfigs(['a.yaml'], true),
        { kind: 'explicit', file: 'b.yaml' },
        'a.yaml',
      ),
    ).toEqual({ file: null, status: 'unconfirmed' });
    expect(
      evaluateFileStatus(
        'selector',
        loadedConfigs(['a.yaml'], true),
        { kind: 'explicit', file: 'a.yaml' },
        null,
      ),
    ).toEqual({ file: 'a.yaml', status: 'confirmed' });

    // Fixed mode ignores configs list
    expect(
      evaluateFileStatus(
        'fixed',
        { status: 'idle', files: [], truncated: false, error: null },
        { kind: 'explicit', file: 'fixed.yaml' },
        null,
        'fixed.yaml',
      ),
    ).toEqual({ file: 'fixed.yaml', status: 'confirmed' });

    // Truncated default resolution NEVER falls back to files[0]
    expect(resolveDefaultFileSelection(loadedConfigs(['a.yaml'], true), 'missing.yaml')).toEqual({
      selection: { kind: 'explicit', file: 'missing.yaml' },
      confirmed: false,
    });
    expect(resolveDefaultFileSelection(loadedConfigs(['a.yaml'], true), null)).toBeNull();
    expect(resolveDefaultFileSelection(loadedConfigs(['a.yaml'], true), 'a.yaml')).toEqual({
      selection: { kind: 'explicit', file: 'a.yaml' },
      confirmed: true,
    });
    expect(resolveDefaultFileSelection(loadedConfigs(['a.yaml'], false), null)).toEqual({
      selection: { kind: 'explicit', file: 'a.yaml' },
      confirmed: true,
    });
  });

  it('evaluates all DraftScenarioStatus states including idle and truncated unconfirmed', () => {
    const err = new ActionError('network', 'fail', 'unknown');
    expect(
      evaluateScenarioStatus(
        true,
        { status: 'error', file: 'a.yaml', items: [], truncated: false, error: err },
        's.yaml',
      ),
    ).toEqual({ scenario: null, status: 'none' });
    expect(
      evaluateScenarioStatus(
        false,
        { status: 'idle', file: null, items: [], truncated: false, error: null },
        's.yaml',
      ),
    ).toEqual({ scenario: null, status: 'idle' });
    expect(
      evaluateScenarioStatus(
        false,
        { status: 'loading', file: 'a.yaml', items: [], truncated: false, error: null },
        's.yaml',
      ),
    ).toEqual({ scenario: null, status: 'loading' });
    expect(
      evaluateScenarioStatus(
        false,
        { status: 'error', file: 'a.yaml', items: [], truncated: false, error: err },
        's.yaml',
      ),
    ).toEqual({ scenario: null, status: 'error' });
    expect(
      evaluateScenarioStatus(false, loadedScenarios('a.yaml', ['other.yaml'], false), 's.yaml'),
    ).toEqual({ scenario: null, status: 'out-of-list' });
    expect(
      evaluateScenarioStatus(false, loadedScenarios('a.yaml', ['other.yaml'], true), 's.yaml'),
    ).toEqual({ scenario: null, status: 'unconfirmed' });
    expect(
      evaluateScenarioStatus(false, loadedScenarios('a.yaml', ['s.yaml'], true), 's.yaml'),
    ).toEqual({ scenario: 's.yaml', status: 'confirmed' });
  });

  it('keeps virtual-only Ethernet connected when selecting a launch speed', () => {
    const target = { virtual: 'tap:host0' };
    const state = reduceLaunchDraft(createInitialLaunchDraftState(undefined, 'sim-a.yaml'), {
      type: 'set-connect',
      network: 'ETH1',
      target,
    }).state;
    for (const time_policy of ['realtime', 'free'] as const) {
      const draft = reduceLaunchDraft(state, { type: 'update', patch: { time_policy } }).state;
      for (const speed of [2, 10, 'max', 0.5] as const) {
        const built = buildCanonicalLaunchRequest(draft, baseCtx({ preferredSpeed: speed }));
        expect(built.effectiveTimeLock).toEqual({
          locked: time_policy === 'realtime',
          because: ['ETH1'],
        });
        const intent = { connect: { ETH1: target }, speed };
        expect(built.checkRequest?.intent).toMatchObject(intent);
        expect(built.startRequest?.intent).toMatchObject(intent);
      }
    }
  });

  it('keeps explicit speed with external connections and validates it against ordinary limits', () => {
    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'set-connect',
      network: 'CAN1',
      target: 'vcan0',
    }).state;

    // The realtime policy retains explicit speeds, including max.
    const connected = buildCanonicalLaunchRequest(state, baseCtx({ preferredSpeed: 4 }));
    expect(connected.effectiveTimeLock).toEqual({ locked: true, because: ['CAN1'] });
    expect(connected.checkRequest?.intent.speed).toBe(4);
    expect(connected.startRequest?.intent.speed).toBe(4);
    expect(
      buildCanonicalLaunchRequest(state, baseCtx({ preferredSpeed: 'max' })).startRequest?.intent
        .speed,
    ).toBe('max');
    expect(
      buildCanonicalLaunchRequest(state, baseCtx({ preferredSpeed: null })).startRequest?.intent
        .speed,
    ).toBeUndefined();
    expect(connected.startRefusal).toBeNull();

    // The free policy also retains the requested speed.
    const freePolicyState = reduceLaunchDraft(state, {
      type: 'update',
      patch: { time_policy: 'free' },
    }).state;
    const unlocked = buildCanonicalLaunchRequest(freePolicyState, baseCtx({ preferredSpeed: 4 }));
    expect(unlocked.effectiveTimeLock).toEqual({ locked: false, because: ['CAN1'] });
    expect(unlocked.startRequest?.intent.speed).toBe(4);

    // Removing connect clears lock from stale checkResult referencing CAN1
    const checkWithCanLock = makeCheckResult({
      raw: { time_lock: { locked: true, because: ['CAN1'] } },
    });
    expect(extractTimeLock(checkWithCanLock)).toEqual({ locked: true, because: ['CAN1'] });
    const disconnectedState = reduceLaunchDraft(state, {
      type: 'set-connect',
      network: 'CAN1',
      target: 'none',
    }).state;
    expect(
      resolveEffectiveTimeLock(disconnectedState.selection, checkWithCanLock, { CAN1: 'vcan0' }),
    ).toBeNull();

    // role: bridge participant remains locked even when connect is empty
    const bridgeCheck = makeCheckResult({
      raw: { time_lock: { locked: true, because: ['CanBridge'] } },
    });
    const bridgeBuilt = buildCanonicalLaunchRequest(
      disconnectedState,
      baseCtx({ preferredSpeed: 2, checkResult: bridgeCheck }),
    );
    expect(bridgeBuilt.effectiveTimeLock).toEqual({ locked: true, because: ['CanBridge'] });
    expect(bridgeBuilt.startRequest?.intent.speed).toBe(2);

    // Speed outside limits refuses start with invalid-speed
    expect(isSpeedWithinLimits('max', { min: 1, max: 1, fastest: false })).toBe(false);
    const outOfRange = buildCanonicalLaunchRequest(
      disconnectedState,
      baseCtx({
        preferredSpeed: 500,
        speedLimits: { min: 0.5, max: 10, defaultSpeed: 1, fastest: true },
      }),
    );
    expect(outOfRange.startRefusal?.code).toBe('invalid-speed');
    expect(outOfRange.startRequest).toBeNull();
    expect(outOfRange.checkRequest?.intent.speed).toBeUndefined();
  });

  it('revalidates case when variant changes alongside unchanged scenario, and re-locks role: bridge immediately when leaving time_policy free', () => {
    const checkScenario: CheckScenario = {
      file: 'scenarios/brake.yaml',
      name: 'Brake',
      steps: 2,
      end_ms: null,
      cases: [
        { name: 'v1_only', only: ['v1'] },
        { name: 'shared', only: ['v1', 'v2'] },
      ],
    };
    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, {
      type: 'update',
      patch: {
        variant: 'v1',
        scenario: 'scenarios/brake.yaml',
        case: 'v1_only',
        params: { target_kph: 80 },
      },
    }).state;

    // Passing the same scenario in the same patch as a variant change must still revalidate case
    const updated = reduceLaunchDraft(
      state,
      { type: 'update', patch: { variant: 'v2', scenario: 'scenarios/brake.yaml' } },
      { checkScenario },
    ).state;
    expect(updated.selection.variant).toBe('v2');
    expect(updated.selection.scenario).toBe('scenarios/brake.yaml');
    expect(updated.selection.case).toBeNull();
    expect(updated.selection.params).toEqual({});

    // Switching time_policy from 'free' back to null/realtime re-locks a bridge from checkLock.because immediately
    const freeBridgeCheck = makeCheckResult({
      raw: { time_lock: { locked: false, because: ['CanBridge'] } },
    });
    const backToDefault = reduceLaunchDraft(state, {
      type: 'update',
      patch: { time_policy: null },
    }).state;
    expect(resolveEffectiveTimeLock(backToDefault.selection, freeBridgeCheck, {})).toEqual({
      locked: true,
      because: ['CanBridge'],
    });
    const built = buildCanonicalLaunchRequest(
      backToDefault,
      baseCtx({ preferredSpeed: 4, checkResult: freeBridgeCheck }),
    );
    expect(built.effectiveTimeLock).toEqual({ locked: true, because: ['CanBridge'] });
    expect(built.checkRequest?.intent.speed).toBe(4);
    expect(built.startRequest?.intent.speed).toBe(4);
  });

  it('refuses start_paused and staged parameters on config static check.scenario, ignores stale cross-scenario check, and cleans time_policy free connect causes', () => {
    const staticCheck = makeCheckResult({
      scenario: { file: 'scenarios/embedded.yaml', name: 'Embedded', steps: 2, end_ms: null },
    });

    let state = createInitialLaunchDraftState(undefined, 'sim-a.yaml');
    state = reduceLaunchDraft(state, { type: 'update', patch: { start_paused: true } }).state;
    state = reduceLaunchDraft(state, {
      type: 'stage-parameters',
      writes: [{ peer: 'ecu.a', name: 'gain', value: 1 }],
    }).state;

    // Static scenario in checkResult (checkResultScenario === null) blocks both start_paused and staged parameters
    const staticBlocked = buildCanonicalLaunchRequest(
      state,
      baseCtx({ checkResult: staticCheck, checkResultScenario: null }),
    );
    expect(staticBlocked.blockingReasons.map((r) => r.code)).toEqual([
      'start-paused-with-scenario',
      'staged-parameters-with-scenario',
    ]);
    expect(staticBlocked.startRequest).toBeNull();

    // Toggling FreeRun ON lifts both static-scenario refusals
    const staticFree = buildCanonicalLaunchRequest(
      reduceLaunchDraft(state, { type: 'set-free-run', enabled: true }).state,
      baseCtx({ checkResult: staticCheck, checkResultScenario: null }),
    );
    expect(staticFree.startRefusal).toBeNull();
    expect(staticFree.startRequest?.intent.start_paused).toBe(true);
    expect(staticFree.startRequest?.parameters).toEqual([
      { peer: 'ecu.a', name: 'gain', value: 1 },
    ]);

    // Stale checkResult from a previously selected explicit scenario does NOT falsely block after clearing scenario
    const staleAfterClear = buildCanonicalLaunchRequest(
      state,
      baseCtx({ checkResult: staticCheck, checkResultScenario: 'scenarios/brake.yaml' }),
    );
    expect(staleAfterClear.startRefusal).toBeNull();
    expect(staleAfterClear.startRequest?.intent.start_paused).toBe(true);

    // clear-file-scoped resets FILE_SCOPED_FIELDS while preserving file: unset and independent fields
    let serverDefaultState = createInitialLaunchDraftState({
      variant: 'v1',
      scenario: 'scenarios/brake.yaml',
      case: 'nominal',
      params: { k: 1 },
      after_scenario: 'pause',
      connect: { CAN1: 'vcan0' },
      start_paused: true,
      record_after_fail_ms: 500,
      parameters: [{ peer: 'ecu.a', name: 'gain', value: 2 }],
    });
    serverDefaultState = reduceLaunchDraft(serverDefaultState, {
      type: 'set-validation',
      validation: { stopAtInvalid: true, paramInvalid: true, recordAfterFailInvalid: true },
    }).state;
    const cleared = reduceLaunchDraft(serverDefaultState, { type: 'clear-file-scoped' });
    expect(cleared.changed).toBe(true);
    expect(cleared.fileChanged).toBe(false);
    expect(cleared.state.selection.file).toEqual({ kind: 'unset' });
    for (const field of FILE_SCOPED_FIELDS) {
      expect(cleared.state.selection[field]).toEqual(DEFAULT_LAUNCH_DRAFT_SELECTION[field]);
    }
    expect(cleared.state.selection.start_paused).toBe(true);
    expect(cleared.state.selection.record_after_fail_ms).toBe(500);
    expect(cleared.state.validation).toEqual({
      stopAtInvalid: true,
      paramInvalid: false,
      recordAfterFailInvalid: false,
    });

    // resolveEffectiveTimeLock under time_policy: 'free' drops removed connect and merges new connect with bridge
    const freeState = reduceLaunchDraft(createInitialLaunchDraftState(undefined, 'sim-a.yaml'), {
      type: 'update',
      patch: { time_policy: 'free' },
    }).state;
    expect(
      resolveEffectiveTimeLock(
        freeState.selection,
        makeCheckResult({ raw: { time_lock: { locked: false, because: ['CAN1'] } } }),
        { CAN1: 'vcan0' },
      ),
    ).toBeNull();
    const freeWithConnect = reduceLaunchDraft(freeState, {
      type: 'set-connect',
      network: 'CAN1',
      target: 'vcan0',
    }).state;
    expect(
      resolveEffectiveTimeLock(
        freeWithConnect.selection,
        makeCheckResult({ raw: { time_lock: { locked: false, because: ['CanBridge'] } } }),
        {},
      ),
    ).toEqual({ locked: false, because: ['CanBridge', 'CAN1'] });

    // Stale scenarios list belonging to sim-a.yaml must NEVER confirm a scenario for sim-b.yaml
    const bWithScenario = reduceLaunchDraft(
      createInitialLaunchDraftState(undefined, 'sim-b.yaml'),
      {
        type: 'update',
        patch: { scenario: 'scenarios/brake.yaml' },
      },
    ).state;
    const crossFileBuilt = buildCanonicalLaunchRequest(
      bWithScenario,
      baseCtx({
        scenarios: loadedScenarios('sim-a.yaml', ['scenarios/brake.yaml']),
      }),
    );
    expect(crossFileBuilt.file).toBe('sim-b.yaml');
    expect(crossFileBuilt.scenario).toBeNull();
    expect(crossFileBuilt.scenarioStatus).toBe('idle');
    expect(crossFileBuilt.startRefusal?.code).toBe('scenarios-not-loaded');
    expect(crossFileBuilt.startRequest).toBeNull();
  });
});
