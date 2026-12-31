import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type {
  CheckResult,
  ConfigList,
  ConnectEntry,
  LaunchDraft,
  Outside,
  Readable,
} from '@vehicle-sil/gui-client';
import { createFrontWithTransport, getLowClient } from '@vehicle-sil/gui-client/low';
import type { ScenarioList } from '@vehicle-sil/gui-client/protocol';
import { FakeHttp, FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUI_FRONT } from '../core/session/gui-client';
import { OutsideChoice, OutsideRows, connectText } from './outside-connect';

/** 試験が値を決める、読める値。 */
class Cell<T> implements Readable<T> {
  private readonly listeners = new Set<(value: T) => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  subscribe = (listener: (value: T) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(value: T): void {
    this.value = value;
    for (const listener of [...this.listeners]) listener(value);
  }
}

const network = (name: string | null, kind: string | null) => ({ name, kind, participants: [] });

/** 照合の結果のうち、この部品が読む networks[] だけのもの。 */
const checkWith = (networks: ReturnType<typeof network>[]) =>
  ({ networks, findings: [] }) as unknown as CheckResult;

const target = (value: string, detail: string, usable = true): ConnectEntry => ({
  value,
  label: value,
  detail,
  usable,
  reason: usable ? null : 'not Ethernet',
  backend: 'packet',
});

/** LaunchDraft と `<vsil-connect>` / `<vsil-outside>` が使う正面の口。 */
function fakeFront() {
  const outside = new Cell<readonly Outside[]>([]);
  const status = new Cell({
    link: 'online' as const,
    run: 'none' as const,
    run_id: null,
    target: null,
    file: 'start-up.yaml',
    result: null,
    problem: null,
  });
  const controls = new Cell({
    start: { ok: true, reason: null, caution: null },
    stop: { ok: false, reason: null, caution: null },
    force_stop: { ok: false, reason: null, caution: null },
    pause: { ok: false, reason: null, caution: null },
    resume: { ok: false, reason: null, caution: null },
    step: { ok: false, reason: null, caution: null, min_ms: 1, max_ms: 1000 },
    run_until: { ok: false, reason: null, caution: null },
    speed: { ok: false, reason: null, caution: null, min: 0.1, max: 10, fastest: true },
    save: { ok: true, reason: null, caution: null },
  });
  const clock = new Cell({ sim_ms: null, speed: null, actual_speed: null });
  const connections = vi.fn(async (): Promise<ConnectEntry[]> => []);
  const front = createFrontWithTransport({
    autoConnect: false,
    http: new FakeHttp().transport,
    socket: new FakeWebSockets().factory,
  });
  const low = getLowClient(front);
  Object.assign(low, {
    app: new Cell({ initial_file: 'connect.yaml' }),
    limits: new Cell({ speed_min: 0.1, speed_max: 10, speed_default: 1 }),
    scenarios: vi.fn(async (file: string): Promise<ScenarioList> => ({
      file,
      directory: 'scenarios',
      found: true,
      scenarios: [],
      truncated: false,
    })),
  });
  Object.assign(front, {
    status,
    controls,
    clock,
    outside,
    configs: vi.fn(async (): Promise<ConfigList> => ({
      files: [
        { path: 'connect.yaml', simulation: true },
        { path: 'other.yaml', simulation: true },
      ],
      truncated: false,
    })),
    connections,
    check: vi.fn(async () => ({ findings: [], raw: {} }) as unknown as CheckResult),
  });
  return { front, connections, outside };
}

@Component({
  imports: [OutsideChoice],
  template: `<app-outside-choice
    [check]="check()"
    [file]="file()"
    [draft]="draft"
    [hidden]="hidden()"
  />`,
})
class ChoiceHost {
  readonly check = signal<CheckResult | null>(null);
  readonly file = signal<string | null>('connect.yaml');
  readonly hidden = signal(false);
  draft!: LaunchDraft;
}

describe('OutsideChoice', () => {
  let fixture: ComponentFixture<ChoiceHost>;
  let fake: ReturnType<typeof fakeFront>;
  let draft: LaunchDraft;
  const element = () => fixture.nativeElement as HTMLElement;
  const part = (name: string) =>
    element().querySelector<HTMLElement & { client: unknown; draft?: LaunchDraft | null }>(
      `[data-testid="connect-${name}"] vsil-connect`,
    );

  beforeEach(async () => {
    fake = fakeFront();
    draft = fake.front.createLaunchDraft({
      mode: 'selector',
      initialFilePolicy: 'none',
      checkMode: 'on-demand',
    });
    await draft.reloadConfigs();
    draft.setFile('connect.yaml');
    TestBed.configureTestingModule({
      providers: [{ provide: GUI_FRONT, useValue: fake.front }],
    });
    fixture = TestBed.createComponent(ChoiceHost);
    fixture.componentInstance.draft = draft;
    await fixture.whenStable();
  });

  afterEach(() => {
    fixture.destroy();
    draft.dispose();
    fake.front.close();
  });

  it('binds <vsil-connect> directly via .draft without setting a file attribute, and lists none until opened', async () => {
    expect(element().querySelector('app-outside-choice h3')).toBeNull();
    fixture.componentInstance.check.set(
      checkWith([
        network('J1939_CAN', 'can'),
        network('LIN1', 'lin'),
        network('ETH_EXT', 'ethernet'),
        network(null, 'can'),
      ]),
    );
    await fixture.whenStable();

    expect(element().textContent).toContain('GUI サーバーが動いている PC');
    const names = [...element().querySelectorAll('vsil-connect')].map((p) =>
      p.getAttribute('network'),
    );
    expect(names).toEqual(['J1939_CAN', 'ETH_EXT']);
    const eth = part('ETH_EXT')!;
    expect(eth.client).toBe(fake.front);
    expect(eth.draft).toBe(draft);
    // Omitting `file` attribute ensures <vsil-connect> binds directly to Angular's LaunchDraft
    expect(eth.hasAttribute('file')).toBe(false);
    expect(eth.hasAttribute('data-error')).toBe(false);
    expect(eth.lang).toBe('en');
    const select = eth.querySelector('select')!;
    expect(select.value).toBe('none');
    expect(eth.getAttribute('data-chosen')).toBe('none');
    expect(select.closest('[role=group]')?.getAttribute('aria-label')).toBe('ETH_EXT');
    expect(eth.querySelectorAll('select')).toHaveLength(2);
    expect(fake.connections).not.toHaveBeenCalled();
  });

  it('writes selected bridge target directly into LaunchDraft and preserves it across DOM detach', async () => {
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    fake.connections.mockResolvedValue([
      target('fake0', 'up, connected, in use by a vehicle-sil bridge (process 4321)'),
      { ...target('tap:lo', 'loopback', false), backend: 'tap' },
      { ...target('tap:lab', 'up'), backend: 'tap' },
    ]);
    const select = part('ETH_EXT')!.querySelector('select')!;
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await vi.waitFor(() => expect(select.querySelector('option[value="fake0"]')).not.toBeNull());
    expect(fake.connections).toHaveBeenCalledWith(
      { network: 'ETH_EXT' },
      expect.objectContaining({ file: 'connect.yaml', signal: expect.any(AbortSignal) }),
    );
    expect(select.querySelector('option[value="fake0"]')?.textContent).toContain(
      'in use by a vehicle-sil bridge (process 4321)',
    );
    const virtual = part('ETH_EXT')!.querySelector<HTMLSelectElement>('select[data-nic=virtual]')!;
    expect(select.querySelector('option[value="tap:lo"]')).toBeNull();
    expect(virtual.querySelector<HTMLOptionElement>('option[value="tap:lo"]')?.disabled).toBe(true);

    select.value = 'fake0';
    select.dispatchEvent(new Event('change'));
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: { physical: 'fake0' } });

    virtual.value = 'tap:lab';
    virtual.dispatchEvent(new Event('change'));
    expect(draft.get().selection.connect).toEqual({
      ETH_EXT: { physical: 'fake0', virtual: 'tap:lab' },
    });

    // Detaching <vsil-connect> does NOT clear LaunchDraft.selection.connect
    fixture.componentInstance.check.set(null);
    await fixture.whenStable();
    expect(element().querySelector('vsil-connect')).toBeNull();
    expect(draft.get().selection.connect).toEqual({
      ETH_EXT: { physical: 'fake0', virtual: 'tap:lab' },
    });
  });

