import { entriesOf, reconcileConnectChoice, selectConnectChoice } from './front-outside';
import { ActionError, type ConnectEntry, type XlExpectation } from './front-types';
import { HttpError } from './http';
import { createLaunchDraft } from './launch-draft';
import type { Connections } from './protocol';
import {
  alreadyRunning,
  helloMsg,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';

function makeXlConnections(
  network: string,
  targets: Record<string, unknown>[],
  overrides: {
    kind?: string;
    backend?: string;
    vehicle_sil_targets?: unknown;
    tool?: unknown;
  } = {},
): Connections {
  return {
    file: 'sim.yaml',
    network,
    exit_code: 0,
    connections: {
      networks: [
        {
          name: network,
          kind: overrides.kind ?? 'can',
          backend: overrides.backend ?? 'xl',
          list: {
            vehicle_sil_targets: overrides.vehicle_sil_targets ?? 1,
            tool: overrides.tool ?? 'vehicle_sil_vector_xl_bridge',
            targets,
          },
        },
      ],
    },
  };
}

function makeCheckResponse(
  file: string,
  networks: readonly { name: string; kind: string; participants?: string[] }[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    check: {
      vehicle_sil_check: 2,
      result: 'passed',
      file,
      variant: null,
      variants: [],
      errors: 0,
      warnings: 0,
      notes: 0,
      stop_at_ms: null,
      participants: [],
      networks: networks.map((n) => ({
        name: n.name,
        kind: n.kind,
        participants: n.participants ?? [],
      })),
      findings: [],
      scenario: null,
      ...overrides,
    },
  };
}

function endedSession(id = '1', file = 'sim-a.yaml', intent: Record<string, unknown> = {}) {
  return summary(
    {
      file,
      state: 'ended',
      intent,
      launcher: {
        pid: 1,
        running: false,
        mode: 'cold',
        process_alive: false,
        exit_code: 0,
        signal: null,
        silent_s: null,
      },
      result: {
        result: 'stopped',
        end: 'stopped',
        ok: true,
        message: 'stopped',
        scenario: null,
      },
    },
    id,
  );
}

describe('Vector XL channel identity parsing and reconciliation', () => {
  it('extracts verified 4-tuple identities for usable virtual and physical XL targets only', () => {
    const entries = entriesOf(
      makeXlConnections('CAN1', [
        {
          value: 'virtual:1',
          label: 'Virtual 1',
          detail: 'ch0',
          usable: true,
          reason: null,
          can: {
            target: 'virtual',
            number: 1,
            hw_type: 100,
            hw_index: 0,
            serial: 10,
            hw_channel: 0,
          },
        },
        {
          value: 'physical:2',
          label: 'VN1630A ch2',
          detail: 'SN 9001',
          usable: true,
          reason: null,
          can: {
            target: 'physical',
            number: 2,
            hw_type: 57,
            hw_index: 1,
            serial: 9001,
            hw_channel: 2,
          },
        },
        {
          value: 'physical:3',
          label: 'VN1630A ch3',
          detail: 'busy',
          usable: false,
          reason: 'in use',
          can: {
            target: 'physical',
            number: 3,
            hw_type: 57,
            hw_index: 1,
            serial: 9001,
            hw_channel: 3,
          },
        },
      ]),
    );
    expect(entries).toHaveLength(3);
    expect('xl' in entries[0]! && entries[0].xl).toEqual({
      target: 'virtual',
      number: 1,
      expect_xl: [100, 0, 10, 0],
    });
    expect('xl' in entries[1]! && entries[1].xl).toEqual({
      target: 'physical',
      number: 2,
      expect_xl: [57, 1, 9001, 2],
    });
    expect('xl' in entries[2]! ? entries[2].xl : undefined).toBeUndefined();
  });

  it('omits xl identity for non-XL backends (SocketCAN and Ethernet including virtual:1) and corrupt/ambiguous XL listings', () => {
    // Non-XL Ethernet with identical target name `virtual:1` must never be treated as XL
    const ethEntries = entriesOf(
      makeXlConnections(
        'ETH_EXT',
        [
          {
            value: 'virtual:1',
            usable: true,
            can: {
              target: 'virtual',
              number: 1,
              hw_type: 100,
              hw_index: 0,
              serial: 10,
              hw_channel: 0,
            },
          },
        ],
        { kind: 'ethernet', backend: 'packet' },
      ),
    );
    expect('xl' in ethEntries[0]! ? ethEntries[0].xl : undefined).toBeUndefined();

    // Duplicate 4-tuple across two usable XL targets invalidates the entire XL listing
    const dupTuple = entriesOf(
      makeXlConnections('CAN1', [
        {
          value: 'virtual:1',
          usable: true,
          can: {
            target: 'virtual',
            number: 1,
            hw_type: 100,
            hw_index: 0,
            serial: 10,
            hw_channel: 0,
          },
        },
        {
          value: 'virtual:2',
          usable: true,
          can: {
            target: 'virtual',
            number: 2,
            hw_type: 100,
            hw_index: 0,
            serial: 10,
            hw_channel: 0,
          },
        },
      ]),
    );
    expect(dupTuple.every((e) => !('xl' in e) || e.xl === undefined)).toBe(true);

    // Mismatched value vs can.target:can.number invalidates the listing
    const mismatch = entriesOf(
      makeXlConnections('CAN1', [
        {
          value: 'virtual:1',
          usable: true,
          can: {
            target: 'physical',
            number: 1,
            hw_type: 57,
            hw_index: 0,
            serial: 10,
            hw_channel: 0,
          },
        },
      ]),
    );
    expect('xl' in mismatch[0]! ? mismatch[0].xl : undefined).toBeUndefined();

    // Out-of-range uint32 or wrong tool invalidates the listing
    const badUint = entriesOf(
      makeXlConnections('CAN1', [
        {
          value: 'virtual:1',
          usable: true,
          can: {
            target: 'virtual',
            number: 1,
            hw_type: 100,
            hw_index: 0,
            serial: 4_294_967_296,
            hw_channel: 0,
          },
        },
      ]),
    );
    expect('xl' in badUint[0]! ? badUint[0].xl : undefined).toBeUndefined();
  });

  it('reconciles re-list choices without auto-backfill and reverts changed, unpinned, corrupt, or backend-switched XL choices', () => {
    const xlSerial10: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: '',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      },
    ];
    const xlSerial23: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: '',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 23, 0] },
      },
    ];
    const xlCorrupt: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: '',
        usable: true,
        reason: null,
      },
    ];
    const nonXlSameValue: ConnectEntry[] = [
      {
        backend: 'packet',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: '',
        usable: true,
        reason: null,
      },
    ];

    expect(reconcileConnectChoice('virtual:1', [100, 0, 10, 0], xlSerial10)).toEqual({
      action: 'keep',
    });
    expect(reconcileConnectChoice('virtual:1', [100, 0, 10, 0], xlSerial23)).toMatchObject({
      action: 'revert',
    });
    expect(reconcileConnectChoice('virtual:1', null, xlSerial23)).toMatchObject({
      action: 'revert',
    });
    expect(reconcileConnectChoice('virtual:1', [100, 0, 10, 0], xlCorrupt)).toMatchObject({
      action: 'revert',
    });
    expect(reconcileConnectChoice('virtual:1', [100, 0, 10, 0], nonXlSameValue)).toMatchObject({
      action: 'revert',
    });
    expect(reconcileConnectChoice('virtual:1', null, nonXlSameValue)).toEqual({ action: 'keep' });

    expect(
      selectConnectChoice('virtual:1', xlSerial23[0] as Exclude<ConnectEntry, { error: string }>),
    ).toEqual({
      target: 'virtual:1',
      expect_xl: [100, 0, 23, 0],
    });
    expect(
      selectConnectChoice('virtual:1', xlCorrupt[0] as Exclude<ConnectEntry, { error: string }>),
    ).toHaveProperty('revert');
    expect(
      selectConnectChoice(
        'virtual:1',
        nonXlSameValue[0] as Exclude<ConnectEntry, { error: string }>,
      ),
    ).toEqual({
      target: 'virtual:1',
      expect_xl: null,
    });
  });
});

