import { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { GUI_CLIENT } from '../core/session/gui-client';
import { BusConnection } from './bus-connection';
import { BusGates } from './bus-gates';
import { writeText } from './labels';
import { GraphWidget } from './graph-widget';
import { LampWidget } from './lamp-widget';
import { NumberWidget } from './number-widget';
import { SelectWidget } from './select-widget';
import { SliderWidget } from './slider-widget';
import { SwitchWidget } from './switch-widget';
import { ValueWidget } from './value-widget';
import { Visibility } from './visibility';
import { VisibleNow } from '../testing/visible-now';
import {
  TAKES,
  engineProtocol,
  launcherState,
  operation,
  ref,
  synced,
  useWidgetRig,
  values,
  variable,
} from '../testing/widget-test-harness';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';

// 部品の試験: 値と状態の見え方、書き込みの途中・成功・失敗の見え方。サーバーの通知は偽の WebSocket で、
// 書き込みは HttpTestingController で答える。まとめ方と結果の待ち方そのものは gui/client の試験。

const SCHEMA = [
  variable('ecu.connected', { type: 'bool', builtin: true }),
  variable('ecu.bus.CAN1.connected', { type: 'bool', builtin: true }),
  variable('ecu.bus.CAN1.tx', { type: 'bool', builtin: true }),
  variable('ecu.bus.CAN1.rx', { type: 'bool', builtin: true }),
  variable('engine.demand', { unit: '%', min: 0, max: 100 }),
  variable('engine.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
  variable('engine.enabled', { type: 'bool' }),
  variable('engine.warning', { type: 'bool', role: 'output', writable: false }),
  variable('engine.mode', {
    type: 'enum',
    role: 'parameter',
    enum: [
      { name: 'off', value: 0 },
      { name: 'on', value: 1 },
    ],
  }),
  variable('engine.offset', { unit: 'rpm' }),
  variable('engine.gear', {
    type: 'enum',
    enum: [
      { name: 'P', value: 0 },
      { name: 'R', value: 1 },
      { name: 'N', value: 2 },
      { name: 'D', value: 3 },
    ],
  }),
];

const { variables, hello } = engineProtocol(SCHEMA);

const busGate = (
  overrides: Partial<{
    peer: string;
    peerConnected: boolean;
    network: string;
    hasEcuConnected: boolean;
    ecuConnectedWritable: boolean;
    connected: string;
    tx: string;
    rx: string;
    complete: boolean;
    writable: boolean;
  }> = {},
) => {
  const network = overrides.network ?? 'CAN1';
  return {
    peer: 'Engine',
    peerConnected: true,
    network,
    hasEcuConnected: true,
    ecuConnectedWritable: true,
    connected: `ecu.bus.${network}.connected`,
    tx: `ecu.bus.${network}.tx`,
    rx: `ecu.bus.${network}.rx`,
    complete: true,
    writable: true,
    ...overrides,
  };
};

describe('variable widgets', () => {
  const rig = useWidgetRig();
  const { deliver, text, element, writes } = rig;

  /** 部品を作り、サーバーの hello を届ける。 */
  async function render<T>(component: Type<T>, name: string, state = 'ready') {
    const fixture = TestBed.createComponent(component);
    fixture.componentRef.setInput('ref', ref(name));
    fixture.detectChanges();
    rig.fake.last().open();
    await deliver(fixture, hello(state), synced());
    return fixture;
  }

  it('shows a value with its unit, and says when it is a value of a stopped time, old or the last of a run', async () => {
    const fixture = await render(ValueWidget, 'engine.speed');
    expect(text(fixture, 'widget-condition')).toBe('… 値はまだありません');
    expect(rig.fake.sockets[0].sent).toContainEqual({
      type: 'watch',
      id: 1,
      variables: [ref('engine.speed')],
      period_ms: 100,
    });
    await deliver(fixture, values(1200, false, { 'engine.speed': 1450 }));
    expect(text(fixture, 'widget-value')).toBe('1450 rpm');
    expect(text(fixture, 'widget-condition')).toBe('1.200 s の値');
    await deliver(fixture, values(1300, true, { 'engine.speed': 1460 }));
    expect(text(fixture, 'widget-condition')).toBe('⏸ 止まっている時刻 1.300 s の値');
    // ECU が切れた: 値は残すが、古いと言う（色だけでなく印と文で）
    await deliver(fixture, {
      type: 'variables',
      run_id: '1',
      variables: {
        ...variables(),
        peers: [{ name: 'Engine', connected: false, step0_eligible: true, variables: SCHEMA }],
      },
    });
    expect(text(fixture, 'widget-condition')).toBe('⚠ 古い値: ECU がつながっていません');
    await deliver(fixture, {
      type: 'variables',
      run_id: '1',
      variables: variables('ended', false),
    });
    expect(text(fixture, 'widget-condition')).toBe('■ 終わった実行の最後の値');
    expect(text(fixture, 'widget-value')).toBe('1460 rpm');
  });

  it('marks a variable the ECU does not use now on its frame, and leaves its controls enabled', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    const frame = () => element(fixture, '[data-variable]');
    // 知らせがない（古いサーバー）、unknown は、ふつうに出す
    expect(frame().getAttribute('data-availability')).toBe('active');
    expect(element(fixture, '.unused')).toBeNull();
    await deliver(fixture, {
      type: 'availability',
      run_id: '1',
      peers: { Engine: { 'engine.enabled': 'unknown' } },
    });
    expect(frame().getAttribute('data-availability')).toBe('unknown');
    expect(element(fixture, '.unused')).toBeNull();
    await deliver(fixture, {
      type: 'availability',
      run_id: '1',
      peers: { Engine: { 'engine.enabled': 'inactive' } },
    });
    expect(frame().getAttribute('data-availability')).toBe('inactive');
    expect(element(fixture, '.unused').getAttribute('title')).toBe('この ECU はいま使っていません');
    // 操作は止めない
    expect(element(fixture, 'button, [role=switch], input').hasAttribute('disabled')).toBe(false);
    expect(element(fixture, '[aria-disabled=true]')).toBeNull();
    // 操作の説明（理由の文）に「使っていません」が入る（Tab で操作に入ったとき読まれる）
    expect(text(fixture, 'widget-why')).toBe('この ECU はいま使っていません');
    expect(element(fixture, '[data-testid=widget-why] .sr')).not.toBeNull();
  });

  it('says that a variable is not in this run', async () => {
    const fixture = await render(ValueWidget, 'engine.nothing');
    expect(text(fixture, 'widget-condition')).toBe('⚠ この実行にない変数です');
  });

  it('watches its variable only while it is shown on the screen', async () => {
    const fixture = await render(ValueWidget, 'engine.speed');
    const watches = () =>
      (rig.fake.sockets[0].sent as { type: string }[])
        .map((m) => m.type)
        .filter((type) => type.endsWith('watch'));
    const visibility = TestBed.inject(Visibility) as unknown as VisibleNow;
    expect(watches()).toEqual(['watch']);
    visibility.tell(false);
    await deliver(fixture);
    expect(watches()).toEqual(['watch', 'unwatch']);
    visibility.tell(true);
    await deliver(fixture);
    expect(watches()).toEqual(['watch', 'unwatch', 'watch']);
  });

  it.each(['ended', 'server disconnected', 'peer disconnected', 'read failing'])(
    'does not promise off-screen values while %s',
    async (state) => {
      const fixture = await render(ValueWidget, 'engine.speed');
      const visibility = TestBed.inject(Visibility) as unknown as VisibleNow;
      visibility.tell(false);
      await deliver(fixture);
      expect(text(fixture, 'widget-condition')).toContain('表示すると値を取得します');
      if (state === 'server disconnected') {
        rig.fake.last().close(1006);
        await deliver(fixture);
      } else {
        await deliver(fixture, {
          type: 'variables',
          run_id: '1',
          variables: {
            ...variables(state === 'ended' ? 'ended' : 'ready', state !== 'peer disconnected'),
            reason: state === 'read failing' ? 'Read failed' : null,
          },
        });
      }
      expect(text(fixture, 'widget-condition')).toBe('… 値はまだありません');
    },
  );

  it('uses the same Japanese write action in number and slider widgets', async () => {
    const number = await render(NumberWidget, 'engine.offset');
    expect(text(number, 'widget-submit')).toBe('書き込む');
    expect(element(number, 'mat-label').textContent?.trim()).toBe('書き込む値');
    const slider = TestBed.createComponent(SliderWidget);
    slider.componentRef.setInput('ref', ref('engine.demand'));
    slider.detectChanges();
    expect(text(slider, 'slider-number-submit')).toBe('書き込む');
    expect(element(slider, '[data-testid="slider-number-input"]').getAttribute('aria-label')).toBe(
      '書き込む値',
    );
  });

  it('shows a lamp as on or off in words, not by its colour only', async () => {
    const fixture = await render(LampWidget, 'engine.warning');
    await deliver(fixture, values(100, false, { 'engine.warning': true }));
    expect(text(fixture, 'widget-value')).toBe('オン');
    expect(element(fixture, '[data-testid="widget-value"]').dataset['on']).toBe('true');
    await deliver(fixture, values(200, false, { 'engine.warning': false }));
    expect(text(fixture, 'widget-value')).toBe('オフ');
  });

  it('writes a switch, shows the write on its way, taken and applied, and shows the value sent meanwhile', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    await deliver(fixture, values(100, false, { 'engine.enabled': false }));
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    expect(button.getAttribute('aria-checked')).toBe('false');
    // 名前は変数の名前
    const labelledBy = button.getAttribute('aria-labelledby') ?? '';
    expect(element(fixture, `[id="${labelledBy}"]`)?.textContent?.trim()).toBe('engine.enabled');
    button.click();
    fixture.detectChanges();
    const [request] = writes();
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.enabled': true } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    expect(text(fixture, 'widget-write')).toBe('… 送っています');
    expect(button.getAttribute('aria-checked')).toBe('true');
    request.flush({ run_id: '1', operation: 5 });
    fixture.detectChanges();
    expect(text(fixture, 'widget-write')).toBe(
      '… 受け付けました。ECU のステップで反映されるのを待っています',
    );
    await deliver(fixture, operation(5, 'applied', true, { applied_at_ms: 200 }));
    await deliver(fixture, values(200, false, { 'engine.enabled': true }));
    expect(text(fixture, 'widget-write')).toBe('✓ 0.200 s のステップで反映しました');
    expect(button.getAttribute('aria-checked')).toBe('true');
    expect(text(fixture, 'widget-error')).toBe('');
  });

  it('the bus connection: a switch named for the ECU, and words and a mark while the ECU is off its buses', async () => {
    const fixture = await render(BusConnection, 'ecu.connected');
    const host = fixture.nativeElement as HTMLElement;
    await deliver(fixture, values(100, false, { 'ecu.connected': true }));
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    expect(button.getAttribute('aria-checked')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('Engine をバスにつなぐ');
    expect(host.dataset['connected']).toBe('true');
    expect(text(fixture, 'bus-state')).toBe('');
    button.click();
    fixture.detectChanges();
    const [request] = writes();
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'ecu.connected': false } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    request.flush({ run_id: '1', operation: 5 });
    await deliver(fixture, operation(5, 'applied', true, { applied_at_ms: 200 }));
    await deliver(fixture, values(200, false, { 'ecu.connected': false }));
    expect(host.dataset['connected']).toBe('false');
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(text(fixture, 'bus-state')).toBe(
      '⚠この ECU はバスから外れています（CAN、LIN、イーサネットに送らず、受けません。ステップは動き続けます）。',
    );
    // showPeer defaults to false; setting it to true displays the peer badge without altering the toggle label.
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="bus-connection-peer"]'),
    ).toBeNull();
    fixture.componentRef.setInput('showPeer', true);
    fixture.detectChanges();
    expect(text(fixture, 'bus-connection-peer')).toBe('Engine');
  });

  it('shows why a switch was refused, as an alert, and goes back to the value read', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    await deliver(fixture, values(100, false, { 'engine.enabled': false }));
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    button.click();
    fixture.detectChanges();
    expect(button.getAttribute('aria-checked')).toBe('true');
    writes()[0].flush(
      { error: { code: 'not-running', message: 'the run is not running', detail: null } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ サーバーが断りました: the run is not running');
    expect(element(fixture, '[data-testid="widget-error"]').getAttribute('role')).toBe('alert');
    expect(element(fixture, '[data-testid="widget-error"] [lang="en"]')).not.toBeNull();
    expect(button.getAttribute('aria-checked')).toBe('false');
  });

  it('shows a write that was not applied', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    element<HTMLButtonElement>(fixture, 'button[role="switch"]').click();
    writes()[0].flush({ run_id: '1', operation: 3 });
    await deliver(fixture, operation(3, 'late', true, { reason: 'its time had passed' }));
    expect(text(fixture, 'widget-error')).toBe(
      '✗ 反映されませんでした: the write (operation 3) was not applied: Engine: late (its time had passed)',
    );
  });

  it('distinguishes cancelled applied_writes (0 vs null vs positive) in widget error text', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    const toggle = () => element<HTMLButtonElement>(fixture, 'button[role="switch"]').click();

    // 1. Explicit 0 -> confirmed not applied (✗ 反映されませんでした:)
    toggle();
    writes()[0].flush({ run_id: '1', operation: 30 });
    await deliver(
      fixture,
      operation(30, 'cancelled', true, { reason: 'the simulation ended', applied_writes: 0 }),
    );
    expect(text(fixture, 'widget-error')).toBe(
      '✗ 反映されませんでした: the write (operation 30) was not applied: Engine: cancelled (the simulation ended)',
    );

    // 2. Missing / null -> unknown (? 反映されたかわかりません:)
    toggle();
    writes()[0].flush({ run_id: '1', operation: 31 });
    await deliver(
      fixture,
      operation(31, 'cancelled', true, { reason: 'the simulation ended', applied_writes: null }),
    );
    expect(text(fixture, 'widget-error')).toBe(
      '? 反映されたかわかりません: the write (operation 31) was cancelled (applied count unknown): Engine: cancelled (applied count unknown; the simulation ended)',
    );

    // 3. Known positive count -> unknown / partially applied (? 反映されたかわかりません: ... 1 applied)
    toggle();
    writes()[0].flush({ run_id: '1', operation: 32 });
    await deliver(
      fixture,
      operation(32, 'cancelled', true, { reason: 'the simulation ended', applied_writes: 1 }),
    );
    expect(text(fixture, 'widget-error')).toBe(
      '? 反映されたかわかりません: the write (operation 32) was cancelled (partially applied): Engine: cancelled (1 applied; the simulation ended)',
    );
  });

  it('sends only the last position of a slider let go while the write before it is not taken yet', async () => {
    const fixture = await render(SliderWidget, 'engine.demand');
    await deliver(fixture, values(100, false, { 'engine.demand': 20 }));
    expect(text(fixture, 'widget-value')).toBe('20.00 %');
    const thumb = element<HTMLInputElement>(fixture, 'input[type="range"]');
    expect(thumb.getAttribute('aria-labelledby')).toMatch(/-name$/);
    const release = (value: number) => {
      thumb.value = String(value);
      thumb.dispatchEvent(new Event('input'));
      thumb.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };
    // 動かしている間は書かない
    thumb.value = '30';
    thumb.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);
    expect(text(fixture, 'widget-value')).toBe('30.00 %');
    release(40);
    release(50);
    release(60);
    const first = writes();
    expect(first.map((r) => r.request.body)).toEqual([
      {
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.demand': 40 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    ]);
    first[0].flush({ run_id: '1', operation: 1 });
    const second = writes();
    expect(second.map((r) => r.request.body)).toEqual([
      {
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.demand': 60 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    ]);
    second[0].flush({ run_id: '1', operation: 2 });
    await deliver(
      fixture,
      operation(1, 'applied', true, { applied_at_ms: 200 }),
      operation(2, 'applied', true, { applied_at_ms: 200 }),
    );
    expect(text(fixture, 'widget-write')).toBe('✓ 0.200 s のステップで反映しました');
    expect(thumb.value).toBe('60');
    expect(text(fixture, 'widget-value')).toBe('60.00 %');
    await deliver(fixture, values(150, false, { 'engine.demand': 40 }));
    expect(thumb.value).toBe('60');
    expect(text(fixture, 'widget-value')).toBe('60.00 %');
    await deliver(fixture, values(200, false, { 'engine.demand': 35 }));
    expect(thumb.value).toBe('35');
    expect(text(fixture, 'widget-value')).toBe('35.00 %');
    // A rejected write reverts to the observed sample rather than keeping the rejected value.
    release(80);
    const rejected = writes();
    expect(rejected.map((r) => r.request.body)).toEqual([
      {
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.demand': 80 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    ]);
    rejected[0].flush(
      { error: { code: 'out-of-range', message: 'value out of range', detail: null } },
      { status: 400, statusText: 'Bad Request' },
    );
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ サーバーが断りました: value out of range');
    expect(thumb.value).toBe('35');
    expect(text(fixture, 'widget-value')).toBe('35.00 %');
    expect(writes()).toHaveLength(0);
  });

  it('checks a number before it writes it, and does not send again a write that got no answer', async () => {
    const fixture = await render(NumberWidget, 'engine.offset');
    const field = element<HTMLInputElement>(fixture, 'input[data-testid="widget-control"]');
    const submit = element<HTMLButtonElement>(fixture, '[data-testid="widget-submit"]');
    field.value = 'abc';
    field.dispatchEvent(new Event('input'));
    submit.click();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 数を入れてください');
    expect(writes()).toHaveLength(0);
    // 日本語入力の変換を確定する Enter では書かない。Enter（form の送信）で書く。全角の数字も受ける
    field.value = '１２．５';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);
    field.form!.requestSubmit();
    fixture.detectChanges();
    const [request] = writes();
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.offset': 12.5 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    request.flush(
      {
        error: {
          code: 'write-timeout',
          message: 'the control server did not answer in time',
          detail: null,
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await vi.advanceTimersByTimeAsync(60_000);
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toMatch(
      /^\? 答えが来ませんでした。反映されたかわかりません（送り直していません）。/,
    );
    expect(writes()).toHaveLength(0);
  });

  it('keeps a number in its range', async () => {
    const fixture = await render(NumberWidget, 'engine.demand');
    const field = element<HTMLInputElement>(fixture, 'input[data-testid="widget-control"]');
    field.value = '101';
    field.dispatchEvent(new Event('input'));
    field.form!.requestSubmit();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 100 以下にしてください');
    expect(writes()).toHaveLength(0);
  });

  it('does not let a parameter be written after the first step, and says why', async () => {
    const fixture = await render(SelectWidget, 'engine.mode');
    await deliver(fixture, values(100, false, { 'engine.mode': 1 }));
    const select = element(fixture, 'mat-select');
    expect(select.getAttribute('aria-disabled')).toBe('true');
    expect(text(fixture, 'widget-why')).toBe(
      'パラメーターは、止めて始めた実行の最初のステップの前だけ書けます',
    );
    expect(select.textContent).toContain('on');
  });

  it('does not let anything be written while the launcher does not take writes, and says why in its words', async () => {
    const fixture = TestBed.createComponent(SwitchWidget);
    fixture.componentRef.setInput('ref', ref('engine.enabled'));
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    const refused = (reason: string, message: string) => ({
      ok: false,
      reason,
      message,
      caution: null,
    });
    await deliver(
      fixture,
      hello('ready', 1, refused('scenario-running', 'a scenario plays')),
      synced(1),
    );
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(text(fixture, 'widget-why')).toBe('シナリオの実行中は書けません（見るだけです）');
    expect(element(fixture, '[data-testid="widget-why"] [lang="en"]')).toBeNull();
    button.click();
    expect(writes()).toHaveLength(0);

    // 画面の言葉のない理由は、ランチャーの英語の文をそのまま（lang="en"）
    await deliver(
      fixture,
      hello('ready', 2, refused('some-new-reason', 'the launcher says no for now')),
      synced(2),
    );
    expect(text(fixture, 'widget-why')).toBe('the launcher says no for now');
    expect(element(fixture, '[data-testid="widget-why"] [lang="en"]').textContent).toBe(
      'the launcher says no for now',
    );

    // Handover unlocks the widget on the same run
    await deliver(fixture, {
      type: 'event',
      run_id: '2',
      event: {
        ...launcherState(TAKES),
        event: 'state',
        seq: 10,
        rev: 10,
        t_ms: 500,
        paused: true,
        paused_at_ms: 500,
        paused_at_ns: 500_000_000,
        time_epoch: 1,
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 500,
      },
    });
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    button.click();
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);
    expect(button.getAttribute('aria-checked')).toBe('true');
    expect(text(fixture, 'widget-unsent')).toContain('未送信');
  });

  it('does not let anything be written when the run has ended', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled', 'ended');
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(text(fixture, 'widget-why')).toBe('実行が終わったので書けません');
    button.click();
    expect(writes()).toHaveLength(0);
  });

  it('draws the history of a number', async () => {
    const fixture = await render(GraphWidget, 'engine.speed');
    expect(rig.fake.sockets[0].sent).toContainEqual(
      expect.objectContaining({ type: 'watch', variables: [ref('engine.speed')] }),
    );
    for (const [ms, rpm] of [
      [100, 800],
      [200, 900],
      [300, 1000],
    ]) {
      await deliver(fixture, values(ms, false, { 'engine.speed': rpm }));
    }
    const svg = element<SVGElement>(fixture, 'svg');
    expect(svg.dataset['points']).toBe('3');
    expect(svg.getAttribute('aria-label')).toBe('グラフ: 最後の値 1000 rpm、3 点、0.1 から 0.3 秒');
    expect(element(fixture, 'polyline').getAttribute('points')).toBe(
      '0.0,100.0 150.0,50.0 300.0,0.0',
    );
  });

  it('says a value is not a number, not that there is none', async () => {
    const fixture = await render(ValueWidget, 'engine.speed');
    await deliver(fixture, values(100, false, { 'engine.speed': null }));
    expect(text(fixture, 'widget-value')).toBe('数でない値 rpm');
  });

  it('does not write while the ECU is not connected, and says why', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    await deliver(fixture, {
      type: 'variables',
      run_id: '1',
      variables: variables('ready', false),
    });
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(text(fixture, 'widget-why')).toBe('ECU がつながっていないので書けません');
    button.click();
    expect(writes()).toHaveLength(0);
  });

  it('does not let a slider move without a value, nor on a variable without a range', async () => {
    const waiting = await render(SliderWidget, 'engine.demand');
    const hint = element(waiting, '[data-testid="slider-hint"]');
    expect(hint).not.toBeNull();
    expect(text(waiting, 'slider-hint')).toBe(
      '値が届くまでスライダーはロックされます。いまは数値入力から値を設定できます。',
    );
    expect(text(waiting, 'widget-why')).toBe('');
    expect(text(waiting, 'widget-value')).toBe('— %');
    const thumb = element<HTMLInputElement>(waiting, 'input[type="range"]');
    expect(thumb.disabled).toBe(true);
    expect(thumb.getAttribute('aria-describedby')).toContain(hint.id);
    thumb.dispatchEvent(new Event('change'));
    expect(writes()).toHaveLength(0);
    await deliver(waiting, values(100, false, { 'engine.demand': 20 }));
    expect(element(waiting, '[data-testid="slider-hint"]')).toBeNull();
    expect(thumb.disabled).toBe(false);
    expect(text(waiting, 'widget-why')).toBe('');
    const unbounded = TestBed.createComponent(SliderWidget);
    unbounded.componentRef.setInput('ref', ref('engine.offset'));
    unbounded.detectChanges();
    expect(text(unbounded, 'widget-why')).toMatch(/^範囲（最小と最大）のない変数なので/);
    expect(element(unbounded, '[data-testid="slider-hint"]')).toBeNull();
    expect(
      element<HTMLInputElement>(unbounded, '[data-testid="slider-number-input"]').disabled,
    ).toBe(true);
  });

  it('allows numeric entry on a slider at t=0 before a value arrives and unlocks the slider', async () => {
    const fixture = await render(SliderWidget, 'engine.demand');
    const thumb = element<HTMLInputElement>(fixture, 'input[type="range"]');
    const numInput = element<HTMLInputElement>(fixture, '[data-testid="slider-number-input"]');
    const numSubmit = element<HTMLButtonElement>(fixture, '[data-testid="slider-number-submit"]');
    expect(thumb.disabled).toBe(true);
    expect(numInput.disabled).toBe(false);
    expect(numSubmit.disabled).toBe(false);

    // Out-of-range value is rejected locally and keeps the slider locked
    numInput.value = '101';
    numInput.dispatchEvent(new Event('input'));
    numSubmit.click();
    fixture.detectChanges();
    expect(text(fixture, 'widget-error')).toBe('✗ 100 以下にしてください');
    expect(writes()).toHaveLength(0);
    expect(thumb.disabled).toBe(true);

    // Valid full-width number writes at t=0, sets pending value, hides hint, and unlocks slider
    numInput.value = '４２．５';
    numInput.dispatchEvent(new Event('input'));
    numInput.form!.requestSubmit();
    fixture.detectChanges();
    const [request] = writes();
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 42.5 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    expect(text(fixture, 'widget-value')).toBe('42.50 %');
    expect(element(fixture, '[data-testid="slider-hint"]')).toBeNull();
    expect(thumb.disabled).toBe(false);
    request.flush({ run_id: '1', operation: 1 });
  });

  it('shows the value read again when a slider cannot be written any more while it is moved', async () => {
    const fixture = await render(SliderWidget, 'engine.demand');
    await deliver(fixture, values(100, false, { 'engine.demand': 20 }));
    const thumb = element<HTMLInputElement>(fixture, 'input[type="range"]');
    thumb.value = '70';
    thumb.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(text(fixture, 'widget-value')).toBe('70.00 %');
    // 動かしている途中で実行が終わった: change は来ない
    await deliver(fixture, { type: 'variables', run_id: '1', variables: variables('ended') });
    expect(text(fixture, 'widget-value')).toBe('20.00 %');
    expect(writes()).toHaveLength(0);
  });

  it('writes a choice only from the open list, not with keys on the closed one', async () => {
    const fixture = await render(SelectWidget, 'engine.gear');
    await deliver(fixture, values(100, false, { 'engine.gear': 0 }));
    const trigger = element(fixture, 'mat-select');
    trigger.focus();
    for (const key of ['ArrowDown', 'ArrowDown']) {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key, keyCode: 40, bubbles: true } as KeyboardEventInit),
      );
      fixture.detectChanges();
    }
    expect(writes()).toHaveLength(0);
    expect(trigger.textContent).toContain('P');
    (trigger.querySelector('.mat-mdc-select-trigger') as HTMLElement).click();
    fixture.detectChanges();
    const option = [...document.querySelectorAll('mat-option')].find(
      (o) => o.textContent?.trim() === 'D',
    ) as HTMLElement;
    option.click();
    fixture.detectChanges();
    expect(writes().map((r) => r.request.body)).toEqual([
      {
        run_id: '1',
        instance: 'x',
        writes: { Engine: { 'engine.gear': 3 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      },
    ]);
  });

  it('keeps one write state per variable: shared by two widgets and kept when a widget is made again', async () => {
    const first = await render(SwitchWidget, 'engine.enabled');
    const second = TestBed.createComponent(SwitchWidget);
    second.componentRef.setInput('ref', ref('engine.enabled'));
    second.detectChanges();
    element<HTMLButtonElement>(first, 'button[role="switch"]').click();
    first.detectChanges();
    second.detectChanges();
    expect(text(second, 'widget-write')).toBe('… 送っています');
    // もう 1 つの部品から押しても、重ねて送らない（受け取られたら最後の値を送る）
    element<HTMLButtonElement>(second, 'button[role="switch"]').click();
    expect(writes()).toHaveLength(1);
    first.destroy();
    const again = TestBed.createComponent(SwitchWidget);
    again.componentRef.setInput('ref', ref('engine.enabled'));
    again.detectChanges();
    expect(text(again, 'widget-write')).toBe('… 送っています');
  });

  it('forgets the writes of a run when the next one starts', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    await deliver(fixture, values(100, false, { 'engine.enabled': false }));
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    button.click();
    fixture.detectChanges();
    writes()[0].flush({ run_id: '1', operation: 4 });
    fixture.detectChanges();
    expect(text(fixture, 'widget-write')).toMatch(/受け付けました/);
    expect(button.getAttribute('aria-checked')).toBe('true');
    await deliver(
      fixture,
      hello('ready', 2),
      synced(2),
      values(0, false, { 'engine.enabled': false }, 2),
    );
    expect(text(fixture, 'widget-write')).toBe('');
    expect(text(fixture, 'widget-error')).toBe('');
    expect(button.getAttribute('aria-checked')).toBe('false');
  });

  it('does not send a value kept back while the write before it was taken, once it cannot be written', async () => {
    const fixture = await render(SwitchWidget, 'engine.enabled');
    await deliver(fixture, values(100, false, { 'engine.enabled': false }));
    const button = element<HTMLButtonElement>(fixture, 'button[role="switch"]');
    button.click();
    fixture.detectChanges();
    button.click(); // 前の書き込みを待つ間: 覚えておくだけ
    fixture.detectChanges();
    const [request] = writes();
    await deliver(fixture, { type: 'variables', run_id: '1', variables: variables('ended') });
    request.flush({ run_id: '1', operation: 4 });
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);
    expect(text(fixture, 'widget-error')).toMatch(
      /^✗ 書けなくなったので、待たせていた値は送っていません/,
    );
  });

  async function renderGate() {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [busGate()]);
    fixture.detectChanges();
    rig.fake.last().open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    const button = () =>
      element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]');
    const successor = variables();
    const target = { incarnation: 'next-Engine', connection_id: 2 };
    Object.assign(successor.peers[0], target);
    const change = { type: 'variables', run_id: '1', variables: successor };
    return { fixture, button, target, change };
  }

  for (const input of ['pointer', 'Space']) {
    it(`BusGates rejects a stale ${input} press even if the row redraws before release`, async () => {
      const { fixture, button, target, change } = await renderGate();
      await deliver(
        fixture,
        values(100, false, {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': true,
        }),
      );
      const original = button();
      const press = () =>
        original.dispatchEvent(
          input === 'pointer'
            ? new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true })
            : new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
        );
      const release = () => {
        if (input === 'Space') {
          original.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
        }
        original.dispatchEvent(
          new MouseEvent('click', { detail: input === 'pointer' ? 1 : 0, bubbles: true }),
        );
      };

      fixture.changeDetectorRef.detach();
      try {
        rig.fake.last().send({ ...change, stream_seq: rig.nextStreamSeq() });
        await vi.advanceTimersByTimeAsync(BATCH_MS);
        expect(text(fixture, 'bus-gate-status')).toContain('接続中');
        press();
      } finally {
        fixture.changeDetectorRef.reattach();
      }
      fixture.detectChanges();
      expect(button()).toBe(original);
      expect(text(fixture, 'bus-gate-status')).toContain('状態未取得');
      release();
      expect(writes()).toHaveLength(0);

      press();
      release();
      const fresh = writes();
      expect(fresh).toHaveLength(1);
      expect(fresh[0].request.body).toEqual({
        run_id: '1',
        instance: 'x',
        targets: { Engine: target },
        writes: {
          Engine: {
            'ecu.bus.CAN1.connected': true,
            'ecu.bus.CAN1.tx': true,
            'ecu.bus.CAN1.rx': false,
          },
        },
      });
      fresh[0].flush({ run_id: '1', operation: 11 });
    });
  }

  it('BusGates discards a held press across a peer round trip but keeps it across unrelated updates', async () => {
    const { fixture, button, change } = await renderGate();
    const original = button();
    const press = () =>
      original.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    const release = () =>
      original.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
    const same = { ...change, variables: variables() };
    press();
    await deliver(fixture, change);
    await deliver(fixture, same);
    expect(button()).toBe(original);
    release();
    expect(writes()).toHaveLength(0);

    press();
    await deliver(fixture, same);
    release();
    const fresh = writes();
    expect(fresh).toHaveLength(1);
    fresh[0].flush({ run_id: '1', operation: 12 });
  });

  it('BusGates isolates pending writes and delayed results across peer restarts', async () => {
    const { fixture, button, target, change } = await renderGate();
    button().click();
    writes()[0].flush({ run_id: '1', operation: 10 });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-write')).not.toBe('');

    await deliver(fixture, change);
    expect(text(fixture, 'bus-gate-write')).toBe('');
    button().click();
    const fresh = writes();
    expect(fresh).toHaveLength(1);
    expect(fresh[0].request.body).toMatchObject({ targets: { Engine: target } });
    await deliver(fixture, operation(10, 'applied', true, { applied_at_ms: 120 }));
    expect(text(fixture, 'bus-gate-write')).toContain('送っています');
    fresh[0].flush({ run_id: '1', operation: 11 });
    await deliver(fixture, operation(11, 'applied', true, { applied_at_ms: 130 }));
    expect(text(fixture, 'bus-gate-write')).toContain('✓');
  });

  it('BusGates dispatches one atomic batch write per mode switch, shows RX-safe hint and ecu.connected override, and resets on run switch / disconnect', async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [busGate()]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    expect(text(fixture, 'bus-gates-rx-hint')).toContain('TxConfirmation');
    expect(text(fixture, 'bus-gate-status')).toContain('接続中');
    expect(
      element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-connected"]').getAttribute(
        'aria-pressed',
      ),
    ).toBe('true');

    // Click "RXのみ遮断": dispatches ONE atomic batch write for connected, tx, rx
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]').click();
    fixture.detectChanges();
    const rxRequests = writes();
    expect(rxRequests).toHaveLength(1);
    expect(rxRequests[0].request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: {
        Engine: {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': false,
        },
      },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    rxRequests[0].flush({ run_id: '1', operation: 10 });
    await deliver(
      fixture,
      operation(10, 'applied', true, { applied_at_ms: 120 }),
      values(120, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': false,
      }),
    );
    expect(text(fixture, 'bus-gate-status')).toContain('RX遮断 (TX維持)');
    expect(text(fixture, 'bus-gate-effective-tx')).toContain('TX: 接続');
    expect(text(fixture, 'bus-gate-effective-rx')).toContain('RX: 遮断');

    // Parent ecu.connected = false overrides per-bus gate -> no misleading Connected badge
    await deliver(
      fixture,
      values(140, false, {
        'ecu.connected': false,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );
    expect(text(fixture, 'bus-gate-status')).toContain('ECU全体断中');
    expect(text(fixture, 'bus-gate-status')).not.toContain('接続中');
    expect(text(fixture, 'bus-gate-ecu-override')).toContain('ecu.connected = false');
    expect(text(fixture, 'bus-gate-effective-tx')).toContain('TX: 遮断');
    expect(text(fixture, 'bus-gate-effective-rx')).toContain('RX: 遮断');

    // Start a pending write, then switch run_id -> pending/displayed state resets cleanly
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-disconnected"]').click();
    fixture.detectChanges();
    const pendingReqs = writes();
    expect(pendingReqs).toHaveLength(1);
    expect(text(fixture, 'bus-gate-write')).toContain('送っています');

    await deliver(fixture, hello('ready', '2'), synced('2'));
    expect(text(fixture, 'bus-gate-write')).toBe('');
    expect(text(fixture, 'bus-gate-status')).toContain('状態未取得');
    expect(text(fixture, 'bus-gate-ecu-override')).toBe('');

    // Stale response from run 1 is ignored after reset
    pendingReqs[0].flush({ run_id: '1', operation: 11 });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-write')).toBe('');
  });

  it('BusGates computes effective TX/RX cleanly when hasEcuConnected is false', async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [
      busGate({ hasEcuConnected: false, ecuConnectedWritable: false }),
    ]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, false, {
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    const row = element<HTMLLIElement>(fixture, '[data-testid="bus-gate-row"]');
    expect(row.dataset['mode']).toBe('connected');
    expect(row.dataset['effectiveTx']).toBe('true');
    expect(row.dataset['effectiveRx']).toBe('true');
    expect(row.dataset['ecuDisconnected']).toBe('false');
    expect(text(fixture, 'bus-gate-status')).toContain('接続中');
    expect(text(fixture, 'bus-gate-effective-tx')).toContain('TX: 接続');
    expect(text(fixture, 'bus-gate-effective-rx')).toContain('RX: 接続');

    await deliver(
      fixture,
      values(120, false, {
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': false,
      }),
    );
    expect(row.dataset['mode']).toBe('rx-cut');
    expect(row.dataset['effectiveTx']).toBe('true');
    expect(row.dataset['effectiveRx']).toBe('false');
    expect(text(fixture, 'bus-gate-status')).toContain('RX遮断 (TX維持)');
    expect(text(fixture, 'bus-gate-effective-tx')).toContain('TX: 接続');
    expect(text(fixture, 'bus-gate-effective-rx')).toContain('RX: 遮断');
  });

  it('BusGates matches block priority, closes watch when not live or hidden, suppresses pre-sync reconnect watch, and resets on instance change', async () => {
    const visible = TestBed.inject(Visibility) as unknown as VisibleNow;
    const fixture = TestBed.createComponent(BusGates);
    const readOnlyGate = busGate({ writable: false });
    fixture.componentRef.setInput('gates', [readOnlyGate]);
    fixture.detectChanges();

    // 1. Connecting link takes priority over read-only with localized connecting message and no watch opened yet.
    expect(text(fixture, 'bus-gate-block')).toContain('サーバーと揃うまで、操作できません');
    expect(
      rig.fake.sockets[0].sent.filter(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
      ),
    ).toHaveLength(0);

    // Opening socket and delivering hello BEFORE synced stays connecting (non-live display and 0 watches).
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'));
    expect(text(fixture, 'bus-gate-block')).toContain('サーバーと揃うまで、操作できません');
    expect(text(fixture, 'bus-gate-status')).toContain('状態未取得');
    expect(
      rig.fake.sockets[0].sent.filter(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
      ),
    ).toHaveLength(0);

    // Syncing online opens watch and displays live readings; read-only stays disabled with quiet block text.
    await deliver(fixture, synced('1'));
    await deliver(
      fixture,
      values(100, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );
    const firstWatch = rig.fake.sockets[0].sent.find(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    ) as { id: number } | undefined;
    expect(firstWatch).toBeDefined();
    expect(text(fixture, 'bus-gate-block')).toBe('');
    expect(text(fixture, 'bus-gate-status')).toContain('接続中');
    expect(
      element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]').getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');

    // 2. Hiding the widget (!visible) closes the active watch immediately; showing reopens it.
    visible.tell(false);
    await Promise.resolve();
    fixture.detectChanges();
    expect(rig.fake.sockets[0].sent).toContainEqual({ type: 'unwatch', id: firstWatch!.id });
    visible.tell(true);
    await Promise.resolve();
    fixture.detectChanges();
    const watchesAfterShow = rig.fake.sockets[0].sent.filter(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    ) as { id: number }[];
    expect(watchesAfterShow).toHaveLength(2);
    const secondWatch = watchesAfterShow[1]!;

    // 3. Disconnect closes watch and suppresses pre-sync watch reopening while reconnecting before synced.
    rig.fake.sockets[0].close();
    await vi.advanceTimersByTimeAsync(2000);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-status')).toContain('状態未取得');
    expect(text(fixture, 'bus-gate-block')).toContain('サーバーとの接続が切れている');
    const reconnectSocket = rig.fake.sockets[rig.fake.sockets.length - 1]!;
    reconnectSocket.open();
    reconnectSocket.send({ ...hello('ready', '1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-block')).toContain('サーバーと揃うまで、操作できません');
    expect(text(fixture, 'bus-gate-status')).toContain('状態未取得');
    expect(
      reconnectSocket.sent.filter(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
      ),
    ).toHaveLength(0);
    reconnectSocket.send({ ...synced('1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    const reconnectWatch = reconnectSocket.sent.find(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    ) as { id: number } | undefined;
    expect(reconnectWatch).toBeDefined();

    // 4. Starting run blocks as not-ready and closes active watch.
    const startingHello = hello('ready', '1');
    startingHello.session.launcher_state.phase = 'starting';
    reconnectSocket.send({ ...startingHello, stream_seq: rig.nextStreamSeq() });
    reconnectSocket.send({ ...synced('1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-block')).toContain('いまは書けません');
    expect(reconnectSocket.sent).toContainEqual({ type: 'unwatch', id: reconnectWatch!.id });

    // Restore running, then ended session reports ended BEFORE read-only and closes watch.
    reconnectSocket.send({ ...hello('ready', '1'), stream_seq: rig.nextStreamSeq() });
    reconnectSocket.send({ ...synced('1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    const watchesBeforeEnd = reconnectSocket.sent.filter(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    ) as { id: number }[];
    const thirdWatch = watchesBeforeEnd[watchesBeforeEnd.length - 1]!;
    const endedHello = hello('ready', '1');
    endedHello.session.state = 'ended';
    endedHello.session.launcher.running = false;
    reconnectSocket.send({ ...endedHello, stream_seq: rig.nextStreamSeq() });
    reconnectSocket.send({ ...synced('1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-block')).toContain('実行が終わった');
    expect(reconnectSocket.sent).toContainEqual({ type: 'unwatch', id: thirdWatch.id });

    // 5. Token rejection distinguishes 'rejected' from generic 'disconnected'.
    reconnectSocket.send({
      type: 'error',
      run_id: null,
      code: 'unauthorized',
      message: 'bad token',
      detail: null,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-block')).toContain(
      '接続が拒否されたため、このタブでは操作できません。',
    );
    expect(text(fixture, 'bus-gate-block')).not.toContain('サーバーとの接続が切れている');
    expect(secondWatch.id).toBeGreaterThan(firstWatch!.id);
  });

  it('BusGates distinguishes incompatible protocol and resets pending writes on instance change while retaining writes across gates filter', async () => {
    const fixture = TestBed.createComponent(BusGates);
    const can1Gate = busGate();
    fixture.componentRef.setInput('gates', [can1Gate]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, true, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    // Queue a write on CAN1, then hide CAN1 via gates filter and restore it -> in-flight write is retained.
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]').click();
    fixture.detectChanges();
    const req1 = writes();
    expect(req1).toHaveLength(1);
    req1[0].flush({ run_id: '1', operation: 31 });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-write')).toContain('受け付けました');

    fixture.componentRef.setInput('gates', []);
    fixture.detectChanges();
    fixture.componentRef.setInput('gates', [can1Gate]);
    fixture.detectChanges();
    expect(
      element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]').getAttribute(
        'aria-pressed',
      ),
    ).toBe('true');
    expect(text(fixture, 'bus-gate-write')).toContain('受け付けました');

    // Server instance change (even with same run_id) cleanly resets pending write state.
    const nextInstanceHello = hello('ready', '1');
    nextInstanceHello.instance = 'y';
    await deliver(fixture, nextInstanceHello, synced('1'));
    expect(text(fixture, 'bus-gate-write')).toBe('');

    // Protocol incompatibility is distinguished from generic disconnect.
    const badProto = hello('ready', '1');
    badProto.vehicle_sil_gui = 999;
    await deliver(fixture, badProto);
    expect(text(fixture, 'bus-gate-block')).toContain('protocol');
    expect(text(fixture, 'bus-gate-block')).not.toContain('サーバーとの接続が切れている');
  });

  it('BusGates ignores rapid synchronous double-clicks while busy, suppresses duplicate queued tail, allows reverting to observed mode, and preserves newer pendingMode', async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [busGate()]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, true, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    const connectedBtn = element<HTMLButtonElement>(
      fixture,
      '[data-testid="bus-gate-mode-connected"]',
    );
    const rxBtn = element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]');
    const txBtn = element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-tx-cut"]');
    const discBtn = element<HTMLButtonElement>(
      fixture,
      '[data-testid="bus-gate-mode-disconnected"]',
    );

    // Rapid synchronous double-click before detectChanges(): second click is ignored while busy.
    rxBtn.click();
    txBtn.click();
    fixture.detectChanges();
    const req1 = writes();
    expect(req1).toHaveLength(1);
    req1[0].flush({ run_id: '1', operation: 21 });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(rxBtn.getAttribute('aria-pressed')).toBe('true');

    // Re-clicking rx-cut while already queued is suppressed as a no-op.
    rxBtn.click();
    fixture.detectChanges();
    expect(writes()).toHaveLength(0);

    // Clicking connected (the observed mode!) supersedes queued rx-cut.
    connectedBtn.click();
    fixture.detectChanges();
    const req2 = writes();
    expect(req2).toHaveLength(1);
    req2[0].flush({ run_id: '1', operation: 22 });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(text(fixture, 'bus-gate-write')).toContain('受け付けました');

    // Write #1 settles first: #2 is still queued, so connected stays pressed and status stays queued.
    await deliver(fixture, operation(21, 'applied', true, { applied_at_ms: 110 }));
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(text(fixture, 'bus-gate-write')).toContain('受け付けました');

    // Write #3 (disconnected) fails during enqueue: #2's queued pendingMode (connected) is preserved.
    discBtn.click();
    fixture.detectChanges();
    const req3 = writes();
    expect(req3).toHaveLength(1);
    req3[0].flush({ code: 'write-busy', message: 'busy' }, { status: 409, statusText: 'Conflict' });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-write')).toContain('サーバーが断りました');
    expect(connectedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(discBtn.getAttribute('aria-pressed')).toBe('false');

    // Queue write #4 (tx-cut), settle #2, then destroy component while #4 is in flight (re-entrant safety).
    txBtn.click();
    fixture.detectChanges();
    const req4 = writes();
    expect(req4).toHaveLength(1);
    req4[0].flush({ run_id: '1', operation: 24 });
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    await deliver(fixture, operation(22, 'applied', true, { applied_at_ms: 120 }));
    expect(txBtn.getAttribute('aria-pressed')).toBe('true');
    expect(text(fixture, 'bus-gate-write')).toContain('受け付けました');

    fixture.destroy();
    await deliver(fixture, operation(24, 'applied', true, { applied_at_ms: 130 }));
  });

  it('BusGates suppresses pre-sync watch when mounted mid-reconnect after hello (before synced) and never resurrects stale values on double live boundary reset', async () => {
    const first = TestBed.createComponent(BusGates);
    const gate = busGate();
    first.componentRef.setInput('gates', [gate]);
    first.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(first, hello('ready', '1'), synced('1'));
    first.destroy();

    rig.fake.sockets[0].close();
    await vi.advanceTimersByTimeAsync(2000);
    const reconnectSocket = rig.fake.sockets[rig.fake.sockets.length - 1]!;

    // Deliver hello BEFORE mounting BusGates (so Connection has already cleared lastClose, while synced has not arrived).
    reconnectSocket.open();
    reconnectSocket.send({ ...hello('ready', '1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    const client = TestBed.inject(GUI_CLIENT);
    const origWatch = client.variables.watch.bind(client.variables);
    let latestWatch: ReturnType<typeof origWatch> | null = null;
    const watchSpy = vi.spyOn(client.variables, 'watch').mockImplementation((refs, opts) => {
      const watch = origWatch(refs, opts);
      latestWatch = watch;
      return watch;
    });

    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [gate]);
    fixture.detectChanges();
    await Promise.resolve();

    expect(text(fixture, 'bus-gate-block')).toContain('サーバーと揃うまで、操作できません');
    expect(
      reconnectSocket.sent.filter(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
      ),
    ).toHaveLength(0);

    // Once synced arrives, watch opens cleanly and receives live values.
    reconnectSocket.send({ ...synced('1'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    const watchMsg = reconnectSocket.sent.find(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
    ) as { id: number } | undefined;
    expect(watchMsg).toBeDefined();

    reconnectSocket.send({
      ...values(100, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': false,
      }),
      watch_id: watchMsg!.id,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    const row = element<HTMLLIElement>(fixture, '[data-testid="bus-gate-row"]');
    expect(row.dataset['mode']).toBe('rx-cut');

    // Consecutive live boundary resets (r1 -> r2 -> r3) while watch still returns r1 values must stay unknown.
    const activeWatch = latestWatch!;
    const staleR1 = activeWatch.values.get();
    const getSpy = vi.spyOn(activeWatch.values, 'get').mockReturnValue(staleR1);
    reconnectSocket.send({ ...hello('ready', '2'), stream_seq: rig.nextStreamSeq() });
    reconnectSocket.send({ ...synced('2'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(row.dataset['mode']).toBe('unknown');

    reconnectSocket.send({ ...hello('ready', '3'), stream_seq: rig.nextStreamSeq() });
    reconnectSocket.send({ ...synced('3'), stream_seq: rig.nextStreamSeq() });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(row.dataset['mode']).toBe('unknown');
    getSpy.mockRestore();
    watchSpy.mockRestore();
  });

  it('BusGates shows peer badges when showPeer is true or when gates span multiple peers', async () => {
    const fixture = TestBed.createComponent(BusGates);
    const engineGate = busGate();
    const bodyGate = busGate({ peer: 'Body' });

    fixture.componentRef.setInput('gates', [engineGate]);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('[data-testid="bus-gate-peer"]')).toHaveLength(0);

    fixture.componentRef.setInput('showPeer', true);
    fixture.detectChanges();
    expect(
      [...host.querySelectorAll('[data-testid="bus-gate-peer"]')].map((e) => e.textContent?.trim()),
    ).toEqual(['Engine']);

    fixture.componentRef.setInput('showPeer', false);
    fixture.componentRef.setInput('gates', [engineGate, bodyGate]);
    fixture.detectChanges();
    expect(
      [...host.querySelectorAll('[data-testid="bus-gate-peer"]')].map((e) => e.textContent?.trim()),
    ).toEqual(['Engine', 'Body']);
  });

  it('BusGates keeps identity and malformed network mappings as executable names', async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [
      busGate({ network: 'Mapped' }),
      busGate({ network: 'DIAG_CAN' }),
      busGate({ network: 'Other' }),
      busGate({ network: 'CAN1', peer: 'Body' }),
    ]);
    fixture.detectChanges();
    rig.fake.last().open();
    const message = hello();
    const check = {
      vehicle_sil_check: 2,
      result: 'passed',
      file: 'simulation.yaml',
      errors: 0,
      warnings: 0,
      notes: 0,
      networks: [],
      findings: [],
      participants: [
        {
          name: 'Engine',
          network_map: [
            { from: 'Mapped', name: 'Simulation' },
            { from: 'DIAG_CAN', name: 'DIAG_CAN' },
            null,
            { from: 'Other', name: 12 },
            { from: 'Other', name: '' },
          ],
        },
        { name: 'Body', network_map: { from: 'CAN1', name: 'NotAnArray' } },
      ],
    };
    await deliver(fixture, { ...message, session: { ...message.session, check } }, synced());
    const host = fixture.nativeElement as HTMLElement;
    expect(
      [...host.querySelectorAll('[data-testid="bus-gate-network"]')].map((e) =>
        e.textContent?.trim(),
      ),
    ).toEqual(['Simulation (Mapped)', 'DIAG_CAN', 'Other', 'CAN1']);
  });

  it('BusGates renders CAN / LIN / ETH bus-kind badges from networkKinds and omits unknown kinds', () => {
    const fixture = TestBed.createComponent(BusGates);
    const gate = (network: string) => busGate({ peer: 'Gateway', network });
    fixture.componentRef.setInput('gates', [
      gate('Powertrain'),
      gate('BodyBus'),
      gate('Backbone'),
      gate('MysteryBus'),
    ]);
    fixture.componentRef.setInput('networkKinds', {
      Powertrain: 'can',
      BodyBus: 'lin',
      Backbone: 'ethernet',
    });
    fixture.detectChanges();

    const rows = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
        '[data-testid="bus-gate-row"]',
      ),
    ];
    expect(
      rows.map((r) => [
        r.dataset['network'],
        r.querySelector('[data-testid="bus-gate-kind"]')?.textContent?.trim() ?? null,
      ]),
    ).toEqual([
      ['Powertrain', 'CAN'],
      ['BodyBus', 'LIN'],
      ['Backbone', 'ETH'],
      ['MysteryBus', null],
    ]);
  });

  it("BusGates resets pending writes and stops live display when an injected 'off' variables state arrives", async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [busGate()]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-disconnected"]').click();
    fixture.detectChanges();
    const pendingReqs = writes();
    expect(pendingReqs).toHaveLength(1);
    expect(text(fixture, 'bus-gate-write')).toContain('送っています');

    await deliver(fixture, {
      type: 'variables',
      run_id: '1',
      variables: variables('off'),
    });
    expect(text(fixture, 'bus-gate-write')).toBe('');
    expect(text(fixture, 'bus-gate-status')).toContain('状態未取得');

    pendingReqs[0].flush({ run_id: '1', operation: 12 });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fixture.detectChanges();
    expect(text(fixture, 'bus-gate-write')).toBe('');
  });

  it('writeText treats failed WriteStatus without explicit not-applied phase as unknown', () => {
    expect(
      writeText({ kind: 'failed', message: 'cancelled', code: 'cancelled', phase: 'unknown' }),
    ).toEqual({
      mark: '?',
      text: '反映されたかわかりません:',
      english: 'cancelled',
    });
    expect(writeText({ kind: 'failed', message: 'cancelled', code: 'cancelled' })).toEqual({
      mark: '?',
      text: '反映されたかわかりません:',
      english: 'cancelled',
    });
    expect(
      writeText({
        kind: 'failed',
        message: 'not applied',
        code: 'cancelled',
        phase: 'not-applied',
      }),
    ).toEqual({
      mark: '✗',
      text: '反映されませんでした:',
      english: 'not applied',
    });
  });

  it('BusGates distinguishes cancelled applied_writes (0 vs null vs positive) and recovers on subsequent write', async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [busGate()]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    // 1. cancelled(applied_writes: 0) -> confirmed not-applied
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]').click();
    fixture.detectChanges();
    writes()[0].flush({ run_id: '1', operation: 40 });
    await deliver(
      fixture,
      operation(40, 'cancelled', true, { reason: 'the simulation ended', applied_writes: 0 }),
    );
    expect(text(fixture, 'bus-gate-write')).toBe(
      '✗ 反映されませんでした: the write (operation 40) was not applied: Engine: cancelled (the simulation ended)',
    );

    // 2. cancelled(applied_writes: null) -> unknown
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-tx-cut"]').click();
    fixture.detectChanges();
    writes()[0].flush({ run_id: '1', operation: 41 });
    await deliver(
      fixture,
      operation(41, 'cancelled', true, { reason: 'the simulation ended', applied_writes: null }),
    );
    expect(text(fixture, 'bus-gate-write')).toBe(
      '? 反映されたかわかりません: the write (operation 41) was cancelled (applied count unknown): Engine: cancelled (applied count unknown; the simulation ended)',
    );

    // 3. cancelled(applied_writes: 1) -> unknown (partially applied)
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-disconnected"]').click();
    fixture.detectChanges();
    writes()[0].flush({ run_id: '1', operation: 42 });
    await deliver(
      fixture,
      operation(42, 'cancelled', true, { reason: 'the simulation ended', applied_writes: 1 }),
    );
    expect(text(fixture, 'bus-gate-write')).toBe(
      '? 反映されたかわかりません: the write (operation 42) was cancelled (partially applied): Engine: cancelled (1 applied; the simulation ended)',
    );

    // 4. Subsequent legitimate write succeeds cleanly
    element<HTMLButtonElement>(fixture, '[data-testid="bus-gate-mode-rx-cut"]').click();
    fixture.detectChanges();
    writes()[0].flush({ run_id: '1', operation: 43 });
    await deliver(fixture, operation(43, 'applied', true, { applied_at_ms: 150 }));
    expect(text(fixture, 'bus-gate-write')).toContain('✓');
  });

  it('BusGates separates peer-disconnected from ecu.connected override and connected gate state', async () => {
    const fixture = TestBed.createComponent(BusGates);
    fixture.componentRef.setInput('gates', [busGate()]);
    fixture.detectChanges();
    rig.fake.sockets[0].open();
    await deliver(fixture, hello('ready', '1'), synced('1'));
    await deliver(
      fixture,
      values(100, false, {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    const row = element<HTMLLIElement>(fixture, '[data-testid="bus-gate-row"]');
    const badge = element<HTMLElement>(fixture, '[data-testid="bus-gate-status"]');
    const txChip = element<HTMLElement>(fixture, '[data-testid="bus-gate-effective-tx"]');
    const rxChip = element<HTMLElement>(fixture, '[data-testid="bus-gate-effective-rx"]');
    expect(row.dataset['status']).toBe('connected');
    expect(badge.dataset['status']).toBe('connected');
    expect(text(fixture, 'bus-gate-status')).toContain('接続中');

    // Peer disconnects while the run continues: must not show connected or ecu-disconnected.
    const stoppedVars = variables();
    stoppedVars.peers[0].connected = false;
    await deliver(fixture, { type: 'variables', run_id: '1', variables: stoppedVars });

    expect(row.dataset['status']).toBe('peer-disconnected');
    expect(row.dataset['mode']).toBe('unknown');
    expect(row.dataset['ecuDisconnected']).toBe('false');
    expect(badge.dataset['status']).toBe('peer-disconnected');
    expect(text(fixture, 'bus-gate-status')).toContain('○');
    expect(text(fixture, 'bus-gate-status')).toContain('ECU未接続');
    expect(text(fixture, 'bus-gate-status')).not.toContain('接続中');
    expect(text(fixture, 'bus-gate-status')).not.toContain('ECU全体断中');
    expect(txChip.dataset['effective']).toBe('unknown');
    expect(rxChip.dataset['effective']).toBe('unknown');
    expect(text(fixture, 'bus-gate-effective-tx')).toContain('TX: —');
    expect(text(fixture, 'bus-gate-effective-rx')).toContain('RX: —');
    expect(text(fixture, 'bus-gate-ecu-override')).toBe('');
    expect(text(fixture, 'bus-gate-block')).toContain('ECU がつながっていない');

    const buttons = [
      ...fixture.nativeElement.querySelectorAll('[data-testid^="bus-gate-mode-"]'),
    ] as HTMLButtonElement[];
    expect(buttons).toHaveLength(4);
    expect(buttons.every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(buttons.every((b) => b.getAttribute('aria-disabled') === 'true')).toBe(true);

    // Connected ECU with ecu.connected = false still shows ecu-disconnected and blocked TX/RX.
    const restartedVars = variables();
    restartedVars.peers[0].connected = true;
    restartedVars.peers[0].incarnation = 'inc-Engine-2';
    restartedVars.peers[0].connection_id = 2;
    await deliver(fixture, { type: 'variables', run_id: '1', variables: restartedVars });
    await deliver(
      fixture,
      values(200, false, {
        'ecu.connected': false,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      }),
    );

    expect(row.dataset['status']).toBe('ecu-disconnected');
    expect(row.dataset['ecuDisconnected']).toBe('true');
    expect(badge.dataset['status']).toBe('ecu-disconnected');
    expect(text(fixture, 'bus-gate-status')).toContain('ECU全体断中');
    expect(txChip.dataset['effective']).toBe('false');
    expect(rxChip.dataset['effective']).toBe('false');
    expect(text(fixture, 'bus-gate-effective-tx')).toContain('TX: 遮断');
    expect(text(fixture, 'bus-gate-effective-rx')).toContain('RX: 遮断');
    expect(text(fixture, 'bus-gate-ecu-override')).toContain('ecu.connected = false');
  });
});
