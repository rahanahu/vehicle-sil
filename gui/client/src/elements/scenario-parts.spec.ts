import { scope } from './test-scope';
import { settle } from '../testing/elements-harness';
import { ActionError } from '../index';
import { fakeFront } from './fake-front';
import type { FakeFront } from './fake-front';

async function mount<
  K extends
    'vsil-scenario-select' | 'vsil-variant-select' | 'vsil-case-select' | 'vsil-scenario-result',
>(
  tag: K,
  front: FakeFront,
  attributes: Record<string, string> = {},
): Promise<HTMLElementTagNameMap[K]> {
  const part = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
  if ('draft' in part || 'speedPreference' in part) scope(front).append(part);
  else {
    part.client = front;
    document.body.append(part);
  }
  await settle();
  return part;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('<vsil-scenario-select>', () => {
  it('lists the scenarios of the status file, writes to session draft, and clears case on change', async () => {
    const front = fakeFront();
    const part = await mount('vsil-scenario-select', front);
    expect(front.spies.scenarios).toHaveBeenCalledWith({
      file: 'simulation.yaml',
      signal: expect.any(AbortSignal),
    });
    const select = part.querySelector('select')!;
    expect([...select.options].map((o) => o.textContent)).toEqual(['(no scenario)', 'a.yaml']);
    scope(front).draft.update({ case: 'old_case' });
    select.value = 'scenarios/a.yaml';
    select.dispatchEvent(new Event('change'));
    expect(scope(front).draft.get().selection.scenario).toBe('scenarios/a.yaml');
    expect(scope(front).draft.get().selection.case).toBeNull();
    select.value = '';
    select.dispatchEvent(new Event('change'));
    expect(scope(front).draft.get().selection.scenario).toBeNull();
  });

  it('reads the list again when the file changes, and is empty without a file', async () => {
    const front = fakeFront();
    const part = await mount('vsil-scenario-select', front);
    front.spies.scenarios.mockResolvedValue([]);
    front.cells.status.patch({ file: 'b.yaml' });
    await settle();
    expect(front.spies.scenarios).toHaveBeenLastCalledWith({
      file: 'b.yaml',
      signal: expect.any(AbortSignal),
    });
    expect(part.querySelectorAll('option')).toHaveLength(1);
    front.cells.status.patch({ file: null });
    await settle();
    expect(part.querySelectorAll('option')).toHaveLength(1);
    front.cells.status.patch({ run: 'running' }); // another field: no new request
    expect(front.spies.scenarios).toHaveBeenCalledTimes(2);
  });

  it('marks an unlisted scenario out-of-list without auto-clearing into free-run', async () => {
    const front = fakeFront();
    scope(front).draft.update({ scenario: 'scenarios/gone.yaml' });
    const part = await mount('vsil-scenario-select', front);
    expect(scope(front).draft.get().selection.scenario).toBe('scenarios/gone.yaml');
    expect(part.dataset['scenarioStatus']).toBe('out-of-list');
    expect(part.querySelector('select')!.selectedIndex).toBe(-1);
  });

  it('prefers the explicit file attribute over status.file', async () => {
    const front = fakeFront();
    const part = await mount('vsil-scenario-select', front, { file: 'custom/sim.yaml' });
    expect(front.spies.scenarios).toHaveBeenCalledWith({
      file: 'custom/sim.yaml',
      signal: expect.any(AbortSignal),
    });
    front.cells.status.patch({ file: 'other.yaml' });
    await settle();
    expect(front.spies.scenarios).toHaveBeenCalledTimes(1);
    part.file = 'next/sim.yaml';
    await settle();
    expect(front.spies.scenarios).toHaveBeenLastCalledWith({
      file: 'next/sim.yaml',
      signal: expect.any(AbortSignal),
    });
  });
});

describe('<vsil-variant-select>', () => {
  it('checks variants for the active file, updates the draft and clears a stale variant', async () => {
    const front = fakeFront();
    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      variants: ['sil', 'hil'],
    });
    const part = await mount('vsil-variant-select', front);
    const select = part.querySelector('select')!;

    expect(front.spies.check).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ file: 'simulation.yaml', signal: expect.any(AbortSignal) }),
    );
    expect(part.dataset['variants']).toBe('available');
    expect(select.disabled).toBe(false);
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['', '(choose a variant)'],
      ['sil', 'sil'],
      ['hil', 'hil'],
    ]);

    select.value = 'hil';
    select.dispatchEvent(new Event('change'));
    expect(scope(front).draft.get().selection.variant).toBe('hil');

    // External scope(front).draft updates sync select.value
    scope(front).draft.update({ variant: 'sil' });
    expect(select.value).toBe('sil');
    scope(front).draft.reset();
    expect(select.value).toBe('');

    // Switching to a file with different variants clears a stale invalid variant
    scope(front).draft.update({ variant: 'sil' });
    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      variants: ['bench'],
    });
    front.cells.status.patch({ file: 'bench.yaml' });
    await settle();
    expect(scope(front).draft.get().selection.variant).toBeNull();
    expect(select.value).toBe('');
    expect([...select.options].map((o) => o.value)).toEqual(['', 'bench']);

    // Switching to a file with no variants disables select and clears variant
    scope(front).draft.update({ variant: 'bench' });
    front.spies.check.mockResolvedValueOnce({ result: 'ok', findings: [] });
    front.cells.status.patch({ file: 'plain.yaml' });
    await settle();
    expect(select.disabled).toBe(true);
    expect(part.dataset['variants']).toBe('none');
    expect([...select.options].map((o) => o.textContent)).toEqual(['(no variants)']);
    expect(scope(front).draft.get().selection.variant).toBeNull();
  });

  it('respects file attribute, aborts in-flight checks on change/disconnect, and recovers from errors', async () => {
    const front = fakeFront();
    const signals: AbortSignal[] = [];
    front.spies.check.mockImplementation((_intent: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise(() => undefined);
    });
    const part = await mount('vsil-variant-select', front, { file: 'first.yaml' });
    expect(front.spies.check).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({ file: 'first.yaml', signal: expect.any(AbortSignal) }),
    );
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    part.file = 'second.yaml';
    await settle();
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);

    part.remove();
    expect(signals[1]!.aborted).toBe(true);
    expect(part.dataset['variants']).toBeUndefined();

    // Error recovery on subsequent status update
    const front2 = fakeFront();
    front2.spies.check
      .mockRejectedValueOnce(new Error('503 check-busy'))
      .mockResolvedValueOnce({ result: 'usage', findings: [], variants: ['v1'] });
    const part2 = await mount('vsil-variant-select', front2);
    expect(part2.dataset['variants']).toBe('none');
    front2.cells.status.patch({ link: 'online' });
    await settle();
    expect(part2.dataset['variants']).toBe('available');
    expect([...part2.querySelector('select')!.options].map((o) => o.value)).toEqual(['', 'v1']);
  });
});