describe('LaunchDraft and RunHandle Vector XL pinning', () => {
  const harness = useFrontHarness();

  it('keeps a Vector XL pin for __proto__ through draft updates, Check and Start', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
    });
    const network = '__proto__';
    const connect = { [network]: 'virtual:1' };
    const pin = [100, 0, 10, 0] as const;
    draft.setConnect(network, 'virtual:1', { expect_xl: pin });
    expect(Object.entries(draft.get().selection.expect_xl)).toEqual([[network, pin]]);
    draft.update({ connect });
    expect(Object.entries(draft.get().selection.expect_xl)).toEqual([[network, pin]]);

    const check = draft.check();
    const checkReq = rig.http.expectOne('api/check');
    expect(checkReq.request.body).toMatchObject({ connect });
    expect(checkReq.request.body).not.toHaveProperty('expect_xl');
    checkReq.flush(makeCheckResponse('sim.yaml', [{ name: network, kind: 'can' }]));
    await check;

    const started = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ connect, expect_xl: { [network]: pin } });
    runReq.flush({ instance: 'x', run_id: '1' });
    await rig.deliver({ type: 'session', session: summary({}, '1') });
    await expect(started).resolves.toMatchObject({ run_id: '1' });
    draft.dispose();
  });

  it('sends expect_xl only on POST api/run (never POST api/check) and supports virtual, physical, multi-XL, and non-XL mix', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
    });

    draft.setConnect('CAN1', 'virtual:1', { expect_xl: [100, 0, 10, 0] });
    draft.setConnect('CAN2', 'physical:2', { expect_xl: [57, 1, 9001, 2] });
    draft.setConnect('ETH_EXT', 'eth0');
    draft.setConnect('CAN3', 'vcan0');

    const checkP = draft.check();
    const checkReq = rig.http.expectOne('api/check');
    expect(checkReq.request.body).toEqual({
      file: 'sim.yaml',
      disable: [],
      connect: { CAN1: 'virtual:1', CAN2: 'physical:2', CAN3: 'vcan0', ETH_EXT: 'eth0' },
    });
    expect(checkReq.request.body).not.toHaveProperty('expect_xl');
    checkReq.flush(
      makeCheckResponse('sim.yaml', [
        { name: 'CAN1', kind: 'can' },
        { name: 'CAN2', kind: 'can' },
        { name: 'CAN3', kind: 'can' },
        { name: 'ETH_EXT', kind: 'ethernet' },
      ]),
    );
    await checkP;

    const startP = draft.start();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      file: 'sim.yaml',
      connect: { CAN1: 'virtual:1', CAN2: 'physical:2', CAN3: 'vcan0', ETH_EXT: 'eth0' },
      expect_xl: { CAN1: [100, 0, 10, 0], CAN2: [57, 1, 9001, 2] },
    });
    runReq.flush({ instance: 'x', run_id: '1' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '1') });
    await expect(startP).resolves.toMatchObject({ run_id: '1' });

    // Rewriting CAN2 without explicit expect_xl drops its old pin while preserving CAN1's pin
    draft.setConnect('CAN2', 'virtual:2');
    expect(draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });
    draft.setConnect('CAN1', 'none');
    expect(draft.get().selection.expect_xl).toEqual({});
    draft.dispose();
  });

  it('prevents two-window stale channel substitution: window 1 keeps original X and gets 409 selection-stale, window 2 explicit Y succeeds', async () => {
    const rig1 = await harness.open();
    await rig1.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft1 = createLaunchDraft(rig1.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
    });

    const rig2 = await harness.open();
    await rig2.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft2 = createLaunchDraft(rig2.front, {
      mode: 'fixed',
      file: 'sim.yaml',
      loadScenarios: 'on-demand',
    });

    // Window 1 explicitly selected virtual:1 when serial was 10; Window 2 re-listed and selected serial 23.
    draft1.setConnect('CAN1', 'virtual:1', { expect_xl: [100, 0, 10, 0] });
    draft2.setConnect('CAN1', 'virtual:1', { expect_xl: [100, 0, 23, 0] });

    // Window 1 starts: sends original [100,0,10,0] (zero backfill), server refuses 409 selection-stale (mutated: false).
    const start1 = draft1.start();
    const req1 = rig1.http.expectOne('api/run');
    expect(req1.request.body).toMatchObject({
      connect: { CAN1: 'virtual:1' },
      expect_xl: { CAN1: [100, 0, 10, 0] },
    });
    req1.fail(
      new HttpError(409, 'Conflict', {
        code: 'selection-stale',
        message: 'selected Vector XL channel changed',
        mutated: false,
      }),
    );
    await expect(start1).rejects.toMatchObject({ code: 'selection-stale', outcome: 'refused' });
    // Still holds original pin until explicit re-selection (never auto-backfilled)
    expect(draft1.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });

    // Window 2 starts with its explicit selection [100,0,23,0]: succeeds.
    const start2 = draft2.start();
    const req2 = rig2.http.expectOne('api/run');
    expect(req2.request.body).toMatchObject({
      connect: { CAN1: 'virtual:1' },
      expect_xl: { CAN1: [100, 0, 23, 0] },
    });
    req2.flush({ instance: 'x', run_id: '2' });
    await rig2.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '2') });
    await expect(start2).resolves.toMatchObject({ run_id: '2' });

    // Next valid operation: Window 1 reconciles against fresh serial=23 -> reverts -> explicitly selects Y -> starts.
    const freshY: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: '',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 23, 0] },
      },
    ];
    expect(
      reconcileConnectChoice('virtual:1', draft1.get().selection.expect_xl['CAN1'] ?? null, freshY),
    ).toMatchObject({
      action: 'revert',
    });
    draft1.setConnect('CAN1', 'none');
    expect(draft1.get().selection.expect_xl).toEqual({});
    draft1.setConnect('CAN1', 'virtual:1', { expect_xl: [100, 0, 23, 0] });
    const start1Next = draft1.start();
    const req1Next = rig1.http.expectOne('api/run');
    expect(req1Next.request.body).toMatchObject({
      connect: { CAN1: 'virtual:1' },
      expect_xl: { CAN1: [100, 0, 23, 0] },
    });
    req1Next.flush({ instance: 'x', run_id: '3' });
    await rig1.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '3') });
    await expect(start1Next).resolves.toMatchObject({ run_id: '3' });

    draft1.dispose();
    draft2.dispose();
  });

  it('atomically clears expect_xl on file switch, preserves original pin across reconnect without backfill, and refuses XL resetRun before stopping active run', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });
    const draft = createLaunchDraft(rig.front, {
      mode: 'selector',
      initialFilePolicy: 'none',
      loadScenarios: 'on-demand',
    });
    rig.http.expectOne('api/configs').flush({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    await rig.turn();

    draft.setFile('sim-a.yaml');
    draft.setConnect('CAN1', 'virtual:1', { expect_xl: [100, 0, 10, 0] });
    expect(draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });

    // Reconnect (WS drop -> online) must NOT auto-list connections or backfill expect_xl
    rig.socket.close();
    await rig.turn();
    rig.http.expectNone('api/connections');
    expect(draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });

    // Switching files atomically clears both connect and expect_xl
    draft.setFile('sim-b.yaml');
    expect(draft.get().selection.connect).toEqual({});
    expect(draft.get().selection.expect_xl).toEqual({});
    draft.dispose();

    // Active XL run resetRun must refuse BEFORE stopping active run (0 stop, 0 run, 0 connections backfill)
    const rigReset = await harness.open();
    await rigReset.deliver(
      helloMsg({
        session: summary({
          file: 'sim-a.yaml',
          intent: { connect: { CAN1: 'virtual:1', ETH_EXT: 'eth0' } },
          launcher_state: stateEvent(1),
        }),
        allowed: serverAllowed(1, alreadyRunning),
      }),
      { type: 'synced', run_id: '1', last_seq: 11 },
    );
    const resetDraft = createLaunchDraft(rigReset.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });
    // Even if draft happens to have a pin, resetRun must NOT backfill it
    resetDraft.setConnect('CAN1', 'virtual:1', { expect_xl: [100, 0, 99, 0] });

    const resetP = resetDraft.resetRun({ instance: 'x', run_id: '1' });
    const check = rigReset.http.expectOne('api/check');
    expect(check.request.body).not.toHaveProperty('expect_xl');
    const refused = expect(resetP).rejects.toMatchObject({
      code: 'selection-stale',
      outcome: 'refused',
    });
    check.flush(
      makeCheckResponse('sim-a.yaml', [
        { name: 'CAN1', kind: 'can' },
        { name: 'ETH_EXT', kind: 'ethernet' },
      ]),
    );
    await refused;
    rigReset.http.expectNone('api/stop-session');
    rigReset.http.expectNone('api/run');
    rigReset.http.expectNone('api/connections');
    resetDraft.dispose();
  });

  it('allows resetRun on non-XL Ethernet virtual:1 and SocketCAN vcan0 runs with no expect_xl', async () => {
    const rig = await harness.open();
    await rig.deliver(
      helloMsg({
        session: endedSession('1', 'sim-a.yaml', {
          connect: { ETH_EXT: 'virtual:1', CAN1: 'vcan0' },
        }),
        allowed: serverAllowed(1, startOk),
      }),
      { type: 'synced', run_id: '1', last_seq: 11 },
    );
    const draft = createLaunchDraft(rig.front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
    });

    const resetP = draft.resetRun({ instance: 'x', run_id: '1' });
    const check = rig.http.expectOne('api/check');
    check.flush(
      makeCheckResponse('sim-a.yaml', [
        { name: 'ETH_EXT', kind: 'ethernet' },
        { name: 'CAN1', kind: 'can' },
      ]),
    );
    await rig.turn();
    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      file: 'sim-a.yaml',
      connect: { ETH_EXT: 'virtual:1', CAN1: 'vcan0' },
    });
    expect(runReq.request.body).not.toHaveProperty('expect_xl');
    runReq.flush({ instance: 'x', run_id: '2' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim-a.yaml' }, '2') });
    await expect(resetP).resolves.toMatchObject({ run_id: '2' });
    draft.dispose();
  });

  it('validates and deep-clones options.expect_xl in front.run.start before any HTTP call', async () => {
    const rig = await harness.open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: 0 });

    const invalidCases: unknown[] = [
      {},
      { '': [100, 0, 10, 0] },
      { CAN1: [100, 0, 10] },
      { CAN1: [100, 0, 10, 0, 1] },
      { CAN1: [-1, 0, 10, 0] },
      { CAN1: [100, 0, 4_294_967_296, 0] },
      { CAN1: [100, 0, 10.5, 0] },
      { CAN1: [true, 0, 10, 0] },
      'bad',
    ];
    for (const bad of invalidCases) {
      await expect(
        rig.front.run.start(
          { connect: { CAN1: 'virtual:1' } },
          { file: 'sim.yaml', expect_xl: bad as Record<string, XlExpectation> },
        ),
      ).rejects.toBeInstanceOf(ActionError);
    }
    rig.http.expectNone('api/run');

    // Deep-clone prevents post-call mutation of caller's object/array from altering wire payload
    const tuple: [number, number, number, number] = [100, 0, 10, 0];
    const map: Record<string, XlExpectation> = { CAN1: tuple };
    const startP = rig.front.run.start(
      { connect: { CAN1: 'virtual:1' } },
      { file: 'sim.yaml', expect_xl: map },
    );
    tuple[2] = 999;
    map['CAN2'] = [57, 0, 1, 0];

    const runReq = rig.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      file: 'sim.yaml',
      connect: { CAN1: 'virtual:1' },
      expect_xl: { CAN1: [100, 0, 10, 0] },
    });
    runReq.flush({ instance: 'x', run_id: '1' });
    await rig.deliver({ type: 'session', session: summary({ file: 'sim.yaml' }, '1') });
    await expect(startP).resolves.toMatchObject({ run_id: '1' });
  });
});
