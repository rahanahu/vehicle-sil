import { scope } from './test-scope';
// Comprehensive browser Vitest coverage for PR #809 LaunchDraft & SpeedPreference Web Component migration (D1–D7).
import { userEvent } from 'vitest/browser';
import { settle } from '../testing/elements-harness';
import { createLaunchDraft, createSpeedPreference } from '../index';
import type { ConfigList, ConnectEntry, RunTarget, ScenarioList } from '../index';
import { fakeFront, ok, refused } from './fake-front';
import './index';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TARGET_A: RunTarget = { instance: 'inst-1', run_id: 'run-A' };

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it.each(['draft', 'intent'] as const)(
  'discards held Start after the %s changes and launches with the next press',
  async (source) => {
    const front = fakeFront();
    const session = document.createElement('vsil-session');
    session.client = front;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    const start = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(start.getAttribute('aria-disabled')).toBe('false');
    await userEvent.pointer({ target: start, keys: '[MouseLeft>]' });
    if (source === 'draft') {
      session.draft.update({ record_can: true });
    } else {
      run.intent = { record_can: true };
    }
    await settle();
    await userEvent.pointer({ target: start, keys: '[/MouseLeft]' });
    expect(front.spies.start).not.toHaveBeenCalled();

    await userEvent.click(start);
    await settle();
    expect(front.spies.start).toHaveBeenCalledExactlyOnceWith(
      { record_can: true },
      { file: 'simulation.yaml' },
    );
  },
);

describe('D1: DOM mount order & subscriber registration order', () => {
  it('enables selector mode synchronously even when <vsil-run-controls> is mounted BEFORE <vsil-config-select>', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    const pendingConfigs = deferred<ConfigList>();
    front.spies.configs.mockReturnValueOnce(pendingConfigs.promise);

    const session = document.createElement('vsil-session');
    session.client = front;
    const run = document.createElement('vsil-run-controls');
    const cfg = document.createElement('vsil-config-select');
    // Intentionally mount run-controls BEFORE config-select.
    session.append(run, cfg);
    document.body.append(session);
    await settle();

    expect(session.draft.get().mode).toBe('selector');
    expect(session.draft.get().fileStatus).toBe('loading');
    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('configs-loading');
    startBtn.click();
    expect(front.spies.start).not.toHaveBeenCalled();

    // One step beyond: once configs load, Start succeeds with 1 POST /api/run.
    pendingConfigs.resolve({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    await settle();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'sim-a.yaml' });
  });

  it('commits atomic FILE_SCOPED_FIELDS invalidation before notifying an early draft observer registered before all elements', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) =>
      opts?.file === 'sim-a.yaml'
        ? [{ name: 'brake.yaml', path: 'scenarios/brake.yaml', title: null }]
        : [{ name: 'cruise.yaml', path: 'scenarios/cruise.yaml', title: null }],
    );

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const scen = document.createElement('vsil-scenario-select');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, scen, run);

    let earlyObservedClean = false;
    const off = session.draft.subscribe((snap) => {
      if (snap.file === 'sim-b.yaml' && !earlyObservedClean) {
        earlyObservedClean =
          snap.selection.variant === null &&
          snap.selection.scenario === null &&
          snap.selection.case === null &&
          Object.keys(snap.selection.connect).length === 0 &&
          snap.selection.disable.length === 0 &&
          snap.selection.parameters.length === 0 &&
          snap.selection.record_can === true;
        run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
      }
    });

    document.body.append(session);
    await settle();

    session.draft.update({
      variant: 'v1',
      scenario: 'scenarios/brake.yaml',
      case: 'nominal',
      params: { target_kph: 80 },
      disable: ['Dashboard'],
      record_can: true,
    });
    session.draft.setConnect('CAN1', 'vcan0');
    session.draft.stageParameters({ 'Engine.gain': 2 });

    const cfgSel = cfg.querySelector('select')!;
    cfgSel.value = 'sim-b.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    off();

    expect(earlyObservedClean).toBe(true);
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { record_can: true },
      { file: 'sim-b.yaml' },
    );
  });
});

describe('D2: detach, move, and unmounted selectors', () => {
  it('invalidates all FILE_SCOPED_FIELDS even when 0 selector elements are mounted, and preserves connect across <vsil-connect> detach/reattach', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) =>
      opts?.file === 'sim-a.yaml'
        ? [{ name: 'brake.yaml', path: 'scenarios/brake.yaml', title: null }]
        : [{ name: 'cruise.yaml', path: 'scenarios/cruise.yaml', title: null }],
    );

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const scen = document.createElement('vsil-scenario-select');
    const conn = document.createElement('vsil-connect');
    conn.network = 'CAN1';
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, scen, conn, run);
    document.body.append(session);
    await settle();

    session.draft.update({
      variant: 'v1',
      scenario: 'scenarios/brake.yaml',
      case: 'nominal',
      params: { kph: 60 },
      after_scenario: 'pause',
      disable: ['Brake'],
      manual: ['Engine'],
      record: ['Engine.rpm'],
      record_events: true,
    });
    session.draft.setConnect('CAN1', 'vcan0');
    session.draft.stageParameters({ 'Engine.gain': 3 });

    // Detach <vsil-connect> and <vsil-scenario-select> WITHOUT changing file -> connect & scenario MUST survive!
    conn.remove();
    scen.remove();
    await settle();
    expect(session.draft.get().selection.connect).toEqual({ CAN1: 'vcan0' });
    expect(session.draft.get().selection.scenario).toBe('scenarios/brake.yaml');

    // Reattach <vsil-connect> -> still displays 'vcan0' on sim-a.yaml.
    session.append(conn);
    await settle();
    expect(conn.querySelector('select')!.value).toBe('vcan0');
    expect(conn.dataset['chosen']).toBe('vcan0');

    // Now detach BOTH selectors and switch config sim-a.yaml -> sim-b.yaml with 0 selectors mounted.
    conn.remove();
    await settle();
    const cfgSel = cfg.querySelector('select')!;
    cfgSel.value = 'sim-b.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));

    const selB = session.draft.get().selection;
    expect(selB.variant).toBeNull();
    expect(selB.scenario).toBeNull();
    expect(selB.case).toBeNull();
    expect(selB.params).toEqual({});
    expect(selB.after_scenario).toBe('stop');
    expect(selB.disable).toEqual([]);
    expect(selB.manual).toEqual([]);
    expect(selB.record).toEqual([]);
    expect(selB.connect).toEqual({});
    expect(selB.parameters).toEqual([]);
    expect(selB.record_events).toBe(true); // independent field preserved

    // Remounting <vsil-scenario-select> and <vsil-connect> shows clean sim-b.yaml state.
    session.append(scen, conn);
    await settle();
    expect([...scen.querySelector('select')!.options].map((o) => o.value)).toEqual([
      '',
      'scenarios/cruise.yaml',
    ]);
    expect(scen.querySelector('select')!.value).toBe('');
    expect(conn.querySelector('select')!.value).toBe('none');

    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { record_events: true },
      { file: 'sim-b.yaml' },
    );

    // Genuine disconnect disposes owned LaunchDraft & SpeedPreference -> 0 leaked Front subscriptions.
    session.remove();
    await settle();
    expect(front.subscriptions()).toBe(0);
  });
});