describe('<vsil-case-select>', () => {
  it('stays disabled with data-cases="none" until a multi-case scenario is chosen', async () => {
    const front = fakeFront();
    front.spies.scenarios.mockResolvedValue([
      { path: 'scenarios/a.yaml', name: 'a.yaml', title: null },
      { path: 'scenarios/cases.yaml', name: 'cases.yaml', title: null },
    ]);
    const part = await mount('vsil-case-select', front);
    const select = part.querySelector('select')!;
    expect(part.dataset['cases']).toBe('none');
    expect(select.disabled).toBe(true);
    expect(front.spies.check).not.toHaveBeenCalled();

    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      scenario: {
        file: 'scenarios/cases.yaml',
        name: 'cases',
        case: null,
        cases: [
          { name: 'idle', only: null },
          { name: 'full_load', only: ['hil'] },
        ],
        steps: 0,
      },
    });
    scope(front).draft.update({ scenario: 'scenarios/cases.yaml', variant: 'sil' });
    await settle();

    expect(front.spies.check).toHaveBeenCalledWith(
      { scenario: 'scenarios/cases.yaml', variant: 'sil' },
      expect.objectContaining({ file: 'simulation.yaml', signal: expect.any(AbortSignal) }),
    );
    expect(part.dataset['cases']).toBe('available');
    expect(select.disabled).toBe(false);
    expect([...select.options].map((o) => [o.value, o.disabled])).toEqual([
      ['', false],
      ['idle', false],
      ['full_load', true],
    ]);

    select.value = 'idle';
    select.dispatchEvent(new Event('change'));
    expect(scope(front).draft.get().selection.case).toBe('idle');

    // Switching to an incompatible variant clears the selected case when disabled
    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      scenario: {
        file: 'scenarios/cases.yaml',
        name: 'cases',
        case: null,
        cases: [
          { name: 'idle', only: ['sil'] },
          { name: 'full_load', only: ['hil'] },
        ],
        steps: 0,
      },
    });
    scope(front).draft.update({ variant: 'hil' });
    await settle();
    expect(scope(front).draft.get().selection.case).toBeNull();
    expect([...select.options].map((o) => [o.value, o.disabled])).toEqual([
      ['', false],
      ['idle', true],
      ['full_load', false],
    ]);
  });

  it('aborts an in-flight check when scenario changes or element disconnects', async () => {
    const front = fakeFront();
    front.spies.scenarios.mockResolvedValue([
      { path: 'scenarios/a.yaml', name: 'a.yaml', title: null },
      { path: 'scenarios/b.yaml', name: 'b.yaml', title: null },
    ]);
    const signals: AbortSignal[] = [];
    front.spies.check.mockImplementation((_intent: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise(() => undefined);
    });
    const part = await mount('vsil-case-select', front);
    scope(front).draft.update({ scenario: 'scenarios/a.yaml' });
    await settle();
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    scope(front).draft.update({ scenario: 'scenarios/b.yaml' });
    await settle();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    part.remove();
    expect(signals[1].aborted).toBe(true);
  });

  it('resets stale options while check is in-flight, preserves pre-selected case until settled, and recovers after check failure', async () => {
    const front = fakeFront();
    front.spies.scenarios.mockResolvedValue([
      { path: 'scenarios/a.yaml', name: 'a.yaml', title: null },
      { path: 'scenarios/b.yaml', name: 'b.yaml', title: null },
      { path: 'scenarios/c.yaml', name: 'c.yaml', title: null },
    ]);
    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      scenario: {
        file: 'scenarios/a.yaml',
        name: 'a',
        case: null,
        cases: [
          { name: 'caseA1', only: null },
          { name: 'caseA2', only: null },
        ],
        steps: 0,
      },
    });
    const part = await mount('vsil-case-select', front);
    const select = part.querySelector('select')!;

    // Load scenario A cases
    scope(front).draft.update({ scenario: 'scenarios/a.yaml' });
    await settle();
    expect(select.disabled).toBe(false);
    expect([...select.options].map((o) => o.value)).toEqual(['', 'caseA1', 'caseA2']);

    // Switch to scenario B with programmatic pre-selected case while check is in-flight
    let resolveB!: (v: unknown) => void;
    front.spies.check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    );
    scope(front).draft.update({ scenario: 'scenarios/b.yaml', case: 'caseB2' });
    // Immediately reset DOM so A's options cannot be selected while B's check is pending
    expect(select.disabled).toBe(true);
    expect(part.dataset['cases']).toBe('none');
    expect([...select.options].map((o) => o.value)).toEqual(['']);
    // Pre-selected case stays in scope(front).draft until B's check settles
    expect(scope(front).draft.get().selection.case).toBe('caseB2');

    resolveB({
      result: 'usage',
      findings: [],
      scenario: {
        file: 'scenarios/b.yaml',
        name: 'b',
        case: null,
        cases: [
          { name: 'caseB1', only: null },
          { name: 'caseB2', only: null },
        ],
        steps: 0,
      },
    });
    await settle();
    expect(select.disabled).toBe(false);
    expect(part.dataset['cases']).toBe('available');
    expect(select.value).toBe('caseB2');
    expect(scope(front).draft.get().selection.case).toBe('caseB2');

    // Switch to scenario C whose check fails: clears options and stale case without retry loop, then recovers on status update
    front.spies.check.mockRejectedValueOnce(new Error('503 check-busy'));
    scope(front).draft.update({ scenario: 'scenarios/c.yaml', case: 'caseB2' });
    await settle();
    expect(select.disabled).toBe(true);
    expect(part.dataset['cases']).toBe('none');
    expect([...select.options].map((o) => o.value)).toEqual(['']);
    expect(scope(front).draft.get().selection.case).toBeNull();
    const callsAfterFailure = front.spies.check.mock.calls.length;

    // Subsequent status update (e.g. reconnect or run end) retries and recovers
    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      scenario: {
        file: 'scenarios/c.yaml',
        name: 'c',
        case: null,
        cases: [{ name: 'caseC1', only: null }],
        steps: 0,
      },
    });
    front.cells.status.patch({ link: 'online' });
    await settle();
    expect(front.spies.check).toHaveBeenCalledTimes(callsAfterFailure + 1);
    expect(select.disabled).toBe(false);
    expect(part.dataset['cases']).toBe('available');
    expect([...select.options].map((o) => o.value)).toEqual(['', 'caseC1']);
  });

  it('prefers the explicit file attribute over status.file', async () => {
    const front = fakeFront();
    front.spies.check.mockResolvedValueOnce({
      result: 'usage',
      findings: [],
      scenario: {
        file: 'scenarios/a.yaml',
        name: 'a',
        case: null,
        cases: [{ name: 'c1', only: null }],
        steps: 0,
      },
    });
    scope(front).file = 'override.yaml';
    scope(front).draft.update({ scenario: 'scenarios/a.yaml' });
    await mount('vsil-case-select', front, { file: 'override.yaml' });
    expect(front.spies.check).toHaveBeenCalledWith(
      { scenario: 'scenarios/a.yaml' },
      expect.objectContaining({ file: 'override.yaml', signal: expect.any(AbortSignal) }),
    );
  });
});

