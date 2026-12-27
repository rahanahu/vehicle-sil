import { BATCH_MS } from './connection';
import { connectWithTransport } from './front';
import { createLaunchDraft } from './launch-draft';
import { getLowClient } from './front-low';
import { ActionError } from './front-types';
import { HttpError } from './http';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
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
  ANSWER_MS,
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
import { GET_LAST_OPERATION, type InternalQueuedOperation } from './variables';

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
    incarnation: `inc-${name}`,
    connection_id: 1,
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
  const { open, app, track } = useFrontHarness();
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
        wReq.flush({ run_id: 'r-part', operation: 17, all_queued: false });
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
        rig.http.expectOne('api/write').flush({ run_id: 'r-no-allq', operation: 21 });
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

  describe('PR #830 follow-up: order-independent WriteResponse operation_record diagnostics (Finding 2)', () => {
    const twoPeers = () => [
      makePeer('Engine', [makeVar('k_p', { type: 'real', min: 0, max: 10 })]),
      makePeer('Receiver', [makeVar('k_p', { type: 'real', min: 0, max: 10 })]),
    ];

    const partialOpRecord = (seq: number) => ({
      seq,
      state: 'queued',
      done: false,
      peers: {
        Engine: {
          state: 'queued',
          applied_at_ms: null,
          late: false,
          reason: null,
          applied_writes: null,
          failed_write: null,
        },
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

    const fullRejectOpRecord = (seq: number) => ({
      seq,
      state: 'rejected',
      done: true,
      peers: {
        Engine: {
          state: 'rejected',
          applied_at_ms: null,
          late: false,
          reason: 'param locked',
          applied_writes: 0,
          failed_write: 0,
        },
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

    async function stageTwoPeerRun(rig: Awaited<ReturnType<typeof open>>, runId: string) {
      await syncIdle(rig);
      const startP: Promise<ActionError> = rig.front.run
        .start({}, { file: 'sim.yaml', parameters: { 'Engine.k_p': 2, 'Receiver.k_p': 3 } })
        .then(
          () => {
            throw new Error(`expected start for ${runId} to reject`);
          },
          (e: unknown) => e as ActionError,
        );
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: runId });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'waiting' }, runId) },
        event(holdingState(2, 1), runId),
        makeVarsMsg(runId, { state: 'ready', initial: { state: 'ready' }, peers: twoPeers() }),
      );
      await rig.turn();
      return { startP, writeReq: rig.http.expectOne('api/write') };
    }

    it('preserves identical per-ECU partial-receipt diagnostics on both HTTP-first and WS-first arrival', async () => {
      // 1. HTTP-first partial receipt
      let httpFirstErr: ActionError;
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-part-http');
        const opRecord = partialOpRecord(31);
        writeReq.flush({
          run_id: 'r-part-http',
          operation: 31,
          all_queued: false,
          operation_record: opRecord,
        });
        httpFirstErr = await startP;
        expect(httpFirstErr).toMatchObject({
          code: 'write-not-queued',
          outcome: 'unknown',
          detail: { run_id: 'r-part-http', stage: 'stage', seq: 31 },
          operation: {
            run_id: 'r-part-http',
            seq: 31,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
              Receiver: {
                state: 'rejected',
                applied_at_ms: null,
                late: false,
                reason: 'queue full',
                applied_writes: 0,
                failed_write: 0,
              },
            },
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      // 2. WS-first partial receipt
      let wsFirstErr: ActionError;
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-part-ws');
        const opRecord = partialOpRecord(31);
        await rig.deliver({ type: 'operation', run_id: 'r-part-ws', ...opRecord });
        writeReq.flush({
          run_id: 'r-part-ws',
          operation: 31,
          all_queued: false,
          operation_record: opRecord,
        });
        wsFirstErr = await startP;
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      expect({ ...httpFirstErr.operation, run_id: 'X' }).toEqual({
        ...wsFirstErr.operation,
        run_id: 'X',
      });
    });

    it('merges WS and HTTP operation_record monotonically without ever rewinding newer WS state', async () => {
      // 1. WS already progressed to done=true (Engine=applied, Receiver=rejected -> mixed) BEFORE older HTTP reply (Engine=queued, done=false)
      {
        const rig = await open();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-mono-part');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-mono-part',
          seq: 41,
          state: 'mixed',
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
        writeReq.flush({
          run_id: 'r-mono-part',
          operation: 41,
          all_queued: false,
          operation_record: partialOpRecord(41),
        });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'mixed',
          outcome: 'unknown',
          operation: {
            seq: 41,
            state: 'mixed',
            done: true,
            peers: {
              Engine: { state: 'applied', applied_at_ms: 0, applied_writes: 1 },
              Receiver: {
                state: 'rejected',
                reason: 'queue full',
                applied_writes: 0,
                failed_write: 0,
              },
            },
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }

      // 2. All-queued write where WS already delivered done=true applied BEFORE older HTTP operation_record (queued, done=false)
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run.start(
          { start_paused: true },
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 5 }, waitUntil: 'ready' },
        );
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-mono-ok' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-mono-ok') },
          event(holdingState(2, 1), 'r-mono-ok'),
          makeVarsMsg('r-mono-ok', { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        const wReq = rig.http.expectOne('api/write');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-mono-ok',
          seq: 42,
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
        });
        wReq.flush({
          run_id: 'r-mono-ok',
          operation: 42,
          all_queued: true,
          operation_record: {
            seq: 42,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
            },
          },
        });
        const handle = await startP;
        expect(handle.staged_operation?.seq).toBe(42);
        const applied = await handle.staged_operation!.applied();
        expect(applied).toMatchObject({
          seq: 42,
          state: 'applied',
          done: true,
          peers: { Engine: { state: 'applied', applied_at_ms: 0, applied_writes: 1 } },
        });
      }

      // 3. Earlier WS `sent` frame followed by newer HTTP `operation_record` (Engine=queued, Receiver=rejected) upgrades monotonically
      {
        const rig = await open();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-mono-upgrade');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-mono-upgrade',
          seq: 43,
          state: 'sent',
          done: false,
          peers: {
            Engine: {
              state: 'sent',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
            Receiver: {
              state: 'sent',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
          },
        });
        writeReq.flush({
          run_id: 'r-mono-upgrade',
          operation: 43,
          all_queued: false,
          operation_record: partialOpRecord(43),
        });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'write-not-queued',
          operation: {
            seq: 43,
            state: 'queued',
            done: false,
            peers: {
              Engine: { state: 'queued' },
              Receiver: {
                state: 'rejected',
                reason: 'queue full',
                applied_writes: 0,
                failed_write: 0,
              },
            },
          },
        });
        rig.http.expectNone('api/time');
      }

      // 4. WS `queued` + HTTP `disconnected` -> preserves `disconnected` and `reason` (never rewound to `queued`)
      {
        const rig = await open();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-ws-queued-http-disc');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-ws-queued-http-disc',
          seq: 44,
          state: 'sent',
          done: false,
          peers: {
            Engine: {
              state: 'queued',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
            Receiver: {
              state: 'sent',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
          },
        });
        writeReq.flush({
          run_id: 'r-ws-queued-http-disc',
          operation: 44,
          all_queued: false,
          operation_record: {
            seq: 44,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'disconnected',
                applied_at_ms: null,
                late: false,
                reason: 'ECU dropped before step',
                applied_writes: null,
                failed_write: null,
              },
              Receiver: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
            },
          },
        });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'write-not-queued',
          operation: {
            seq: 44,
            state: 'queued',
            done: false,
            peers: {
              Engine: { state: 'disconnected', reason: 'ECU dropped before step' },
              Receiver: { state: 'queued' },
            },
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }

      // 5. Complementary partial peer merges derive coherent top-level `done` and `state`
      {
        // 5a. {Engine: queued, Receiver: sent} + {Engine: sent, Receiver: queued} -> state: 'queued', done: false
        const rig = await open();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-comp-queued');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-comp-queued',
          seq: 45,
          state: 'sent',
          done: false,
          peers: {
            Engine: {
              state: 'queued',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
            Receiver: {
              state: 'sent',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
          },
        });
        writeReq.flush({
          run_id: 'r-comp-queued',
          operation: 45,
          all_queued: false,
          operation_record: {
            seq: 45,
            state: 'sent',
            done: false,
            peers: {
              Engine: {
                state: 'sent',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
              Receiver: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
            },
          },
        });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'write-not-queued',
          operation: {
            seq: 45,
            state: 'queued',
            done: false,
            peers: {
              Engine: { state: 'queued' },
              Receiver: { state: 'queued' },
            },
          },
        });
        rig.http.expectNone('api/time');
      }

      {
        // 5b. {Engine: applied, Receiver: queued} + {Engine: queued, Receiver: rejected} -> done: true, state: 'mixed' (rejected via failedWriteError)
        const rig = await open();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-comp-mixed');
        await rig.deliver({
          type: 'operation',
          run_id: 'r-comp-mixed',
          seq: 46,
          state: 'queued',
          done: false,
          peers: {
            Engine: {
              state: 'applied',
              applied_at_ms: 0,
              late: false,
              reason: null,
              applied_writes: 1,
              failed_write: null,
            },
            Receiver: {
              state: 'queued',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
          },
        });
        writeReq.flush({
          run_id: 'r-comp-mixed',
          operation: 46,
          all_queued: false,
          operation_record: {
            seq: 46,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
              Receiver: {
                state: 'rejected',
                applied_at_ms: null,
                late: false,
                reason: 'queue full',
                applied_writes: 0,
                failed_write: 0,
              },
            },
          },
        });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'mixed',
          outcome: 'unknown',
          operation: {
            seq: 46,
            state: 'mixed',
            done: true,
            peers: {
              Engine: { state: 'applied', applied_at_ms: 0, applied_writes: 1 },
              Receiver: {
                state: 'rejected',
                reason: 'queue full',
                applied_writes: 0,
                failed_write: 0,
              },
            },
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }
    });

    it('handles full rejection (HTTP-first & WS-first), lost HTTP reply, evicted operation_record, and all_queued=true + operation_record', async () => {
      // 1. Full rejection HTTP-first and WS-first produce identical diagnostics, 0 Resume, 0 stop
      const runFullReject = async (order: 'http-first' | 'ws-first') => {
        const rig = await open();
        const runId = `r-fullrej-${order}`;
        const { startP, writeReq } = await stageTwoPeerRun(rig, runId);
        const rec = fullRejectOpRecord(51);
        if (order === 'ws-first') {
          await rig.deliver({ type: 'operation', run_id: runId, ...rec });
        }
        writeReq.flush({
          run_id: runId,
          operation: 51,
          all_queued: false,
          operation_record: rec,
        });
        const err = await startP;
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        return err;
      };
      const rejHttp = await runFullReject('http-first');
      const rejWs = await runFullReject('ws-first');
      expect(rejHttp).toMatchObject({
        code: 'rejected',
        outcome: 'unknown',
        operation: {
          seq: 51,
          state: 'rejected',
          done: true,
          peers: {
            Engine: {
              state: 'rejected',
              reason: 'param locked',
              applied_writes: 0,
              failed_write: 0,
            },
            Receiver: {
              state: 'rejected',
              reason: 'queue full',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        },
      });
      expect({ ...rejHttp.operation, run_id: 'X' }).toEqual({ ...rejWs.operation, run_id: 'X' });

      // 2. Lost HTTP reply (transport error) -> no-answer, 0 Resume, no fabricated confirmation
      {
        const rig = await open();
        const { startP, writeReq } = await stageTwoPeerRun(rig, 'r-lost-http');
        writeReq.fail(new HttpError(0, 'network error', null));
        const err = await startP;
        expect(err).toMatchObject({
          code: 'no-answer',
          outcome: 'unknown',
          detail: { run_id: 'r-lost-http', stage: 'stage' },
          operation: null,
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }

      // 3. Evicted operation_record (omitted and absent from WS) or mismatched seq -> unknown with peers:{}, 0 Resume, no fabricated confirmation
      for (const extra of [{}, { operation_record: { ...partialOpRecord(999), seq: 999 } }]) {
        const rig = await open();
        const runId = 'operation_record' in extra ? 'r-bad-seq' : 'r-evicted';
        const { startP, writeReq } = await stageTwoPeerRun(rig, runId);
        writeReq.flush({ run_id: runId, operation: 52, all_queued: false, ...extra });
        const err = await startP;
        expect(err).toMatchObject({
          code: 'write-not-queued',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'stage', seq: 52 },
          operation: {
            run_id: runId,
            seq: 52,
            state: 'unknown',
            done: false,
            peers: {},
          },
        });
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
      }

      // 4. All queued (all_queued: true + valid seq + operation_record) -> succeeds cleanly through Resume + apply
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run.start(
          {},
          { file: 'sim.yaml', parameters: { 'Engine.k_p': 2, 'Receiver.k_p': 3 } },
        );
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-allq-rec' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-allq-rec') },
          event(holdingState(2, 1), 'r-allq-rec'),
          makeVarsMsg('r-allq-rec', {
            state: 'ready',
            initial: { state: 'ready' },
            peers: twoPeers(),
          }),
        );
        await rig.turn();
        rig.http.expectOne('api/write').flush({
          run_id: 'r-allq-rec',
          operation: 53,
          all_queued: true,
          operation_record: {
            seq: 53,
            state: 'queued',
            done: false,
            peers: {
              Engine: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
              Receiver: {
                state: 'queued',
                applied_at_ms: null,
                late: false,
                reason: null,
                applied_writes: null,
                failed_write: null,
              },
            },
          },
        });
        await rig.turn();
        rig.http.expectOne('api/time').flush(timeDecisionAck('r-allq-rec', 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            'r-allq-rec',
          ),
          {
            type: 'operation',
            run_id: 'r-allq-rec',
            seq: 53,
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
              Receiver: {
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
        expect(handle.run_id).toBe('r-allq-rec');
        expect(handle.staged_operation?.seq).toBe(53);
      }
    });
  });

  describe('PR #830 follow-up: parameterized start absolute deadline on accepted and ready (Finding 3)', () => {
    function spySignalListeners(ac: AbortController) {
      let added = 0;
      let removed = 0;
      const origAdd = ac.signal.addEventListener.bind(ac.signal);
      const origRemove = ac.signal.removeEventListener.bind(ac.signal);
      ac.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
        added += 1;
        return origAdd(...args);
      }) as AbortSignal['addEventListener'];
      ac.signal.removeEventListener = ((
        ...args: Parameters<AbortSignal['removeEventListener']>
      ) => {
        removed += 1;
        return origRemove(...args);
      }) as AbortSignal['removeEventListener'];
      return () => ({ added, removed });
    }

    async function advanceToResumeSent(
      rig: Awaited<ReturnType<typeof open>>,
      runId: string,
      opts: { waitUntil: 'accepted' | 'ready'; timeoutMs: number; signal?: AbortSignal },
    ) {
      await syncIdle(rig);
      const t0 = Date.now();
      const startP = rig.front.run.start(
        {},
        {
          file: 'sim.yaml',
          parameters: { 'Engine.k_p': 3 },
          timeoutMs: opts.timeoutMs,
          waitUntil: opts.waitUntil,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );
      rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: runId });
      await rig.deliver(
        { type: 'session', session: summary({ phase: 'waiting' }, runId) },
        event(holdingState(2, 1), runId),
        makeVarsMsg(runId, { state: 'ready', initial: { state: 'ready' } }),
      );
      await rig.turn();
      rig.http.expectOne('api/write').flush({
        run_id: runId,
        operation: 71,
        all_queued: true,
        operation_record: {
          seq: 71,
          state: 'queued',
          done: false,
          peers: {
            Engine: {
              state: 'queued',
              applied_at_ms: null,
              late: false,
              reason: null,
              applied_writes: null,
              failed_write: null,
            },
          },
        },
      });
      await rig.turn();
      const resumeReq = rig.http.expectOne('api/time');
      return { t0, startP, resumeReq };
    }

    const appliedOpMsg = (runId: string, seq = 71) => ({
      type: 'operation' as const,
      run_id: runId,
      seq,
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
    });

    it.each(['accepted', 'ready'] as const)(
      'enforces absolute deadline before Resume response and after Resume response (before applied) on waitUntil=%s',
      async (waitUntil) => {
        // 1. Deadline exceeded BEFORE Resume response -> timeout, resume_outcome: 'unknown' (never 'refused'), 0 leaked timers/listeners
        {
          const rig = await open();
          const baselineTimers = vi.getTimerCount();
          const ac = new AbortController();
          const counts = spySignalListeners(ac);
          const { startP } = await advanceToResumeSent(rig, `r-dl-pre-res-${waitUntil}`, {
            waitUntil,
            timeoutMs: 500,
            signal: ac.signal,
          });
          const caught = startP.catch((e: unknown) => e as ActionError);
          await vi.advanceTimersByTimeAsync(500);
          const err = await caught;
          expect(err).toMatchObject({
            code: 'timeout',
            outcome: 'unknown',
            detail: {
              run_id: `r-dl-pre-res-${waitUntil}`,
              stage: 'resume',
              seq: 71,
              resume_outcome: 'unknown',
              apply_outcome: 'unknown',
            },
            operation: { seq: 71, state: 'queued', peers: { Engine: { state: 'queued' } } },
          });
          rig.http.expectNone('api/time');
          rig.http.expectNone('api/stop-session');
          expect(vi.getTimerCount()).toBe(baselineTimers);
          expect(counts().removed).toBe(counts().added);
        }

        // 2. Deadline exceeded AFTER Resume response, BEFORE applied (even while simMs keeps advancing / watchdog liveness resets!)
        {
          const rig = await open();
          const baselineTimers = vi.getTimerCount();
          const ac = new AbortController();
          const counts = spySignalListeners(ac);
          const runId = `r-dl-post-res-${waitUntil}`;
          const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
            waitUntil,
            timeoutMs: 500,
            signal: ac.signal,
          });
          const caught = startP.catch((e: unknown) => e as ActionError);
          await vi.advanceTimersByTimeAsync(150);
          resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
          await rig.deliver(
            event(
              stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
              runId,
            ),
          );
          // Advance simMs midway (which resets queued.applied()'s liveness watchdog!) and pass absolute 500ms deadline
          await vi.advanceTimersByTimeAsync(200);
          await rig.deliver(event({ event: 'time', sim_ms: 10 }, runId));
          await vi.advanceTimersByTimeAsync(200);
          const err = await caught;
          expect(err).toMatchObject({
            code: 'timeout',
            outcome: 'unknown',
            detail: {
              run_id: runId,
              stage: 'apply',
              seq: 71,
              resume_outcome: 'sent',
              apply_outcome: 'timeout',
            },
            operation: { seq: 71, state: 'queued', peers: { Engine: { state: 'queued' } } },
          });
          rig.http.expectNone('api/time');
          rig.http.expectNone('api/stop-session');
          expect(vi.getTimerCount()).toBe(baselineTimers);
          expect(counts().removed).toBe(counts().added);
        }
      },
    );

    it.each(['accepted', 'ready'] as const)(
      'rejects with timeout (preserving applied op and resume_outcome=sent) when event-loop stall pushes Resume or applied resolution past deadline on waitUntil=%s',
      async (waitUntil) => {
        // 1. applied arrives, then event-loop stall pushes Resume response past 500ms (Promise beats timer!)
        {
          const rig = await open();
          const baselineTimers = vi.getTimerCount();
          const runId = `r-stall-res-${waitUntil}`;
          const { t0, startP, resumeReq } = await advanceToResumeSent(rig, runId, {
            waitUntil,
            timeoutMs: 500,
          });
          const caught = startP.catch((e: unknown) => e as ActionError);
          await rig.deliver(
            event(
              stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
              runId,
            ),
            appliedOpMsg(runId, 71),
          );
          vi.setSystemTime(t0 + 600);
          resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
          const err = await caught;
          expect(err).toMatchObject({
            code: 'timeout',
            outcome: 'unknown',
            detail: {
              run_id: runId,
              stage: 'resume',
              seq: 71,
              resume_outcome: 'sent',
              apply_outcome: 'applied',
            },
            operation: {
              seq: 71,
              state: 'applied',
              done: true,
              peers: { Engine: { state: 'applied', applied_at_ms: 0, applied_writes: 1 } },
            },
          });
          rig.http.expectNone('api/time');
          rig.http.expectNone('api/stop-session');
          expect(vi.getTimerCount()).toBe(baselineTimers);
        }

        // 2. Resume resolves before deadline, then event-loop stall pushes applied notification past 500ms (Promise beats timer!)
        {
          const rig = await open();
          const baselineTimers = vi.getTimerCount();
          const runId = `r-stall-apply-${waitUntil}`;
          const { t0, startP, resumeReq } = await advanceToResumeSent(rig, runId, {
            waitUntil,
            timeoutMs: 500,
          });
          const caught = startP.catch((e: unknown) => e as ActionError);
          resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
          await rig.deliver(
            event(
              stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
              runId,
            ),
          );
          await rig.turn();
          vi.setSystemTime(t0 + 600);
          await rig.deliver(appliedOpMsg(runId, 71));
          const err = await caught;
          expect(err).toMatchObject({
            code: 'timeout',
            outcome: 'unknown',
            detail: {
              run_id: runId,
              stage: 'apply',
              seq: 71,
              resume_outcome: 'sent',
              apply_outcome: 'applied',
            },
            operation: {
              seq: 71,
              state: 'applied',
              done: true,
              peers: { Engine: { state: 'applied', applied_at_ms: 0, applied_writes: 1 } },
            },
          });
          rig.http.expectNone('api/time');
          rig.http.expectNone('api/stop-session');
          expect(vi.getTimerCount()).toBe(baselineTimers);
        }
      },
    );

    it('succeeds just before deadline on both accepted and ready (and accepted allows quick post-apply run completion without applying ready active-run checks)', async () => {
      for (const waitUntil of ['accepted', 'ready'] as const) {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const runId = `r-just-in-time-${waitUntil}`;
        const { t0, startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil,
          timeoutMs: 500,
        });
        const rem = t0 + 500 - Date.now();
        await vi.advanceTimersByTimeAsync(Math.max(1, rem - 50));
        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
          appliedOpMsg(runId, 71),
        );
        const handle = await startP;
        expect(handle.run_id).toBe(runId);
        expect(handle.staged_operation?.seq).toBe(71);
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }

      // Parameterized `accepted` start where run ends quickly right after `applied` within deadline -> succeeds!
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const runId = 'r-quick-end-accepted';
        const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'accepted',
          timeoutMs: 500,
        });
        await vi.advanceTimersByTimeAsync(100);
        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
        );
        await rig.turn();
        await rig.deliver(appliedOpMsg(runId, 71), {
          type: 'session',
          session: summary(
            {
              state: 'ended',
              phase: 'ended',
              result: { ok: true, exit_code: 0, outcome: 'passed', message: 'quick run done' },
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
            runId,
          ),
        });
        const handle = await startP;
        expect(handle.run_id).toBe(runId);
        expect(vi.getTimerCount()).toBe(baselineTimers);
      }
    });

    it('handles abort and close races around Resume/applied without recording failure or leaking timers/listeners, and preserves non-parameter accepted early return', async () => {
      // 1. Abort while waiting for applied after Resume -> code:'aborted', not recorded, 0 leaked timers/listeners
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const runId = 'r-abort-apply';
        const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'accepted',
          timeoutMs: 500,
          signal: ac.signal,
        });
        const caught = startP.catch((e: unknown) => e as ActionError);
        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
        );
        await rig.turn();
        ac.abort();
        const err = await caught;
        expect(err).toMatchObject({
          code: 'aborted',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'apply', seq: 71, resume_outcome: 'sent' },
        });
        expect(rig.front.status.get().problem).toBeNull();
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
      }

      // 1b. Abort while Resume is still in flight (after dispatch) -> code:'aborted', resume_outcome:'unknown' (never 'refused'), 0 leaked timers/listeners
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const runId = 'r-abort-resume';
        const { startP } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'accepted',
          timeoutMs: 500,
          signal: ac.signal,
        });
        const caught = startP.catch((e: unknown) => e as ActionError);
        ac.abort();
        const err = await caught;
        expect(err).toMatchObject({
          code: 'aborted',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'resume', seq: 71, resume_outcome: 'unknown' },
        });
        expect(rig.front.status.get().problem).toBeNull();
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
      }

      // 2. close() while waiting for applied after Resume -> code:'closed', not recorded, 0 leaked timers
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const runId = 'r-close-apply';
        const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'accepted',
          timeoutMs: 500,
        });
        const caught = startP.catch((e: unknown) => e as ActionError);
        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
        );
        await rig.turn();
        rig.front.close();
        const err = await caught;
        expect(err).toMatchObject({
          code: 'closed',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'apply', seq: 71, resume_outcome: 'sent' },
        });
        expect(rig.front.status.get().problem?.code).not.toBe('closed');
        expect(vi.getTimerCount()).toBeLessThanOrEqual(baselineTimers);
      }

      // 3. Non-parameter `accepted` start preserves early return (manual participant / initial still pending)
      {
        const rig = await open();
        await syncIdle(rig);
        const startP = rig.front.run.start(
          { manual: ['Driver'] },
          { file: 'sim.yaml', waitUntil: 'accepted', timeoutMs: 500 },
        );
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-nonparam-acc' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-nonparam-acc') },
          makeVarsMsg('r-nonparam-acc', { state: 'connecting', initial: { state: 'pending' } }),
        );
        const handle = await startP;
        expect(handle.run_id).toBe('r-nonparam-acc');
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/time');
      }
    });

    function expectActionError(value: unknown): ActionError {
      expect(value).toBeInstanceOf(ActionError);
      return value as ActionError;
    }

    function spyWaitFreshStartSubs(rig: Awaited<ReturnType<typeof open>>) {
      const low = getLowClient(rig.front);
      const targets = [
        rig.front.status,
        rig.front.clock,
        low.session.session,
        low.variables.state,
        low.run.currentStopping,
      ] as unknown as { subscribe: (...args: unknown[]) => () => void }[];
      let added = 0;
      let removed = 0;
      const restores: (() => void)[] = [];
      for (const target of targets) {
        const orig = target.subscribe.bind(target);
        target.subscribe = (...args: unknown[]) => {
          added += 1;
          const off = orig(...args);
          let unsubbed = false;
          return () => {
            if (!unsubbed) {
              unsubbed = true;
              removed += 1;
            }
            off();
          };
        };
        restores.push(() => {
          target.subscribe = orig;
        });
      }
      return {
        counts: () => ({ added, removed }),
        restore: () => {
          for (const restore of restores) restore();
        },
      };
    }

    it('preserves confirmed applied diagnostics when waitFreshStart fails after applied on same-batch Run end', async () => {
      const expectedApplied = (runId: string, seq = 71) => ({
        run_id: runId,
        seq,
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
      });

      const endedSessionMsg = (runId: string, okResult: boolean) => ({
        type: 'session' as const,
        session: summary(
          {
            state: 'ended',
            phase: 'ended',
            result: okResult
              ? { ok: true, exit_code: 0, outcome: 'passed', message: 'quick run ended cleanly' }
              : { ok: false, exit_code: 1, outcome: 'failed', message: 'ecu exited with error' },
            launcher: {
              mode: 'cold',
              pid: 1,
              running: false,
              process_alive: false,
              exit_code: okResult ? 0 : 1,
              signal: null,
              silent_s: null,
            },
          },
          runId,
        ),
      });

      // Same-batch applied + Run end (both ok:true -> 'ended' and ok:false -> 'run-failed', in both orders)
      for (const okResult of [true, false] as const) {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const subs = spyWaitFreshStartSubs(rig);
        const runId = okResult ? 'r-fup2-same-batch-ended' : 'r-fup2-same-batch-failed';
        const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'ready',
          timeoutMs: 500,
          signal: ac.signal,
        });
        const caught = startP.catch((e: unknown) => e as ActionError);
        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
        );
        await rig.turn();

        // Deliver confirmed `applied` and terminal Run end in the exact same WS batch.
        if (okResult) {
          await rig.deliver(appliedOpMsg(runId, 71), endedSessionMsg(runId, okResult));
        } else {
          await rig.deliver(endedSessionMsg(runId, okResult), appliedOpMsg(runId, 71));
        }

        const err = expectActionError(await caught);
        subs.restore();
        expect(err).toMatchObject({
          code: okResult ? 'ended' : 'run-failed',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'ready', seq: 71 },
        });
        expect(err.operation).toEqual(expectedApplied(runId, 71));
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }
    });

    it('preserves confirmed applied diagnostics when waitFreshStart fails after applied on same-batch initial.failed (connection-changed)', async () => {
      const rig = await open();
      const baselineTimers = vi.getTimerCount();
      const ac = new AbortController();
      const counts = spySignalListeners(ac);
      const subs = spyWaitFreshStartSubs(rig);
      const runId = 'r-fup2-same-batch-conn-changed';
      const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
        waitUntil: 'ready',
        timeoutMs: 500,
        signal: ac.signal,
      });
      const caught = startP.catch((e: unknown) => e as ActionError);
      resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
      await rig.deliver(
        event(
          stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
          runId,
        ),
      );
      await rig.turn();

      // Deliver confirmed `applied` and `initial.failed` (`connection-changed`) in the same WS batch.
      await rig.deliver(
        appliedOpMsg(runId, 71),
        makeVarsMsg(runId, {
          state: 'ready',
          initial: {
            state: 'failed',
            code: 'connection-changed',
            peer: 'Engine',
            reason: 'Engine reconnected during start',
          },
        }),
      );

      const err = expectActionError(await caught);
      subs.restore();
      expect(err).toMatchObject({
        code: 'not-ready',
        outcome: 'unknown',
        detail: {
          run_id: runId,
          stage: 'ready',
          seq: 71,
          initial_code: 'connection-changed',
          peer: 'Engine',
        },
      });
      expect(err.operation).toEqual({
        run_id: runId,
        seq: 71,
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
      });
      rig.http.expectNone('api/time');
      rig.http.expectNone('api/stop-session');
      expect(vi.getTimerCount()).toBe(baselineTimers);
      expect(counts().removed).toBe(counts().added);
      expect(subs.counts().removed).toBe(subs.counts().added);
    });

    it('preserves confirmed applied diagnostics on timeout, abort, and close during final ready wait after applied', async () => {
      const expectedApplied = (runId: string, seq = 71) => ({
        run_id: runId,
        seq,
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
      });

      const enterFinalReadyWaitAfterApplied = async (
        rig: Awaited<ReturnType<typeof open>>,
        runId: string,
        signal?: AbortSignal,
      ) => {
        const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'ready',
          timeoutMs: 500,
          ...(signal ? { signal } : {}),
        });
        const caught = startP.catch((e: unknown) => e as ActionError);
        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        // Hold run in 'waiting' (not yet 'running' or 'paused') while confirming `applied`,
        // so start completes `appliedPromise` and actively blocks in final `waitFreshStart('normal-ready')`.
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'waiting', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
          appliedOpMsg(runId, 71),
        );
        await rig.turn();
        return { caught };
      };

      // 1. Timeout during final ready wait after applied
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const subs = spyWaitFreshStartSubs(rig);
        const runId = 'r-fup2-ready-timeout';
        const { caught } = await enterFinalReadyWaitAfterApplied(rig, runId, ac.signal);

        await vi.advanceTimersByTimeAsync(500);
        const err = expectActionError(await caught);
        subs.restore();
        expect(err).toMatchObject({
          code: 'timeout',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'ready', seq: 71 },
        });
        expect(err.operation).toEqual(expectedApplied(runId, 71));
        rig.http.expectNone('api/time');
        rig.http.expectNone('api/stop-session');
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }

      // 2. Abort during final ready wait after applied
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const subs = spyWaitFreshStartSubs(rig);
        const runId = 'r-fup2-ready-abort';
        const { caught } = await enterFinalReadyWaitAfterApplied(rig, runId, ac.signal);

        ac.abort();
        const err = expectActionError(await caught);
        subs.restore();
        expect(err).toMatchObject({
          code: 'aborted',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'ready', seq: 71 },
        });
        expect(err.operation).toEqual(expectedApplied(runId, 71));
        expect(rig.front.status.get().problem).toBeNull();
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }

      // 3. Close during final ready wait after applied
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const subs = spyWaitFreshStartSubs(rig);
        const runId = 'r-fup2-ready-close';
        const { caught } = await enterFinalReadyWaitAfterApplied(rig, runId);

        rig.front.close();
        const err = expectActionError(await caught);
        subs.restore();
        expect(err).toMatchObject({
          code: 'closed',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'ready', seq: 71 },
        });
        expect(err.operation).toEqual(expectedApplied(runId, 71));
        expect(rig.front.status.get().problem?.code).not.toBe('closed');
        expect(vi.getTimerCount()).toBeLessThanOrEqual(baselineTimers);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }
    });

    it('keeps unconfirmed or mismatched/absent operations as unknown without leaking another run or operation result', async () => {
      // 1. keepPaused + waitUntil:'ready' with unconfirmed operation (no operation_record / no peer result),
      //    after a previous run had seq 71 applied -> stays unknown (never guesses success or leaks prior run).
      {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const subs = spyWaitFreshStartSubs(rig);

        // Prior run applies seq 71, then ends cleanly.
        const { startP: prevP, resumeReq: prevRes } = await advanceToResumeSent(
          rig,
          'r-fup2-prev',
          {
            waitUntil: 'ready',
            timeoutMs: 500,
          },
        );
        prevRes.flush(timeDecisionAck('r-fup2-prev', 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
            'r-fup2-prev',
          ),
          appliedOpMsg('r-fup2-prev', 71),
        );
        await prevP;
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
            'r-fup2-prev',
          ),
        });

        // New paused start with parameters gets seq 71 with NO operation_record (unconfirmed),
        // then initial.failed arrives before completion -> MUST remain unknown (never leak r-fup2-prev).
        const runId = 'r-fup2-unconfirmed';
        const startP = rig.front.run
          .start(
            { start_paused: true },
            {
              file: 'sim.yaml',
              parameters: { 'Engine.k_p': 3 },
              waitUntil: 'ready',
              timeoutMs: 500,
              signal: ac.signal,
            },
          )
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: runId });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, runId) },
          event(holdingState(2, 1), runId),
          makeVarsMsg(runId, { state: 'ready', initial: { state: 'ready' } }),
        );
        await rig.turn();
        const wReq = rig.http.expectOne('api/write');
        await rig.deliver(
          makeVarsMsg(runId, {
            state: 'ready',
            initial: {
              state: 'failed',
              code: 'connection-changed',
              peer: 'Engine',
              reason: 'Engine disconnected while paused',
            },
          }),
        );
        wReq.flush({ run_id: runId, operation: 71, all_queued: true });

        const err = expectActionError(await startP);
        subs.restore();
        expect(err).toMatchObject({
          code: 'not-ready',
          outcome: 'unknown',
          detail: {
            run_id: runId,
            stage: 'wait-paused',
            seq: 71,
            initial_code: 'connection-changed',
          },
        });
        expect(err.operation).toEqual({
          run_id: runId,
          seq: 71,
          state: 'unknown',
          done: false,
          peers: {},
        });
        rig.http.expectNone('api/time');
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }

      // 2. Defensive readLatestOperation validation in waitFreshStart: absent GET_LAST_OPERATION,
      //    mismatched run_id, and mismatched seq MUST fall back to unknownOperationView(runId, seq).
      for (const mode of ['absent', 'wrong-run', 'wrong-seq'] as const) {
        const rig = await open();
        const baselineTimers = vi.getTimerCount();
        const ac = new AbortController();
        const counts = spySignalListeners(ac);
        const subs = spyWaitFreshStartSubs(rig);
        const runId = `r-fup2-guard-${mode}`;
        const { startP, resumeReq } = await advanceToResumeSent(rig, runId, {
          waitUntil: 'ready',
          timeoutMs: 500,
          signal: ac.signal,
        });
        const caught = startP.catch((e: unknown) => e as ActionError);
        const attached = rig.front.run.attach({ instance: 'inst-1', run_id: runId });
        const stagedOp = attached.staged_operation as unknown as Record<PropertyKey, unknown>;
        expect(stagedOp).not.toBeNull();

        resumeReq.flush(timeDecisionAck(runId, 'resume', 2));
        await rig.deliver(
          event(
            stateEvent(3, { phase: 'waiting', paused: false, holding: false, time_epoch: 2 }),
            runId,
          ),
          appliedOpMsg(runId, 71),
        );
        await rig.turn();

        if (mode === 'absent') {
          delete stagedOp[GET_LAST_OPERATION];
        } else if (mode === 'wrong-run') {
          Object.defineProperty(stagedOp, GET_LAST_OPERATION, {
            value: () => ({
              run_id: 'r-other-run',
              seq: 71,
              state: 'applied',
              done: true,
              peers: { Engine: { state: 'applied', applied_at_ms: 0, late: false, reason: null } },
            }),
            configurable: true,
          });
        } else {
          Object.defineProperty(stagedOp, GET_LAST_OPERATION, {
            value: () => ({
              run_id: runId,
              seq: 999,
              state: 'applied',
              done: true,
              peers: { Engine: { state: 'applied', applied_at_ms: 0, late: false, reason: null } },
            }),
            configurable: true,
          });
        }

        await vi.advanceTimersByTimeAsync(500);
        const err = expectActionError(await caught);
        subs.restore();
        expect(err).toMatchObject({
          code: 'timeout',
          outcome: 'unknown',
          detail: { run_id: runId, stage: 'ready', seq: 71 },
        });
        expect(err.operation).toEqual({
          run_id: runId,
          seq: 71,
          state: 'unknown',
          done: false,
          peers: {},
        });
        expect((stagedOp as unknown as InternalQueuedOperation).seq).toBe(71);
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(counts().removed).toBe(counts().added);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }

      // 3. Non-parameter ready failure still has operation: null and no seq in detail.
      {
        const rig = await open();
        await syncIdle(rig);
        const baselineTimers = vi.getTimerCount();
        const subs = spyWaitFreshStartSubs(rig);
        const startP = rig.front.run
          .start({}, { file: 'sim.yaml', waitUntil: 'ready', timeoutMs: 500 })
          .catch((e: unknown) => e as ActionError);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-fup2-noparam-fail' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'running' }, 'r-fup2-noparam-fail') },
          event(
            stateEvent(1, { phase: 'running', paused: false, holding: false }),
            'r-fup2-noparam-fail',
          ),
          makeVarsMsg('r-fup2-noparam-fail', {
            state: 'ready',
            initial: {
              state: 'failed',
              code: 'connection-changed',
              peer: 'Engine',
              reason: 'Engine reconnected',
            },
          }),
        );
        const err = expectActionError(await startP);
        subs.restore();
        expect(err.code).toBe('not-ready');
        expect(err.operation).toBeNull();
        expect(err.detail).not.toHaveProperty('seq');
        expect(vi.getTimerCount()).toBe(baselineTimers);
        expect(subs.counts().removed).toBe(subs.counts().added);
      }
    });
  });

  describe('X5: U08 real-run validation, enum range, interruptions, and U09 start_paused', () => {
    const expectActionError = (value: unknown): ActionError => {
      expect(value).toBeInstanceOf(ActionError);
      return value as ActionError;
    };

    const checkResp = (
      file: string,
      variant: string | undefined,
      vars: { name: string; causality: string; type?: string }[],
    ) => ({
      check: {
        vehicle_sil_check: 2,
        file,
        ...(variant !== undefined ? { variant } : {}),
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        participants: [
          {
            name: 'Engine',
            required: true,
            enabled: true,
            step_ms: 10,
            status: 'ok',
            variables: vars.map((v) => ({
              name: v.name,
              type: v.type ?? 'real',
              causality: v.causality,
              builtin: false,
            })),
          },
        ],
        networks: [],
        findings: [],
      },
    });

    const enumPeers = (
      min: number | null = 0,
      max: number | null = 1,
      extraItems: readonly { name: string; value: number }[] = [],
    ) => [
      makePeer('E', [
        makeVar('gain', { type: 'integer', min: 0, max: 100 }),
        makeVar('mode', {
          type: 'enum',
          min,
          max,
          enum: [
            { name: 'Off', value: 0 },
            { name: 'Auto', value: 1 },
            { name: 'Boost', value: 2 },
            ...extraItems,
          ],
        }),
      ]),
    ];

    it('U08: delivers valid parameters when same file+variant changed input -> parameter across stale, late, absent, and fresh check (Record & Array)', async () => {
      type Mode = 'stale-check' | 'late-check' | 'no-check' | 'fresh-check';
      const modes: readonly Mode[] = ['stale-check', 'late-check', 'no-check', 'fresh-check'];
      for (const mode of modes) {
        for (const asArray of [false, true]) {
          for (const keepPaused of [true, false]) {
            const rig = await open();
            await syncIdle(rig);
            let lateCheckReq: ReturnType<typeof rig.http.expectOne> | null = null;
            let lateCheckP: Promise<unknown> | null = null;

            if (mode === 'stale-check') {
              const p = rig.front.check({ variant: 'winter' }, { file: 'sim.yaml' });
              rig.http.expectOne('api/check').flush(
                checkResp('sim.yaml', 'winter', [
                  { name: 'gain', causality: 'parameter' },
                  { name: 'throttle', causality: 'input' },
                ]),
              );
              await p;
            } else if (mode === 'late-check') {
              lateCheckP = rig.front.check({ variant: 'winter' }, { file: 'sim.yaml' });
              lateCheckReq = rig.http.expectOne('api/check');
            } else if (mode === 'fresh-check') {
              const p = rig.front.check({ variant: 'winter' }, { file: 'sim.yaml', fresh: true });
              rig.http.expectOne('api/check').flush(
                checkResp('sim.yaml', 'winter', [
                  { name: 'gain', causality: 'parameter' },
                  { name: 'throttle', causality: 'parameter' },
                ]),
              );
              await p;
            }

            const checksBeforeStart = rig.http.requests.filter(
              (r) => r.request.path === 'api/check',
            ).length;
            const parameters = asArray
              ? [
                  { peer: 'Engine', name: 'gain', value: 7 },
                  { variable: 'Engine.throttle', value: 42 },
                ]
              : { 'Engine.gain': 7, 'Engine.throttle': 42 };
            const startP = rig.front.run.start(
              { variant: 'winter', start_paused: keepPaused },
              { file: 'sim.yaml', parameters },
            );

            // Direct start issues 0 implicit api/check and 1 POST api/run.
            expect(rig.http.requests.filter((r) => r.request.path === 'api/check').length).toBe(
              checksBeforeStart,
            );
            const runReq = rig.http.expectOne('api/run');
            expect(runReq.request.body).toMatchObject({
              file: 'sim.yaml',
              variant: 'winter',
              start_paused: true,
              requires_step0: true,
            });
            runReq.flush({ instance: 'inst-1', run_id: 'r-1' });

            if (lateCheckReq) {
              // Late stale check response saying throttle is 'input' arrives mid-start.
              lateCheckReq.flush(
                checkResp('sim.yaml', 'winter', [
                  { name: 'gain', causality: 'parameter' },
                  { name: 'throttle', causality: 'input' },
                ]),
              );
              await lateCheckP;
            }

            await rig.deliver(
              { type: 'session', session: summary({ phase: 'waiting' }, 'r-1') },
              event(holdingState(2, 1), 'r-1'),
              makeVarsMsg('r-1', {
                peers: [
                  makePeer('Engine', [
                    makeVar('gain', { type: 'integer', role: 'parameter', writable: true }),
                    makeVar('throttle', { type: 'real', role: 'parameter', writable: true }),
                  ]),
                ],
              }),
            );
            await rig.turn();

            const writeReq = rig.http.expectOne('api/write');
            expect(writeReq.request.body).toMatchObject({
              run_id: 'r-1',
              writes: { Engine: { gain: 7, throttle: 42 } },
            });
            writeReq.flush({ run_id: 'r-1', operation: 1, all_queued: true });
            await rig.turn();

            if (keepPaused) {
              rig.http.expectNone('api/time');
              const handle = await startP;
              expect(handle.run_id).toBe('r-1');
              expect(handle.status.get().state).toBe('paused');
            } else {
              const resumeReq = rig.http.expectOne('api/time');
              expect(resumeReq.request.body).toMatchObject({ command: 'resume', run_id: 'r-1' });
              resumeReq.flush(timeDecisionAck('r-1', 'resume', 2));
              await rig.deliver(
                event(
                  stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
                  'r-1',
                ),
                {
                  type: 'operation',
                  run_id: 'r-1',
                  seq: 1,
                  state: 'applied',
                  done: true,
                  peers: {
                    Engine: {
                      state: 'applied',
                      applied_at_ms: 0,
                      late: false,
                      reason: null,
                      applied_writes: 2,
                      failed_write: null,
                    },
                  },
                },
              );
              const handle = await startP;
              expect(handle.run_id).toBe('r-1');
              expect(await handle.staged_operation?.applied()).toMatchObject({
                seq: 1,
                state: 'applied',
              });
            }
            rig.http.verify();
          }
        }
      }
    });

    it('U08: rejects invalid 2nd parameter across all 7 categories with 1 start, 0 writes, 0 resume, preserving held run until manual stop -> restart', async () => {
      const cases: {
        label: string;
        params: Record<string, number | boolean | string>;
        peers: Record<string, unknown>[];
        code: string;
      }[] = [
        {
          label: 'ineligible peer',
          params: { 'Engine.gain': 7, 'Aux.bias': 1 },
          peers: [
            makePeer('Engine', [makeVar('gain', { type: 'integer' })]),
            makePeer('Aux', [makeVar('bias', { type: 'integer' })], { step0_eligible: false }),
          ],
          code: 'not-step0-target',
        },
        {
          label: 'missing variable',
          params: { 'Engine.gain': 7, 'Engine.ghost': 1 },
          peers: [makePeer('Engine', [makeVar('gain', { type: 'integer' })])],
          code: 'unknown-variable',
        },
        {
          label: 'role input',
          params: { 'Engine.gain': 7, 'Engine.throttle': 42 },
          peers: [
            makePeer('Engine', [
              makeVar('gain', { type: 'integer' }),
              makeVar('throttle', { role: 'input', writable: true }),
            ]),
          ],
          code: 'not-parameter',
        },
        {
          label: 'writable false',
          params: { 'Engine.gain': 7, 'Engine.locked': 1 },
          peers: [
            makePeer('Engine', [
              makeVar('gain', { type: 'integer' }),
              makeVar('locked', { role: 'parameter', writable: false }),
            ]),
          ],
          code: 'not-parameter',
        },
        {
          label: 'wrong type',
          params: { 'Engine.gain': 7, 'Engine.flag': 1 },
          peers: [
            makePeer('Engine', [
              makeVar('gain', { type: 'integer' }),
              makeVar('flag', { type: 'bool' }),
            ]),
          ],
          code: 'invalid-argument',
        },
        {
          label: 'undeclared enum',
          params: { 'Engine.gain': 7, 'Engine.mode': 'Unknown' },
          peers: [
            makePeer('Engine', [
              makeVar('gain', { type: 'integer' }),
              makeVar('mode', {
                type: 'enum',
                min: 0,
                max: 1,
                enum: [
                  { name: 'Off', value: 0 },
                  { name: 'Auto', value: 1 },
                ],
              }),
            ]),
          ],
          code: 'invalid-argument',
        },
        {
          label: 'range violation',
          params: { 'Engine.gain': 7, 'Engine.limit': 99 },
          peers: [
            makePeer('Engine', [
              makeVar('gain', { type: 'integer' }),
              makeVar('limit', { type: 'integer', min: 0, max: 10 }),
            ]),
          ],
          code: 'out-of-range',
        },
      ];

      for (const tc of cases) {
        const rig = await open();
        await syncIdle(rig);
        // Stale check falsely advertised all variables as parameters.
        const chk = rig.front.check({}, { file: 'sim.yaml' });
        rig.http.expectOne('api/check').flush(
          checkResp('sim.yaml', undefined, [
            { name: 'gain', causality: 'parameter' },
            { name: 'throttle', causality: 'parameter' },
          ]),
        );
        await chk;

        const startP = rig.front.run
          .start({ start_paused: false }, { file: 'sim.yaml', parameters: tc.params })
          .catch((e: unknown) => e);
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-bad' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-bad') },
          event(holdingState(2, 1), 'r-bad'),
          makeVarsMsg('r-bad', { peers: tc.peers }),
        );
        const err = expectActionError(await startP);
        expect(err.code, tc.label).toBe(tc.code);
        expect(err.outcome, tc.label).toBe('unknown');
        expect(err.detail, tc.label).toMatchObject({
          target: { instance: 'inst-1', run_id: 'r-bad' },
          stage: 'stage',
        });
        rig.http.expectNone('api/write');
        rig.http.expectNone('api/time');

        // Held run stays paused; caller can manually stop it and start a fresh valid run.
        const held = rig.front.run.current();
        expect(held?.run_id).toBe('r-bad');
        expect(held?.status.get().state).toBe('paused');
        const stopP = held!.stop();
        rig.http.expectOne('api/stop-session').flush({ instance: 'inst-1', run_id: 'r-bad' });
        await stopP;
        await rig.deliver({
          type: 'session',
          session: summary(
            {
              state: 'ended',
              phase: 'ended',
              result: { ok: true, code: 0, message: 'stopped' },
              allowed: serverAllowed(3, startOk, notRunning),
            },
            'r-bad',
          ),
        });

        const freshP = rig.front.run.start(
          { start_paused: true },
          { file: 'sim.yaml', parameters: { 'Engine.gain': 7 } },
        );
        rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-good' });
        await rig.deliver(
          { type: 'session', session: summary({ phase: 'waiting' }, 'r-good') },
          event(holdingState(4, 1), 'r-good'),
          makeVarsMsg('r-good', {
            peers: [makePeer('Engine', [makeVar('gain', { type: 'integer' })])],
          }),
        );
        await rig.turn();
        rig.http.expectOne('api/write').flush({ run_id: 'r-good', operation: 2, all_queued: true });
        expect((await freshP).run_id).toBe('r-good');
        rig.http.verify();
      }
    });

    it('U08 enum regression: rejects Boost/2 and below/invalid-range as out-of-range and undeclared/non-safe-int as invalid-argument with 0 writes and 0 resume (Record & Array)', async () => {
      const badCases: {
        label: string;
        value: string | number;
        min: number | null;
        max: number | null;
        code: 'out-of-range' | 'invalid-argument';
        extraItems?: readonly { name: string; value: number }[];
      }[] = [
        { label: 'name above max (Boost)', value: 'Boost', min: 0, max: 1, code: 'out-of-range' },
        { label: 'number above max (2)', value: 2, min: 0, max: 1, code: 'out-of-range' },
        { label: 'name below min (Off)', value: 'Off', min: 1, max: 2, code: 'out-of-range' },
        { label: 'number below min (0)', value: 0, min: 1, max: 2, code: 'out-of-range' },
        { label: 'name invalid range', value: 'Auto', min: 2, max: 1, code: 'out-of-range' },
        { label: 'number invalid range', value: 1, min: 2, max: 1, code: 'out-of-range' },
        { label: 'undeclared name', value: 'Turbo', min: 0, max: 1, code: 'invalid-argument' },
        { label: 'undeclared number', value: 99, min: 0, max: 1, code: 'invalid-argument' },
        { label: 'non-integer number', value: 1.5, min: 0, max: 1, code: 'invalid-argument' },
        {
          label: 'unsafe integer',
          value: Number.MAX_SAFE_INTEGER + 1,
          min: 0,
          max: 1,
          code: 'invalid-argument',
        },
        {
          label: 'declared fractional enum name',
          value: 'Frac',
          min: null,
          max: null,
          code: 'invalid-argument',
          extraItems: [{ name: 'Frac', value: 1.5 }],
        },
        {
          label: 'declared fractional enum number',
          value: 1.5,
          min: null,
          max: null,
          code: 'invalid-argument',
          extraItems: [{ name: 'Frac', value: 1.5 }],
        },
        {
          label: 'declared unsafe-int enum name',
          value: 'UnsafeBig',
          min: null,
          max: null,
          code: 'invalid-argument',
          extraItems: [{ name: 'UnsafeBig', value: Number.MAX_SAFE_INTEGER + 1 }],
        },
        {
          label: 'declared unsafe-int enum number',
          value: Number.MAX_SAFE_INTEGER + 1,
          min: null,
          max: null,
          code: 'invalid-argument',
          extraItems: [{ name: 'UnsafeBig', value: Number.MAX_SAFE_INTEGER + 1 }],
        },
      ];

      for (const tc of badCases) {
        for (const asArray of [false, true]) {
          const rig = await open();
          await syncIdle(rig);
          const parameters = asArray
            ? [
                { peer: 'E', name: 'gain', value: 7 },
                { peer: 'E', name: 'mode', value: tc.value },
              ]
            : { 'E.gain': 7, 'E.mode': tc.value };

          // Even with start_paused: false (proceed intent), rejection leaves 0 writes and 0 Resume.
          const startP = rig.front.run
            .start({ start_paused: false }, { file: 'sim.yaml', parameters })
            .catch((e: unknown) => e);
          rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-enum-bad' });
          await rig.deliver(
            { type: 'session', session: summary({ phase: 'waiting' }, 'r-enum-bad') },
            event(holdingState(2, 1), 'r-enum-bad'),
            makeVarsMsg('r-enum-bad', { peers: enumPeers(tc.min, tc.max, tc.extraItems) }),
          );

          const err = expectActionError(await startP);
          expect(err.code, `${tc.label} array=${asArray}`).toBe(tc.code);
          if (tc.code === 'invalid-argument') {
            expect(err.message, `${tc.label} array=${asArray}`).not.toContain('out of range');
          }
          expect(err.outcome).toBe('unknown');
          expect(err.detail).toMatchObject({
            run_id: 'r-enum-bad',
            target: { instance: 'inst-1', run_id: 'r-enum-bad' },
            stage: 'stage',
          });
          rig.http.expectNone('api/write');
          rig.http.expectNone('api/time');

          const held = rig.front.run.current();
          expect(held?.run_id).toBe('r-enum-bad');
          expect(held?.status.get().state).toBe('paused');
          expect(getLowClient(rig.front).session.session.get()?.launcherState?.holding).toBe(true);

          // Manual stop and recovery with a valid in-range enum start.
          const stopP = held!.stop();
          rig.http
            .expectOne('api/stop-session')
            .flush({ instance: 'inst-1', run_id: 'r-enum-bad' });
          await stopP;
          await rig.deliver({
            type: 'session',
            session: summary(
              {
                state: 'ended',
                phase: 'ended',
                result: { ok: true, code: 0, message: 'stopped' },
                allowed: serverAllowed(3, startOk, notRunning),
              },
              'r-enum-bad',
            ),
          });
          const recoverP = rig.front.run.start(
            { start_paused: true },
            { file: 'sim.yaml', parameters: { 'E.gain': 7, 'E.mode': 'Auto' } },
          );
          rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-enum-ok' });
          await rig.deliver(
            { type: 'session', session: summary({ phase: 'waiting' }, 'r-enum-ok') },
            event(holdingState(4, 1), 'r-enum-ok'),
            makeVarsMsg('r-enum-ok', { peers: enumPeers(0, 1) }),
          );
          await rig.turn();
          const w = rig.http.expectOne('api/write');
          expect(w.request.body).toMatchObject({ writes: { E: { gain: 7, mode: 'Auto' } } });
          w.flush({ run_id: 'r-enum-ok', operation: 5, all_queued: true });
          expect((await recoverP).run_id).toBe('r-enum-ok');
          rig.http.verify();
        }
      }
    });

    it('U08 enum positive control: accepts Off/0 and Auto/1 in 1 batch, preserves original string name, and honors pause vs proceed', async () => {
      for (const modeVal of ['Off', 0, 'Auto', 1] as const) {
        for (const asArray of [false, true]) {
          for (const keepPaused of [true, false]) {
            const rig = await open();
            await syncIdle(rig);
            const parameters = asArray
              ? [
                  { peer: 'E', name: 'gain', value: 7 },
                  { variable: 'E.mode', value: modeVal },
                ]
              : { 'E.gain': 7, 'E.mode': modeVal };
            const startP = rig.front.run.start(
              { start_paused: keepPaused },
              { file: 'sim.yaml', parameters },
            );
            rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-enum' });
            await rig.deliver(
              { type: 'session', session: summary({ phase: 'waiting' }, 'r-enum') },
              event(holdingState(2, 1), 'r-enum'),
              makeVarsMsg('r-enum', { peers: enumPeers(0, 1) }),
            );
            await rig.turn();

            const writeReq = rig.http.expectOne('api/write');
            expect(writeReq.request.body).toMatchObject({
              run_id: 'r-enum',
              writes: { E: { gain: 7, mode: modeVal } },
            });
            writeReq.flush({ run_id: 'r-enum', operation: 9, all_queued: true });
            await rig.turn();

            if (keepPaused) {
              rig.http.expectNone('api/time');
              const handle = await startP;
              expect(handle.status.get().state).toBe('paused');
            } else {
              const resumeReq = rig.http.expectOne('api/time');
              expect(resumeReq.request.body).toMatchObject({ command: 'resume', run_id: 'r-enum' });
              resumeReq.flush(timeDecisionAck('r-enum', 'resume', 2));
              await rig.deliver(
                event(
                  stateEvent(3, { phase: 'running', paused: false, holding: false, time_epoch: 2 }),
                  'r-enum',
                ),
                {
                  type: 'operation',
                  run_id: 'r-enum',
                  seq: 9,
                  state: 'applied',
                  done: true,
                  peers: {
                    E: {
                      state: 'applied',
                      applied_at_ms: 0,
                      late: false,
                      reason: null,
                      applied_writes: 2,
                      failed_write: null,
                    },
                  },
                },
              );
              const handle = await startP;
              expect(await handle.staged_operation?.applied()).toMatchObject({
                seq: 9,
                state: 'applied',
              });
            }
            rig.http.verify();
          }
        }
      }
    });

    it('U08 state-machine interruptions across resync, catalog wait, and write-response wait leave 0 post-invalidation sends and clean up for next start', async () => {
      type Phase = 'resync' | 'catalog' | 'write';
      type Fault = 'abort' | 'instance' | 'replace' | 'stop';
      const phases: readonly Phase[] = ['resync', 'catalog', 'write'];
      const faults: readonly Fault[] = ['abort', 'instance', 'replace', 'stop'];

      const openReconnectable = async () => {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        const promise = connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          token: 'secret',
          waitForSync: false,
          http: http.transport,
          socket: fake.factory,
          answerTimeoutMs: ANSWER_MS,
          onError: (error) => {
            throw error;
          },
        });
        http.expectOne('api/app').flush(app());
        const front = await promise;
        let streamSeq = 0;
        const deliver = async (...messages: unknown[]) => {
          const sock = fake.last();
          for (const message of messages) {
            if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
              const m = message as Record<string, unknown>;
              const type = m['type'];
              const needsSeq =
                type === 'hello' ||
                type === 'runtime' ||
                type === 'allowed' ||
                type === 'event' ||
                type === 'synced' ||
                type === 'session' ||
                type === 'variables' ||
                type === 'operation' ||
                type === 'availability';
              if (needsSeq && m['stream_seq'] === undefined) {
                sock.send({ ...m, stream_seq: ++streamSeq });
                continue;
              }
            }
            sock.send(message);
          }
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        };
        const socket = fake.last();
        socket.open();
        const rig = {
          front,
          http,
          socket,
          deliver,
          timeBody: () =>
            http.expectOne('api/time').request.body as { command: string; id: number },
          turn: async () => {
            await vi.advanceTimersByTimeAsync(0);
          },
          reconnect: async () => {
            const prev = fake.last();
            prev.close(1006, 'drop');
            await vi.advanceTimersByTimeAsync(1000);
            const next = fake.last();
            expect(next).not.toBe(prev);
            next.open();
          },
        };
        track(rig);
        return rig;
      };

      for (const phase of phases) {
        for (const fault of faults) {
          const rig = await openReconnectable();
          const ac = new AbortController();
          let addedAbortListeners = 0;
          let removedAbortListeners = 0;
          const origAdd = ac.signal.addEventListener.bind(ac.signal);
          const origRemove = ac.signal.removeEventListener.bind(ac.signal);
          ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
            addedAbortListeners += 1;
            return origAdd(...args);
          }) as typeof ac.signal.addEventListener;
          ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
            removedAbortListeners += 1;
            return origRemove(...args);
          }) as typeof ac.signal.removeEventListener;

          if (phase === 'resync') {
            if (fault === 'instance') {
              await syncIdle(rig, 'inst-1');
              await rig.reconnect();
              expect(rig.front.status.get().link, `${phase}/${fault}`).toBe('connecting');
            }
          } else {
            await syncIdle(rig, 'inst-1');
          }
          const baselineTimers = vi.getTimerCount();

          const startP = rig.front.run
            .start(
              { start_paused: false },
              { file: 'sim.yaml', parameters: { 'E.gain': 7 }, signal: ac.signal },
            )
            .catch((e: unknown) => e);

          if (phase === 'resync') {
            // Re-syncing before hello/synced: 0 POST api/run sent.
            expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);
            if (fault === 'abort') {
              ac.abort();
            } else if (fault === 'instance') {
              // Interrupt actual in-flight connecting resync with a new-instance hello.
              await rig.deliver(
                helloMsg({
                  instance: 'inst-2',
                  session: null,
                  allowed: serverAllowed(1, startOk, notRunning),
                }),
                { type: 'synced', run_id: null, last_seq: null },
              );
            } else if (fault === 'replace') {
              await rig.deliver(
                helloMsg({
                  instance: 'inst-1',
                  session: summary({ phase: 'running' }, 'r-other'),
                  allowed: serverAllowed(1, alreadyRunning, ok),
                }),
                { type: 'synced', run_id: 'r-other', last_seq: 1 },
              );
            } else {
              // Stop with no target before registration is refused (not-running); abort cancels pending start.
              const stopP = rig.front.run.stop().catch((e: unknown) => e);
              ac.abort();
              await syncIdle(rig, 'inst-1');
              expect(expectActionError(await stopP)).toMatchObject({
                code: 'not-running',
                outcome: 'refused',
              });
            }
            const err = expectActionError(await startP);
            if (fault === 'instance') {
              expect(err.code, `${phase}/${fault}`).toBe('session-changed');
            }
            expect(err.outcome, `${phase}/${fault}`).toBe('refused');
            expect(rig.http.requests.filter((r) => r.request.path === 'api/run')).toHaveLength(0);
            expect(rig.http.requests.filter((r) => r.request.path === 'api/write')).toHaveLength(0);
            expect(rig.http.requests.filter((r) => r.request.path === 'api/time')).toHaveLength(0);
          } else if (phase === 'catalog') {
            rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-cat' });
            await rig.deliver(
              { type: 'session', session: summary({ phase: 'waiting' }, 'r-cat') },
              event(holdingState(2, 1), 'r-cat'),
            );
            if (fault === 'abort') {
              ac.abort();
            } else if (fault === 'instance') {
              await rig.deliver(
                helloMsg({
                  instance: 'inst-2',
                  session: null,
                  allowed: serverAllowed(1, startOk, notRunning),
                }),
                { type: 'synced', run_id: null, last_seq: null },
              );
            } else if (fault === 'replace') {
              await rig.deliver({
                type: 'session',
                session: summary({ phase: 'running' }, 'r-other'),
              });
            } else {
              await rig.deliver({
                type: 'session',
                session: summary({ phase: 'stopping', stop: 'requested' }, 'r-cat'),
              });
            }
            const err = expectActionError(await startP);
            if (fault === 'instance') {
              expect(err.code, `${phase}/${fault}`).toBe('session-changed');
            }
            expect(err.outcome, `${phase}/${fault}`).toBe('unknown');
            // 1 api/run already matched via expectOne above; 0 additional run/write/time requests.
            rig.http.expectNone('api/run');
            rig.http.expectNone('api/write');
            rig.http.expectNone('api/time');
          } else {
            rig.http.expectOne('api/run').flush({ instance: 'inst-1', run_id: 'r-wr' });
            await rig.deliver(
              { type: 'session', session: summary({ phase: 'waiting' }, 'r-wr') },
              event(holdingState(2, 1), 'r-wr'),
              makeVarsMsg('r-wr', { peers: enumPeers(0, 1) }),
            );
            await rig.turn();
            const writeReq = rig.http.expectOne('api/write');
            if (fault === 'abort') {
              ac.abort();
              writeReq.flush({ run_id: 'r-wr', operation: 8, all_queued: true });
            } else if (fault === 'instance') {
              await rig.deliver(
                helloMsg({
                  instance: 'inst-2',
                  session: null,
                  allowed: serverAllowed(1, startOk, notRunning),
                }),
                { type: 'synced', run_id: null, last_seq: null },
              );
              writeReq.flush({ run_id: 'r-wr', operation: 8, all_queued: true });
            } else if (fault === 'replace') {
              await rig.deliver({
                type: 'session',
                session: summary({ phase: 'running' }, 'r-other'),
              });
              writeReq.flush({ run_id: 'r-wr', operation: 8, all_queued: true });
            } else {
              await rig.deliver({
                type: 'session',
                session: summary({ phase: 'stopping', stop: 'requested' }, 'r-wr'),
              });
              writeReq.flush({ run_id: 'r-wr', operation: 8, all_queued: true });
            }
            const err = expectActionError(await startP);
            if (fault === 'instance') {
              expect(err.code, `${phase}/${fault}`).toBe('no-answer');
            }
            expect(err.outcome, `${phase}/${fault}`).toBe('unknown');
            // 1 api/run and 1 already-sent api/write matched via expectOne above; 0 post-invalidation sends.
            rig.http.expectNone('api/run');
            rig.http.expectNone('api/write');
            rig.http.expectNone('api/time');
          }

          expect(removedAbortListeners, `${phase}/${fault}`).toBe(addedAbortListeners);
          // Re-sync idle and verify lifecycle lock is released for next valid start (including all instance cells).
          await syncIdle(rig, 'inst-next');
          const nextP = rig.front.run.start(
            { start_paused: true },
            { file: 'sim.yaml', parameters: { 'E.gain': 7 } },
          );
          rig.http.expectOne('api/run').flush({ instance: 'inst-next', run_id: 'r-next' });
          await rig.deliver(
            { type: 'session', session: summary({ phase: 'waiting' }, 'r-next') },
            event(holdingState(10, 1), 'r-next'),
            makeVarsMsg('r-next', { peers: enumPeers(0, 1) }),
          );
          await rig.turn();
          rig.http
            .expectOne('api/write')
            .flush({ run_id: 'r-next', operation: 12, all_queued: true });
          expect((await nextP).run_id).toBe('r-next');
          if (phase === 'resync') {
            expect(vi.getTimerCount(), `${phase}/${fault}`).toBeLessThanOrEqual(baselineTimers);
          } else {
            expect(vi.getTimerCount(), `${phase}/${fault}`).toBe(baselineTimers);
          }
          rig.http.verify();
          rig.front.close();
        }
      }
    });

    it('U09: strictly validates start_paused before coercion/overwrite across direct start, check, text check, and accessor-backed intents', async () => {
      const rig = await open();
      await syncIdle(rig);

      const badValues: unknown[] = ['false', 'true', null, 0, 1, [], {}];
      for (const bad of badValues) {
        await expect(
          rig.front.run.start({ start_paused: bad as boolean }, { file: 'sim.yaml' }),
        ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
        await expect(
          rig.front.run.start(
            { start_paused: bad as boolean },
            { file: 'sim.yaml', parameters: { 'E.gain': 7 } },
          ),
        ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
        await expect(
          rig.front.check({ start_paused: bad as boolean }, { file: 'sim.yaml' }),
        ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      }
      // Text check preserves existing unknown-field rule.
      await expect(
        rig.front.check({ start_paused: 'false' } as unknown as Record<string, never>, {
          file: 'sim.yaml',
          text: 'participants: []',
        }),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      // Inherited, non-enumerable, and self-deleting getter (read once) are all preserved and rejected.
      const inheritedBad = Object.create({ start_paused: 'false' }) as Record<string, unknown>;
      await expect(rig.front.run.start(inheritedBad, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(rig.front.check(inheritedBad, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });

      const nonEnumBad: Record<string, unknown> = {};
      Object.defineProperty(nonEnumBad, 'start_paused', { value: null, enumerable: false });
      await expect(rig.front.run.start(nonEnumBad, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });

      let getterReads = 0;
      const selfDeleting: Record<string, unknown> = {};
      Object.defineProperty(selfDeleting, 'start_paused', {
        configurable: true,
        enumerable: true,
        get() {
          getterReads += 1;
          delete selfDeleting['start_paused'];
          return 'false';
        },
      });
      await expect(rig.front.run.start(selfDeleting, { file: 'sim.yaml' })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      expect(getterReads).toBe(1);

      rig.http.expectNone('api/run');
      rig.http.expectNone('api/check');

      // Omission, undefined, and false omit start_paused from normal body; true sends start_paused: true.
      for (const intent of [{}, { start_paused: undefined }, { start_paused: false }]) {
        const p = rig.front.check(intent, { file: 'sim.yaml', fresh: true });
        const req = rig.http.expectOne('api/check');
        expect(Object.hasOwn(req.request.body as object, 'start_paused')).toBe(false);
        req.flush(checkResp('sim.yaml', undefined, []));
        await p;
      }
      const inheritedTrue = Object.create({ start_paused: true }) as Record<string, unknown>;
      const pTrue = rig.front.check(inheritedTrue, { file: 'sim.yaml', fresh: true });
      const reqTrue = rig.http.expectOne('api/check');
      expect((reqTrue.request.body as Record<string, unknown>)['start_paused']).toBe(true);
      reqTrue.flush(checkResp('sim.yaml', undefined, []));
      await pTrue;
      rig.http.verify();
    });
  });
});
