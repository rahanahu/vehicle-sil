import { createLaunchDraft } from './launch-draft';
import { getLowClient } from './front-low';
import { ActionError } from './front-types';
import { HttpError } from './http';
import {
  PROTOCOL_VERSION,
  ProtocolError,
  Unreadable,
  readAppInfo,
  readInitialCatalogStatus,
  readServerMessage,
  readVariablesReport,
  readVariablesSummary,
  type InitialCatalogCode,
} from './protocol';
import { httpExample } from './testing/protocol-examples';
import {
  alreadyRunning,
  helloMsg,
  notRunning,
  ok,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import { readVariables } from './variables-wire';

function makeVar(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    type: 'real',
    role: 'parameter',
    writable: true,
    builtin: false,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    availability: 'active',
    ...overrides,
  };
}

function makePeer(
  name: string,
  variables: Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    connected: true,
    step0_eligible: true,
    variables,
    ...overrides,
  };
}

function makeVarsMsg(
  runId: string,
  opts: {
    state?: string;
    reason?: string | null;
    initial?: unknown;
    peers?: Record<string, unknown>[];
  } = {},
) {
  const state = opts.state ?? 'ready';
  return {
    type: 'variables' as const,
    run_id: runId,
    variables: {
      state,
      reason: opts.reason ?? null,
      initial: opts.initial ?? (state === 'ready' ? { state: 'ready' } : { state: 'pending' }),
      peers: opts.peers ?? [
        makePeer('Engine', [
          makeVar('k_p', { type: 'real', min: 0, max: 10 }),
          makeVar('count', { type: 'integer', min: 1, max: 5 }),
          makeVar('flag', { type: 'bool' }),
          makeVar('mode', {
            type: 'enum',
            enum: [
              { name: 'normal', value: 0 },
              { name: 'sport', value: 1 },
            ],
          }),
          makeVar('throttle', { role: 'input', writable: true }),
          makeVar('speed', { role: 'output', writable: false }),
        ]),
      ],
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
      operations_open_omitted: 0,
    },
  };
}