describe('<vsil-scenario-result>', () => {
  it('shows status, case, params, step provenance (file:line and call_stack), and clears without scenario', async () => {
    const front = fakeFront();
    const part = await mount('vsil-scenario-result', front);
    expect(part.querySelector('output')!.textContent).toBe('-');
    front.cells.scenario.set({
      file: 'scenarios/cases.yaml',
      name: 'cases',
      case: 'full_load',
      params: [
        { name: 'target_rpm', value: 3000, from: 'cli', type: 'integer' },
        { name: 'tag', value: '<script>x</script>', from: 'default', type: 'string' },
      ],
      status: 'failed',
      handed_over: false,
      over_at_ms: 20,
      steps: [
        {
          index: 1,
          file: 'scenarios/templates/check.yaml',
          line: 42,
          name: 'rated check',
          text: 'expect speed',
          status: 'failed',
          at_ms: 20,
          message: 'too slow',
          call_stack: [
            {
              file: 'scenarios/cases.yaml',
              line: 15,
              name: 'call template',
              params: { rpm: 3000 },
            },
          ],
        },
      ],
    } as never);
    expect(part.dataset['status']).toBe('failed');
    expect(part.dataset['case']).toBe('full_load');
    expect(part.querySelector('output')!.textContent).toBe('failed');
    expect(part.querySelector('span[data-part="case"]')!.textContent).toBe('case: full_load');
    expect(part.querySelector('span[data-part="params"]')!.textContent).toBe(
      'params: target_rpm=3000, tag=<script>x</script>',
    );
    expect(part.querySelector<HTMLDivElement>('.vsil-scenario-meta')!.textContent).toBe(
      'case: full_load params: target_rpm=3000, tag=<script>x</script>',
    );
    expect(part.querySelector('script')).toBeNull();
    const item = part.querySelector<HTMLLIElement>('ol > li')!;
    expect(item.dataset['status']).toBe('failed');
    expect(item.firstChild?.textContent).toBe(
      'rated check: expect speed — failed at 20 ms: too slow',
    );
    expect(item.querySelector('small[data-part="source"]')!.textContent).toBe(
      ' (scenarios/templates/check.yaml:42)',
    );
    expect(item.querySelector('ul[data-part="call-stack"] > li')!.textContent).toBe(
      'scenarios/cases.yaml:15 (call template) [rpm=3000]',
    );

    front.cells.scenario.set(null);
    expect(part.querySelectorAll('li')).toHaveLength(0);
    expect(part.dataset['status']).toBeUndefined();
    expect(part.dataset['case']).toBeUndefined();
    expect(part.querySelector<HTMLDivElement>('.vsil-scenario-meta')!.hidden).toBe(true);

    // Case-only or params-only metadata has no leading or trailing space.
    front.cells.scenario.set({
      file: 'scenarios/cases.yaml',
      name: 'cases',
      case: 'idle',
      params: [],
      status: 'passed',
      handed_over: false,
      over_at_ms: 10,
      steps: [],
    } as never);
    expect(part.querySelector<HTMLDivElement>('.vsil-scenario-meta')!.textContent).toBe(
      'case: idle',
    );
    front.cells.scenario.set({
      file: 'scenarios/cases.yaml',
      name: 'cases',
      case: null,
      params: [{ name: 'rpm', value: 1200, from: 'default', type: 'integer' }],
      status: 'passed',
      handed_over: false,
      over_at_ms: 10,
      steps: [],
    } as never);
    expect(part.querySelector<HTMLDivElement>('.vsil-scenario-meta')!.textContent).toBe(
      'params: rpm=1200',
    );
  });

  it('prefers distinct failed_line over step line and shows 2-frame nested call_stack with paren filenames', async () => {
    const front = fakeFront();
    const part = await mount('vsil-scenario-result', front);
    front.cells.scenario.set({
      file: 'scenarios/test (cold).yaml',
      name: 'cold check',
      status: 'failed',
      handed_over: false,
      over_at_ms: 20,
      steps: [
        {
          index: 2,
          file: 'scenarios/templates/inner.yaml',
          line: 5,
          failed_line: 9,
          name: 'check pair',
          text: 'expect Body.level eq 5; Body.body.speed ge 999',
          status: 'failed',
          at_ms: 20,
          message: 'Body.body.speed ge 999 (line 9)',
          call_stack: [
            {
              file: 'scenarios/test (cold).yaml',
              line: 4,
              name: 'call outer',
              params: { target: 999 },
            },
            {
              file: 'scenarios/templates/outer (stage 1).yaml',
              line: 5,
              name: 'call inner',
              params: { min_speed: 999 },
            },
          ],
        },
      ],
    } as never);
    const item = part.querySelector<HTMLLIElement>('ol > li')!;
    expect(item.querySelector('small[data-part="source"]')!.textContent).toBe(
      ' (scenarios/templates/inner.yaml:9)',
    );
    const frames = [...item.querySelectorAll('ul[data-part="call-stack"] > li')].map(
      (li) => li.textContent,
    );
    expect(frames).toEqual([
      'scenarios/test (cold).yaml:4 (call outer) [target=999]',
      'scenarios/templates/outer (stage 1).yaml:5 (call inner) [min_speed=999]',
    ]);
  });
});