describe('D3: two <vsil-session> sharing Front, explicit .draft sharing, and child file isolation', () => {
  it('isolates two <vsil-session> hosts on the same Front by default, and syncs when sharing explicit .draft', async () => {
    const sharedFront = fakeFront();
    sharedFront.cells.status.patch({ file: 'sim-a.yaml' });
    sharedFront.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const s1 = document.createElement('vsil-session');
    s1.client = sharedFront;
    const cfg1 = document.createElement('vsil-config-select');
    const run1 = document.createElement('vsil-run-controls');
    s1.append(cfg1, run1);

    const s2 = document.createElement('vsil-session');
    s2.client = sharedFront;
    const cfg2 = document.createElement('vsil-config-select');
    const run2 = document.createElement('vsil-run-controls');
    s2.append(cfg2, run2);

    document.body.append(s1, s2);
    await settle();

    // Separate owned LaunchDraft & SpeedPreference per <vsil-session> element instance.
    expect(s1.draft).not.toBe(s2.draft);
    expect(s1.speedPreference).not.toBe(s2.speedPreference);

    cfg1.querySelector('select')!.value = 'sim-b.yaml';
    cfg1.querySelector('select')!.dispatchEvent(new Event('change', { bubbles: true }));
    s1.draft.update({ record_can: true });
    expect(s1.draft.get().file).toBe('sim-b.yaml');
    expect(s2.draft.get().file).toBe('sim-a.yaml');
    expect(s2.draft.get().selection.record_can).toBe(false);

    // Explicit sharing via `.draft` on session2 OR directly on a child element wins over parent lookup.
    const explicitDraft = createLaunchDraft(sharedFront, {
      mode: 'selector',
      initialFilePolicy: 'default',
    });
    try {
      s1.draft = explicitDraft;
      s2.draft = explicitDraft;
      await settle();

      cfg1.querySelector('select')!.value = 'sim-b.yaml';
      cfg1.querySelector('select')!.dispatchEvent(new Event('change', { bubbles: true }));
      expect(cfg2.querySelector('select')!.value).toBe('sim-b.yaml');

      // Explicit `.draft` on child overrides parent session's draft.
      const childOnlyDraft = createLaunchDraft(sharedFront, {
        mode: 'fixed',
        file: 'child-fixed.yaml',
      });
      try {
        run2.draft = childOnlyDraft;
        await settle();
        run2.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
        await settle();
        expect(sharedFront.spies.start).toHaveBeenLastCalledWith({}, { file: 'child-fixed.yaml' });
        run2.draft = null;
      } finally {
        childOnlyDraft.dispose();
      }

      // Disconnecting s1 & s2 must NOT dispose externally injected explicitDraft or close sharedFront.
      s1.remove();
      s2.remove();
      await settle();
      expect(explicitDraft.get().disposed).toBe(false);
      expect(sharedFront.close).not.toHaveBeenCalled();
    } finally {
      explicitDraft.dispose();
    }
    expect(sharedFront.subscriptions()).toBe(0);
  });

  it('isolates child with mismatched file attribute in a ref-counted session-scoped fixed-file LaunchDraft', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [{ path: 'sim-a.yaml', simulation: true }],
      truncated: false,
    });
    front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) =>
      opts?.file === 'sim-b.yaml'
        ? [{ name: 'b_scen.yaml', path: 'scenarios/b_scen.yaml', title: null }]
        : [{ name: 'a_scen.yaml', path: 'scenarios/a_scen.yaml', title: null }],
    );

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const scenB = document.createElement('vsil-scenario-select');
    scenB.file = 'sim-b.yaml';
    const runB = document.createElement('vsil-run-controls');
    runB.file = 'sim-b.yaml';
    session.append(cfg, scenB, runB);
    document.body.append(session);
    await settle();

    // Only 1 GET /api/configs (from session's selector draft; fixed-file draft for sim-b.yaml makes 0).
    expect(front.spies.configs).toHaveBeenCalledTimes(1);

    // Mutate parent session draft (sim-a.yaml): MUST NOT mix into sim-b.yaml children!
    session.draft.update({ variant: 'var_a', disable: ['ECU_A'], record_can: true });
    session.draft.setConnect('CAN1', 'vcan0');

    // scenB and runB share the session-scoped fixed-file draft for sim-b.yaml!
    const selB = scenB.querySelector('select')!;
    selB.value = 'scenarios/b_scen.yaml';
    selB.dispatchEvent(new Event('change'));

    runB.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/b_scen.yaml' },
      { file: 'sim-b.yaml' },
    );

    // Removing all sim-b.yaml borrowers drops ref-count to 0 and disposes sim-b.yaml's fixed draft.
    const subsWithB = front.subscriptions();
    scenB.remove();
    runB.remove();
    await settle();
    expect(front.subscriptions()).toBeLessThan(subsWithB);

    session.remove();
    await settle();
    expect(front.subscriptions()).toBe(0);
  });

  it('persists file-mode="selector" and selectorMode across session.client swaps', async () => {
    const f1 = fakeFront();
    f1.spies.configs.mockResolvedValue({
      files: [{ path: 'f1.yaml', simulation: true }],
      truncated: false,
    });
    const f2 = fakeFront();
    f2.spies.configs.mockResolvedValue({
      files: [{ path: 'f2.yaml', simulation: true }],
      truncated: false,
    });

    const session = document.createElement('vsil-session');
    session.setAttribute('file-mode', 'selector');
    session.client = f1;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    expect(session.draft.get().mode).toBe('selector');
    expect(session.draft.get().file).toBe('f1.yaml');

    session.client = f2;
    await settle();
    expect(f1.subscriptions()).toBe(0);
    expect(session.draft.get().mode).toBe('selector');
    expect(session.draft.get().file).toBe('f2.yaml');
  });
});

describe('D4: all 7 unconfirmed selector states + fixed-file zero-configs mode', () => {
  it('refuses Start with 0 POST /api/run and selectedIndex = -1 across all 7 non-confirmed selector states', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    const pending = deferred<ConfigList>();
    front.spies.configs.mockReturnValueOnce(pending.promise);

    // Use initialFilePolicy: 'none' explicitly to cover 'unselected' alongside the other 6 states.
    const draft = createLaunchDraft(front, { mode: 'selector', initialFilePolicy: 'none' });
    try {
      const session = document.createElement('vsil-session');
      session.client = front;
      session.draft = draft;
      const cfg = document.createElement('vsil-config-select');
      const run = document.createElement('vsil-run-controls');
      session.append(cfg, run);
      document.body.append(session);
      await settle();

      const sel = cfg.querySelector('select')!;
      const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
      const startWhy = document.getElementById(startBtn.getAttribute('aria-describedby')!)!;
      const expectRefused = (code: string) => {
        expect(startBtn.getAttribute('aria-disabled')).toBe('true');
        expect(startBtn.dataset['reason']).toBe(code);
        expect(startWhy.hidden).toBe(false);
        expect(startWhy.textContent).not.toBe('');
        startBtn.click();
        expect(front.spies.start).not.toHaveBeenCalled();
      };

      // 1. loading
      expect(cfg.dataset['fileStatus']).toBe('loading');
      expectRefused('configs-loading');

      // 2. error
      pending.reject(new Error('503 server error'));
      await settle();
      expect(cfg.dataset['fileStatus']).toBe('error');
      expectRefused('configs-error');

      // 3. empty
      front.spies.configs.mockResolvedValueOnce({ files: [], truncated: false });
      await draft.reloadConfigs();
      expect(cfg.dataset['fileStatus']).toBe('empty');
      expect(sel.disabled).toBe(true);
      expectRefused('no-configs');

      // 4. unselected (loaded non-empty list with exact 2 options, NO placeholder <option>, selectedIndex === -1)
      front.spies.configs.mockResolvedValueOnce({
        files: [
          { path: 'sim-a.yaml', simulation: true },
          { path: 'sim-b.yaml', simulation: true },
        ],
        truncated: false,
      });
      await draft.reloadConfigs();
      expect(cfg.dataset['fileStatus']).toBe('unselected');
      expect(sel.options).toHaveLength(2);
      expect(sel.selectedIndex).toBe(-1);
      expectRefused('file-unselected');

      // 5. cleared
      draft.setFile('sim-a.yaml');
      draft.clearFile();
      expect(cfg.dataset['fileStatus']).toBe('cleared');
      expect(sel.options).toHaveLength(2);
      expect(sel.selectedIndex).toBe(-1);
      expectRefused('file-cleared');

      // 6. out-of-list
      draft.setFile('ghost.yaml');
      expect(cfg.dataset['fileStatus']).toBe('out-of-list');
      expect(sel.options).toHaveLength(2);
      expect(sel.selectedIndex).toBe(-1);
      expectRefused('file-not-listed');

      // 7. unconfirmed (truncated list where selected file is absent)
      front.spies.configs.mockResolvedValueOnce({
        files: [{ path: 'sim-b.yaml', simulation: true }],
        truncated: true,
      });
      draft.setFile('sim-a.yaml');
      await draft.reloadConfigs();
      expect(cfg.dataset['fileStatus']).toBe('unconfirmed');
      expect(cfg.dataset['truncated']).toBe('true');
      expect(sel.options).toHaveLength(1);
      expect(sel.selectedIndex).toBe(-1);
      expectRefused('file-unconfirmed');

      // Scoped / explicit `.intent` override MUST NOT bypass unconfirmed state.
      run.intent = { speed: 'max' };
      expectRefused('file-unconfirmed');
      run.intent = null;

      // One step beyond: choosing a listed file confirms and lets Start send 1 POST /api/run.
      sel.value = 'sim-b.yaml';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(cfg.dataset['fileStatus']).toBe('confirmed');
      expect(startBtn.getAttribute('aria-disabled')).toBe('false');
      startBtn.click();
      await settle();
      expect(front.spies.start).toHaveBeenCalledTimes(1);
      expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'sim-b.yaml' });
    } finally {
      draft.dispose();
    }
  });

  it('supports fixed-file <vsil-session file="fixed.yaml"> with 0 GET /api/configs', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: null });

    const session = document.createElement('vsil-session');
    session.file = 'fixed.yaml';
    session.client = front;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    expect(front.spies.configs).not.toHaveBeenCalled();
    expect(session.draft.get().mode).toBe('fixed');
    expect(session.draft.get().file).toBe('fixed.yaml');
    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'fixed.yaml' });
  });
});