function holdingState(rev = 2, epoch = 1) {
  return stateEvent(
    rev,
    {
      phase: 'waiting',
      paused: true,
      holding: true,
      paused_at_ms: 0,
      paused_at_ns: 0,
      time_epoch: epoch,
    },
    { pause: ok, resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
  );
}

function timeDecisionAck(runId: string, command: 'resume' | 'step', epoch: number) {
  return {
    run_id: runId,
    command: { command },
    decision: {
      accepted: true,
      command,
      id: 1,
      seq: 20,
      reason: null,
      message: null,
      time_epoch: epoch,
    },
  };
}

describe('PR2 Protocol v7 strict decoding, unified fresh-start readiness, and Step-0 boundaries', () => {
  const { open } = useFrontHarness();
  let eventSeq = 0;
  const event = (e: Record<string, unknown>, runId: string) => ({
    type: 'event' as const,
    run_id: runId,
    event: { ...e, seq: ++eventSeq },
  });

  async function syncIdle(rig: Awaited<ReturnType<typeof open>>, instance = 'inst-1') {
    await rig.deliver(
      helloMsg({ instance, session: null, allowed: serverAllowed(1, startOk, notRunning) }),
      { type: 'synced', run_id: null, last_seq: null },
    );
  }

  describe('Protocol v7 strict initial & step0_eligible decoding', () => {
    it('rejects v6 and older servers on both api/app and hello with zero partial operation', () => {
      expect(PROTOCOL_VERSION).toBe(7);
      const validApp = httpExample('app').response as Record<string, unknown>;
      expect(readAppInfo(validApp).limits.speed_default).toBeGreaterThan(0);

      for (const badVersion of [5, 6, 8, '7', null]) {
        expect(() => readAppInfo({ ...validApp, vehicle_sil_gui: badVersion })).toThrow(
          ProtocolError,
        );
        expect(() => readServerMessage({ type: 'hello', vehicle_sil_gui: badVersion })).toThrow(
          ProtocolError,
        );
      }
    });

    it('strictly accepts exact 3 initial states and exact 8 InitialCatalogCode values and rejects any malformed shape', () => {
      expect(readInitialCatalogStatus({ state: 'pending' }, 'initial')).toEqual({
        state: 'pending',
      });
      expect(readInitialCatalogStatus({ state: 'ready' }, 'initial')).toEqual({ state: 'ready' });

      const allCodes: readonly InitialCatalogCode[] = [
        'missing-agent',
        'not-confirmed',
        'incompatible',
        'ended',
        'catalog-limit',
        'catalog-invalid',
        'connection-changed',
        'protocol',
      ];
      for (const code of allCodes) {
        expect(
          readInitialCatalogStatus(
            { state: 'failed', code, peer: 'Receiver', reason: `failed: ${code}` },
            'initial',
          ),
        ).toEqual({
          state: 'failed',
          code,
          peer: 'Receiver',
          reason: `failed: ${code}`,
        });
        expect(
          readInitialCatalogStatus({ state: 'failed', code, peer: null, reason: null }, 'initial'),
        ).toEqual({
          state: 'failed',
          code,
          peer: null,
          reason: null,
        });
      }

      const badInitials: unknown[] = [
        undefined,
        null,
        'ready',
        {},
        { state: 'ok' },
        { state: 'ready-v2' },
        { state: 'pending', code: 'ended' },
        { state: 'ready', peer: 'Engine' },
        { state: 'ready', reason: 'unexpected' },
        { state: 'failed' },
        { state: 'failed', code: 'timeout', peer: null, reason: null },
        { state: 'failed', code: 'missing-agent', peer: '', reason: null },
        { state: 'failed', code: 'missing-agent', peer: 123, reason: null },
        { state: 'failed', code: 'missing-agent', reason: 'missing peer field' },
        { state: 'failed', code: 'missing-agent', peer: null },
        { state: 'failed', code: 'missing-agent', peer: null, reason: 42 },
      ];
      for (const bad of badInitials) {
        expect(() => readInitialCatalogStatus(bad, 'initial')).toThrow(ProtocolError);
      }
    });

    it('rejects missing/non-boolean step0_eligible and never combines dropped broken members with initial.ready', () => {
      const base = makeVarsMsg('1').variables;

      // Missing or non-boolean step0_eligible -> ProtocolError in strict AND lenient readers
      for (const badEligible of [undefined, null, 'true', 1]) {
        const peer = { ...base.peers[0] };
        if (badEligible === undefined) delete peer['step0_eligible'];
        else peer['step0_eligible'] = badEligible;
        const payload = { ...base, peers: [peer] };
        expect(() => readVariablesSummary(payload)).toThrow(ProtocolError);
        expect(() => readVariables(payload, '1')).toThrow(ProtocolError);
        expect(() =>
          readVariablesReport(payload, 'variables', new Unreadable('variables')),
        ).toThrow(ProtocolError);
      }

      // Dropping broken peer/variable with initial.state === 'ready' -> ProtocolError
      const withBrokenPeer = {
        ...base,
        initial: { state: 'ready' },
        peers: [...base.peers, { connected: true, step0_eligible: false }],
      };
      expect(() => readVariablesSummary(withBrokenPeer)).toThrow(ProtocolError);
      expect(() => readVariables(withBrokenPeer, '1')).toThrow(ProtocolError);
      expect(() =>
        readVariablesReport(withBrokenPeer, 'variables', new Unreadable('variables')),
      ).toThrow(ProtocolError);

      // Never merges peers across frames
      const frame1 = readVariables(
        makeVarsMsg('1', { peers: [makePeer('A', [makeVar('a')])] }).variables,
        '1',
      );
      const frame2 = readVariables(
        makeVarsMsg('1', { peers: [makePeer('B', [makeVar('b')])] }).variables,
        '1',
      );
      expect(frame1.peers.map((p) => p.name)).toEqual(['A']);
      expect(frame2.peers.map((p) => p.name)).toEqual(['B']);
    });
  });

  describe('Unified fresh-start readiness (PR2 Public Client)', () => {
    it('waits for both general ready AND initial.ready on normal start, and fails immediately on initial.failed', async () => {
      const rig = await open();
      await syncIdle(rig);

      let resolved = false;
      const startP = rig.front.run.start({}, { file: 'sim.yaml', waitUntil: 'ready' }).then((h) => {
        resolved = true;
        return h;
      });

      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r1' });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'running' }, 'r1') },
        event(stateEvent(1, { phase: 'running', paused: false, holding: false }), 'r1'),
        // General state is 'ready', but initial is still 'pending' -> MUST keep waiting!
        makeVarsMsg('r1', { state: 'ready', initial: { state: 'pending' } }),
      );
      await rig.turn();
      expect(resolved).toBe(false);

      // initial transitions to 'ready' -> resolves!
      await rig.deliver(makeVarsMsg('r1', { state: 'ready', initial: { state: 'ready' } }));
      const handle = await startP;
      expect(resolved).toBe(true);
      expect(handle.run_id).toBe('r1');

      // Next run: initial.failed -> fails immediately with code 'not-ready' and detail.initial_code + peer
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            allowed: serverAllowed(5, startOk, notRunning),
          },
          'r1',
        ),
      });

      const failP = rig.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'ready' })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r2' });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'running' }, 'r2') },
        event(stateEvent(1, { phase: 'running', paused: false, holding: false }), 'r2'),
        makeVarsMsg('r2', {
          state: 'ready',
          initial: {
            state: 'failed',
            code: 'not-confirmed',
            peer: 'Dashboard',
            reason: 'Dashboard did not confirm Ready',
          },
        }),
      );
      const err = await failP;
      expect(err).toMatchObject({
        code: 'not-ready',
        outcome: 'unknown',
        message: 'Dashboard did not confirm Ready',
        detail: {
          run_id: 'r2',
          initial_code: 'not-confirmed',
          peer: 'Dashboard',
        },
      });
    });

    it('never confuses preview paused during starting/waiting with hold release, and catches synchronous WS disconnect in normal ready completion', async () => {
      const rig = await open();
      await syncIdle(rig);

      // 1. Paused start receives preview paused (holding: false, paused_at_ns: null) before actual holding -> must WAIT, not fail!
      let pausedDone = false;
      const pausedP = rig.front.run
        .start({ start_paused: true }, { file: 'sim.yaml', waitUntil: 'ready' })
        .then((h) => {
          pausedDone = true;
          return h;
        });
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-prev' });
      await rig.deliver(
        {
          type: 'session',
          session: summary(
            {
              phase: 'starting',
              launcher_state: stateEvent(1, {
                phase: 'starting',
                paused: true,
                holding: false,
                paused_at_ns: null,
              }),
            },
            'r-prev',
          ),
        },
        makeVarsMsg('r-prev', { state: 'ready', initial: { state: 'pending' } }),
      );
      await rig.turn();
      expect(pausedDone).toBe(false);

      // Preview paused (holding: false, paused_at_ns: null) followed by waiting with paused: false -> must still WAIT, never confuse with hold release!
      await rig.deliver(
        event(
          stateEvent(2, {
            phase: 'waiting',
            paused: false,
            holding: false,
            paused_at_ns: null,
          }),
          'r-prev',
        ),
      );
      await rig.turn();
      expect(pausedDone).toBe(false);

      // Actual initial holding (holding: true, paused_at_ns: 0n) + initial.ready -> resolves!
      await rig.deliver(
        event(holdingState(3, 1), 'r-prev'),
        makeVarsMsg('r-prev', { state: 'ready', initial: { state: 'ready' } }),
      );
      expect((await pausedP).run_id).toBe('r-prev');

      // 2. Synchronous WS disconnect inside subscriber during normal waitUntil:'ready' notification -> caught before return!
      const rig2 = await open();
      await syncIdle(rig2);
      const normalP = rig2.front.run
        .start({}, { file: 'sim.yaml', waitUntil: 'ready' })
        .catch((e: unknown) => e as ActionError);
      rig2.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-sync-drop' });
      await rig2.deliver(
        { type: 'session', session: summary({ phase: 'running' }, 'r-sync-drop') },
        event(stateEvent(1, { phase: 'running', paused: false, holding: false }), 'r-sync-drop'),
        makeVarsMsg('r-sync-drop', { state: 'ready', initial: { state: 'pending' } }),
      );
      // Subscribe AFTER waitFreshStart subscribed so our subscriber runs in the same round right after waitFreshStart resolves!
      const unsub = getLowClient(rig2.front).variables.state.subscribe((v) => {
        if (v.run_id === 'r-sync-drop' && v.initial.state === 'ready') {
          rig2.socket.fail();
        }
      });
      await rig2.deliver(
        makeVarsMsg('r-sync-drop', { state: 'ready', initial: { state: 'ready' } }),
      );
      unsub();
      expect(await normalP).toMatchObject({
        code: 'offline',
        outcome: 'unknown',
        detail: { run_id: 'r-sync-drop', stage: 'complete' },
      });
    });

    it('preserves existing RunHandle.ready() late-attach / waitForVariables:false without requiring initial.ready or holding', async () => {
      const rig = await open();
      await syncIdle(rig);
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'running' }, 'r-late') },
        event(stateEvent(1, { phase: 'running', paused: false, holding: false }), 'r-late'),
        makeVarsMsg('r-late', {
          state: 'ready',
          initial: {
            state: 'failed',
            code: 'connection-changed',
            peer: 'Engine',
            reason: 'Engine reconnected',
          },
        }),
      );
      const attached = rig.front.run.attach({ instance: 'inst-1', run_id: 'r-late' });
      // Existing RunHandle.ready() uses general sync rules (does not require initial.ready or holding)
      await expect(attached.ready()).resolves.toMatchObject({ run: 'running', run_id: 'r-late' });
      await expect(attached.ready({ waitForVariables: false })).resolves.toMatchObject({
        run: 'running',
        run_id: 'r-late',
      });
    });
  });

  describe('§8 G: Step-0 target eligibility (step0_eligible checked BEFORE unknown-variable)', () => {
    it('rejects connected optional peer and unknown/disabled participant as not-step0-target (NOT unknown-variable) with 0 write POSTs', async () => {
      const rig = await open();
      await syncIdle(rig);

      const peers = [
        makePeer('Engine', [makeVar('k_p', { min: 0, max: 10 })], { step0_eligible: true }),
        makePeer('OptionalLogger', [makeVar('log_level')], {
          connected: true,
          step0_eligible: false,
        }),
      ];

      // 1. Connected optional peer -> not-step0-target, 0 write POSTs
      const startOpt = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'OptionalLogger.log_level': 2 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-opt' });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'waiting' }, 'r-opt') },
        event(holdingState(2, 1), 'r-opt'),
        makeVarsMsg('r-opt', { state: 'ready', initial: { state: 'ready' }, peers }),
      );
      const optErr = await startOpt;
      expect(optErr).toMatchObject({
        code: 'not-step0-target',
        outcome: 'unknown',
        detail: { run_id: 'r-opt', stage: 'stage', peer: 'OptionalLogger', eligible: false },
      });
      rig.http.expectNone('api/write');
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/stop-session');

      // 2. Non-existent / disabled participant -> not-step0-target (NOT unknown-variable), 0 write POSTs
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            allowed: serverAllowed(10, startOk, notRunning),
          },
          'r-opt',
        ),
      });
      const startGhost = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'GhostEcu.k_p': 1 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-ghost' });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'waiting' }, 'r-ghost') },
        event(holdingState(2, 1), 'r-ghost'),
        makeVarsMsg('r-ghost', { state: 'ready', initial: { state: 'ready' }, peers }),
      );
      expect(await startGhost).toMatchObject({
        code: 'not-step0-target',
        outcome: 'unknown',
        detail: { peer: 'GhostEcu', eligible: false },
      });
      rig.http.expectNone('api/write');

      // 3. Eligible peer with typo variable name -> unknown-variable, 0 write POSTs
      await rig.deliver({
        type: 'session',
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            allowed: serverAllowed(15, startOk, notRunning),
          },
          'r-ghost',
        ),
      });
      const startTypo = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.no_such_param': 1 } })
        .catch((e: unknown) => e as ActionError);
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-typo' });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'waiting' }, 'r-typo') },
        event(holdingState(2, 1), 'r-typo'),
        makeVarsMsg('r-typo', { state: 'ready', initial: { state: 'ready' }, peers }),
      );
      expect(await startTypo).toMatchObject({
        code: 'unknown-variable',
        outcome: 'unknown',
      });
      rig.http.expectNone('api/write');
    });

    it('succeeds with empty E (peers: [] + initial.ready) when no parameters are passed', async () => {
      const rig = await open();
      await syncIdle(rig);
      const startP = rig.front.run.start(
        { start_paused: true },
        { file: 'sim.yaml', waitUntil: 'ready' },
      );
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-empty' });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'waiting' }, 'r-empty') },
        event(holdingState(2, 1), 'r-empty'),
        makeVarsMsg('r-empty', { state: 'ready', initial: { state: 'ready' }, peers: [] }),
      );
      expect((await startP).run_id).toBe('r-empty');
    });
  });

  describe('§8 H: Pre-start & pre-write full validation, all_queued enforcement, and no auto-resume/resend/stop', () => {
    it('rejects duplicate targets, non-finite numbers, and forbidden keys BEFORE POST api/run (0 POSTs)', async () => {
      const rig = await open();
      await syncIdle(rig);

      // Duplicate target across variable/peer forms
      await expect(
        rig.front.run.start(
          {},
          {
            file: 'sim.yaml',
            parameters: [
              { peer: 'Engine', name: 'k_p', value: 1 },
              { variable: 'Engine.k_p', value: 2 },
            ],
          },
        ),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      // Non-finite number
      await expect(
        rig.front.run.start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': Number.NaN } }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(
        rig.front.run.start(
          {},
          { file: 'sim.yaml', parameters: { 'Engine.k_p': Number.POSITIVE_INFINITY } },
        ),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      // Forbidden keys
      await expect(
        rig.front.run.start(
          {},
          { file: 'sim.yaml', parameters: [{ peer: '__proto__', name: 'x', value: 1 }] },
        ),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(
        rig.front.run.start(
          {},
          { file: 'sim.yaml', parameters: [{ peer: 'Engine', name: 'constructor', value: 1 }] },
        ),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      rig.http.expectNone('api/run');
      rig.http.expectNone('api/write');
    });

    it.each([
      ['2nd item typo', { 'Engine.k_p': 2, 'Engine.bad_name': 1 }, 'unknown-variable'],
      [
        '2nd item wrong type (bool for real)',
        { 'Engine.k_p': 2, 'Engine.flag': 1 },
        'invalid-argument',
      ],
      [
        '2nd item non-integer for integer',
        { 'Engine.k_p': 2, 'Engine.count': 2.5 },
        'invalid-argument',
      ],
      ['2nd item out-of-range (> max)', { 'Engine.k_p': 2, 'Engine.count': 99 }, 'out-of-range'],
      [
        '2nd item invalid enum item',
        { 'Engine.k_p': 2, 'Engine.mode': 'turbo' },
        'invalid-argument',
      ],
      ['2nd item wrong role (input)', { 'Engine.k_p': 2, 'Engine.throttle': 50 }, 'not-parameter'],
      ['2nd item wrong role (output)', { 'Engine.k_p': 2, 'Engine.speed': 100 }, 'not-parameter'],
    ] as const)(
      'issues 0 write POSTs when %s is invalid in a multi-item batch',
      async (_label, parameters, expectedCode) => {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-val' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-val') },
          event(holdingState(2, 1), 'r-val'),
          makeVarsMsg('r-val', { state: 'ready', initial: { state: 'ready' } }),
        );
        expect(await startP).toMatchObject({ code: expectedCode, outcome: 'unknown' });
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      },
    );

    it('rejects all_queued=false, missing all_queued, missing seq, and lost write response with 0 Resume/resend/stop POSTs', async () => {
      // 1. all_queued: false (with WS partial operation already received) -> 0 Resume POSTs, preserves seq + peer details
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-part' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-part') },
          event(holdingState(2, 1), 'r-part'),
          makeVarsMsg('r-part', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        const wReq = rig.http.expectOne('api/write');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-part',
          seq: 17,
          state: 'queued',
          done: false,
          peers: {
            Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null },
            Receiver: {
              state: 'rejected',
              applied_at_ms: null,
              late: false,
              reason: 'queue full',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        });
        wReq.flush({ run_id: 'r-part', operation: 17, status: 'queued', all_queued: false });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'write-not-queued',
          outcome: 'unknown',
          detail: { run_id: 'r-part', stage: 'stage', seq: 17 },
          operation: {
            seq: 17,
            peers: {
              Engine: { state: 'queued' },
              Receiver: { state: 'rejected', reason: 'queue full' },
            },
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/stop-session');
      }

      // 2. Missing seq (operation absent) -> 0 Resume POSTs, 0 auto-stop
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-noseq' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-noseq') },
          event(holdingState(2, 1), 'r-noseq'),
          makeVarsMsg('r-noseq', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        rig.http.expectOne('api/write').flush({ run_id: 'r-noseq', all_queued: true });
        expect(await startP).toMatchObject({ outcome: 'unknown', detail: { stage: 'stage' } });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }

      // 3. Lost write HTTP response -> 0 Resume POSTs, 0 auto-resend, 0 auto-stop
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-lost' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-lost') },
          event(holdingState(2, 1), 'r-lost'),
          makeVarsMsg('r-lost', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        rig.http.expectOne('api/write').fail(new HttpError(0, 'network reset', null));
        expect(await startP).toMatchObject({ outcome: 'unknown', detail: { stage: 'stage' } });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/stop-session');
      }
    });
  });

  describe('§8 I–K: Guarded single Resume, lost Resume response, post-Resume setter failure, LaunchDraft, and zero timer leaks', () => {
    it('separates lost Resume response and post-Resume setter failure with 0 Resume retry, 0 auto-stop, and 0 leaked timers', async () => {
      // 1. Lost Resume HTTP response -> stage: 'resume', 0 retry, 0 auto-stop, applied watcher cleaned up!
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 3 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-res-lost' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-res-lost') },
          event(holdingState(2, 1), 'r-res-lost'),
          makeVarsMsg('r-res-lost', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        rig.http
          .expectOne('api/write')
          .flush({ run_id: 'r-res-lost', operation: 4, all_queued: true });
        await rig.turn();
        const resReq = rig.http.expectOne('api/time');
        expect(resReq.request.body).toMatchObject({ command: 'resume', run_id: 'r-res-lost' });
        resReq.fail(new HttpError(0, 'connection dropped during resume', null));
        const err = await startP;
        expect(err).toMatchObject({
          outcome: 'unknown',
          detail: {
            run_id: 'r-res-lost',
            stage: 'resume',
            seq: 4,
            apply_outcome: 'unknown',
          },
          operation: { seq: 4 },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      // 2. Post-Resume setter rejection -> stage: 'apply', resume_outcome: 'sent', preserves per-peer failure, 0 retry/stop
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 3 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-set-fail' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-set-fail') },
          event(holdingState(2, 1), 'r-set-fail'),
          makeVarsMsg('r-set-fail', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        rig.http
          .expectOne('api/write')
          .flush({ run_id: 'r-set-fail', operation: 5, all_queued: true });
        await rig.turn();
        rig.http.expectOne('api/time').flush(timeDecisionAck('r-set-fail', 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            'r-set-fail',
          ),
          {
            type: 'operation',
            run_id: 'r-set-fail',
            seq: 5,
            state: 'rejected',
            done: true,
            peers: {
              Engine: {
                state: 'rejected',
                applied_at_ms: 0,
                late: false,
                reason: 'ECU setter rejected value',
                applied_writes: 0,
                failed_write: 0,
              },
            },
          },
        );
        const err = await startP;
        expect(err).toMatchObject({
          code: 'rejected',
          outcome: 'unknown',
          detail: {
            run_id: 'r-set-fail',
            stage: 'apply',
            seq: 5,
            resume_outcome: 'sent',
            apply_outcome: 'rejected',
          },
          operation: {
            seq: 5,
            state: 'rejected',
            peers: { Engine: { state: 'rejected', reason: 'ECU setter rejected value' } },
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }
    });

    it('refuses Resume send (0 api/time POSTs, 0 leaked timers) when hold release or initial.failed is observed after Write response, and enforces single deadline expiry', async () => {
      // 1. Hold release observed right after Write response -> 0 Resume POSTs, 0 leaked timers
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 3 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-pre-res' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-pre-res') },
          event(holdingState(2, 1), 'r-pre-res'),
          makeVarsMsg('r-pre-res', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        const wReq = rig.http.expectOne('api/write');
        // External actor resumes while write is in flight
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            'r-pre-res',
          ),
        );
        wReq.flush({ run_id: 'r-pre-res', operation: 6, all_queued: true });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'parameter',
          outcome: 'unknown',
          detail: { run_id: 'r-pre-res', stage: 'stage', seq: 6 },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      // 2. Single deadline expiry while waiting for initial.ready -> rejects 'timeout', never fabricates ready, 0 leaked timers
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', waitUntil: 'ready', timeoutMs: 250 })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-exp' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'running' }, 'r-exp') },
          event(stateEvent(1, { phase: 'running', paused: false, holding: false }), 'r-exp'),
          makeVarsMsg('r-exp', { state: 'ready', initial: { state: 'pending' } }),
        );
        await vi.advanceTimersByTimeAsync(300);
        expect(await startP).toMatchObject({
          code: 'timeout',
          outcome: 'unknown',
          detail: { run_id: 'r-exp', stage: 'ready' },
        });
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }
    });

    it('routes LaunchDraft.stageParameters -> start() through the unified initial.ready + all_queued + single Resume path', async () => {
      const rig = await open();
      await syncIdle(rig);
      const draft = createLaunchDraft(rig.front, {
        file: 'sim.yaml',
        checkMode: 'on-demand',
      });
      rig.http.expectOne('api/configs').flush({
        files: [{ path: 'sim.yaml', name: 'sim.yaml', simulation: true }],
        truncated: false,
      });
      await rig.turn();
      draft.setFile('sim.yaml');
      draft.stageParameters({ 'Engine.k_p': 4.5 });

      const startP = draft.start({ requirePassingCheck: false });
      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toMatchObject({
        file: 'sim.yaml',
        start_paused: true,
        requires_step0: true,
      });
      runReq.flush({ instance: 'inst-1', run_id: 'r-draft' });

      // Holding arrives while initial is still pending -> MUST wait before writing!
      await rig.deliver(
        {
          type: 'session',
          session: summary(
            { phase: 'waiting', allowed: serverAllowed(2, alreadyRunning) },
            'r-draft',
          ),
        },
        event(holdingState(2, 1), 'r-draft'),
        makeVarsMsg('r-draft', { state: 'ready', initial: { state: 'pending' } }),
      );
      await rig.turn();
      rig.http.expectNone('api/write');

      // initial becomes ready -> single batch Write -> single Resume -> applied!
      await rig.deliver(makeVarsMsg('r-draft', { state: 'ready', initial: { state: 'ready' } }));
      await rig.turn();
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toMatchObject({ writes: { Engine: { k_p: 4.5 } } });
      writeReq.flush({ run_id: 'r-draft', operation: 8, all_queued: true });
      await rig.turn();
      rig.http.expectOne('api/time').flush(timeDecisionAck('r-draft', 'resume', 2));
      await rig.deliver(
        event(
          stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
          'r-draft',
        ),
        {
          type: 'operation',
          run_id: 'r-draft',
          seq: 8,
          state: 'applied',
          done: true,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
          },
        },
      );
      const handle = await startP;
      expect(handle.run_id).toBe('r-draft');
      expect(handle.staged_operation?.seq).toBe(8);
      draft.dispose();
    });

    it('handles WS-before-Ack, same-batch A->B, short Run early end, invalidation during sending callback, abort/close/stop, and start_paused:true staged_operation', async () => {
      // 1. WS arrives BEFORE HTTP Ack + start_paused:true with parameters -> returns staged_operation with 0 Resume POSTs!
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const startP = rig.front.run.start(
          { start_paused: true },
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 6 }, waitUntil: 'ready' },
        );
        const runReq = rig.http.expectOne('api/run');
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-ws-first') },
          event(holdingState(2, 1), 'r-ws-first'),
          makeVarsMsg('r-ws-first', { state: 'ready', initial: { state: 'ready' } }),
        );
        runReq.flush({ instance: 'inst-1', run_id: 'r-ws-first' });
        await rig.turn();
        const wReq = rig.http.expectOne('api/write');
        wReq.flush({ run_id: 'r-ws-first', operation: 12, all_queued: true });
        const handle = await startP;
        expect(handle.run_id).toBe('r-ws-first');
        expect(handle.staged_operation?.seq).toBe(12);
        rig.http.expectNone('api/time');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      // 2. Same-batch A -> B where short run A ends and B replaces it -> rejects with A's ended outcome (never fabricates ready or writes to B)
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', waitUntil: 'ready' })
          .catch((e: unknown) => e as ActionError);
        const runReq = rig.http.expectOne('api/run');
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'running' }, 'r-short-a') },
          event(
            {
              event: 'result',
              ok: true,
              exit_code: 0,
              outcome: 'passed',
              message: 'short run finished',
            },
            'r-short-a',
          ),
          {
            type: 'session',
            session: summary(
              {
                state: 'ended',
                phase: 'ended',
                result: {
                  ok: true,
                  exit_code: 0,
                  outcome: 'passed',
                  message: 'short run finished',
                },
                launcher: {
                  mode: 'cold',
                  pid: 1,
                  running: false,
                  process_alive: false,
                  exit_code: 0,
                  signal: null,
                  silent_s: null,
                },
              },
              'r-short-a',
            ),
          },
          { type: 'session', session: summary({ phase: 'running' }, 'r-next-b') },
        );
        runReq.flush({ instance: 'inst-1', run_id: 'r-short-a' });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'ended',
          outcome: 'unknown',
          detail: { run_id: 'r-short-a' },
        });
        rig.http.expectNone('api/write');
      }

      // 3. Invalidation inside synchronous `sending` subscriber callback -> step0WriteGate blocks physical POST api/write (0 write POSTs)!
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        let droppedOnSending = false;
        const unsub = rig.front.variable('Engine.k_p').subscribe((v) => {
          if (!droppedOnSending && v.write_status.kind === 'sending') {
            droppedOnSending = true;
            rig.socket.fail();
          }
        });
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 7 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-sending-drop' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-sending-drop') },
          event(holdingState(2, 1), 'r-sending-drop'),
          makeVarsMsg('r-sending-drop', { state: 'ready', initial: { state: 'ready' } }),
        );
        const err = await startP;
        unsub();
        expect(droppedOnSending).toBe(true);
        expect(err).toMatchObject({
          outcome: 'unknown',
          detail: { run_id: 'r-sending-drop', stage: 'stage' },
        });
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/time');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      // 4. Abort, close, and stop while waiting for initial.ready -> 0 write POSTs, 0 leaked timers
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 3 }, signal: ac.signal })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-abort' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-abort') },
          event(holdingState(2, 1), 'r-abort'),
          makeVarsMsg('r-abort', { state: 'ready', initial: { state: 'pending' } }),
        );
        await rig.turn();
        ac.abort();
        expect(await startP).toMatchObject({ code: 'aborted', outcome: 'unknown' });
        rig.http.expectNone('api/write');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 3 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-close' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-close') },
          event(holdingState(2, 1), 'r-close'),
          makeVarsMsg('r-close', { state: 'ready', initial: { state: 'pending' } }),
        );
        await rig.turn();
        rig.front.close();
        expect(await startP).toMatchObject({ code: 'closed', outcome: 'unknown' });
        rig.http.expectNone('api/write');
        expect(vi.getTimerCount()).toBeLessThanOrEqual(baselineTimers);
      }

      // 5. Missing `all_queued` field (aggregate status === 'queued' alone is NEVER sufficient!) -> 0 Resume POSTs
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2 } })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-no-allq' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-no-allq') },
          event(holdingState(2, 1), 'r-no-allq'),
          makeVarsMsg('r-no-allq', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        rig.http
          .expectOne('api/write')
          .flush({ run_id: 'r-no-allq', operation: 21, status: 'queued' });
        expect(await startP).toMatchObject({
          code: 'write-not-queued',
          outcome: 'unknown',
          detail: { run_id: 'r-no-allq', stage: 'stage', seq: 21 },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }
    });
  });
});