describe('<vsil-timeline>', () => {
  async function mountTimeline(front: FakeFront, inner = '') {
    const part = document.createElement('vsil-timeline');
    part.innerHTML = inner;
    part.client = front;
    document.body.append(part);
    await settle();
    return part;
  }

  function mockTimelineDefined() {
    vi.spyOn(customElements, 'get').mockImplementation((name) =>
      name === 'vehicle-sil-timeline'
        ? (HTMLElement as unknown as CustomElementConstructor)
        : undefined,
    );
  }

  it("uses the page's own element, fetches via client.timeline(), assigns data, and clears on null", async () => {
    mockTimelineDefined();
    const front = fakeFront();
    const doc = { format: 'vehicle-sil-timeline', version: 1, signals: [] };
    front.spies.timeline.mockResolvedValueOnce(doc);
    const part = await mountTimeline(
      front,
      '<vehicle-sil-timeline compact hide="help tables" src="/stale.json"></vehicle-sil-timeline>',
    );
    const timeline = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;
    expect(part.querySelectorAll('vehicle-sil-timeline')).toHaveLength(1);
    expect(timeline.hidden).toBe(true);
    expect(timeline.data).toBeNull();
    expect(timeline.hasAttribute('src')).toBe(false);
    expect(part.dataset['timeline']).toBe('none');

    front.cells.timeline_url.set('timelines/run.json');
    expect(timeline.hidden).toBe(false);
    expect(part.dataset['timeline']).toBe('shown');
    expect(front.spies.timeline).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'timelines/run.json', signal: expect.any(AbortSignal) }),
    );
    await settle();
    expect(timeline.data).toBe(doc);
    expect(timeline.hasAttribute('src')).toBe(false);
    expect(timeline.hasAttribute('compact')).toBe(true);
    expect(timeline.getAttribute('hide')).toBe('help tables');
    expect([...timeline.attributes].map((a) => a.name).sort()).toEqual(['compact', 'hide']);
    expect(part.dataset['error']).toBeUndefined();

    front.cells.timeline_url.set(null);
    expect(timeline.hidden).toBe(true);
    expect(timeline.data).toBeNull();
    expect(timeline.hasAttribute('src')).toBe(false);
    expect(part.dataset['timeline']).toBe('none');
    expect(part.dataset['error']).toBeUndefined();
  });

  it('shows a manual-run timeline from front.timeline_url when scenario is null', async () => {
    mockTimelineDefined();
    const front = fakeFront();
    const doc = { manual: true };
    front.spies.timeline.mockResolvedValueOnce(doc);
    const part = await mountTimeline(front);
    const timeline = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;
    expect(timeline.hidden).toBe(true);
    expect(part.dataset['timeline']).toBe('none');

    front.cells.timeline_url.set('api/timeline/manual-1');
    await settle();
    expect(timeline.hidden).toBe(false);
    expect(timeline.data).toBe(doc);
    expect(part.dataset['timeline']).toBe('shown');

    front.cells.timeline_url.set(null);
    expect(timeline.hidden).toBe(true);
    expect(timeline.data).toBeNull();
    expect(part.dataset['timeline']).toBe('none');
  });

  it('adds a default element when there is none, releases data and aborts on disconnect', async () => {
    mockTimelineDefined();
    const front = fakeFront();
    const signals: AbortSignal[] = [];
    front.spies.timeline.mockImplementation((opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise(() => undefined);
    });
    const part = await mountTimeline(front);
    const made = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;
    expect(made).not.toBeNull();
    front.cells.timeline_url.set('t.json');
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    part.remove();
    expect(signals[0]!.aborted).toBe(true);
    expect(made.isConnected).toBe(false);
    expect(made.data).toBeNull();
    expect(part.dataset['timeline']).toBeUndefined();

    const front2 = fakeFront();
    const doc = { loaded: true };
    front2.spies.timeline.mockResolvedValueOnce(doc);
    const page = await mountTimeline(front2, '<vehicle-sil-timeline></vehicle-sil-timeline>');
    const own = page.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;
    front2.cells.timeline_url.set('t2.json');
    await settle();
    expect(own.data).toBe(doc);
    page.remove();
    expect(own.parentElement).toBe(page);
    expect(own.data).toBeNull();
    expect(own.hasAttribute('src')).toBe(false);
  });

  it('dedupes identical URLs and aborts superseded requests on rapid URL switches', async () => {
    mockTimelineDefined();
    const front = fakeFront();
    const signals: AbortSignal[] = [];
    const resolvers: ((doc: unknown) => void)[] = [];
    front.spies.timeline.mockImplementation((opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    });
    const part = await mountTimeline(front);
    const timeline = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;

    front.cells.timeline_url.set('t1.json');
    front.cells.timeline_url.set('t1.json'); // deduped while in-flight
    expect(front.spies.timeline).toHaveBeenCalledTimes(1);

    // Switch URL while t1 is still in-flight
    front.cells.timeline_url.set('t2.json');
    expect(front.spies.timeline).toHaveBeenCalledTimes(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);

    // Resolving superseded t1 does nothing; resolving t2 updates data
    resolvers[0]!({ old: true });
    await settle();
    expect(timeline.data).toBeNull();

    const doc2 = { current: true };
    resolvers[1]!(doc2);
    await settle();
    expect(timeline.data).toBe(doc2);

    // Setting t2 again after loaded is deduped
    front.cells.timeline_url.set('t2.json');
    expect(front.spies.timeline).toHaveBeenCalledTimes(2);
  });

  it('sets data-error on non-abort failure and recovers on retry', async () => {
    mockTimelineDefined();
    const front = fakeFront();
    front.spies.timeline.mockRejectedValueOnce(
      new ActionError('timeline-unavailable', 'not found', 'refused'),
    );
    const part = await mountTimeline(front);
    const timeline = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;

    front.cells.timeline_url.set('t.json');
    await settle();
    expect(part.dataset['error']).toBe('timeline-unavailable');
    expect(timeline.data).toBeNull();

    // Retry same URL succeeds because loadedUrl was reset on error
    const doc = { ok: true };
    front.spies.timeline.mockResolvedValueOnce(doc);
    front.cells.timeline_url.set('t.json');
    await settle();
    expect(front.spies.timeline).toHaveBeenCalledTimes(2);
    expect(part.dataset['error']).toBeUndefined();
    expect(timeline.data).toBe(doc);
  });

  it('warns once, sets data-timeline="missing-element" when undefined, and transitions to "shown" on whenDefined', async () => {
    expect(customElements.get('vehicle-sil-timeline')).toBeUndefined();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let resolveDefined!: (ctor: CustomElementConstructor) => void;
    vi.spyOn(customElements, 'whenDefined').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDefined = resolve;
        }),
    );

    const front = fakeFront();
    const doc1 = { v: 1 };
    const doc2 = { v: 2 };
    front.spies.timeline.mockResolvedValueOnce(doc1).mockResolvedValueOnce(doc2);
    front.cells.timeline_url.set('t1.json');
    const part = await mountTimeline(front);
    const timeline = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;

    expect(part.dataset['timeline']).toBe('missing-element');
    expect(part.dataset['error']).toBeUndefined();
    expect(timeline.data).toBe(doc1);
    expect(warn).toHaveBeenCalledTimes(1);

    // Changing URL does not warn a second time in the same binding
    front.cells.timeline_url.set('t2.json');
    await settle();
    expect(timeline.data).toBe(doc2);
    expect(warn).toHaveBeenCalledTimes(1);

    // Late definition transitions data-timeline to 'shown'
    resolveDefined(HTMLElement as unknown as CustomElementConstructor);
    await settle();
    expect(part.dataset['timeline']).toBe('shown');
  });

  it('falls back to setting src attribute when client.timeline is unavailable', async () => {
    mockTimelineDefined();
    const front = fakeFront();
    (front as unknown as { timeline?: unknown }).timeline = undefined;
    const part = await mountTimeline(front);
    const timeline = part.querySelector<HTMLElement>('vehicle-sil-timeline')!;
    const set = vi.spyOn(timeline, 'setAttribute');

    front.cells.timeline_url.set('t.json');
    front.cells.timeline_url.set('t.json');
    expect(timeline.getAttribute('src')).toBe('/t.json');
    expect(set).toHaveBeenCalledTimes(1);

    front.cells.timeline_url.set('u.json');
    expect(timeline.getAttribute('src')).toBe('/u.json');
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('clears stale timeline data when fetching a new timelineUrl fails', async () => {
    mockTimelineDefined();
    const front = fakeFront();
    const doc1 = { v: 1 };
    front.spies.timeline
      .mockResolvedValueOnce(doc1)
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'http-500' }));
    front.cells.timeline_url.set('api/timeline/1');
    const part = await mountTimeline(front);
    const timeline = part.querySelector<HTMLElement & { data?: unknown }>('vehicle-sil-timeline')!;
    expect(timeline.data).toBe(doc1);

    front.cells.timeline_url.set('api/timeline/2');
    await settle();
    expect(timeline.data).toBeNull();
    expect(part.dataset['error']).toBe('http-500');
  });

  it('reconciles variant-select and case-select DOM and the session draft when a draft update sets invalid or disabled options', async () => {
    const front = fakeFront();
    front.spies.scenarios.mockResolvedValue([
      { path: 'scenarios/a.yaml', name: 'a.yaml', title: null },
      { path: 'scenarios/b.yaml', name: 'b.yaml', title: null },
    ]);
    front.spies.check.mockImplementation(async (intent: { scenario?: string }) =>
      intent.scenario
        ? ({
            variant: 'summer',
            scenario: {
              cases: [
                { name: 'cold_start', only: ['winter'] },
                { name: 'hot_soak', only: ['summer'] },
              ],
            },
          } as never)
        : ({ variants: ['summer', 'winter'] } as never),
    );
    const variantEl = document.createElement('vsil-variant-select');
    const caseEl = document.createElement('vsil-case-select');
    scope(front).append(variantEl, caseEl);
    scope(front).draft.update({
      scenario: 'scenarios/b.yaml',
      variant: 'summer',
      case: 'hot_soak',
    });
    await settle();

    const varSelect = variantEl.querySelector('select')!;
    const caseSelect = caseEl.querySelector('select')!;
    expect(varSelect.value).toBe('summer');
    expect(caseSelect.value).toBe('hot_soak');

    scope(front).draft.update({
      scenario: 'scenarios/b.yaml',
      variant: 'summer',
      case: 'cold_start',
    });
    await settle();
    expect(caseSelect.value).toBe('');
    expect(scope(front).draft.get().selection.case).toBeNull();

    scope(front).draft.update({ scenario: 'scenarios/b.yaml', variant: 'arctic' });
    await settle();
    expect(varSelect.value).toBe('');
    expect(scope(front).draft.get().selection.variant).toBeNull();
  });

  it('clears file-A scenario/variant/case synchronously on config switch (including sync Start in vsil-config-change, pending/failed/late fetches) without breaking explicit overrides', async () => {
    const front = fakeFront();
    front.cells.status.patch({ file: 'connect.yaml' });
    front.spies.configs.mockResolvedValue({
      files: [
        { path: 'connect.yaml', simulation: true },
        { path: 'simulation.yaml', simulation: true },
      ],
      truncated: false,
    });
    front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) =>
      opts?.file === 'connect.yaml'
        ? [{ name: 'only_a.yaml', path: 'scenarios/only_a.yaml' }]
        : [{ name: 'only_b.yaml', path: 'scenarios/only_b.yaml' }],
    );
    front.spies.check.mockImplementation(
      async (intent: { scenario?: string }, opts?: { file?: string }) => {
        if (opts?.file === 'connect.yaml') {
          return intent.scenario
            ? ({
                result: 'usage',
                findings: [],
                variant: 'var_a',
                scenario: {
                  file: 'scenarios/only_a.yaml',
                  name: 'only_a',
                  case: null,
                  cases: [{ name: 'case_a', only: null }],
                  steps: 0,
                },
              } as never)
            : ({ result: 'usage', findings: [], variants: ['var_a'] } as never);
        }
        return intent.scenario
          ? ({
              result: 'usage',
              findings: [],
              variant: 'var_b',
              scenario: {
                file: 'scenarios/only_b.yaml',
                name: 'only_b',
                case: null,
                cases: [{ name: 'case_b', only: null }],
                steps: 0,
              },
            } as never)
          : ({ result: 'usage', findings: [], variants: ['var_b'] } as never);
      },
    );

    const session = document.createElement('vsil-session');
    session.client = front;
    const cfg = document.createElement('vsil-config-select');
    const scen = document.createElement('vsil-scenario-select');
    const variant = document.createElement('vsil-variant-select');
    const kase = document.createElement('vsil-case-select');
    const run = document.createElement('vsil-run-controls');
    session.append(cfg, scen, variant, kase, run);
    document.body.append(session);
    await settle();

    // Select A-only scenario, variant, and case.
    const scenSel = scen.querySelector('select')!;
    const varSel = variant.querySelector('select')!;
    const caseSel = kase.querySelector('select')!;
    scenSel.value = 'scenarios/only_a.yaml';
    scenSel.dispatchEvent(new Event('change'));
    varSel.value = 'var_a';
    varSel.dispatchEvent(new Event('change'));
    await settle();
    caseSel.value = 'case_a';
    caseSel.dispatchEvent(new Event('change'));
    expect(session.draft.get().selection).toMatchObject({
      scenario: 'scenarios/only_a.yaml',
      variant: 'var_a',
      case: 'case_a',
    });

    // 1. Switch A -> B while B's scenarios() and check() are pending; synchronous Start in vsil-config-change must not leak A's choices.
    let resolveBScen!: (v: unknown) => void;
    let resolveBVar!: (v: unknown) => void;
    front.spies.scenarios.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBScen = resolve;
        }),
    );
    front.spies.check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBVar = resolve;
        }),
    );

    const onChangeStart = () => {
      run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    };
    cfg.addEventListener('vsil-config-change', onChangeStart, { once: true });

    const cfgSel = cfg.querySelector('select')!;
    cfgSel.value = 'simulation.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));

    expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'simulation.yaml' });
    expect(session.draft.get().selection.scenario).toBeNull();
    expect(session.draft.get().selection.variant).toBeNull();
    expect(session.draft.get().selection.case).toBeNull();
    expect([...scenSel.options].map((o) => o.value)).toEqual(['']);
    expect(varSel.disabled).toBe(true);
    expect(caseSel.disabled).toBe(true);

    // 2. Late A/B resolution after switching B -> A -> B: previous pending B responses must be ignored once superseded.
    cfgSel.value = 'connect.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    cfgSel.value = 'simulation.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect([...scenSel.options].map((o) => o.value)).toEqual(['', 'scenarios/only_b.yaml']);
    expect([...varSel.options].map((o) => o.value)).toEqual(['', 'var_b']);

    // Resolving the superseded first-B requests with stale data must NOT overwrite the newer B options.
    resolveBScen([{ name: 'stale_b.yaml', path: 'scenarios/stale_b.yaml' }]);
    resolveBVar({ result: 'usage', findings: [], variants: ['stale_var_b'] });
    await settle();
    expect([...scenSel.options].map((o) => o.value)).toEqual(['', 'scenarios/only_b.yaml']);
    expect([...varSel.options].map((o) => o.value)).toEqual(['', 'var_b']);

    // 3. Explicit intent set inside vsil-config-change listener waits for scenario confirmation (0 premature POST /api/run),
    // then succeeds cleanly once connect.yaml's scenarios load.
    scenSel.value = 'scenarios/only_b.yaml';
    scenSel.dispatchEvent(new Event('change'));
    varSel.value = 'var_b';
    varSel.dispatchEvent(new Event('change'));
    await settle();
    caseSel.value = 'case_b';
    caseSel.dispatchEvent(new Event('change'));

    const startsBefore = front.spies.start.mock.calls.length;
    cfg.addEventListener(
      'vsil-config-change',
      () => {
        session.draft.update({
          scenario: 'scenarios/only_a.yaml',
          variant: 'var_a',
          case: 'case_a',
        });
        run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      },
      { once: true },
    );
    cfgSel.value = 'connect.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    // Synchronous Start while connect.yaml's scenario list is still loading is refused (0 POST /api/run).
    expect(front.spies.start).toHaveBeenCalledTimes(startsBefore);
    await settle();
    // Once scenarios for connect.yaml settle and confirm 'scenarios/only_a.yaml', Start sends the full confirmed intent.
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front.spies.start).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/only_a.yaml', variant: 'var_a', case: 'case_a' },
      { file: 'connect.yaml' },
    );
    await settle();

    // 4. Failed B scenarios() and check() keep stale A options/choices cleared and recover on reconnect.
    front.spies.scenarios.mockRejectedValueOnce(new Error('503 busy'));
    front.spies.check.mockRejectedValueOnce(new Error('503 busy'));
    cfgSel.value = 'simulation.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect([...scenSel.options].map((o) => o.value)).toEqual(['']);
    expect(session.draft.get().selection.scenario).toBeNull();
    expect(session.draft.get().selection.variant).toBeNull();
    expect(session.draft.get().selection.case).toBeNull();

    // Recover cleanly on offline -> online transition.
    front.cells.status.patch({ link: 'offline' });
    front.cells.status.patch({ link: 'online' });
    await settle();
    expect([...scenSel.options].map((o) => o.value)).toEqual(['', 'scenarios/only_b.yaml']);
    expect([...varSel.options].map((o) => o.value)).toEqual(['', 'var_b']);

    // 5. Explicit `file` attribute on scenario/variant/case selectors is isolated in a session-scoped fixed-file LaunchDraft
    // and is NEVER cleared or mixed by session config switches.
    scen.remove();
    variant.remove();
    kase.remove();
    const fixedScen = document.createElement('vsil-scenario-select');
    fixedScen.file = 'connect.yaml';
    const fixedVar = document.createElement('vsil-variant-select');
    fixedVar.file = 'connect.yaml';
    const fixedCase = document.createElement('vsil-case-select');
    fixedCase.file = 'connect.yaml';
    session.append(fixedScen, fixedVar, fixedCase);
    await settle();
    const fixedScenSel = fixedScen.querySelector('select')!;
    const fixedVarSel = fixedVar.querySelector('select')!;
    const fixedCaseSel = fixedCase.querySelector('select')!;
    expect([...fixedScenSel.options].map((o) => o.value)).toEqual(['', 'scenarios/only_a.yaml']);
    expect([...fixedVarSel.options].map((o) => o.value)).toEqual(['', 'var_a']);

    fixedScenSel.value = 'scenarios/only_a.yaml';
    fixedScenSel.dispatchEvent(new Event('change'));
    fixedVarSel.value = 'var_a';
    fixedVarSel.dispatchEvent(new Event('change'));
    await settle();
    expect([...fixedCaseSel.options].map((o) => o.value)).toEqual(['', 'case_a']);
    fixedCaseSel.value = 'case_a';
    fixedCaseSel.dispatchEvent(new Event('change'));

    // Switching the session config file back and forth preserves fixed-file selectors and NEVER mixes them into session.draft.
    cfgSel.value = 'connect.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    cfgSel.value = 'simulation.yaml';
    cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect([...fixedScenSel.options].map((o) => o.value)).toEqual(['', 'scenarios/only_a.yaml']);
    expect([...fixedVarSel.options].map((o) => o.value)).toEqual(['', 'var_a']);
    expect([...fixedCaseSel.options].map((o) => o.value)).toEqual(['', 'case_a']);
    expect(fixedScenSel.value).toBe('scenarios/only_a.yaml');
    expect(fixedVarSel.value).toBe('var_a');
    expect(fixedCaseSel.value).toBe('case_a');
    expect(session.draft.get().selection.scenario).toBeNull();
    expect(session.draft.get().selection.variant).toBeNull();
    expect(session.draft.get().selection.case).toBeNull();
  });

  it('does not clobber a reentrant file switch triggered inside error-path LaunchDraft notification', async () => {
    for (const tag of [
      'vsil-scenario-select',
      'vsil-variant-select',
      'vsil-case-select',
    ] as const) {
      const front = fakeFront();
      let rejectA!: (err: unknown) => void;
      front.spies.scenarios.mockImplementation((opts?: { file?: string }) =>
        opts?.file === 'a.yaml'
          ? tag === 'vsil-scenario-select'
            ? new Promise((_res, rej) => {
                rejectA = rej;
              })
            : Promise.resolve([{ name: 'a.yaml', path: 'scenarios/a.yaml' }])
          : Promise.resolve([{ name: 'b.yaml', path: 'scenarios/b.yaml' }]),
      );
      front.spies.check.mockImplementation(
        (intent: { scenario?: string }, opts?: { file?: string }) => {
          if (opts?.file === 'a.yaml') {
            return new Promise((_res, rej) => {
              rejectA = rej;
            });
          }
          return Promise.resolve(
            intent.scenario
              ? ({
                  result: 'usage',
                  findings: [],
                  variant: 'vb',
                  scenario: {
                    file: 'scenarios/b.yaml',
                    name: 'b',
                    case: null,
                    cases: [{ name: 'cb', only: null }],
                    steps: 0,
                  },
                } as never)
              : ({ result: 'usage', findings: [], variants: ['vb'] } as never),
          );
        },
      );

      const session = document.createElement('vsil-session');
      session.client = front;
      session.draft.setFile('a.yaml');
      session.draft.update({ scenario: 'scenarios/a.yaml', variant: 'va', case: 'ca' });
      const el = document.createElement(tag);
      session.append(el);
      document.body.append(session);
      await settle();

      let switched = false;
      const off = session.draft.subscribe(() => {
        if (!switched && session.draft.get().file === 'a.yaml') {
          switched = true;
          session.draft.setFile('b.yaml');
          session.draft.update({ scenario: 'scenarios/b.yaml', variant: 'vb', case: 'cb' });
        }
      });
      if (tag === 'vsil-scenario-select') {
        rejectA(new Error(`503 ${tag}`));
      } else {
        // Trigger file switch after check error or directly on draft notification
        rejectA(new Error(`503 ${tag}`));
        if (!switched) {
          switched = true;
          session.draft.setFile('b.yaml');
          session.draft.update({ scenario: 'scenarios/b.yaml', variant: 'vb', case: 'cb' });
        }
      }
      await settle();
      off();
      expect(switched).toBe(true);

      const expected =
        tag === 'vsil-scenario-select'
          ? ['', 'scenarios/b.yaml']
          : tag === 'vsil-variant-select'
            ? ['', 'vb']
            : ['', 'cb'];
      expect([...el.querySelector('select')!.options].map((o) => o.value)).toEqual(expected);

      // Subsequent status tick must NOT re-fetch file B.
      const scenCalls = front.spies.scenarios.mock.calls.length;
      const checkCalls = front.spies.check.mock.calls.length;
      front.cells.status.patch({ link: 'online' });
      await settle();
      expect(front.spies.scenarios).toHaveBeenCalledTimes(scenCalls);
      expect(front.spies.check).toHaveBeenCalledTimes(checkCalls);

      session.remove();
      await settle();
    }
  });

  for (const early of [false, true]) {
    it(
      'never carries file-A scenario, variant, or case into a synchronous Start from a LaunchDraft observer registered ' +
        (early ? 'before' : 'after') +
        ' the elements, while keeping isolated fixed-file and sibling-session choices',
      async () => {
        const fileA = 'connect.yaml';
        const fileB = 'simulation.yaml';
        const makeFront = () => {
          const front = fakeFront();
          front.cells.status.patch({ file: fileA });
          front.spies.configs.mockResolvedValue({
            files: [
              { path: fileA, simulation: true },
              { path: fileB, simulation: true },
            ],
            truncated: false,
          });
          front.spies.scenarios.mockImplementation(async (opts?: { file?: string }) =>
            opts?.file === fileA
              ? [{ name: 'only_a.yaml', path: 'scenarios/only_a.yaml' }]
              : [{ name: 'only_b.yaml', path: 'scenarios/only_b.yaml' }],
          );
          front.spies.check.mockImplementation(
            async (intent: { scenario?: string }, opts?: { file?: string }) => {
              if (opts?.file === fileA) {
                return intent.scenario
                  ? ({
                      result: 'usage',
                      findings: [],
                      variant: 'var_a',
                      scenario: {
                        file: 'scenarios/only_a.yaml',
                        name: 'only_a',
                        case: null,
                        cases: [{ name: 'case_a', only: null }],
                        steps: 0,
                      },
                    } as never)
                  : ({ result: 'usage', findings: [], variants: ['var_a'] } as never);
              }
              return intent.scenario
                ? ({
                    result: 'usage',
                    findings: [],
                    variant: 'var_b',
                    scenario: {
                      file: 'scenarios/only_b.yaml',
                      name: 'only_b',
                      case: null,
                      cases: [{ name: 'case_b', only: null }],
                      steps: 0,
                    },
                  } as never)
                : ({ result: 'usage', findings: [], variants: ['var_b'] } as never);
            },
          );
          return front;
        };

        const front = makeFront();
        const siblingFront = makeFront();
        const session = document.createElement('vsil-session');
        session.client = front;
        const cfg = document.createElement('vsil-config-select');
        const scen = document.createElement('vsil-scenario-select');
        const variant = document.createElement('vsil-variant-select');
        const kase = document.createElement('vsil-case-select');
        const run = document.createElement('vsil-run-controls');
        session.append(cfg, scen, variant, kase, run);

        const siblingSession = document.createElement('vsil-session');
        siblingSession.client = siblingFront;
        const sibScen = document.createElement('vsil-scenario-select');
        siblingSession.append(sibScen);

        let fired = false;
        const arm = () =>
          session.draft.subscribe((snap) => {
            if (fired || snap.file !== fileB) return;
            fired = true;
            run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
          });
        const offs: (() => void)[] = [];
        if (early) offs.push(arm());

        try {
          document.body.append(session, siblingSession);
          await settle();

          const scenSel = scen.querySelector('select')!;
          const varSel = variant.querySelector('select')!;
          const caseSel = kase.querySelector('select')!;
          scenSel.value = 'scenarios/only_a.yaml';
          scenSel.dispatchEvent(new Event('change'));
          varSel.value = 'var_a';
          varSel.dispatchEvent(new Event('change'));
          await settle();
          caseSel.value = 'case_a';
          caseSel.dispatchEvent(new Event('change'));
          siblingSession.draft.update({ scenario: 'scenarios/only_a.yaml' });

          if (!early) offs.push(arm());

          const cfgSel = cfg.querySelector('select')!;
          cfgSel.value = fileB;
          cfgSel.dispatchEvent(new Event('change', { bubbles: true }));

          expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: fileB });
          expect(session.draft.get().selection.scenario).toBeNull();
          expect(session.draft.get().selection.variant).toBeNull();
          expect(session.draft.get().selection.case).toBeNull();
          expect(siblingSession.draft.get().selection.scenario).toBe('scenarios/only_a.yaml');
          await settle();

          // Explicit `file` attribute on scenario/variant/case selectors is isolated from session config switches.
          scen.remove();
          variant.remove();
          kase.remove();
          const fixedScen = document.createElement('vsil-scenario-select');
          fixedScen.file = fileA;
          const fixedVar = document.createElement('vsil-variant-select');
          fixedVar.file = fileA;
          const fixedCase = document.createElement('vsil-case-select');
          fixedCase.file = fileA;
          session.append(fixedScen, fixedVar, fixedCase);
          await settle();

          const fScenSel = fixedScen.querySelector('select')!;
          const fVarSel = fixedVar.querySelector('select')!;
          fScenSel.value = 'scenarios/only_a.yaml';
          fScenSel.dispatchEvent(new Event('change'));
          fVarSel.value = 'var_a';
          fVarSel.dispatchEvent(new Event('change'));
          await settle();
          const fCaseSel = fixedCase.querySelector('select')!;
          fCaseSel.value = 'case_a';
          fCaseSel.dispatchEvent(new Event('change'));

          cfgSel.value = fileA;
          cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
          cfgSel.value = fileB;
          cfgSel.dispatchEvent(new Event('change', { bubbles: true }));
          run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
          // Session Start on fileB MUST NOT contain fileA's isolated fixed-file choices!
          expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: fileB });
          expect(fScenSel.value).toBe('scenarios/only_a.yaml');
          expect(fVarSel.value).toBe('var_a');
          expect(fCaseSel.value).toBe('case_a');
        } finally {
          for (const off of offs) off();
        }
      },
    );
  }

  it('clears pending B->C and failed-retry choices on file switch, resets atomically, and guards reentrant abort switches', async () => {
    // 1. Rapid B -> C switch while B fetches are still pending, plus failed-retry pending switch A -> B.
    {
      const front = fakeFront();
      front.cells.status.patch({ file: 'a.yaml' });
      front.spies.scenarios.mockImplementation((opts?: { file?: string }) => {
        if (opts?.file === 'a.yaml') {
          return Promise.resolve([{ name: 'sA.yaml', path: 'scenarios/sA.yaml' }]);
        }
        return new Promise(() => undefined); // keep b.yaml / c.yaml pending
      });
      front.spies.check.mockImplementation(
        (intent: { scenario?: string }, opts?: { file?: string }) => {
          if (opts?.file === 'a.yaml') {
            return Promise.resolve(
              intent.scenario
                ? ({
                    result: 'usage',
                    findings: [],
                    variant: 'vA',
                    scenario: {
                      file: 'scenarios/sA.yaml',
                      name: 'sA',
                      case: null,
                      cases: [{ name: 'cA', only: null }],
                      steps: 0,
                    },
                  } as never)
                : ({ result: 'usage', findings: [], variants: ['vA'] } as never),
            );
          }
          return new Promise(() => undefined); // keep b.yaml / c.yaml pending
        },
      );

      const session = document.createElement('vsil-session');
      session.client = front;
      const scen = document.createElement('vsil-scenario-select');
      const variant = document.createElement('vsil-variant-select');
      const kase = document.createElement('vsil-case-select');
      const bridge = document.createElement('vsil-connect');
      bridge.network = 'ETH_EXT';
      const run = document.createElement('vsil-run-controls');
      session.append(scen, variant, kase, bridge, run);

      let armedB = false;
      let armedC = false;
      const off = session.draft.subscribe((snap) => {
        if (!armedB && snap.file === 'b.yaml') {
          armedB = true;
          session.draft.update({
            scenario: 'scenarios/sB.yaml',
            variant: 'vB',
            case: 'cB',
            connect: { ETH_EXT: 'fakeB' },
          });
        } else if (!armedC && snap.file === 'c.yaml') {
          armedC = true;
          run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
        }
      });
      document.body.append(session);
      await settle();

      session.draft.setFile('b.yaml');
      expect(session.draft.get().selection).toMatchObject({
        scenario: 'scenarios/sB.yaml',
        variant: 'vB',
        case: 'cB',
        connect: { ETH_EXT: 'fakeB' },
      });

      // Switch B -> C BEFORE B's scenarios()/check() resolve: C must get empty intent.
      session.draft.setFile('c.yaml');
      expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'c.yaml' });
      expect(session.draft.get().selection.scenario).toBeNull();
      expect(session.draft.get().selection.variant).toBeNull();
      expect(session.draft.get().selection.case).toBeNull();
      expect(session.draft.get().selection.connect).toEqual({});
      off();
      session.remove();
      await settle();

      // Adjacent path: failed fetch leaves retry pending -> user updates scenario/variant -> switch to b.yaml clears both.
      const frontRetry = fakeFront();
      frontRetry.cells.status.patch({ file: 'a.yaml' });
      frontRetry.spies.scenarios
        .mockRejectedValueOnce(new Error('503'))
        .mockImplementation(() => new Promise(() => undefined));
      frontRetry.spies.check
        .mockRejectedValueOnce(new Error('503'))
        .mockImplementation(() => new Promise(() => undefined));

      const sessionRetry = document.createElement('vsil-session');
      sessionRetry.client = frontRetry;
      const scenR = document.createElement('vsil-scenario-select');
      const varR = document.createElement('vsil-variant-select');
      const runR = document.createElement('vsil-run-controls');
      sessionRetry.append(scenR, varR, runR);
      document.body.append(sessionRetry);
      await settle();

      sessionRetry.draft.update({ scenario: 'scenarios/sA.yaml', variant: 'vA' });
      sessionRetry.draft.setFile('b.yaml');
      runR.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      expect(frontRetry.spies.start).toHaveBeenLastCalledWith({}, { file: 'b.yaml' });
      sessionRetry.remove();
      await settle();
    }

    // 2. reset() atomically strips all file-scoped fields before early subscribe fires.
    {
      const front = fakeFront();
      front.cells.status.patch({ file: 'simulation.yaml' });
      front.spies.scenarios.mockResolvedValue([
        { name: 'common.yaml', path: 'scenarios/common.yaml' },
      ]);
      front.spies.check.mockImplementation(async (intent: { scenario?: string }) =>
        intent.scenario
          ? ({
              result: 'usage',
              findings: [],
              variant: 'common_v',
              scenario: {
                file: 'scenarios/common.yaml',
                name: 'common',
                case: null,
                cases: [{ name: 'common_c', only: null }],
                steps: 0,
              },
            } as never)
          : ({ result: 'usage', findings: [], variants: ['common_v'] } as never),
      );

      const session = document.createElement('vsil-session');
      session.client = front;
      session.draft.setFile('connect.yaml');
      const scen = document.createElement('vsil-scenario-select');
      const variant = document.createElement('vsil-variant-select');
      const kase = document.createElement('vsil-case-select');
      const bridge = document.createElement('vsil-connect');
      bridge.network = 'ETH_EXT';
      const run = document.createElement('vsil-run-controls');
      session.append(scen, variant, kase, bridge, run);

      let startedOnReset = false;
      const off = session.draft.subscribe((snap) => {
        if (startedOnReset || snap.selection.file.kind !== 'unset') return;
        startedOnReset = true;
        run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
      });
      document.body.append(session);
      await settle();

      session.draft.update({
        scenario: 'scenarios/common.yaml',
        variant: 'common_v',
        case: 'common_c',
        connect: { ETH_EXT: 'fake0' },
      });
      await settle();

      session.draft.reset();
      expect(startedOnReset).toBe(true);
      expect(front.spies.start).toHaveBeenLastCalledWith({}, { file: 'simulation.yaml' });
      off();
      session.remove();
      await settle();
    }

    // 3. Reentrant setFile('c.yaml') triggered synchronously from abort() inside reset()/setFile() preserves c.yaml's draft and AbortController.
    {
      const front = fakeFront();
      front.cells.status.patch({ file: null });
      const seenFiles: (string | null)[] = [];
      let triggeredAbortSwitch = false;
      let signalC: AbortSignal | undefined;
      front.spies.check.mockImplementation(
        (_intent: unknown, opts?: { file?: string; signal?: AbortSignal }) => {
          if (opts?.file === 'a.yaml') {
            opts.signal?.addEventListener('abort', () => {
              if (!triggeredAbortSwitch) {
                triggeredAbortSwitch = true;
                session.draft.setFile('c.yaml');
                session.draft.update({ variant: 'vc' });
              }
            });
            return new Promise(() => undefined);
          }
          if (opts?.file === 'c.yaml') {
            signalC = opts.signal;
            return new Promise(() => undefined);
          }
          return Promise.resolve({ result: 'usage', findings: [], variants: ['vd'] } as never);
        },
      );
      const session = document.createElement('vsil-session');
      session.client = front;
      session.draft.setFile('a.yaml');
      session.draft.update({ variant: 'va' });
      const variant = document.createElement('vsil-variant-select');
      session.append(variant);
      const off = session.draft.subscribe((snap) => seenFiles.push(snap.file));
      document.body.append(session);
      await settle();

      session.draft.reset();
      expect(triggeredAbortSwitch).toBe(true);
      expect(session.draft.get().file).toBe('c.yaml');
      expect(session.draft.get().selection.variant).toBe('vc');
      expect(signalC).toBeDefined();
      expect(signalC!.aborted).toBe(false);

      // Next valid operation: switching c.yaml -> d.yaml MUST still abort signalC.
      session.draft.setFile('d.yaml');
      expect(signalC!.aborted).toBe(true);
      await settle();
      expect([...variant.querySelector('select')!.options].map((o) => o.value)).toEqual(['', 'vd']);
      off();
      session.remove();
      await settle();
    }
  });
});
