import { getLowClient } from '../front-low';
import { deferred, settle } from '../testing/elements-harness';
import { ActionError } from '../index';
import { WriteError } from '../low';
import type { OperationView, VariableInfo, VariablePeer } from '../index';
import type { QueuedOperation, SessionView, VariablesState, WatchValues } from '../low';
import { fakeFront } from './fake-front';
import type { FakeFront } from './fake-front';
import { setReasonText } from './index';
import type { WriteOutcome, WriteQueuedInfo } from './index';
import { QUEUED_ON_SETTLED_SYMBOL, formatFailedOperationMessage } from './write-errors';

function boolVar(name: string, overrides: Partial<VariableInfo> = {}): VariableInfo {
  return {
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: true,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...overrides,
  };
}

function busPeer(
  name: string,
  networks: readonly string[],
  options: { connected?: boolean; includeEcuConnected?: boolean } = {},
): VariablePeer {
  const vars: VariableInfo[] = [];
  if (options.includeEcuConnected !== false) {
    vars.push(boolVar('ecu.connected'));
  }
  for (const net of networks) {
    vars.push(
      boolVar(`ecu.bus.${net}.connected`),
      boolVar(`ecu.bus.${net}.tx`),
      boolVar(`ecu.bus.${net}.rx`),
    );
  }
  return {
    name,
    connected: options.connected ?? true,
    step0_eligible: true,
    variables: vars,
  };
}

function reading(value: boolean) {
  return { value, sampleMs: 100, simMs: 100, paused: false };
}

async function mount(
  front: FakeFront,
  attributes: Record<string, string> = {},
): Promise<HTMLElementTagNameMap['vsil-bus-gates']> {
  const part = document.createElement('vsil-bus-gates');
  for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
  part.client = front;
  document.body.append(part);
  await settle();
  return part;
}

function startRunning(front: FakeFront, peers: VariablePeer[], values: WatchValues, run_id = 'r1') {
  front.cells.status.patch({ link: 'online', run: 'running' });
  front.cells.watchValues.set(values);
  front.cells.variablesState.set({
    run_id,
    status: 'ready',
    reason: null,
    initial: { state: 'ready' },
    peers,
    availability: new Map(),
    peers_omitted: 0,
    variables_omitted: 0,
  });
}

afterEach(() => {
  document.body.replaceChildren();
  setReasonText(null);
});

