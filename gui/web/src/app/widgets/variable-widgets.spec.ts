import { Component, Type, input, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { VariableRef } from '@vehicle-sil/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { Visibility } from './visibility';
import { VisibleNow } from '../testing/visible-now';
import {
  TAKES,
  engineProtocol,
  launcherState,
  ref,
  synced,
  useWidgetRig,
  values,
  variable,
} from '../testing/widget-test-harness';
import { numberProblemText } from './labels';
import { NumberWidget } from './number-widget';
import { SliderWidget } from './slider-widget';
import { SwitchWidget } from './switch-widget';
import { bindVariable } from './variable-binding';
import { parseNumber } from './variable-state';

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

const SCHEMA = [
  variable('engine.demand', { unit: '%', min: 0, max: 100 }),
  variable('engine.alt_demand', { unit: '%', min: 0, max: 50 }),
  variable('engine.fixed', { type: 'integer', min: 5, max: 5 }),
  variable('engine.inverted', { type: 'real', min: 10, max: 5 }),
  variable('engine.count', { type: 'integer', unit: '' }),
  variable('engine.offset', { type: 'real', unit: 'ms' }),
  variable('engine.enabled', { type: 'bool' }),
];

const { variables, hello } = engineProtocol(SCHEMA);

const REFUSED_SCENARIO = {
  ok: false,
  reason: 'scenario-running',
  message: 'scenario plays',
  caution: null,
};
describe('variable numeric validation and draft reset (NumberWidget / SliderWidget)', () => {
  const rig = useWidgetRig();
  const { deliver, text, element, writes } = rig;

  async function render<T>(component: Type<T>, name: string, state = 'ready') {
    const fixture = TestBed.createComponent(component);
    fixture.componentRef.setInput('ref', ref(name));
    fixture.detectChanges();
    rig.fake.last().open();
    await deliver(fixture, hello(state), synced());
    return fixture;
  }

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
    expect(rig.http.match('api/write')).toHaveLength(0);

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
    const req = rig.http.expectOne('api/write');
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
    expect(rig.http.match('api/write')).toHaveLength(0);

    // Uncommitted draft resets on run_id change
    field.value = '123';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(field.value).toBe('123');

    await deliver(fixture, hello('ready', 2, TAKES, 'inst-1'), synced(2));
    expect(field.value).toBe('');

    // Uncommitted draft resets on server restart (instance change with same run_id)
    field.value = '456';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(field.value).toBe('456');

    rig.fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    rig.fake.last().open();
    rig.resetStreamSeq();
    await deliver(fixture, hello('ready', 2, TAKES, 'inst-2'), synced(2));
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
    expect(rig.http.match('api/write')).toHaveLength(0);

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
    await deliver(fixture, values(100, false, { 'engine.demand': 10 }));
    expect(numInput.value).toBe('42');

    // Run_id switch clears draft
    await deliver(fixture, hello('ready', 2, TAKES, 'inst-1'), synced(2));
    expect(numInput.value).toBe('');

    // Server restart (new instance, same run_id) clears draft
    numInput.value = '55';
    numInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    rig.fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    rig.fake.last().open();
    rig.resetStreamSeq();
    await deliver(fixture, hello('ready', 2, TAKES, 'inst-2'), synced(2));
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
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
            variables: SCHEMA.map((v) => ({ ...v })),
          },
          {
            name: 'Dashboard',
            connected: false,
            step0_eligible: true,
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
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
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
    await deliver(fixture, values(100, false, { 'engine.demand': 20 }));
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
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
            variables: SCHEMA.map((v) => ({ ...v })),
          },
        ],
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
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation: 'inc-Engine',
            connection_id: 1,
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

  it('invalidates EditContext drafts/presses and stale samples on same-name peer restart while preserving same-generation reconnects', async () => {
    const fixture = await render(NumberWidget, 'engine.demand');
    const peersMsg = (connected: boolean, incarnation?: string, connection_id?: number) => ({
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected,
            step0_eligible: true,
            ...(incarnation !== undefined ? { incarnation } : {}),
            ...(connection_id !== undefined ? { connection_id } : {}),
            variables: SCHEMA.map((v) => ({ ...v })),
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });

    await deliver(fixture, peersMsg(true, 'inc-1', 1), launcherState(TAKES));
    await deliver(fixture, values(100, false, { 'engine.demand': 40 }));
    expect(text(fixture, 'widget-value')).toContain('40');

    // Same-generation disconnect + reconnect keeps cached sample 40 intact.
    await deliver(fixture, peersMsg(false));
    expect(text(fixture, 'widget-value')).toContain('40');
    await deliver(fixture, peersMsg(true, 'inc-1', 3));
    expect(text(fixture, 'widget-value')).toContain('40');

    // User edits draft and starts pressing Submit on inc-1/3.
    const field = element<HTMLInputElement>(fixture, 'input[data-testid="widget-control"]');
    const submit = element<HTMLButtonElement>(fixture, 'button[data-testid="widget-submit"]');
    field.value = '75';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    submit.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );

    // Peer restarts as inc-2/5 while button is held -> stale sample clears to waiting, draft resets, release sends 0 writes!
    rig.fake.last().send({ ...peersMsg(true, 'inc-2', 5), stream_seq: rig.nextStreamSeq() });
    vi.advanceTimersByTime(BATCH_MS);
    // Typing on the previous render must not transfer its draft to the new peer.
    expect(field.value).toBe('75');
    field.value = '76';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(text(fixture, 'widget-condition')).toContain('値はまだありません');
    expect(field.value).toBe('');

    submit.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 1, bubbles: true }),
    );
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);

    // Fresh edit and click on inc-2/5 succeeds with targets pinned to inc-2/5.
    field.value = '60';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    submit.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }),
    );
    submit.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 2, bubbles: true }),
    );
    fixture.detectChanges();
    const [writeReq] = writes();
    expect(writeReq.request.body).toMatchObject({
      writes: { Engine: { 'engine.demand': 60 } },
      targets: { Engine: { incarnation: 'inc-2', connection_id: 5 } },
    });
    writeReq.flush({ run_id: '1', operation: 1 });
  });

  it('discards held SwitchWidget press across same-name peer restart and accepts a fresh press on the new generation', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    const peersMsg = (incarnation: string, connection_id: number) => ({
      type: 'variables',
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            incarnation,
            connection_id,
            variables: SCHEMA.map((v) => ({ ...v })),
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });

    await deliver(fixture, peersMsg('inc-1', 1), launcherState(TAKES));
    await deliver(fixture, values(100, false, { 'engine.enabled': false }));

    const toggleButton = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    toggleButton.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 3, bubbles: true }),
    );

    // Restart peer mid-press (inc-1/1 -> inc-2/4) -> release is blocked by RunAction EditContext.
    await deliver(fixture, peersMsg('inc-2', 4));
    toggleButton.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 3, bubbles: true }),
    );
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);

    // The catalog can advance before Angular redraws this same button. Starting
    // a press in that gap must not adopt the new target, even after redraw.
    for (const input of ['pointer', 'Space']) {
      const connection = input === 'pointer' ? 5 : 6;
      rig.fake.last().send({ ...peersMsg('inc-2', connection), stream_seq: rig.nextStreamSeq() });
      vi.advanceTimersByTime(BATCH_MS);
      toggleButton.dispatchEvent(
        input === 'pointer'
          ? new PointerEvent('pointerdown', { button: 0, pointerId: 6, bubbles: true })
          : new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
      fixture.detectChanges();
      expect(element(fixture, 'button[role="switch"]')).toBe(toggleButton);
      if (input === 'Space') {
        toggleButton.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      }
      toggleButton.dispatchEvent(
        input === 'pointer'
          ? new PointerEvent('click', { button: 0, detail: 1, pointerId: 6, bubbles: true })
          : new MouseEvent('click', { detail: 0, bubbles: true }),
      );
      fixture.detectChanges();
      expect(writes()).toHaveLength(0);
    }

    // Fresh click on inc-2/6 sends write pinned to inc-2/6.
    toggleButton.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 4, bubbles: true }),
    );
    toggleButton.dispatchEvent(
      new PointerEvent('click', { button: 0, detail: 1, pointerId: 4, bubbles: true }),
    );
    fixture.detectChanges();
    const [writeReq] = writes();
    expect(writeReq.request.body).toMatchObject({
      writes: { Engine: { 'engine.enabled': true } },
      targets: { Engine: { incarnation: 'inc-2', connection_id: 6 } },
    });
    writeReq.flush({ run_id: '1', operation: 2 });
  });
});