  it('pins Vector XL 4-tuple on explicit choice in Angular LaunchDraft and reverts on re-list serial change without backfill', async () => {
    fixture.componentInstance.check.set(checkWith([network('CAN1', 'can')]));
    await fixture.whenStable();
    fake.connections
      .mockResolvedValueOnce([
        {
          value: 'virtual:1',
          label: 'virtual:1',
          detail: 'SN 10',
          usable: true,
          reason: null,
          backend: 'xl',
          xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
        },
      ])
      .mockResolvedValueOnce([
        {
          value: 'virtual:1',
          label: 'virtual:1',
          detail: 'SN 23',
          usable: true,
          reason: null,
          backend: 'xl',
          xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 23, 0] },
        },
      ]);

    const select = part('CAN1')!.querySelector('select')!;
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await vi.waitFor(() =>
      expect(select.querySelector('option[value="virtual:1"]')).not.toBeNull(),
    );

    select.value = 'virtual:1';
    select.dispatchEvent(new Event('change'));
    expect(draft.get().selection.connect).toEqual({ CAN1: 'virtual:1' });
    expect(draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });

    // Re-opening after serial changed reverts to SIL Kit only (no backfill)
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await vi.waitFor(() => expect(select.value).toBe('none'));
    expect(draft.get().selection.connect).toEqual({});
    expect(draft.get().selection.expect_xl).toEqual({});
  });

  it('surfaces unusable target remediation commands in wrappable code blocks', async () => {
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    const cmdText = 'sudo setcap cap_net_raw+ep /opt/vehicle-sil/bin/vehicle_sil_ethernet_bridge';
    fake.connections.mockResolvedValue([
      {
        value: 'eth0',
        label: 'eth0',
        detail: 'up',
        usable: false,
        reason: `needs CAP_NET_RAW: run '${cmdText}' once`,
        backend: 'packet',
      },
    ]);
    const select = part('ETH_EXT')!.querySelector('select')!;
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element().querySelector('[data-testid="outside-remediation-cmd"]')).not.toBeNull();
    });
    const cmd = element().querySelector<HTMLElement>('[data-testid="outside-remediation-cmd"]')!;
    expect(cmd.textContent).toBe(cmdText);
    const style = getComputedStyle(cmd);
    expect(style.whiteSpace).toBe('pre-wrap');
    expect(style.overflowWrap).toBe('anywhere');
  });

  it('keeps the parts and choice while the same networks are checked again', async () => {
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    const before = part('ETH_EXT');
    draft.setConnect('ETH_EXT', 'fake0');
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    expect(part('ETH_EXT')).toBe(before);
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: 'fake0' });
  });

  it('replaces the picker when the same file and network name change kind', async () => {
    const name = 'Bus';
    fixture.componentInstance.check.set(checkWith([network(name, 'ethernet')]));
    await fixture.whenStable();
    const ethernet = part(name)!;
    expect(ethernet.querySelectorAll('select[data-nic]')).toHaveLength(2);

    fixture.componentInstance.check.set(checkWith([network(name, 'can')]));
    await fixture.whenStable();
    const can = part(name)!;
    expect(can).not.toBe(ethernet);
    expect(can.getAttribute('network-kind')).toBe('can');
    expect(can.querySelectorAll('select')).toHaveLength(1);
    expect(can.querySelectorAll('select[data-nic]')).toHaveLength(0);

    fixture.componentInstance.check.set(checkWith([network(name, 'ethernet')]));
    await fixture.whenStable();
    const restored = part(name)!;
    expect(restored).not.toBe(can);
    expect(restored.getAttribute('network-kind')).toBe('ethernet');
    expect(restored.querySelectorAll('select[data-nic]')).toHaveLength(2);
    expect(fake.connections).not.toHaveBeenCalled();
  });

  it('clears connect atomically via LaunchDraft when switching files even if the next file has the same network name', async () => {
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    draft.setConnect('ETH_EXT', 'fake0');
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: 'fake0' });

    draft.setFile('other.yaml');
    fixture.componentInstance.file.set('other.yaml');
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    expect(draft.get().selection.connect).toEqual({});
  });

  it('keeps the part and choice while hidden and restores cleanly', async () => {
    fixture.componentInstance.check.set(checkWith([network('ETH_EXT', 'ethernet')]));
    await fixture.whenStable();
    const before = part('ETH_EXT')!;
    const select = before.querySelector('select')!;
    select.focus();
    expect(document.activeElement).toBe(select);
    draft.setConnect('ETH_EXT', 'fake0');

    fixture.componentInstance.hidden.set(true);
    await fixture.whenStable();
    expect(part('ETH_EXT')).toBe(before);
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: 'fake0' });
    expect(select.checkVisibility()).toBe(false);
    select.blur();
    select.focus();
    expect(document.activeElement).not.toBe(select);
    expect(getComputedStyle(element().querySelector('app-outside-choice')!).display).toBe('none');
    expect(fake.connections).not.toHaveBeenCalled();

    fixture.componentInstance.hidden.set(false);
    await fixture.whenStable();
    expect(part('ETH_EXT')).toBe(before);
    expect(select.value).toBe('fake0');
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: 'fake0' });
  });
});