describe('D5: re-entry, A->B->A, and slow errors', () => {
  it('ignores out-of-order late A#1/B#1 scenario & connection errors/responses and succeeds on A#2', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'a.yaml', simulation: true },
        { path: 'b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const a1Scen = deferred<ScenarioList>();
    const b1Scen = deferred<ScenarioList>();
    const a2Scen = deferred<ScenarioList>();
    let scenCall = 0;
    front.spies.lowScenarios.mockImplementation(() => {
      scenCall += 1;
      if (scenCall === 1) return a1Scen.promise;
      if (scenCall === 2) return b1Scen.promise;
      return a2Scen.promise;
    });

    const a1Conn = deferred<ConnectEntry[]>();
    front.spies.connections.mockReturnValueOnce(a1Conn.promise);

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const scen = document.createElement('vsil-scenario-select');
    const conn = document.createElement('vsil-connect');
    conn.network = 'ETH_EXT';
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, scen, conn, run);
    document.body.append(session);
    await settle();

    // Open connections on A#1 (stays pending), then rapidly switch A -> B -> A.
    conn.querySelector('select')!.dispatchEvent(new Event('pointerdown'));
    const cfgSel = cfg.querySelector('select')!;
    cfgSel.value = 'b.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    cfgSel.value = 'a.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));

    // Resolve A#2 cleanly, THEN reject late A#1 and B#1 out of order.
    a2Scen.resolve({
      file: 'a.yaml',
      directory: 'scenarios',
      found: true,
      scenarios: [{ name: 'fresh_a.yaml', path: 'scenarios/fresh_a.yaml', title: null }],
      truncated: false,
    });
    await settle();

    a1Scen.reject(new Error('late A1 failure'));
    b1Scen.resolve({
      file: 'b.yaml',
      directory: 'scenarios',
      found: true,
      scenarios: [{ name: 'stale_b.yaml', path: 'scenarios/stale_b.yaml', title: null }],
      truncated: false,
    });
    a1Conn.reject(new Error('late A1 conn failure'));
    await settle();

    // A#2 state is untouched by late errors/responses.
    const scenSel = scen.querySelector('select')!;
    expect([...scenSel.options].map((o) => o.value)).toEqual(['', 'scenarios/fresh_a.yaml']);
    expect(conn.dataset['error']).toBeUndefined();

    // One step beyond: selecting fresh_a.yaml and clicking Start succeeds with 1 POST /api/run.
    scenSel.value = 'scenarios/fresh_a.yaml';
    scenSel.dispatchEvent(new Event('change'));
    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/fresh_a.yaml' },
      { file: 'a.yaml' },
    );
  });
});

describe('D6: Free-Run toggle & restore', () => {
  it('preserves scenario in draft while stripping SCENARIO_SCOPED_FIELDS in Free-Run, allows start_paused & staged parameters, and validates restore on OFF', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockResolvedValue([
      { name: 'brake.yaml', path: 'scenarios/brake.yaml', title: null },
    ]);

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const scen = document.createElement('vsil-scenario-select');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, scen, run);
    document.body.append(session);
    await settle();

    session.draft.update({
      variant: 'v1',
      scenario: 'scenarios/brake.yaml',
      case: 'nominal',
      params: { target_kph: 80 },
      after_scenario: 'pause',
      record_after_fail_ms: 500,
      start_paused: true,
    });
    session.draft.stageParameters({ 'Engine.gain': 2 });

    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    const startPausedCb = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    const freeRunCb = run.querySelector<HTMLInputElement>('input[data-option="free-run"]')!;

    // With scenario active + start_paused + staged parameters -> refused, keeping start_paused checkbox interactive!
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('start-paused-with-scenario');
    expect(startPausedCb.checked).toBe(true);
    expect(startPausedCb.disabled).toBe(false);

    // Toggle Free-Run ON: preserves scenario in selection, strips SCENARIO_SCOPED_FIELDS, allows start_paused & parameters!
    freeRunCb.checked = true;
    freeRunCb.dispatchEvent(new Event('change'));
    expect(run.freeRun).toBe(true);
    expect(session.draft.get().selection.scenario).toBe('scenarios/brake.yaml');
    expect(session.draft.get().scenario).toBeNull();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');

    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { variant: 'v1', start_paused: true },
      { file: 'sim-a.yaml', parameters: [{ peer: 'Engine', name: 'gain', value: 2 }] },
    );

    // Toggle Free-Run OFF: restores scenario; start_paused and staged parameters block Start until explicitly resolved.
    freeRunCb.checked = false;
    freeRunCb.dispatchEvent(new Event('change'));
    expect(session.draft.get().scenario).toBe('scenarios/brake.yaml');
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('start-paused-with-scenario');
    expect(startPausedCb.checked).toBe(true);
    expect(startPausedCb.disabled).toBe(false);

    // Unchecking start_paused resolves start-paused-with-scenario; staged parameters still block until cleared.
    startPausedCb.checked = false;
    startPausedCb.dispatchEvent(new Event('change'));
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('staged-parameters-with-scenario');

    // Clearing staged parameters lets Start succeed with restored scenario (and no start_paused).
    session.draft.clearStagedParameters();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      {
        variant: 'v1',
        scenario: 'scenarios/brake.yaml',
        case: 'nominal',
        params: { target_kph: 80 },
        after_scenario: 'pause',
        record_after_fail_ms: 500,
      },
      { file: 'sim-a.yaml' },
    );

    // Free-Run ON -> scenario list drops brake.yaml -> Free-Run OFF -> scenario is out-of-list (never revived as valid).
    freeRunCb.checked = true;
    freeRunCb.dispatchEvent(new Event('change'));
    front.spies.scenarios.mockResolvedValueOnce([]);
    await session.draft.reloadScenarios();
    freeRunCb.checked = false;
    freeRunCb.dispatchEvent(new Event('change'));
    expect(session.draft.get().scenarioStatus).toBe('out-of-list');
    expect(startBtn.dataset['reason']).toBe('scenario-not-listed');

    // Free-Run ON -> config switch A -> B -> Free-Run OFF -> old A scenario stays cleared (null).
    freeRunCb.checked = true;
    freeRunCb.dispatchEvent(new Event('change'));
    session.draft.setFile('sim-b.yaml');
    freeRunCb.checked = false;
    freeRunCb.dispatchEvent(new Event('change'));
    expect(session.draft.get().selection.scenario).toBeNull();
  });
});

describe('D7: running-edit deferred check & SpeedPreference isolation/locking', () => {
  it('allows draft edits while running with 0 commands to active run, preserves preferred speed across runs/edits, and shows realTimeLock.reason', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: TARGET_A.run_id,
      target: TARGET_A,
      file: 'sim-a.yaml',
    });
    front.cells.clock.patch({ speed: 1 });
    front.cells.controls.patch({
      start: refused('already-running', 'A run is already going.'),
      speed: { ...ok(), min: 0.1, max: 100, fastest: true },
    });

    const speedPref = createSpeedPreference(front);
    const autoDraft = createLaunchDraft(front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      checkMode: 'auto',
      checkDelayMs: 0,
      deferCheckWhileRunning: true,
      preferredSpeed: speedPref.preferred,
    });
    const unbindIdle = speedPref.bindIdleCheck(autoDraft);

    try {
      const session = document.createElement('vsil-session');
      session.client = front;
      session.draft = autoDraft;
      session.speedPreference = speedPref;
      const run = document.createElement('vsil-run-controls');
      const time = document.createElement('vsil-time-controls');
      time.speeds = '0.5 1 5 max';
      session.append(run, time);
      document.body.append(session);
      await settle();

      // 1. Editing draft while running sends 0 commands to active run and defers check.
      const cbCan = run.querySelector<HTMLInputElement>('input[data-option="record-can"]')!;
      cbCan.checked = true;
      cbCan.dispatchEvent(new Event('change'));
      expect(autoDraft.get().check.status).toBe('deferred');
      expect(autoDraft.get().check.reason?.code).toBe('check-deferred-while-running');
      expect(front.spies.stop).not.toHaveBeenCalled();
      expect(front.spies.pause).not.toHaveBeenCalled();
      expect(front.spies.start).not.toHaveBeenCalled();
      expect(front.spies.check).not.toHaveBeenCalled();

      // 2. Active speed change calls front.time.setSpeed(..., { target }) and stores preferred = 5.
      const speedSel = time.querySelector('select')!;
      speedSel.value = '5';
      speedSel.dispatchEvent(new Event('change'));
      await settle();
      expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });
      expect(speedPref.get().preferred).toBe(5);

      // 3. Another screen's run speed on clock does NOT overwrite operator's preferred speed.
      front.cells.clock.patch({ speed: 0.5 });
      expect(speedSel.value).toBe('0.5');
      expect(speedSel.dataset['preferred']).toBe('5');
      expect(speedPref.get().preferred).toBe(5);

      // 4. Transition to ended: deferred check runs automatically once (0 auto-start), and preferred speed 5 restores!
      front.cells.status.patch({ run: 'ended', run_id: null, target: null });
      front.cells.controls.patch({ start: ok() });
      await new Promise((r) => setTimeout(r, 20));
      await settle();
      expect(front.spies.check).toHaveBeenCalledTimes(1);
      expect(front.spies.start).not.toHaveBeenCalled();
      expect(speedSel.value).toBe('5');
      expect(speedPref.get().preferred).toBe(5);

      // Draft edits & reset NEVER clear preferred speed!
      autoDraft.update({ record_events: true });
      autoDraft.reset();
      expect(speedPref.get().preferred).toBe(5);
      expect(speedSel.value).toBe('5');

      // 5. Idle real-time lock (outside connection in draft): effective speed displays 1, preferred stays 5, reason is visible!
      autoDraft.setConnect('ETH_EXT', 'eth0');
      expect(speedPref.get().preferred).toBe(5);
      expect(speedPref.get().effective).toBe(1);
      expect(speedSel.value).toBe('1');
      expect(speedSel.dataset['preferred']).toBe('5');
      expect(speedSel.dataset['reason']).toBe('outside-real-time');
      const speedWhy = document.getElementById(speedSel.getAttribute('aria-describedby')!)!;
      expect(speedWhy.hidden).toBe(false);
      expect(speedWhy.textContent).toContain('ETH_EXT');

      // Removing outside connection restores effective speed = 5 and clears lock reason; Start sends { speed: 5 }.
      autoDraft.setConnect('ETH_EXT', 'none');
      expect(speedSel.value).toBe('5');
      expect(speedSel.dataset['reason']).toBeUndefined();
      expect(speedWhy.hidden).toBe(true);
      run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
      await settle();
      expect(front.spies.start).toHaveBeenLastCalledWith({ speed: 5 }, { file: 'sim-a.yaml' });
      // Preferred speed stays 5 even after Start!
      expect(speedPref.get().preferred).toBe(5);
    } finally {
      unbindIdle();
      autoDraft.dispose();
      speedPref.dispose();
    }
  });
});

