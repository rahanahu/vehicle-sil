import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, Type, input, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BATCH_MS, VariableRef } from '@vehicle-sil/gui-client';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { VisibleNow, provideVisibleNow } from '../testing/visible-now';
import { numberProblemText } from './labels';
import { NumberWidget } from './number-widget';
import { SliderWidget } from './slider-widget';
import { bindVariable } from './variable-binding';
import { parseNumber } from './variable-state';
import { Visibility } from './visibility';

@Component({
  selector: 'app-test-needs-value-sibling',
  template: '',
})
class NeedsValueSibling {
  readonly ref = input.required<VariableRef>();
  readonly variable = bindVariable(this.ref, { needsValue: true });
}

@Component({
  selector: 'app-test-number-with-sibling',
  imports: [NumberWidget, NeedsValueSibling],
  template: `
    <app-number-widget [ref]="ref()" />
    <app-test-needs-value-sibling [ref]="ref()" />
  `,
})
class NumberWithNeedsValueSiblingHost {
  readonly ref = input.required<VariableRef>();
  readonly sibling = viewChild.required(NeedsValueSibling);
}

const variable = (name: string, fields: object = {}) => ({
  name,
  type: 'real',
  role: 'input',
  writable: true,
  builtin: false,
  availability: 'active',
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

const SCHEMA = [
  variable('engine.demand', { unit: '%', min: 0, max: 100 }),
  variable('engine.alt_demand', { unit: '%', min: 0, max: 50 }),
  variable('engine.fixed', { type: 'integer', min: 5, max: 5 }),
  variable('engine.inverted', { type: 'real', min: 10, max: 5 }),
  variable('engine.count', { type: 'integer', unit: '' }),
  variable('engine.offset', { type: 'real', unit: 'ms' }),
];

const variables = (state = 'ready', connected = true) => ({
  state,
  reason: null,
  peers: [{ name: 'Engine', connected, variables: SCHEMA }],
  peers_omitted: 0,
  variables_omitted: 0,
  operations: [],
  operations_from_seq: 0,
});

const TAKES = { ok: true, reason: null, message: null, caution: null };
const REFUSED_SCENARIO = {
  ok: false,
  reason: 'scenario-running',
  message: 'scenario plays',
  caution: null,
};
const ALLOWED = { start: TAKES, stop: TAKES, force: TAKES, save: { ...TAKES, caution: null } };
const RUNTIME = { mode: 'cold', state: 'idle', config: null, reason: null, message: null };

const launcherState = (write: object = TAKES, rev = 5) => ({
  seq: rev,
  rev,
  phase: 'running',
  paused: false,
  holding: false,
  speed: 1,
  pacing: 'on-time',
  stop: { requests: 0, by: null },
  scenario: false,
  allowed: { write },
  outside: [],
});

const hello = (
  state = 'ready',
  id: string | number = '1',
  instance = 'inst-1',
  write: object = TAKES,
) => ({
  type: 'hello',
  vehicle_sil_gui: 5,
  version: '0.1.0',
  instance,
  runtime: RUNTIME,
  allowed: ALLOWED,
  session: {
    id: String(id),
    state: 'running',
    launcher: {
      mode: 'cold',
      pid: 1,
      running: true,
      process_alive: true,
      exit_code: null,
      signal: null,
      silent_s: null,
    },
    stop: 'none',
    allowed: ALLOWED,
    timeline_url: null,
    intent: {},
    variables: variables(state),
    launcher_state: launcherState(write),
  },
  replay: null,
});

const synced = (id: string | number = '1') => ({
  type: 'synced',
  run_id: String(id),
  last_seq: null,
});

const values = (
  sampleMs: number,
  peerValues: Record<string, unknown>,
  session: string | number = '1',
) => ({
  type: 'values',
  watch_id: 1,
  run_id: String(session),
  sim_ms: sampleMs,
  paused: false,
  peers: { Engine: { sample_ms: sampleMs, values: peerValues } },
});

const ref = (name: string): VariableRef => ({ peer: 'Engine', name });

describe('variable numeric validation and draft reset (NumberWidget / SliderWidget)', () => {
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let nextStreamSeq = 1;

  beforeEach(() => {
    vi.useFakeTimers();
    nextStreamSeq = 1;
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        provideVisibleNow(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    TestBed.inject(Visibility);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  async function render<T>(component: Type<T>, name: string, state = 'ready') {
    const fixture = TestBed.createComponent(component);
    fixture.componentRef.setInput('ref', ref(name));
    fixture.detectChanges();
    fake.last().open();
    await deliver(fixture, hello(state), synced());
    return fixture;
  }

  async function deliver(fixture: ComponentFixture<unknown>, ...messages: unknown[]) {
    for (const message of messages) {
      if (message && typeof message === 'object' && !('stream_seq' in message)) {
        const t = (message as { type?: string }).type;
        if (
          t === 'hello' ||
          t === 'runtime' ||
          t === 'allowed' ||
          t === 'event' ||
          t === 'synced' ||
          t === 'session' ||
          t === 'variables' ||
          t === 'operation' ||
          t === 'availability'
        ) {
          fake.last().send({ ...(message as object), stream_seq: nextStreamSeq++ });
          continue;
        }
      }
      fake.last().send(message);
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
  }

  const text = (fixture: ComponentFixture<unknown>, testId: string) =>
    (fixture.nativeElement as HTMLElement)
      .querySelector(`[data-testid="${testId}"]`)
      ?.textContent?.replace(/\s+/g, ' ')
      .trim() ?? '';

  const element = <E extends Element = HTMLElement>(
    fixture: ComponentFixture<unknown>,
    css: string,
  ) => (fixture.nativeElement as HTMLElement).querySelector(css) as E;

  it('parseNumber and numberProblemText reject unsafe integers, normalize full-width input, and report invalid-range directly', () => {
    const intInfo = { type: 'integer', min: null, max: null };
    const realInfo = { type: 'real', min: null, max: null };
    const invertedInfo = { type: 'real', min: 10, max: 5 };
    const nonFiniteInfo = { type: 'real', min: Number.NaN, max: 10 };

    expect(parseNumber(intInfo, '1e20')).toEqual({ problem: 'not-integer' });
    expect(parseNumber(intInfo, '１ｅ２０')).toEqual({ problem: 'not-integer' });
    expect(parseNumber(intInfo, String(Number.MAX_SAFE_INTEGER + 1))).toEqual({
      problem: 'not-integer',
    });
    expect(parseNumber(intInfo, String(-(Number.MAX_SAFE_INTEGER + 1)))).toEqual({
      problem: 'not-integer',
    });
    expect(parseNumber(intInfo, String(Number.MAX_SAFE_INTEGER))).toEqual({
      value: Number.MAX_SAFE_INTEGER,
    });
    expect(parseNumber(intInfo, '　－４２　')).toEqual({ value: -42 });
    expect(parseNumber(realInfo, '１２．５')).toEqual({ value: 12.5 });
    expect(parseNumber(realInfo, '1e20')).toEqual({ value: 1e20 });

    expect(parseNumber(invertedInfo, '7')).toEqual({ problem: 'invalid-range' });
    expect(parseNumber(nonFiniteInfo, '5')).toEqual({ problem: 'invalid-range' });
    expect(numberProblemText('invalid-range', invertedInfo)).toBe('範囲の設定が正しくありません');
  });

  it('NumberWidget reports invalid-range directly and clears client invalid status uniformly on block/unblock transitions', async () => {
    const fixture = await render(NumberWidget, 'engine.inverted');
    const field = element<HTMLInputElement>(fixture, 'input[data-testid="widget-control"]');

    field.value = '7';
    field.dispatchEvent(new Event('input'));
    field.form!.requestSubmit();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 範囲の設定が正しくありません');
    expect(http.match('api/write')).toHaveLength(0);

    // Launcher block clears client-side invalid status; unblocking leaves it idle (no zombie error)
    await deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: { ...launcherState(REFUSED_SCENARIO, 6), event: 'state', t_ms: 200 },
    });
    expect(text(fixture, 'widget-error')).toBe('');

    await deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: { ...launcherState(TAKES, 7), event: 'state', t_ms: 300 },
    });
    expect(text(fixture, 'widget-error')).toBe('');

    // Server refusal is preserved across block transitions (clearInvalid only clears invalid)
    fixture.componentRef.setInput('ref', ref('engine.count'));
    fixture.detectChanges();
    field.value = '12';
    field.dispatchEvent(new Event('input'));
    field.form!.requestSubmit();
    fixture.detectChanges();
    const req = http.expectOne('api/write');
    req.flush(
      { error: { code: 'not-writable', message: 'server refused', detail: null } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toContain('server refused');

    await deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: { ...launcherState(REFUSED_SCENARIO, 8), event: 'state', t_ms: 400 },
    });
    expect(text(fixture, 'widget-error')).toContain('server refused');
  });

  it('NumberWidget rejects unsafe integers locally and resets uncommitted draft on run switch, server restart, ref change, and block', async () => {
    const fixture = await render(NumberWidget, 'engine.count');
    const field = element<HTMLInputElement>(fixture, 'input[data-testid="widget-control"]');

    // Unsafe integer rejected locally
    field.value = '1e20';
    field.dispatchEvent(new Event('input'));
    field.form!.requestSubmit();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 整数を入れてください');
    expect(http.match('api/write')).toHaveLength(0);

    // Uncommitted draft resets on run_id change
    field.value = '123';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(field.value).toBe('123');

    await deliver(fixture, hello('ready', 2, 'inst-1'), synced(2));
    expect(field.value).toBe('');

    // Uncommitted draft resets on server restart (instance change with same run_id)
    field.value = '456';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(field.value).toBe('456');

    fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    fake.last().open();
    nextStreamSeq = 1;
    await deliver(fixture, hello('ready', 2, 'inst-2'), synced(2));
    expect(field.value).toBe('');

    // Uncommitted draft resets when bound variable ref changes
    field.value = '789';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(field.value).toBe('789');

    fixture.componentRef.setInput('ref', ref('engine.offset'));
    fixture.detectChanges();
    expect(field.value).toBe('');

    // Uncommitted draft resets when run ends (blocked)
    field.value = '3.5';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(field.value).toBe('3.5');

    await deliver(fixture, { type: 'variables', run_id: '2', variables: variables('ended') });
    expect(field.disabled).toBe(true);
    expect(field.value).toBe('');
  });

  it('SliderWidget clears client invalid status uniformly on block/unblock transitions and resets draft on run/restart/ref/block', async () => {
    const fixture = await render(SliderWidget, 'engine.demand');
    const numInput = element<HTMLInputElement>(fixture, '[data-testid="slider-number-input"]');

    // Client invalid error clears automatically when launcher blocks and stays clear after unblock
    numInput.value = '999';
    numInput.dispatchEvent(new Event('input'));
    numInput.form!.requestSubmit();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 100 以下にしてください');
    expect(http.match('api/write')).toHaveLength(0);

    await deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: { ...launcherState(REFUSED_SCENARIO, 6), event: 'state', t_ms: 150 },
    });
    expect(text(fixture, 'widget-error')).toBe('');
    expect(numInput.value).toBe('');

    await deliver(fixture, {
      type: 'event',
      run_id: '1',
      event: { ...launcherState(TAKES, 7), event: 'state', t_ms: 200 },
    });
    expect(text(fixture, 'widget-error')).toBe('');

    // Draft typed before first reading survives the first reading arriving
    numInput.value = '42';
    numInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    await deliver(fixture, values(100, { 'engine.demand': 10 }));
    expect(numInput.value).toBe('42');

    // Run_id switch clears draft
    await deliver(fixture, hello('ready', 2, 'inst-1'), synced(2));
    expect(numInput.value).toBe('');

    // Server restart (new instance, same run_id) clears draft
    numInput.value = '55';
    numInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    fake.last().open();
    nextStreamSeq = 1;
    await deliver(fixture, hello('ready', 2, 'inst-2'), synced(2));
    expect(numInput.value).toBe('');

    // Ref change clears draft
    numInput.value = '25';
    numInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    fixture.componentRef.setInput('ref', ref('engine.alt_demand'));
    fixture.detectChanges();
    expect(numInput.value).toBe('');

    // Run end (blocked) clears draft
    numInput.value = '30';
    numInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    await deliver(fixture, { type: 'variables', run_id: '2', variables: variables('ended') });
    expect(numInput.disabled).toBe(true);
    expect(numInput.value).toBe('');
  });

  it('SliderWidget treats min === max as no-range without clobbering a sibling NumberWidget invalid error', async () => {
    const numFixture = await render(NumberWidget, 'engine.fixed');
    const field = element<HTMLInputElement>(numFixture, 'input[data-testid="widget-control"]');
    field.value = '9';
    field.dispatchEvent(new Event('input'));
    field.form!.requestSubmit();
    numFixture.detectChanges();
    expect(text(numFixture, 'widget-error')).toBe('✗ 5 以下にしてください');

    // Mounting a SliderWidget on the same degenerate-range variable shows no-range
    // without wiping the shared invalid status owned by NumberWidget
    const sliderFixture = TestBed.createComponent(SliderWidget);
    sliderFixture.componentRef.setInput('ref', ref('engine.fixed'));
    sliderFixture.detectChanges();
    numFixture.detectChanges();

    expect(text(sliderFixture, 'widget-why')).toMatch(/^範囲（最小と最大）のない変数なので/);
    expect(element<HTMLInputElement>(sliderFixture, 'input[type="range"]').disabled).toBe(true);
    expect(
      element<HTMLInputElement>(sliderFixture, '[data-testid="slider-number-input"]').disabled,
    ).toBe(true);
    expect(text(numFixture, 'widget-error')).toBe('✗ 5 以下にしてください');
  });

  it('preserves uncommitted drafts in NumberWidget and SliderWidget across unrelated same-run variables updates, but resets on actual schema change', async () => {
    const numFixture = await render(NumberWidget, 'engine.offset');
    const numField = element<HTMLInputElement>(numFixture, 'input[data-testid="widget-control"]');
    numField.value = '42';
    numField.dispatchEvent(new Event('input'));
    numFixture.detectChanges();

    const sliderFixture = TestBed.createComponent(SliderWidget);
    sliderFixture.componentRef.setInput('ref', ref('engine.demand'));
    sliderFixture.detectChanges();
    const sliderField = element<HTMLInputElement>(
      sliderFixture,
      '[data-testid="slider-number-input"]',
    );
    sliderField.value = '77';
    sliderField.dispatchEvent(new Event('input'));
    sliderFixture.detectChanges();

    // Unrelated peer update in the same run allocates fresh VariableInfo objects with unchanged schema
    await deliver(numFixture, {
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        peers: [
          { name: 'Engine', connected: true, variables: SCHEMA.map((v) => ({ ...v })) },
          {
            name: 'Dashboard',
            connected: false,
            variables: [variable('dash.lamp', { type: 'bool' })],
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    sliderFixture.detectChanges();
    expect(numField.value).toBe('42');
    expect(sliderField.value).toBe('77');

    // Actual schema change (e.g. max changes 100 -> 200 on engine.demand) resets only the affected widget's draft
    await deliver(numFixture, {
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        peers: [
          {
            name: 'Engine',
            connected: true,
            variables: SCHEMA.map((v) =>
              v.name === 'engine.demand' ? { ...v, max: 200 } : { ...v },
            ),
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    sliderFixture.detectChanges();
    expect(numField.value).toBe('42');
    expect(sliderField.value).toBe('');
  });

  it('clears stale invalid status on mid-run editable schema changes while preserving it on unrelated updates and sibling no-value transitions', async () => {
    const fixture = await render(NumberWithNeedsValueSiblingHost, 'engine.demand');
    const sibling = fixture.componentInstance.sibling();

    // Deliver a live reading so the needsValue sibling transitions from no-value to unblocked
    await deliver(fixture, values(100, { 'engine.demand': 20 }));
    expect(sibling.variable.block()).toBeNull();

    // Submit out-of-range value (> max=100) on NumberWidget
    const field = element<HTMLInputElement>(fixture, 'input[data-testid="widget-control"]');
    field.value = '150';
    field.dispatchEvent(new Event('input'));
    field.form!.requestSubmit();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 100 以下にしてください');

    // Hiding the needsValue sibling moves its block null -> 'no-value', which must NOT clear
    // the shared invalid status on the visible NumberWidget
    const visibility = TestBed.inject(Visibility) as unknown as VisibleNow;
    visibility.tell(false);
    fixture.detectChanges();
    expect(sibling.variable.block()).toBe('no-value');
    expect(text(fixture, 'widget-error')).toBe('✗ 100 以下にしてください');

    // Unrelated same-run variables broadcast (unchanged editable schema) preserves invalid status
    await deliver(fixture, {
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        peers: [{ name: 'Engine', connected: true, variables: SCHEMA.map((v) => ({ ...v })) }],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    expect(text(fixture, 'widget-error')).toBe('✗ 100 以下にしてください');

    // Actual mid-run editable schema change (max 100 -> 200 while staying unblocked) clears both
    // the draft and the stale invalid status from the old bounds
    await deliver(fixture, {
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        peers: [
          {
            name: 'Engine',
            connected: true,
            variables: SCHEMA.map((v) =>
              v.name === 'engine.demand' ? { ...v, max: 200 } : { ...v },
            ),
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    expect(field.value).toBe('');
    expect(text(fixture, 'widget-error')).toBe('');
  });
});