describe('<vsil-bus-gates>', () => {
  it('renders per-ECU/per-bus rows in schema order including dotted networks with accessible mode groups', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Gateway', ['ETH.0', 'CAN1']), busPeer('Body', ['CAN1'])], {
      Gateway: {
        'ecu.connected': reading(true),
        'ecu.bus.ETH.0.connected': reading(true),
        'ecu.bus.ETH.0.tx': reading(true),
        'ecu.bus.ETH.0.rx': reading(false),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(false),
        'ecu.bus.CAN1.rx': reading(true),
      },
      Body: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const part = await mount(front);
    const rows = [...part.querySelectorAll<HTMLLIElement>('li.vsil-bus-row')];
    expect(rows.map((r) => `${r.dataset['peer']}/${r.dataset['network']}`)).toEqual([
      'Gateway/ETH.0',
      'Gateway/CAN1',
      'Body/CAN1',
    ]);

    expect(rows[0]!.dataset['mode']).toBe('rx-cut');
    expect(rows[0]!.dataset['effectiveTx']).toBe('true');
    expect(rows[0]!.dataset['effectiveRx']).toBe('false');
    expect(rows[0]!.dataset['ecuDisconnected']).toBe('false');

    expect(rows[1]!.dataset['mode']).toBe('tx-cut');
    expect(rows[1]!.dataset['effectiveTx']).toBe('false');
    expect(rows[1]!.dataset['effectiveRx']).toBe('true');

    expect(rows[2]!.dataset['mode']).toBe('connected');
    expect(rows[2]!.dataset['effectiveTx']).toBe('true');
    expect(rows[2]!.dataset['effectiveRx']).toBe('true');

    // Verify accessible role="group", 4 mode buttons, visible labels, and aria-pressed state.
    const group = rows[0]!.querySelector('[role="group"]')!;
    expect(group.getAttribute('aria-label')).toContain('Gateway');
    expect(group.getAttribute('aria-label')).toContain('ETH.0');
    const buttons = [...group.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual([
      'Connected',
      'Cut RX (TX safe)',
      'Cut TX (RX-only)',
      'Disconnect',
    ]);
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'false',
      'true',
      'false',
      'false',
    ]);
    await expect.element(buttons[1]!).toHaveAccessibleName('Cut RX (TX safe) — Gateway ETH.0');
    await expect.element(buttons[2]!).toHaveAccessibleName('Cut TX (RX-only) — Gateway ETH.0');
  });

  it('filters by peer and network attributes and forwards/validates period-ms', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Gateway', ['CAN1', 'CAN2']), busPeer('Body', ['CAN1'])], {
      Gateway: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
        'ecu.bus.CAN2.connected': reading(true),
        'ecu.bus.CAN2.tx': reading(true),
        'ecu.bus.CAN2.rx': reading(true),
      },
      Body: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const part = await mount(front, { peer: 'Gateway', network: 'CAN2', 'period-ms': '50' });
    const rows = [...part.querySelectorAll<HTMLLIElement>('li.vsil-bus-row')];
    expect(rows.map((r) => `${r.dataset['peer']}/${r.dataset['network']}`)).toEqual([
      'Gateway/CAN2',
    ]);
    expect(front.watchCalls).toHaveLength(1);
    expect(front.watchCalls[0]!.options).toEqual({ periodMs: 50 });
    expect(front.watchCalls[0]!.refs).toEqual([
      { peer: 'Gateway', name: 'ecu.connected' },
      { peer: 'Gateway', name: 'ecu.bus.CAN2.connected' },
      { peer: 'Gateway', name: 'ecu.bus.CAN2.tx' },
      { peer: 'Gateway', name: 'ecu.bus.CAN2.rx' },
    ]);

    for (const bad of ['10', '60001', 'abc']) {
      const badPart = await mount(fakeFront(), { 'period-ms': bad });
      expect(badPart.dataset['error']).toBe('invalid-argument');
      expect(badPart.querySelector('[role=alert]')?.textContent).toContain('period-ms');
    }
  });

  it('sends one atomic multi-variable write batch and emits vsil-write-queued then vsil-write-result', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN.1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN.1.connected': reading(true),
        'ecu.bus.CAN.1.tx': reading(true),
        'ecu.bus.CAN.1.rx': reading(true),
      },
    });

    const enq = deferred<QueuedOperation>();
    const app = deferred<OperationView>();
    front.enqueueBatch.mockReturnValueOnce(enq.promise);

    const part = await mount(front);
    const log: string[] = [];
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => {
      expect(e.bubbles).toBe(true);
      expect(e.composed).toBe(true);
      queued.push(e.detail);
      log.push(`queued:${e.detail.seq}`);
    });
    part.addEventListener('vsil-write-result', (e) => {
      expect(e.bubbles).toBe(true);
      expect(e.composed).toBe(true);
      results.push(e.detail);
      log.push(`result:${e.detail.seq ?? 'none'}:${e.detail.ok ? 'ok' : 'err'}`);
    });

    // Clicking the already-active exact mode is a clean no-op.
    part.querySelector<HTMLButtonElement>('button[data-mode="connected"]')!.click();
    await settle();
    expect(front.enqueueBatch).not.toHaveBeenCalled();

    // Switching to Cut RX sends one atomic batch for all 3 variables.
    const rxCutBtn = part.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    rxCutBtn.click();
    expect(part.dataset['writeStatus']).toBe('sending');
    expect(front.enqueueBatch).toHaveBeenCalledTimes(1);
    expect(front.enqueueBatch).toHaveBeenCalledWith({
      Engine: {
        'ecu.bus.CAN.1.connected': true,
        'ecu.bus.CAN.1.tx': true,
        'ecu.bus.CAN.1.rx': false,
      },
    });
    // While sending, buttons stay focusable with aria-disabled="true" and ignore clicks.
    expect(rxCutBtn.getAttribute('aria-disabled')).toBe('true');
    part.querySelector<HTMLButtonElement>('button[data-mode="tx-cut"]')!.click();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(1);

    enq.resolve({ run_id: 'r1', seq: 7, applied: () => app.promise });
    await settle();
    expect(part.dataset['writeStatus']).toBe('queued');
    expect(queued).toEqual([
      { run_id: 'r1', seq: 7, peer: 'Engine', name: 'ecu.bus.CAN.1', value: 'rx-cut' },
    ]);

    app.resolve({
      run_id: 'r1',
      seq: 7,
      state: 'applied',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 250,
          late: false,
          reason: null,
          applied_writes: 3,
          failed_write: null,
        },
      },
    });
    await settle();
    expect(part.dataset['writeStatus']).toBe('applied');
    expect(results).toEqual([
      {
        ok: true,
        run_id: 'r1',
        seq: 7,
        peer: 'Engine',
        name: 'ecu.bus.CAN.1',
        value: 'rx-cut',
        applied_at_ms: 250,
        late: false,
      },
    ]);
    expect(log).toEqual(['queued:7', 'result:7:ok']);
  });

  it('surfaces WriteError failures as concrete ActionError in vsil-write-result without unhandled rejection', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    front.enqueueBatch.mockRejectedValueOnce(
      new WriteError('refused', 'server busy', 'write-busy'),
    );
    const part = await mount(front);
    const queued: WriteQueuedInfo[] = [];
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', (e) => queued.push(e.detail));
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    part.querySelector<HTMLButtonElement>('button[data-mode="disconnected"]')!.click();
    await settle();
    await settle();

    expect(queued).toEqual([]);
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(false);
    if (!results[0]!.ok) {
      expect(results[0]!.error).toBeInstanceOf(ActionError);
      expect(results[0]!.error.code).toBe('write-busy');
      expect(results[0]!.error.outcome).toBe('refused');
      expect(results[0]!.phase).toBe('not-applied');
      expect(results[0]!.peer).toBe('Engine');
      expect(results[0]!.name).toBe('ecu.bus.CAN1');
      expect(results[0]!.value).toBe('disconnected');
    }
    // Migrated (PR 5b 6-phase writeStatus): previous guarantee ('failed' on refused WriteError) replaced by 'not-applied' | 'unknown'.
    expect(part.dataset['writeStatus']).toBe('not-applied');
    expect(part.querySelector<HTMLElement>('.vsil-note')!.textContent).toBe('server busy');
  });

  it('shows explicit warning when parent ecu.connected === false overrides bus gates', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(false),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(false),
      },
    });

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const warning = row.querySelector<HTMLElement>('.vsil-bus-override')!;
    const rxCutBtn = row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;

    expect(row.dataset['ecuDisconnected']).toBe('true');
    expect(row.dataset['effectiveTx']).toBe('false');
    expect(row.dataset['effectiveRx']).toBe('false');
    expect(row.dataset['mode']).toBe('rx-cut');
    expect(rxCutBtn.getAttribute('aria-pressed')).toBe('true');
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain('ecu.connected = false');
    expect(rxCutBtn.getAttribute('aria-describedby')).toContain(warning.id);

    // Reconnecting ecu.connected clears the override warning and restores effective TX.
    front.cells.watchValues.set({
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(false),
      },
    });
    expect(row.dataset['ecuDisconnected']).toBe('false');
    expect(row.dataset['effectiveTx']).toBe('true');
    expect(row.dataset['effectiveRx']).toBe('false');
    expect(warning.hidden).toBe(true);
  });

  it('preserves keyboard focus on mode buttons across live value updates', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const part = await mount(front);
    const btn = part.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    btn.focus();
    expect(document.activeElement).toBe(btn);

    front.cells.watchValues.set({
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(false),
      },
    });
    expect(document.activeElement).toBe(btn);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
  });

  it('clears the pending mode of a replaced ECU and ignores its late reply on the same row', async () => {
    const front = fakeFront();
    const engine = { ...busPeer('Engine', ['CAN1']), incarnation: 'engine', connection_id: 1 };
    startRunning(front, [engine], {});
    const first = deferred<QueuedOperation>();
    const fresh = deferred<QueuedOperation>();
    front.enqueueBatch.mockReturnValueOnce(first.promise).mockReturnValueOnce(fresh.promise);
    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const button = row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    button.click();
    expect(row.dataset['writeStatus']).toBe('sending');
    front.cells.variablesState.patch({ peers: [{ ...engine, connection_id: 2 }] });
    expect(part.querySelector('button[data-mode="rx-cut"]')).toBe(button);
    expect(row.dataset['writeStatus']).toBe('idle');
    expect(part.dataset['writeStatus']).toBe('idle');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('aria-disabled')).toBe('false');

    button.click();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(2);
    first.reject(new WriteError('no-answer', 'old connection'));
    await settle();
    expect(row.dataset['writeStatus']).toBe('sending');
    expect(part.dataset['writeStatus']).toBe('sending');
    expect(row.textContent).not.toContain('old connection');
    fresh.reject(new WriteError('no-answer', 'new connection'));
    await settle();
    expect(row.dataset['writeStatus']).not.toBe('sending');
  });

  it('keeps other rows live and never shows an old queued result on a restarted peer', async () => {
    const front = fakeFront();
    const engine = { ...busPeer('Engine', ['CAN1']), incarnation: 'first', connection_id: 1 };
    const body = { ...busPeer('Body', ['CAN1']), incarnation: 'body', connection_id: 1 };
    startRunning(front, [engine, body], {});
    const applied = deferred<OperationView>();
    front.enqueueBatch.mockResolvedValueOnce({
      run_id: 'r1',
      seq: 7,
      applied: () => applied.promise,
    });
    const part = await mount(front);
    const engineRow = part.querySelector<HTMLLIElement>('li[data-peer="Engine"]')!;
    const bodyRow = part.querySelector<HTMLLIElement>('li[data-peer="Body"]')!;
    const button = engineRow.querySelector<HTMLButtonElement>('button[data-mode="tx-cut"]')!;
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));
    button.click();
    await settle();
    expect(engineRow.dataset['writeStatus']).toBe('queued');
    front.cells.variablesState.patch({ peers: [engine, { ...body, connection_id: 2 }] });
    expect(engineRow.dataset['writeStatus']).toBe('queued');
    expect(part.dataset['writeStatus']).toBe('queued');
    expect(bodyRow.dataset['writeStatus']).toBe('idle');
    front.cells.variablesState.patch({ peers: [{ ...engine, incarnation: 'next' }, body] });
    expect(engineRow.dataset['writeStatus']).toBe('idle');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    applied.resolve({ run_id: 'r1', seq: 7, state: 'applied', done: true, peers: {} });
    await settle();
    expect(engineRow.dataset['writeStatus']).toBe('idle');
    expect(part.dataset['writeStatus']).toBe('idle');
    expect(results).toMatchObject([{ ok: true, seq: 7, peer: 'Engine' }]);
  });

  it('invalidates a held press on <vsil-bus-gates> across connected: true -> false -> true with identical incarnation/connection_id', async () => {
    const front = fakeFront();
    const engine = { ...busPeer('Engine', ['CAN1']), incarnation: 'inc-1', connection_id: 1 };
    startRunning(front, [engine], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    const part = await mount(front);
    const btn = part.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, composed: true, button: 0, pointerId: 1 }),
    );
    front.cells.variablesState.patch({ peers: [{ ...engine, connected: false }] });
    front.cells.variablesState.patch({ peers: [{ ...engine, connected: true }] });
    btn.dispatchEvent(
      new MouseEvent('click', { bubbles: true, composed: true, button: 0, detail: 1 }),
    );
    await settle();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(0);

    // Fresh press after reconnect succeeds normally.
    btn.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, composed: true, button: 0, pointerId: 2 }),
    );
    btn.dispatchEvent(
      new MouseEvent('click', { bubbles: true, composed: true, button: 0, detail: 1 }),
    );
    await settle();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(1);
    part.remove();
  });

  it('cleanly resets pending and displayed state on run stop, run_id change, and disconnect', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(false),
      },
    });

    const enq1 = deferred<QueuedOperation>();
    front.enqueueBatch.mockReturnValueOnce(enq1.promise);

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    expect(row.dataset['mode']).toBe('rx-cut');

    // Start a write so pending state is 'sending'.
    row.querySelector<HTMLButtonElement>('button[data-mode="connected"]')!.click();
    expect(part.dataset['writeStatus']).toBe('sending');
    expect(row.dataset['writeStatus']).toBe('sending');

    // 1. run_id change resets pending & displayed state; stale rejection does not overwrite idle.
    front.cells.variablesState.patch({ run_id: 'r2' });
    expect(part.dataset['writeStatus']).toBe('idle');
    expect(row.dataset['writeStatus']).toBe('idle');
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['effectiveTx']).toBe('unknown');
    expect(row.dataset['effectiveRx']).toBe('unknown');

    enq1.reject(new WriteError('no-answer', 'old run ended'));
    await settle();
    expect(part.dataset['writeStatus']).toBe('idle');
    expect(row.dataset['writeStatus']).toBe('idle');

    // New values arrive for r2.
    front.cells.watchValues.set({
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(false),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    expect(row.dataset['mode']).toBe('tx-cut');

    // 2. Disconnect resets displayed state & disables writes cleanly.
    front.cells.status.patch({ link: 'offline' });
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['effectiveTx']).toBe('unknown');
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('disconnected');

    // Reconnect restores watch and live state.
    front.cells.status.patch({ link: 'online' });
    expect(row.dataset['mode']).toBe('tx-cut');
    expect(row.dataset['canWrite']).toBe('true');

    // 3. Run stop resets displayed & pending state cleanly.
    front.cells.status.patch({ run: 'ended' });
    front.cells.variablesState.patch({ status: 'ended' });
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('ended');

    front.cells.status.patch({ run: 'none' });
    front.cells.variablesState.patch({ status: 'unknown', run_id: null, peers: [] });
    expect(part.dataset['empty']).toBe('true');
    expect(part.querySelectorAll('li.vsil-bus-row')).toHaveLength(0);
  });

  it('respects launcher allowed.write refusal and cleans up all subscriptions on removal', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    front.cells.session.set({
      launcherState: {
        rev: 1,
        allowed: {
          write: { ok: false, reason: 'scenario-running', message: 'A scenario is running.' },
        },
      },
    } as unknown as SessionView);

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const btn = row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('scenario-running');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    btn.click();
    expect(front.enqueueBatch).not.toHaveBeenCalled();

    setReasonText(() => 'Szenario läuft.');
    front.cells.status.patch({ run: 'running' });
    expect(row.querySelector<HTMLElement>('.vsil-note')!.textContent).toBe('Szenario läuft.');

    part.remove();
    expect(front.subscriptions()).toBe(0);
    expect(part.dataset['empty']).toBeUndefined();
    expect(part.dataset['canWrite']).toBeUndefined();
    expect(part.dataset['writeStatus']).toBeUndefined();
  });

  it('computes live effective TX/RX when a peer exposes ecu.bus.<net>.* without ecu.connected', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Standalone', ['CAN1'], { includeEcuConnected: false })], {
      Standalone: {
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const effective = row.querySelector<HTMLElement>('.vsil-bus-effective')!;
    expect(row.dataset['mode']).toBe('connected');
    expect(row.dataset['effectiveTx']).toBe('true');
    expect(row.dataset['effectiveRx']).toBe('true');
    expect(row.dataset['ecuDisconnected']).toBe('false');
    expect(effective.textContent).toBe('TX on, RX on');

    front.cells.watchValues.set({
      Standalone: {
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(false),
      },
    });
    expect(row.dataset['mode']).toBe('rx-cut');
    expect(row.dataset['effectiveTx']).toBe('true');
    expect(row.dataset['effectiveRx']).toBe('false');
    expect(effective.textContent).toBe('TX on, RX off');
  });

  it('reflects pendingMode in aria-pressed while sending and queued (paused), reverting on failure', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const enq = deferred<QueuedOperation>();
    const app = deferred<OperationView>();
    front.enqueueBatch.mockReturnValueOnce(enq.promise);

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const connectedBtn = row.querySelector<HTMLButtonElement>('button[data-mode="connected"]')!;
    const rxCutBtn = row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;

    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(rxCutBtn.getAttribute('aria-pressed')).toBe('false');

    // While sending: aria-pressed reflects pendingMode without mutating observed data-mode.
    rxCutBtn.click();
    expect(row.dataset['mode']).toBe('connected');
    expect(rxCutBtn.getAttribute('aria-pressed')).toBe('true');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('false');

    // While queued (e.g. paused waiting for next ECU step): aria-pressed remains on rx-cut.
    enq.resolve({ run_id: 'r1', seq: 11, applied: () => app.promise });
    await settle();
    expect(row.dataset['writeStatus']).toBe('queued');
    expect(row.dataset['mode']).toBe('connected');
    expect(rxCutBtn.getAttribute('aria-pressed')).toBe('true');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('false');

    // Failure clears pendingMode so aria-pressed reverts to observed mode.
    // Migrated (PR 5b 6-phase writeStatus): WriteError('failed') with null operation is conservatively 'unknown' per C3B-N.
    app.reject(new WriteError('failed', 'step rejected', 'invalid'));
    await settle();
    expect(row.dataset['writeStatus']).toBe('unknown');
    expect(rxCutBtn.getAttribute('aria-pressed')).toBe('false');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('handles overlapping queued clicks cleanly, allows reverting to observed mode, and preserves newer pendingMode', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const enq1 = deferred<QueuedOperation>();
    const app1 = deferred<OperationView>();
    const enq2 = deferred<QueuedOperation>();
    const app2 = deferred<OperationView>();
    const enq3 = deferred<QueuedOperation>();
    const enq4 = deferred<QueuedOperation>();
    const app4 = deferred<OperationView>();
    front.enqueueBatch
      .mockReturnValueOnce(enq1.promise)
      .mockReturnValueOnce(enq2.promise)
      .mockReturnValueOnce(enq3.promise)
      .mockReturnValueOnce(enq4.promise);

    const part = await mount(front);
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const connectedBtn = row.querySelector<HTMLButtonElement>('button[data-mode="connected"]')!;
    const rxCutBtn = row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    const txCutBtn = row.querySelector<HTMLButtonElement>('button[data-mode="tx-cut"]')!;
    const discBtn = row.querySelector<HTMLButtonElement>('button[data-mode="disconnected"]')!;

    // Queue write #1 (rx-cut).
    rxCutBtn.click();
    enq1.resolve({ run_id: 'r1', seq: 1, applied: () => app1.promise });
    await settle();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(1);
    expect(rxCutBtn.getAttribute('aria-pressed')).toBe('true');

    // Duplicate click matching queued tail rx-cut is suppressed.
    rxCutBtn.click();
    await settle();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(1);

    // Reverting to observed mode (connected) supersedes queued rx-cut.
    connectedBtn.click();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(2);
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    enq2.resolve({ run_id: 'r1', seq: 2, applied: () => app2.promise });
    await settle();
    expect(row.dataset['writeStatus']).toBe('queued');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');

    // Write #1 settles first: #2 is still queued, so status stays queued and connected stays pressed.
    app1.resolve({
      run_id: 'r1',
      seq: 1,
      state: 'applied',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 110,
          late: false,
          reason: null,
          applied_writes: 3,
          failed_write: null,
        },
      },
    });
    await settle();
    expect(row.dataset['writeStatus']).toBe('queued');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(results).toHaveLength(1);

    // Write #3 (disconnected) fails during enqueue: preserves #2's queued pendingMode (connected).
    discBtn.click();
    expect(front.enqueueBatch).toHaveBeenCalledTimes(3);
    expect(discBtn.getAttribute('aria-pressed')).toBe('true');
    enq3.reject(new WriteError('refused', 'busy', 'write-busy'));
    await settle();
    // Migrated (PR 5b 6-phase writeStatus): refused WriteError maps to 'not-applied'.
    expect(row.dataset['writeStatus']).toBe('not-applied');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(discBtn.getAttribute('aria-pressed')).toBe('false');

    // Queue write #4 (tx-cut), then settle #2: tx-cut stays pressed while #4 is still queued.
    txCutBtn.click();
    enq4.resolve({ run_id: 'r1', seq: 4, applied: () => app4.promise });
    await settle();
    app2.resolve({
      run_id: 'r1',
      seq: 2,
      state: 'applied',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 120,
          late: false,
          reason: null,
          applied_writes: 3,
          failed_write: null,
        },
      },
    });
    await settle();
    expect(row.dataset['writeStatus']).toBe('queued');
    expect(txCutBtn.getAttribute('aria-pressed')).toBe('true');

    // Write #4 settles: pendingMode clears back to observed mode (connected).
    app4.resolve({
      run_id: 'r1',
      seq: 4,
      state: 'applied',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 130,
          late: false,
          reason: null,
          applied_writes: 3,
          failed_write: null,
        },
      },
    });
    await settle();
    expect(txCutBtn.getAttribute('aria-pressed')).toBe('false');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('requires link=online for live watch, blocks run=starting and ended session, and guards re-entrant removal', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    expect(front.watchCalls).toHaveLength(1);
    expect(row.dataset['mode']).toBe('connected');

    // Disconnect -> offline closes watch; reconnecting (link='connecting') suppresses pre-sync watch reopening.
    front.cells.status.patch({ link: 'offline' });
    expect(row.dataset['mode']).toBe('unknown');
    front.cells.status.patch({ link: 'connecting' });
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('connecting');
    expect(front.watchCalls).toHaveLength(1);

    // Syncing back online reopens watch cleanly.
    front.cells.status.patch({ link: 'online' });
    expect(front.watchCalls).toHaveLength(2);
    expect(row.dataset['mode']).toBe('connected');

    // run='starting' blocks writes as not-ready and closes live display.
    front.cells.status.patch({ run: 'starting' });
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('not-ready');
    row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!.click();
    expect(front.enqueueBatch).not.toHaveBeenCalled();

    // Back to running, then session.state='ended' blocks as ended even before variables.status transitions.
    front.cells.status.patch({ run: 'running' });
    expect(row.dataset['canWrite']).toBe('true');
    front.cells.session.set({ state: 'ended' } as unknown as SessionView);
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('ended');

    // Re-entrant removal inside vsil-write-queued does not throw or emit post-close events.
    front.cells.session.set({
      state: 'running',
      launcherState: {
        rev: 1,
        allowed: { write: { ok: true, reason: null, message: null, caution: null } },
      },
    } as unknown as SessionView);
    const enq = deferred<QueuedOperation>();
    const appliedSpy = vi.fn(async () => {
      throw new Error('should not be awaited after removal');
    });
    front.enqueueBatch.mockReturnValueOnce(enq.promise);
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-queued', () => part.remove());
    part.addEventListener('vsil-write-result', (e) => results.push(e.detail));

    row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!.click();
    enq.resolve({ run_id: 'r1', seq: 9, applied: appliedSpy });
    await settle();
    expect(appliedSpy).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(front.subscriptions()).toBe(0);
  });

  it('re-seeds fresh watch values on a live session boundary change without resurrecting stale values across double resets', async () => {
    const front = fakeFront();
    const peer = busPeer('Engine', ['CAN1']);
    const r1Values: WatchValues = {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(false),
      },
    };
    startRunning(front, [peer], r1Values);

    let currentWatchValues: WatchValues = r1Values;
    const origWatch = getLowClient(front).variables.watch;
    getLowClient(front).variables.watch = (refs, options) => {
      const w = origWatch(refs, options);
      return {
        ...w,
        values: {
          get: () => currentWatchValues,
          subscribe: w.values.subscribe,
        },
        value: (ref) => currentWatchValues[ref.peer]?.[ref.name],
      };
    };

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    expect(row.dataset['mode']).toBe('rx-cut');

    // Consecutive live session switches r1 -> r2 -> r3 while watch still returns r1Values must stay unknown.
    front.cells.variablesState.patch({ run_id: 'r2' });
    expect(row.dataset['mode']).toBe('unknown');
    front.cells.variablesState.patch({ run_id: 'r3' });
    expect(row.dataset['mode']).toBe('unknown');

    // Switch to r4 with fresh values already present in activeWatch.values -> immediately re-seeds.
    currentWatchValues = {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(false),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    };
    front.cells.variablesState.patch({ run_id: 'r4' });
    expect(row.dataset['mode']).toBe('disconnected');
  });

  it('blocks writes with reason=unsupported when session.launcherState is null and opens no pre-sync watch when mounted connecting', async () => {
    const front = fakeFront();
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    front.cells.status.patch({ link: 'connecting' });
    front.cells.session.set({
      state: 'running',
      launcherState: null,
    } as unknown as SessionView);

    const part = await mount(front);
    expect(front.watchCalls).toHaveLength(0);

    // Once synced online, watch opens, but launcherState === null still blocks writes as unsupported.
    front.cells.status.patch({ link: 'online' });
    expect(front.watchCalls).toHaveLength(1);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    const rxCutBtn = row.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
    expect(row.dataset['canWrite']).toBe('false');
    expect(row.dataset['reason']).toBe('unsupported');
    expect(rxCutBtn.getAttribute('aria-disabled')).toBe('true');
    rxCutBtn.click();
    expect(front.enqueueBatch).not.toHaveBeenCalled();

    // Calling setReasonText after mount updates row notes reactively with zero watch/write side effects.
    const rowNote = row.querySelector<HTMLElement>('.vsil-note')!;
    expect(rowNote.textContent).not.toBe('');
    setReasonText((r) => (r.code === 'unsupported' ? '未対応のランチャー' : null));
    expect(rowNote.textContent).toBe('未対応のランチャー');
    expect(front.watchCalls).toHaveLength(1);
    expect(front.enqueueBatch).not.toHaveBeenCalled();
    setReasonText(null);
    expect(rowNote.textContent).not.toBe('未対応のランチャー');
  });

  it('PR3b RC-05: preserves ActionError.operation and classifies rejected appliedWrites=null/-1 as unknown', async () => {
    const front = fakeFront();
    // Exercise bus-parts.ts's own toActionError path directly via low-level varsApi.enqueue
    (front as { enqueueVariables?: unknown }).enqueueVariables = undefined;
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    const part = await mount(front);
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => {
      results.push((e as CustomEvent<WriteOutcome>).detail);
    });

    for (const appliedWrites of [null, -1] as const) {
      const enq = deferred<QueuedOperation>();
      const app = deferred<OperationView>();
      front.enqueueBatch.mockReturnValueOnce(enq.promise);
      const rxCutBtn = part.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!;
      rxCutBtn.click();
      await settle();
      const op: OperationView = {
        run_id: 'r1',
        seq: appliedWrites === null ? 41 : 42,
        state: 'rejected',
        done: true,
        peers: {
          Engine: {
            state: 'rejected',
            applied_at_ms: null,
            late: false,
            reason: 'partial apply uncertain',
            applied_writes: appliedWrites,
            failed_write: 1,
          },
        },
      };
      enq.resolve({ run_id: 'r1', seq: op.seq, applied: () => app.promise });
      await settle();
      app.reject(new WriteError('failed', 'rejected', 'rejected', op));
      await settle();
    }

    expect(results).toHaveLength(2);
    for (const [idx, expectedSeq] of [
      [0, 41],
      [1, 42],
    ] as const) {
      const r = results[idx]!;
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(ActionError);
        expect(r.error.outcome).toBe('unknown');
        expect(r.error.operation).toMatchObject({ run_id: 'r1', seq: expectedSeq });
      }
    }
  });

  it('C3B-N: delegates plain-object kind=failed fallback to failedOutcome(operation)', async () => {
    const front = fakeFront();
    (front as { enqueueVariables?: unknown }).enqueueVariables = undefined;
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    const part = await mount(front);
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => {
      results.push((e as CustomEvent<WriteOutcome>).detail);
    });

    const enq = deferred<QueuedOperation>();
    const app = deferred<OperationView>();
    front.enqueueBatch.mockReturnValueOnce(enq.promise);
    part.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!.click();
    await settle();
    enq.resolve({ run_id: 'r1', seq: 51, applied: () => app.promise });
    await settle();
    // Plain cross-realm / duck-typed error object (not instanceof WriteError)
    app.reject({
      kind: 'failed',
      code: 'rejected',
      message: 'rejected',
      operation: {
        run_id: 'r1',
        seq: 51,
        state: 'rejected',
        done: true,
        peers: {
          Engine: {
            state: 'rejected',
            applied_writes: null,
            failed_write: 1,
          },
        },
      },
    });
    await settle();

    expect(results).toHaveLength(1);
    const r = results[0]!;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(ActionError);
      expect(r.error.message).toBe('rejected');
      expect(r.error.outcome).toBe('unknown');
      expect(r.error.operation).toMatchObject({ run_id: 'r1', seq: 51 });
    }
  });

  it('produces a clean ActionError message when QUEUED_ON_SETTLED_SYMBOL settles with a plain non-applied OperationView', async () => {
    const front = fakeFront();
    (front as { enqueueVariables?: unknown }).enqueueVariables = undefined;
    startRunning(front, [busPeer('Engine', ['CAN1'])], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });
    const part = await mount(front);
    const results: WriteOutcome[] = [];
    part.addEventListener('vsil-write-result', (e) => {
      results.push((e as CustomEvent<WriteOutcome>).detail);
    });

    let notifySettled: ((outcome: OperationView) => void) | null = null;
    const queuedOp: QueuedOperation = {
      run_id: 'r1',
      seq: 52,
      applied: () => new Promise<OperationView>(() => undefined),
    };
    Object.defineProperty(queuedOp, QUEUED_ON_SETTLED_SYMBOL, {
      value: (listener: (outcome: OperationView) => void) => {
        notifySettled = listener;
        return () => {
          notifySettled = null;
        };
      },
      enumerable: false,
    });
    front.enqueueBatch.mockResolvedValueOnce(queuedOp);
    part.querySelector<HTMLButtonElement>('button[data-mode="tx-cut"]')!.click();
    await settle();
    expect(notifySettled).not.toBeNull();

    notifySettled!({
      run_id: 'r1',
      seq: 52,
      state: 'late',
      done: true,
      peers: {
        Engine: {
          state: 'late',
          applied_at_ms: null,
          late: true,
          reason: 'past sim time',
          applied_writes: 0,
          failed_write: null,
        },
      },
    });
    await settle();

    expect(results).toHaveLength(1);
    const r = results[0]!;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(ActionError);
      expect(r.error.code).toBe('late');
      expect(r.error.outcome).toBe('refused');
      expect(r.error.message).toBe('the write (operation 52) did not apply: late');
      expect(r.error.message).not.toContain('[object Object]');
      expect(r.error.operation).toMatchObject({ run_id: 'r1', seq: 52, state: 'late' });
    }
  });

  it("hides schema rows and resets pending state when an injected 'off' or unknown variables status arrives", async () => {
    const front = fakeFront();
    const peers = [busPeer('Engine', ['CAN1'])];
    startRunning(front, peers, {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    let resolveWrite!: (op: QueuedOperation) => void;
    front.enqueueBatch.mockImplementationOnce(
      () =>
        new Promise<QueuedOperation>((res) => {
          resolveWrite = res;
        }),
    );

    const part = await mount(front);
    expect(part.querySelectorAll('li.vsil-bus-row')).toHaveLength(1);

    // Start a pending write while ready
    part.querySelector<HTMLButtonElement>('button[data-mode="tx-cut"]')!.click();
    await settle();
    expect(part.dataset['writeStatus']).toBe('sending');
    expect(part.querySelector<HTMLLIElement>('li.vsil-bus-row')!.dataset['writeStatus']).toBe(
      'sending',
    );

    // Inject unknown/removed 'off' status on the wire: allowlists must hide schema and reset pending state
    front.cells.variablesState.set({
      run_id: 'r1',
      status: 'off' as unknown as VariablesState['status'],
      reason: null,
      initial: { state: 'pending' },
      peers,
      availability: new Map(),
      peers_omitted: 0,
      variables_omitted: 0,
    });
    await settle();
    expect(part.querySelectorAll('li.vsil-bus-row')).toHaveLength(0);
    expect(part.dataset['writeStatus']).toBe('idle');

    // Returning to ready must not revive the stale pending write from before the 'off' transition
    resolveWrite({
      run_id: 'r1',
      seq: 77,
      applied: () => new Promise<OperationView>(() => undefined),
    });
    front.cells.variablesState.set({
      run_id: 'r1',
      status: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers,
      availability: new Map(),
      peers_omitted: 0,
      variables_omitted: 0,
    });
    await settle();
    const rowAfter = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    expect(part.dataset['writeStatus']).toBe('idle');
    expect(rowAfter.dataset['writeStatus']).toBe('idle');
  });

  it('distinguishes cancelled applied_writes (0 vs null vs positive) in <vsil-bus-gates> status, event phase, and message', async () => {
    const cases: readonly {
      seq: number;
      appliedWrites: number | null;
      expectedPhase: 'not-applied' | 'unknown';
      expectedOutcome: 'refused' | 'unknown';
      expectedSnippet: string;
    }[] = [
      {
        seq: 60,
        appliedWrites: 0,
        expectedPhase: 'not-applied',
        expectedOutcome: 'refused',
        expectedSnippet: 'did not apply: cancelled',
      },
      {
        seq: 61,
        appliedWrites: null,
        expectedPhase: 'unknown',
        expectedOutcome: 'unknown',
        expectedSnippet: 'applied count unknown',
      },
      {
        seq: 62,
        appliedWrites: 1,
        expectedPhase: 'unknown',
        expectedOutcome: 'unknown',
        expectedSnippet: '1 applied',
      },
    ];

    for (const tc of cases) {
      const front = fakeFront();
      (front as { enqueueVariables?: unknown }).enqueueVariables = undefined;
      startRunning(front, [busPeer('Engine', ['CAN1'])], {
        Engine: {
          'ecu.connected': reading(true),
          'ecu.bus.CAN1.connected': reading(true),
          'ecu.bus.CAN1.tx': reading(true),
          'ecu.bus.CAN1.rx': reading(true),
        },
      });
      const part = await mount(front);
      const results: WriteOutcome[] = [];
      part.addEventListener('vsil-write-result', (e) => {
        results.push((e as CustomEvent<WriteOutcome>).detail);
      });

      let onSettledCb: ((outcome: OperationView | ActionError | WriteError) => void) | null = null;
      const queuedOp = {
        run_id: 'r1',
        seq: tc.seq,
        applied: () => new Promise<OperationView>(() => undefined),
        [QUEUED_ON_SETTLED_SYMBOL]: (
          cb: (outcome: OperationView | ActionError | WriteError) => void,
        ) => {
          onSettledCb = cb;
          return () => undefined;
        },
      } as unknown as QueuedOperation;
      front.enqueueBatch.mockResolvedValueOnce(queuedOp);
      part.querySelector<HTMLButtonElement>('button[data-mode="rx-cut"]')!.click();
      await settle();

      expect(onSettledCb).not.toBeNull();
      onSettledCb!({
        run_id: 'r1',
        seq: tc.seq,
        state: 'cancelled',
        done: true,
        peers: {
          Engine: {
            state: 'cancelled',
            applied_at_ms: null,
            late: false,
            reason: 'the simulation ended',
            applied_writes: tc.appliedWrites,
            failed_write: null,
          },
        },
      });
      await settle();

      expect(part.dataset['writeStatus']).toBe(tc.expectedPhase);
      expect(results).toHaveLength(1);
      const r = results[0]!;
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.phase).toBe(tc.expectedPhase);
        expect(r.error.outcome).toBe(tc.expectedOutcome);
        expect(r.error.message).toContain(tc.expectedSnippet);
        expect(r.error.operation?.peers['Engine']?.applied_writes).toBe(tc.appliedWrites);
      }
      part.remove();
    }
  });

  it('never emits "did not apply" in formatFailedOperationMessage for mixed multi-ECU or partial/unknown rejected operations', () => {
    const basePeer = (
      state: string,
      applied_writes: number | null,
      reason: string | null = null,
    ) => ({
      state,
      applied_at_ms: state === 'applied' ? 20 : null,
      late: false,
      reason,
      applied_writes,
      failed_write: null,
    });

    // 1. ECU1: applied + ECU2: cancelled(0) (mixed)
    const msgMixedApplied = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 70,
      state: 'mixed',
      done: true,
      peers: {
        ECU1: basePeer('applied', 2),
        ECU2: basePeer('cancelled', 0, 'the simulation ended'),
      },
    });
    expect(msgMixedApplied).toContain('partially applied');
    expect(msgMixedApplied).not.toContain('did not apply');

    // 2. ECU1: rejected(1) + ECU2: cancelled(0) (mixed)
    const msgMixedRejected = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 71,
      state: 'mixed',
      done: true,
      peers: {
        ECU1: basePeer('rejected', 1, 'setter failed'),
        ECU2: basePeer('cancelled', 0, 'the simulation ended'),
      },
    });
    expect(msgMixedRejected).toContain('partially applied');
    expect(msgMixedRejected).not.toContain('did not apply');

    // 3. ECU1: unknown + ECU2: cancelled(0) (mixed)
    const msgMixedUnknown = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 72,
      state: 'mixed',
      done: true,
      peers: {
        ECU1: basePeer('unknown', null),
        ECU2: basePeer('cancelled', 0, 'the simulation ended'),
      },
    });
    expect(msgMixedUnknown).toContain('applied count unknown');
    expect(msgMixedUnknown).not.toContain('did not apply');

    // 4. Single-ECU rejected(1)
    const msgRejectedOne = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 73,
      state: 'rejected',
      done: true,
      peers: { Engine: basePeer('rejected', 1, 'setter failed') },
    });
    expect(msgRejectedOne).toContain('partially applied');
    expect(msgRejectedOne).toContain('1 applied');
    expect(msgRejectedOne).not.toContain('did not apply');

    // 5. Single-ECU rejected(null) and empty-peers rejected
    const msgRejectedNull = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 74,
      state: 'rejected',
      done: true,
      peers: { Engine: basePeer('rejected', null, 'setter failed') },
    });
    expect(msgRejectedNull).toContain('applied count unknown');
    expect(msgRejectedNull).not.toContain('did not apply');

    const msgRejectedEmpty = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 75,
      state: 'rejected',
      done: true,
      peers: {},
    });
    expect(msgRejectedEmpty).toContain('applied count unknown');
    expect(msgRejectedEmpty).not.toContain('did not apply');

    // 6. Confirmed 0-applied rejected(0) still says "did not apply"
    const msgRejectedZero = formatFailedOperationMessage({
      run_id: 'r1',
      seq: 76,
      state: 'rejected',
      done: true,
      peers: { Engine: basePeer('rejected', 0, 'setter failed') },
    });
    expect(msgRejectedZero).toBe('the write (operation 76) did not apply: rejected');
  });

  it('shows unknown mode, neutral TX/RX, and unpressed disabled buttons when peer.connected is false', async () => {
    const front = fakeFront();
    const engine = { ...busPeer('Engine', ['CAN1']), incarnation: 'inc-1', connection_id: 1 };
    startRunning(front, [engine], {
      Engine: {
        'ecu.connected': reading(true),
        'ecu.bus.CAN1.connected': reading(true),
        'ecu.bus.CAN1.tx': reading(true),
        'ecu.bus.CAN1.rx': reading(true),
      },
    });

    const part = await mount(front);
    const row = part.querySelector<HTMLLIElement>('li.vsil-bus-row')!;
    expect(row.dataset['mode']).toBe('connected');
    expect(row.querySelector('.vsil-bus-effective')!.textContent).toBe('TX on, RX on');

    // Peer disconnects while cached watch values remain present.
    front.cells.variablesState.patch({ peers: [{ ...engine, connected: false }] });
    await settle();

    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['effectiveTx']).toBe('unknown');
    expect(row.dataset['effectiveRx']).toBe('unknown');
    expect(row.dataset['ecuDisconnected']).toBe('false');
    expect(row.dataset['reason']).toBe('peer-disconnected');
    expect(row.querySelector('.vsil-bus-effective')!.textContent).toBe('TX -, RX -');
    const buttons = [...row.querySelectorAll<HTMLButtonElement>('button[data-mode]')];
    expect(buttons).toHaveLength(4);
    expect(buttons.every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(buttons.every((b) => b.getAttribute('aria-disabled') === 'true')).toBe(true);

    part.remove();
  });
});