describe('Review & Challenger regressions (CE-1 through CE-5)', () => {
  it('CE-1: scoped <vsil-time-controls> preserves preferred speed across unrelated the session draft updates and file switches', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    front.cells.controls.patch({
      start: ok(),
      speed: { ...ok(), min: 0.1, max: 100, fastest: true },
    });

    const time = document.createElement('vsil-time-controls');
    time.speeds = '0.5 1 2 5 max';
    const run = document.createElement('vsil-run-controls');
    scope(front).append(time, run);
    await settle();

    // Pick speed 5 via <vsil-time-controls>.
    const speedSel = time.querySelector('select')!;
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    await settle();
    expect(speedSel.value).toBe('5');
    expect(speedSel.dataset['preferred']).toBe('5');

    // Unrelated scope(front).draft.update(...) and setFile(...) MUST NOT clear preferred speed.
    scope(front).draft.update({ record_can: true });
    expect(speedSel.value).toBe('5');
    expect(speedSel.dataset['preferred']).toBe('5');

    scope(front).draft.setFile('sim-b.yaml');
    expect(speedSel.value).toBe('5');
    expect(speedSel.dataset['preferred']).toBe('5');

    // Next valid operation: Start sends speed: 5 alongside non-file-scoped record_can: true.
    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { record_can: true, speed: 5 },
      { file: 'sim-b.yaml' },
    );

    // Adjacent path: explicit scope(front).speedPreference.setPreferred(2) -> user changes to 5 -> unrelated update while running
    // MUST NOT revert back to 2 or call front.time.setSpeed(2).
    scope(front).speedPreference.setPreferred(2);
    await settle();
    expect(speedSel.dataset['preferred']).toBe('2');

    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    front.cells.clock.patch({ speed: 2 });
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change'));
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(front.spies.setSpeed).toHaveBeenLastCalledWith(5, { target: TARGET_A });

    scope(front).draft.update({ variant: 'v1' });
    await settle();
    expect(front.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(speedSel.dataset['preferred']).toBe('5');

    // Explicit scope(front).speedPreference.setPreferred(null) clears preferred speed back to default.
    front.cells.status.patch({ run: 'none', run_id: null, target: null });
    scope(front).speedPreference.setPreferred(null);
    await settle();
    expect(speedSel.dataset['preferred']).toBeUndefined();
    expect(speedSel.value).toBe('1');
  });

  it('CE-2: scoped fixed-file <vsil-run-controls file="B.yaml"> isolates immediately when the session draft switches to A.yaml', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'A.yaml' });
    const pendingConfigs = deferred<ConfigList>();
    front.spies.configs.mockReturnValueOnce(pendingConfigs.promise);
    front.spies.scenarios.mockImplementation(async (file?: string) => {
      if (file === 'A.yaml') {
        return [{ name: 'a.yaml', path: 'scenarios/a.yaml', title: null }];
      }
      return [];
    });

    // Mount both before configs resolve (scope(front).draft.get().file is still null).
    const cfg = document.createElement('vsil-config-select');
    const runB = document.createElement('vsil-run-controls');
    runB.setAttribute('file', 'B.yaml');
    scope(front).append(cfg, runB);
    await settle();

    // Configs resolve -> <vsil-config-select> selects A.yaml in scope(front).draft.
    pendingConfigs.resolve({
      files: [
        { path: 'A.yaml', simulation: true },
        { path: 'B.yaml', simulation: true },
      ],
      truncated: false,
    });
    await settle();
    expect(scope(front).draft.get().file).toBe('A.yaml');

    // Selecting scenario & variant on A.yaml MUST NEVER leak into runB (fixed B.yaml).
    scope(front).draft.update({ scenario: 'scenarios/a.yaml', variant: 'vA' });
    await settle();

    const startB = runB.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(startB.getAttribute('aria-disabled')).toBe('false');
    startB.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'B.yaml' });

    // A fixed-file draft remains independent even after the selector chooses the same file.
    scope(front).draft.setFile('B.yaml');
    scope(front).draft.update({ record_can: true });
    await settle();
    startB.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(2);
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'B.yaml' });
  });

  it('CE-3: <vsil-run-controls> with .intent enforces single-flight Start and recovers after resolve or sync throw', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    const pendingStart = deferred<void>();
    front.spies.start.mockReturnValueOnce(pendingStart.promise);

    const session = document.createElement('vsil-session');
    session.client = front;
    const run = document.createElement('vsil-run-controls');
    run.intent = { record_can: true };
    session.append(run);
    document.body.append(session);
    await settle();

    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');

    // Two synchronous clicks while Start is in flight dispatch only ONE front.run.start.
    startBtn.click();
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('busy');
    startBtn.click();
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    // Resolving releases the in-flight lock so the next Start succeeds.
    pendingStart.resolve(undefined);
    await settle();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(2);

    // Adjacent path: synchronous throw from front.run.start releases the in-flight lock too.
    front.spies.start.mockImplementationOnce(() => {
      throw new Error('sync start failure');
    });
    startBtn.click();
    await settle();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(4);
  });

  it('CE-4: <vsil-run-controls> keeps scenarios-loading reason after synchronous reloadScenarios transition', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    const pendingScenarios = deferred<ScenarioList>();
    front.spies.lowScenarios.mockReturnValueOnce(pendingScenarios.promise);

    const session = document.createElement('vsil-session');
    session.setAttribute('file', 'sim-a.yaml');
    session.client = front;
    const run = document.createElement('vsil-run-controls');
    session.append(run);
    document.body.append(session);
    await settle();

    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    // Draft starts with scenarios.status === 'idle'. Setting scenario triggers reloadScenarios() synchronously.
    session.draft.update({ scenario: 'scenarios/a.yaml' });
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('scenarios-loading');

    // Once scenarios resolve, Start becomes eligible and sends the selected scenario.
    pendingScenarios.resolve({
      file: 'sim-a.yaml',
      directory: 'scenarios',
      found: true,
      scenarios: [{ name: 'a.yaml', path: 'scenarios/a.yaml', title: null }],
      truncated: false,
    });
    await settle();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/a.yaml' },
      { file: 'sim-a.yaml' },
    );
  });

  it('CE-5: injecting a shared external SpeedPreference into two <vsil-session> hosts never clobbers or leaks bindIdleCheck', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });

    const sharedSpeed = createSpeedPreference(front);
    const sharedDraft = createLaunchDraft(front, {
      mode: 'fixed',
      file: 'sim-a.yaml',
      loadScenarios: 'on-demand',
      preferredSpeed: sharedSpeed.preferred,
    });
    const callerUnbind = sharedSpeed.bindIdleCheck(sharedDraft);

    try {
      const s1 = document.createElement('vsil-session');
      s1.client = front;
      s1.draft = sharedDraft;
      s1.speedPreference = sharedSpeed;

      const s2 = document.createElement('vsil-session');
      s2.client = front;
      s2.draft = sharedDraft;
      s2.speedPreference = sharedSpeed;

      document.body.append(s1, s2);
      await settle();

      // Detaching s1 must NEVER unbind the caller's idleCheck wiring used by s2.
      s1.remove();
      await settle();

      sharedDraft.setConnect('ETH_EXT', 'eth0');
      expect(sharedSpeed.get().realTimeLock?.reason?.code).toBe('outside-real-time');

      // Detaching s2 leaves caller-owned wiring intact until caller unbinds and disposes.
      s2.remove();
      await settle();
      expect(sharedSpeed.get().realTimeLock?.reason?.code).toBe('outside-real-time');
    } finally {
      callerUnbind();
      sharedDraft.dispose();
      sharedSpeed.dispose();
    }

    // Zero leaked Front subscriptions after caller disposes both external stores.
    expect(front.subscriptions()).toBe(0);
  });

  it('CE-2b: scoped <vsil-connect file="B.yaml"> keeps its check isolated until explicitly bound to the selected draft', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'A.yaml' });
    const pendingConfigs = deferred<ConfigList>();
    front.spies.configs.mockReturnValueOnce(pendingConfigs.promise);
    front.spies.connections.mockResolvedValue([
      {
        value: 'ethB',
        label: 'ethB',
        detail: 'up',
        usable: true,
        reason: null,
        backend: 'packet',
      },
    ]);

    // 1. Mount <vsil-config-select> (configs pending -> scope(front).draft unset) + <vsil-connect file="B.yaml">.
    const cfg = document.createElement('vsil-config-select');
    const connB = document.createElement('vsil-connect');
    connB.setAttribute('network', 'ETH_EXT');
    connB.setAttribute('file', 'B.yaml');
    scope(front).append(cfg, connB);
    await settle();

    // Configs resolve -> scope(front).draft selects A.yaml and updates A.yaml fields.
    pendingConfigs.resolve({
      files: [
        { path: 'A.yaml', simulation: true },
        { path: 'B.yaml', simulation: true },
      ],
      truncated: false,
    });
    await settle();
    expect(scope(front).draft.get().file).toBe('A.yaml');

    scope(front).draft.update({
      scenario: 'scenarios/a.yaml',
      variant: 'vA',
      connect: { ETH_EXT: 'ethA' },
    });
    await settle();

    // Open and choose ethB on connB: check MUST use B.yaml's isolated draft (0 A.yaml fields) and NOT touch scope(front).draft.
    const selB = connB.querySelector('select')!;
    selB.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(selB.querySelector('option[value="ethB"]')).not.toBeNull());
    selB.value = 'ethB';
    selB.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(front.spies.check).toHaveBeenCalledTimes(1));
    expect(front.spies.check).toHaveBeenLastCalledWith(
      { connect: { ETH_EXT: 'ethB' } },
      expect.objectContaining({ file: 'B.yaml' }),
    );
    expect(scope(front).draft.get().selection.connect).toEqual({ ETH_EXT: 'ethA' });

    // Explicitly rebind if sharing is wanted when the file matches.
    scope(front).draft.setFile('B.yaml');
    scope(front).draft.update({ variant: 'vB', connect: { ETH_EXT: 'ethB' } });
    connB.draft = scope(front).draft;
    await vi.waitFor(() => expect(front.spies.check).toHaveBeenCalledTimes(2));
    expect(front.spies.check).toHaveBeenLastCalledWith(
      { variant: 'vB', connect: { ETH_EXT: 'ethB' } },
      expect.objectContaining({ file: 'B.yaml' }),
    );

    // 2. Fresh mount after scope(front).draft.clearFile() ('cleared'): starts detached and checks its own isolated draft.
    cfg.remove();
    connB.remove();
    front.spies.check.mockClear();
    scope(front).draft.clearFile();

    const connCleared = document.createElement('vsil-connect');
    connCleared.setAttribute('network', 'ETH_EXT');
    connCleared.setAttribute('file', 'B.yaml');
    scope(front).append(connCleared);
    await settle();

    const selCleared = connCleared.querySelector('select')!;
    selCleared.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(selCleared.querySelector('option[value="ethB"]')).not.toBeNull());
    selCleared.value = 'ethB';
    selCleared.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(front.spies.check).toHaveBeenCalledTimes(1));
    expect(front.spies.check).toHaveBeenLastCalledWith(
      { connect: { ETH_EXT: 'ethB' } },
      expect.objectContaining({ file: 'B.yaml' }),
    );
    expect(scope(front).draft.get().selection.connect).toEqual({});
  });

  it('CE-6: A(scenario) -> B(free) -> A(scenario) without <vsil-scenario-select> reloads scenarios on return to A', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) =>
      opts?.file === 'sim-a.yaml'
        ? [{ name: 'modes.yaml', path: 'scenarios/modes.yaml', title: null }]
        : [],
    );

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const caseSel = document.createElement('vsil-case-select');
    const run = document.createElement('vsil-run-controls');
    // Intentionally omit <vsil-scenario-select> (0-mounted / detached scenario selector).
    session.append(cfg, caseSel, run);
    document.body.append(session);
    await settle();

    // 1. On sim-a.yaml, select scenario -> lazy reloadScenarios() runs and Start becomes enabled.
    session.draft.update({ scenario: 'scenarios/modes.yaml' });
    await settle();
    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(session.draft.get().scenarios.status).toBe('loaded');
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');

    // 2. Switch to sim-b.yaml (free-run; scenarios status resets to 'idle' without fetching).
    const cfgSel = cfg.querySelector('select')!;
    cfgSel.value = 'sim-b.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(session.draft.get().file).toBe('sim-b.yaml');
    expect(session.draft.get().scenarios.status).toBe('idle');

    // 3. Switch back to sim-a.yaml and select scenarios/modes.yaml again -> MUST reload scenarios (no permanent scenarios-not-loaded lockout).
    const callsBeforeReturn = front.spies.scenarios.mock.calls.length;
    cfgSel.value = 'sim-a.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    session.draft.update({ scenario: 'scenarios/modes.yaml' });
    await settle();

    expect(front.spies.scenarios.mock.calls.length).toBeGreaterThan(callsBeforeReturn);
    expect(session.draft.get().scenarios.status).toBe('loaded');
    expect(session.draft.get().canStart).toBe(true);
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    expect(startBtn.dataset['reason']).toBeUndefined();

    // Next valid operation: Start succeeds cleanly with scenarios/modes.yaml.
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/modes.yaml' },
      { file: 'sim-a.yaml' },
    );
  });

  it('CE-7: changing <vsil-session> file, .draft, or .speedPreference does not tear down Front-only descendants while rebinding draft/speed consumers', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'running', file: 'sim-a.yaml' });
    front.cells.controls.patch({ write: ok() });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });

    const session = document.createElement('vsil-session');
    session.client = front;
    session.file = 'sim-a.yaml';

    const valueEl = document.createElement('vsil-value');
    valueEl.setAttribute('variable', 'Engine.e.speed');
    const sliderEl = document.createElement('vsil-slider');
    sliderEl.setAttribute('variable', 'Engine.e.throttle');
    const runEl = document.createElement('vsil-run-controls');
    const timeEl = document.createElement('vsil-time-controls');
    session.append(valueEl, sliderEl, runEl, timeEl);
    document.body.append(session);
    await settle();

    const valueRootBefore = valueEl.querySelector('.vsil')!;
    const sliderInputBefore = sliderEl.querySelector('input')!;
    const timeSelectBefore = timeEl.querySelector('select')!;
    expect(valueRootBefore).not.toBeNull();
    expect(sliderInputBefore).not.toBeNull();
    expect(timeSelectBefore).not.toBeNull();

    // 1. Changing session.file rebinds <vsil-run-controls> to the new fixed draft, leaving Front-only parts AND <vsil-time-controls> untouched.
    session.file = 'sim-b.yaml';
    await settle();
    expect(valueEl.querySelector('.vsil')).toBe(valueRootBefore);
    expect(sliderEl.querySelector('input')).toBe(sliderInputBefore);
    expect(timeEl.querySelector('select')).toBe(timeSelectBefore);
    expect(session.draft.get().file).toBe('sim-b.yaml');

    // 2. Replacing session.draft rebinds draft consumers, leaving Front-only parts untouched.
    const customDraft = createLaunchDraft(front, { mode: 'fixed', file: 'sim-a.yaml' });
    session.draft = customDraft;
    await settle();
    expect(valueEl.querySelector('.vsil')).toBe(valueRootBefore);
    expect(sliderEl.querySelector('input')).toBe(sliderInputBefore);
    expect(timeEl.querySelector('select')).toBe(timeSelectBefore);
    // Standalone activation now follows the same idle-only rule as a physical press.
    runEl.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).not.toHaveBeenCalled();
    front.cells.status.patch({ run: 'ended' });
    await settle();
    runEl.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'sim-a.yaml' });

    // 3. Replacing session.speedPreference rebinds <vsil-time-controls>, leaving Front-only parts untouched.
    const customSpeed = createSpeedPreference(front, { initialPreferred: 2 });
    session.speedPreference = customSpeed;
    await settle();
    expect(valueEl.querySelector('.vsil')).toBe(valueRootBefore);
    expect(sliderEl.querySelector('input')).toBe(sliderInputBefore);
    expect(timeEl.querySelector('select')).not.toBe(timeSelectBefore);

    // 4. Adjacent path: swapping session.client DOES tear down and rebind Front-only descendants onto the new Front.
    const front2 = fakeFront();
    front2.cells.status.patch({ link: 'online', run: 'running', file: 'sim-b.yaml' });
    session.client = front2;
    await settle();
    expect(valueEl.querySelector('.vsil')).not.toBe(valueRootBefore);
    expect(sliderEl.querySelector('input')).not.toBe(sliderInputBefore);

    customDraft.dispose();
    customSpeed.dispose();
  });

  it('<vsil-connect> respects LaunchDraft deferCheckWhileRunning (0 check calls while active, renders findings on run end)', async () => {
    vi.useFakeTimers();
    try {
      const front = fakeFront();
      front.cells.status.patch({ link: 'online', run: 'running', file: 'connect.yaml' });
      front.spies.configs.mockResolvedValue({
        files: [{ path: 'connect.yaml', simulation: true }],
        truncated: false,
      });
      front.spies.scenarios.mockResolvedValue([]);
      front.spies.check.mockResolvedValue({
        vehicle_sil_check: 2,
        ok: true,
        file: 'connect.yaml',
        participants: [],
        findings: [
          {
            severity: 'warning',
            code: 'connect-note',
            message: 'interface note on ETH_EXT',
            network: 'ETH_EXT',
            participant: 'bridge.ETH_EXT',
            file: null,
            line: null,
          },
        ],
      });

      const draft = createLaunchDraft(front, {
        mode: 'selector',
        initialFilePolicy: 'default',
        checkMode: 'auto',
        checkDelayMs: 50,
        deferCheckWhileRunning: true,
      });
      await vi.advanceTimersByTimeAsync(0);

      const conn = document.createElement('vsil-connect');
      conn.client = front;
      conn.draft = draft;
      conn.network = 'ETH_EXT';
      document.body.append(conn);
      await vi.advanceTimersByTimeAsync(0);

      // Select an interface while Run is active -> LaunchDraft is deferred, <vsil-connect> MUST send 0 checks
      draft.setConnect('ETH_EXT', 'fake0');
      await vi.advanceTimersByTimeAsync(500);
      expect(draft.get().check.status).toBe('deferred');
      expect(front.spies.check).toHaveBeenCalledTimes(0);

      // Run ends -> LaunchDraft auto-rechecks once and <vsil-connect> reuses the result (no duplicate check)
      front.cells.status.patch({ run: 'ended' });
      await vi.advanceTimersByTimeAsync(500);
      expect(front.spies.check).toHaveBeenCalledTimes(1);
      expect(front.spies.check).toHaveBeenLastCalledWith(
        { connect: { ETH_EXT: 'fake0' } },
        expect.objectContaining({ file: 'connect.yaml' }),
      );
      expect(conn.querySelector('.vsil-findings')?.textContent).toContain(
        'interface note on ETH_EXT',
      );

      conn.remove();
      draft.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses scenario + start_paused across both orders, explicit .intent, and scoped mode while keeping checkbox interactive', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    front.spies.scenarios.mockResolvedValue([
      { name: 'brake.yaml', path: 'scenarios/brake.yaml', title: null },
    ]);

    const session = document.createElement('vsil-session');
    session.client = front;
    const scen = document.createElement('vsil-scenario-select');
    const run = document.createElement('vsil-run-controls');
    session.append(scen, run);
    document.body.append(session);
    await settle();

    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    const box = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    const pick = scen.querySelector('select')!;

    // 1. Reverse order: start_paused ON first -> scenario selected -> refused with 0 starts, checkbox interactive.
    box.click();
    pick.value = 'scenarios/brake.yaml';
    pick.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(false);
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('start-paused-with-scenario');
    startBtn.click();
    expect(front.spies.start).not.toHaveBeenCalled();

    // Explicit .intent clearing start_paused resolves conflict canonically.
    run.intent = { start_paused: false };
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    startBtn.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/brake.yaml' },
      { file: 'sim-a.yaml' },
    );

    // 2. Explicit .intent adding scenario while start_paused ON -> refused with 0 starts.
    run.intent = null;
    pick.value = '';
    pick.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    run.intent = { scenario: 'scenarios/brake.yaml' };
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('start-paused-with-scenario');
    startBtn.click();
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    // 3. Scoped mode uses the same canonical refusal and resolves when unchecked.
    session.remove();
    run.intent = null;
    const pScen = document.createElement('vsil-scenario-select');
    const pRun = document.createElement('vsil-run-controls');
    scope(front).append(pScen, pRun);
    await settle();

    const pPick = pScen.querySelector('select')!;
    const pBox = pRun.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    const pStart = pRun.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    pPick.value = 'scenarios/brake.yaml';
    pPick.dispatchEvent(new Event('change', { bubbles: true }));
    pBox.click();
    await settle();
    expect(pStart.dataset['reason']).toBe('start-paused-with-scenario');
    pStart.click();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    pBox.click();
    await settle();
    pStart.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(2);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/brake.yaml' },
      { file: 'sim-a.yaml' },
    );
  });

  it('reloads scenarios regardless of subscriber order on re-entrant A -> B -> A return without scenario picker', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) => {
      if (opts?.file === 'sim-a.yaml') {
        return [{ name: 's.yaml', path: 'scenarios/s.yaml', title: null }];
      }
      return [];
    });

    const session = document.createElement('vsil-session');
    session.client = front;
    session.fileMode = 'selector';
    const run = document.createElement('vsil-run-controls');
    session.append(run);

    // Register subscriber BEFORE session mounts (earlier than <vsil-run-controls>'s subscription).
    const off = session.draft.subscribe((snap) => {
      if (snap.file === 'sim-b.yaml') {
        session.draft.setFile('sim-a.yaml');
        session.draft.update({ scenario: 'scenarios/s.yaml' });
      }
    });
    document.body.append(session);
    await settle();

    session.draft.setFile('sim-a.yaml');
    session.draft.update({ scenario: 'scenarios/s.yaml' });
    await settle();
    expect(session.draft.get().scenarios.status).toBe('loaded');

    session.draft.setFile('sim-b.yaml');
    await settle();
    expect(session.draft.get().file).toBe('sim-a.yaml');
    expect(session.draft.get().scenarios.status).toBe('loaded');
    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/s.yaml' },
      { file: 'sim-a.yaml' },
    );
    off();
  });

  it('scoped reentry, isolation, idle speed and Free-Run', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'sim-a.yaml', simulation: true },
        { path: 'sim-b.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockResolvedValue([
      { name: 's.yaml', path: 'scenarios/s.yaml', title: null },
    ]);

    // 1. Re-entrant scope(front).draft.setFile(B) + Start inside scenario-selection notification sends B (never A + S).
    const cfg = document.createElement('vsil-config-select');
    const sc = document.createElement('vsil-scenario-select');
    const run = document.createElement('vsil-run-controls');
    scope(front).append(cfg, sc, run);
    await settle();
    let fired = false;
    const off = scope(front).draft.subscribe(({ selection: intent }) => {
      if (!fired && intent.scenario === 'scenarios/s.yaml') {
        fired = true;
        scope(front).draft.setFile('sim-b.yaml');
        run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
      }
    });
    const scSel = sc.querySelector('select')!;
    scSel.value = 'scenarios/s.yaml';
    scSel.dispatchEvent(new Event('change', { bubbles: true }));
    off();
    expect(fired).toBe(true);
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'sim-b.yaml' });
    cfg.remove();
    sc.remove();
    run.remove();
    scope(front).draft.reset();

    // 2. Scoped fixed-file A scenario picker + fixed-file B run controls when scope(front).draft file is unset.
    const scA = document.createElement('vsil-scenario-select');
    scA.file = 'sim-a.yaml';
    const runB = document.createElement('vsil-run-controls');
    runB.file = 'sim-b.yaml';
    const runA = document.createElement('vsil-run-controls');
    runA.file = 'sim-a.yaml';
    scope(front).append(scA, runB, runA);
    await settle();
    const scASel = scA.querySelector('select')!;
    scASel.value = 'scenarios/s.yaml';
    scASel.dispatchEvent(new Event('change', { bubbles: true }));
    runB.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'sim-b.yaml' });
    // Adjacent path: same-file runA shares sim-a.yaml's fixed draft.
    runA.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/s.yaml' },
      { file: 'sim-a.yaml' },
    );

    // 3. Scoped <vsil-time-controls> preferred speed propagates to fixed-file <vsil-run-controls file="...">.
    const time = document.createElement('vsil-time-controls');
    time.speeds = '1 2 5';
    scope(front).append(time);
    await settle();
    const speedSel = time.querySelector('select')!;
    speedSel.value = '5';
    speedSel.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    runB.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith({ speed: 5 }, { file: 'sim-b.yaml' });

    // Changing the next-run preference while running never dispatches a live time command.
    front.cells.status.patch({ run: 'running', run_id: TARGET_A.run_id, target: TARGET_A });
    scope(front).speedPreference.setPreferred(2);
    scope(front).speedPreference.setPreferred(null);
    await settle();
    expect(front.spies.setSpeed).not.toHaveBeenCalled();

    scA.remove();
    runB.remove();
    runA.remove();
    time.remove();
    scope(front).remove();
    await settle();
    expect(front.subscriptions()).toBe(0);

    // 5. Scoped <vsil-connect> in Free-Run strips SCENARIO_SCOPED_FIELDS from check() identically to start().
    vi.useFakeTimers();
    try {
      front.cells.status.patch({
        link: 'online',
        run: 'none',
        file: 'sim-b.yaml',
        run_id: null,
        target: null,
      });
      scope(front).draft.reset();
      scope(front).draft.setFile('sim-b.yaml');
      scope(front).draft.update({
        connect: { ETH_EXT: 'eth0' },
        scenario: 'scenarios/s.yaml',
        case: 'c1',
        params: { a: 1 },
        record_after_fail_ms: 10,
      });
      const con = document.createElement('vsil-connect');
      con.network = 'ETH_EXT';
      const freeRunCtrl = document.createElement('vsil-run-controls');
      scope(front).append(con, freeRunCtrl);
      await vi.advanceTimersByTimeAsync(0);
      freeRunCtrl.freeRun = true;
      await vi.advanceTimersByTimeAsync(300);
      expect(front.spies.check).toHaveBeenCalledTimes(1);
      expect(front.spies.check).toHaveBeenLastCalledWith(
        { connect: { ETH_EXT: 'eth0' } },
        expect.objectContaining({ file: 'sim-b.yaml' }),
      );
      freeRunCtrl.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
      expect(front.spies.start).toHaveBeenLastCalledWith(
        { connect: { ETH_EXT: 'eth0' } },
        { file: 'sim-b.yaml' },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards all 6 draft-consuming elements against cross-client external .draft mismatch (0 HTTP, 0 draftX mutation) and recovers cleanly', async () => {
    const frontX = fakeFront();
    const frontY = fakeFront();
    frontX.cells.status.patch({ link: 'online', run: 'none', file: 'x.yaml' });
    frontY.cells.status.patch({ link: 'online', run: 'none', file: 'y.yaml' });
    frontY.spies.configs.mockResolvedValue({
      files: [{ path: 'y.yaml', simulation: true }],
      truncated: false,
    });
    frontY.spies.scenarios.mockResolvedValue([
      { name: 'y-scen.yaml', path: 'scenarios/y-scen.yaml', title: null },
    ]);
    frontY.spies.check.mockResolvedValue({
      result: 'usage',
      findings: [],
      variants: ['vY'],
      scenario: {
        file: 'scenarios/y-scen.yaml',
        name: 'y-scen',
        case: null,
        cases: [{ name: 'cY', only: null }],
        steps: 0,
      },
    });
    frontY.spies.connections.mockResolvedValue([
      { backend: 'packet', value: 'ethY', label: 'ethY', detail: 'up', usable: true, reason: null },
    ]);

    const draftX = createLaunchDraft(frontX, {
      mode: 'server-default',
      loadScenarios: 'on-demand',
    });
    draftX.update({ scenario: 'scenarios/x.yaml' });
    const revBefore = draftX.get().revision;

    const session = document.createElement('vsil-session');
    session.client = frontY;
    session.draft = draftX;

    const cfg = document.createElement('vsil-config-select');
    const scen = document.createElement('vsil-scenario-select');
    const variant = document.createElement('vsil-variant-select');
    const kase = document.createElement('vsil-case-select');
    const conn = document.createElement('vsil-connect');
    conn.network = 'ETH_EXT';
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, scen, variant, kase, conn, run);
    document.body.append(session);
    await settle();

    // All 6 elements mark client-mismatch, disable controls, emit 0 HTTP to X or Y, and do NOT promote/mutate draftX.
    for (const el of [cfg, scen, variant, kase, conn]) {
      expect(el.dataset['reason']).toBe('client-mismatch');
      expect(el.querySelector('select')!.disabled).toBe(true);
    }
    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('client-mismatch');
    for (const cb of run.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      expect(cb.disabled).toBe(true);
    }

    // Attempt every user interaction & reconnect while mismatched: 0 HTTP to X or Y, 0 mutations to draftX.
    conn.querySelector('select')!.dispatchEvent(new Event('pointerdown'));
    conn.querySelector('select')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    for (const el of [cfg, scen, variant, kase, conn]) {
      el.querySelector('select')!.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const pausedCb = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    pausedCb.checked = true;
    pausedCb.dispatchEvent(new Event('change'));
    run.recordCan = true;
    startBtn.click();
    frontY.cells.status.patch({ link: 'offline' });
    frontY.cells.status.patch({ link: 'online' });
    await settle();

    expect(draftX.get().mode).toBe('server-default');
    expect(draftX.get().revision).toBe(revBefore);
    expect(draftX.get().disposed).toBe(false);
    expect(frontX.spies.configs).not.toHaveBeenCalled();
    expect(frontX.spies.scenarios).not.toHaveBeenCalled();
    expect(frontX.spies.check).not.toHaveBeenCalled();
    expect(frontX.spies.connections).not.toHaveBeenCalled();
    expect(frontX.spies.start).not.toHaveBeenCalled();
    expect(frontY.spies.configs).not.toHaveBeenCalled();
    expect(frontY.spies.scenarios).not.toHaveBeenCalled();
    expect(frontY.spies.check).not.toHaveBeenCalled();
    expect(frontY.spies.connections).not.toHaveBeenCalled();
    expect(frontY.spies.start).not.toHaveBeenCalled();

    // Re-aligning session.draft to a draft owned by frontY restores all 6 elements cleanly on frontY.
    const draftY = createLaunchDraft(frontY, {
      mode: 'server-default',
      loadScenarios: 'on-demand',
    });
    session.draft = draftY;
    await settle();
    await settle();

    for (const el of [cfg, scen, variant, kase, conn]) {
      expect(el.dataset['reason']).toBeUndefined();
    }
    expect(cfg.querySelector('select')!.disabled).toBe(false);
    expect(cfg.querySelector('select')!.value).toBe('y.yaml');
    expect(scen.querySelector('select')!.disabled).toBe(false);
    expect(variant.querySelector('select')!.disabled).toBe(false);
    expect(conn.querySelector('select')!.disabled).toBe(false);
    expect(frontY.spies.configs).toHaveBeenCalledTimes(1);
    expect(frontY.spies.scenarios).toHaveBeenCalledTimes(1);
    expect(frontY.spies.check).toHaveBeenCalledTimes(1);
    conn.querySelector('select')!.dispatchEvent(new Event('pointerdown'));
    await settle();
    expect(frontY.spies.connections).toHaveBeenCalledTimes(1);

    run.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
    await settle();
    expect(frontY.spies.start).toHaveBeenCalledTimes(1);
    expect(frontX.spies.start).not.toHaveBeenCalled();

    session.remove();
    await settle();
    draftX.dispose();
    draftY.dispose();
  });

  it('locks and reflects overridden option checkboxes under explicit .intent and recovers on clear or Free-Run', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'sim-a.yaml' });
    front.spies.scenarios.mockResolvedValue([
      { name: 'brake.yaml', path: 'scenarios/brake.yaml', title: null },
    ]);

    const session = document.createElement('vsil-session');
    session.client = front;
    const scen = document.createElement('vsil-scenario-select');
    const run = document.createElement('vsil-run-controls');
    run.intent = { start_paused: false, record_can: true };
    session.append(scen, run);
    document.body.append(session);
    await settle();

    const pick = scen.querySelector('select')!;
    const pausedBox = run.querySelector<HTMLInputElement>('input[data-option="start-paused"]')!;
    const canBox = run.querySelector<HTMLInputElement>('input[data-option="record-can"]')!;
    const freeRunBox = run.querySelector<HTMLInputElement>('input[data-option="free-run"]')!;
    const startBtn = run.querySelector<HTMLButtonElement>('[data-action="start"]')!;

    // Scenario selected while .intent forces start_paused=false and record_can=true.
    pick.value = 'scenarios/brake.yaml';
    pick.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(pausedBox.checked).toBe(false);
    expect(pausedBox.disabled).toBe(true);
    expect(pausedBox.dataset['reason']).toBe('intent-override');
    expect(canBox.checked).toBe(true);
    expect(canBox.disabled).toBe(true);
    expect(canBox.dataset['reason']).toBe('intent-override');
    expect(freeRunBox.disabled).toBe(false);

    // Synthetic change on locked checkbox must not mutate draft or show stale state.
    pausedBox.checked = true;
    pausedBox.dispatchEvent(new Event('change', { bubbles: true }));
    expect(pausedBox.checked).toBe(false);
    expect(session.draft.get().selection.start_paused).toBe(false);

    // Start sends the displayed effective values (scenario + record_can, no start_paused).
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    await userEvent.click(startBtn);
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(1);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/brake.yaml', record_can: true },
      { file: 'sim-a.yaml' },
    );

    // Clearing .intent unlocks checkboxes and restores draft values; toggling start-paused ON now refuses start.
    run.intent = null;
    await settle();
    expect(pausedBox.disabled).toBe(false);
    expect(pausedBox.dataset['reason']).toBeUndefined();
    expect(pausedBox.checked).toBe(false);
    expect(canBox.disabled).toBe(false);
    expect(canBox.checked).toBe(false);

    await userEvent.click(pausedBox);
    await settle();
    expect(pausedBox.checked).toBe(true);
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(startBtn.dataset['reason']).toBe('start-paused-with-scenario');
    startBtn.click();
    expect(front.spies.start).toHaveBeenCalledTimes(1);

    // Adjacent valid operation: toggling Free-Run ON strips scenario and allows Start with start_paused=true.
    await userEvent.click(freeRunBox);
    await settle();
    expect(startBtn.getAttribute('aria-disabled')).toBe('false');
    await userEvent.click(startBtn);
    await settle();
    expect(front.spies.start).toHaveBeenCalledTimes(2);
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { start_paused: true },
      { file: 'sim-a.yaml' },
    );
  });

  it('uses the latest override if a file change replaces it inside the click', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'a.yaml' });
    const run = document.createElement('vsil-run-controls');
    run.intent = { speed: 1e9 };
    const off = front.status.subscribe((s) => {
      if (s.file === 'b.yaml') run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    });
    const session = scope(front);
    session.append(run);
    await settle();
    session.draft.subscribe((s) => {
      if (s.file === 'b.yaml' && run.intent?.speed !== 2) run.intent = { speed: 2 };
    });
    session.draft.update({ variant: 'old', connect: { CAN1: 'vcan0' } });
    front.cells.status.patch({ file: 'b.yaml' });
    off();
    await settle();
    expect(front.spies.start.mock.calls).toEqual([[{ speed: 2 }, { file: 'b.yaml' }]]);
  });

  it('syncs server-default file shifts before .intent-override Start during early status notifications', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'online', run: 'none', file: 'a.yaml' });

    let clickedOnB = false;
    let clickedOnNull = false;
    const session = document.createElement('vsil-session');
    session.client = front;
    const run = document.createElement('vsil-run-controls');
    run.intent = { record_can: true };

    // Register status observer BEFORE session mounts (earlier than LaunchDraft's subscription).
    const stopEarly = front.status.subscribe((st) => {
      if (st.file === 'b.yaml' && !clickedOnB) {
        clickedOnB = true;
        run.querySelector<HTMLButtonElement>('[data-action="start"]')?.click();
      } else if (st.file === null && clickedOnB && !clickedOnNull) {
        clickedOnNull = true;
        run.querySelector<HTMLButtonElement>('[data-action="start"]')?.click();
      }
    });

    try {
      session.append(run);
      document.body.append(session);
      await settle();

      session.draft.update({ variant: 'oldVariant', connect: { CAN1: 'vcan0' } });

      // Shift A -> B: early subscriber clicks Start; A's variant/connect must NOT leak into B.
      front.cells.status.patch({ file: 'b.yaml' });
      await settle();
      expect(clickedOnB).toBe(true);
      expect(front.spies.start).toHaveBeenCalledTimes(1);
      expect(front.spies.start).toHaveBeenLastCalledWith({ record_can: true }, { file: 'b.yaml' });

      // Shift B -> null (unconfirmed): early subscriber clicks Start; 0 extra starts sent.
      front.cells.status.patch({ file: null });
      await settle();
      expect(clickedOnNull).toBe(true);
      expect(front.spies.start).toHaveBeenCalledTimes(1);
    } finally {
      stopEarly();
    }
  });

  it('guards external SpeedPreference cross-client mismatch across idle, active, and same-run-id-different-instance, and recovers cleanly', async () => {
    const frontX = fakeFront();
    frontX.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: '1',
      target: { instance: 'inst-X', run_id: '1' },
      file: 'x.yaml',
    });
    frontX.cells.clock.patch({ speed: 1 });
    frontX.cells.controls.patch({
      speed: { ok: true, reason: null, caution: null, min: 0.1, max: 10, fastest: true },
    });

    const frontY = fakeFront();
    frontY.cells.status.patch({ link: 'online', run: 'none', file: 'y.yaml' });

    const prefX = createSpeedPreference(frontX, { initialPreferred: 5 });
    const session = document.createElement('vsil-session');
    session.client = frontX;
    session.speedPreference = prefX;
    const panel = document.createElement('vsil-time-controls');
    session.append(panel);
    document.body.append(session);
    await settle();

    // 1. X active -> swap session.client to idle Y while borrowed prefX stays attached.
    session.client = frontY;
    await settle();

    const selectIdle = panel.querySelector('select')!;
    expect(selectIdle.disabled).toBe(true);
    expect(selectIdle.getAttribute('aria-disabled')).toBe('true');
    expect(selectIdle.dataset['reason']).toBe('client-mismatch');
    expect(selectIdle.value).toBe('1');
    expect(session.draft.get().startRequest?.intent.speed).toBeUndefined();

    // Neither keyboard nor synthetic change dispatches POST /api/time to X or Y or mutates/disposes prefX.
    selectIdle.focus();
    await userEvent.keyboard('{ArrowDown}');
    selectIdle.value = '5';
    selectIdle.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(frontX.spies.setSpeed).not.toHaveBeenCalled();
    expect(frontY.spies.setSpeed).not.toHaveBeenCalled();
    expect(prefX.get().disposed).toBe(false);

    // 2. X and Y both active with identical run_id ('1') but different instances ('inst-X' vs 'inst-Y').
    frontY.cells.status.patch({
      link: 'online',
      run: 'running',
      run_id: '1',
      target: { instance: 'inst-Y', run_id: '1' },
    });
    frontY.cells.clock.patch({ speed: 1 });
    frontY.cells.controls.patch({
      speed: { ok: true, reason: null, caution: null, min: 0.1, max: 10, fastest: true },
    });
    await settle();

    expect(selectIdle.disabled).toBe(true);
    expect(selectIdle.dataset['reason']).toBe('client-mismatch');
    selectIdle.value = '5';
    selectIdle.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(frontX.spies.setSpeed).not.toHaveBeenCalled();
    expect(frontY.spies.setSpeed).not.toHaveBeenCalled();

    // 3. Clearing session.speedPreference recovers on Y cleanly; idle edit uses save-only setPreferred (0 POST /api/time).
    frontY.cells.status.patch({ run: 'none', run_id: null, target: null });
    session.speedPreference = null;
    await settle();

    const selectRecovered = panel.querySelector('select')!;
    expect(selectRecovered.disabled).toBe(false);
    expect(selectRecovered.dataset['reason']).toBeUndefined();
    selectRecovered.focus();
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(session.speedPreference.get().preferred).toBe(5);
    expect(frontX.spies.setSpeed).not.toHaveBeenCalled();
    expect(frontY.spies.setSpeed).not.toHaveBeenCalled();
    expect(prefX.get().disposed).toBe(false);

    // 4. Active edit on Y after recovery targets Y with 1 call (0 calls to X).
    frontY.cells.status.patch({
      run: 'running',
      run_id: '2',
      target: { instance: 'inst-Y', run_id: '2' },
    });
    frontY.cells.clock.patch({ speed: 1 });
    await settle();
    selectRecovered.focus();
    await userEvent.keyboard('{ArrowDown}');
    await settle();
    expect(frontY.spies.setSpeed).toHaveBeenCalledTimes(1);
    expect(frontY.spies.setSpeed).toHaveBeenLastCalledWith(5, {
      target: { instance: 'inst-Y', run_id: '2' },
    });
    expect(frontX.spies.setSpeed).not.toHaveBeenCalled();

    session.remove();
    await settle();
    prefX.dispose();
  });
});