@Component({
  imports: [OutsideRows],
  template: `<app-outside-rows />`,
})
class RowsHost {}

describe('OutsideRows', () => {
  it('shows a card with a row for each connected network, and nothing without one', async () => {
    const fake = fakeFront();
    try {
      TestBed.configureTestingModule({
        providers: [{ provide: GUI_FRONT, useValue: fake.front }],
      });
      const fixture = TestBed.createComponent(RowsHost);
      await fixture.whenStable();
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="outside-card"]')).toBeNull();

      fake.outside.set([
        {
          network: 'ETH_EXT',
          target: 'fake0',
          participant: 'bridge.ETH_EXT',
          link: 'up',
          bus: null,
          condition: 'degraded',
          reasons: ['frames-dropped'],
          nothing_received: true,
          to_outside: 3,
          from_outside: 0,
        } as Outside,
      ]);
      await fixture.whenStable();
      expect(element.querySelector('h2')?.textContent).toContain('外につないだネットワーク');
      const row = element.querySelector('vsil-outside li');
      expect(row?.getAttribute('data-network')).toBe('ETH_EXT');
      expect(row?.textContent).toContain('fake0');
      expect(row?.textContent).toContain('frames-dropped');
      expect(row?.textContent).toContain('nothing received');
      expect(element.querySelector('vsil-outside')?.hasAttribute('data-error')).toBe(false);

      fake.outside.set([]);
      await fixture.whenStable();
      expect(element.querySelector('[data-testid="outside-card"]')).toBeNull();
    } finally {
      fake.front.close();
    }
  });
});

describe('connectText', () => {
  it('lists each network and its target, and is null without one', () => {
    const list = new Intl.ListFormat('en', { type: 'conjunction' });
    expect(connectText({}, list)).toBeNull();
    expect(connectText({ ETH_EXT: 'fake0', CAN1: 'vcan0' }, list)).toBe(
      'ETH_EXT → fake0 and CAN1 → vcan0',
    );
  });
});
