import { userEvent } from 'vitest/browser';
import { createFrontWithTransport } from '../front';
import { scope } from './test-scope';
import { ActionError } from '../index';
import type { CheckResult, ConnectEntry, Finding, Outside } from '../index';
import { FakeHttp } from '../testing/fake-http';
import { FakeWebSockets } from '../testing/fake-web-socket';
import { helloMsg } from '../testing/front-harness';
import { buildProtocolExample } from '../testing/protocol-fixtures';
import { fakeFront } from './fake-front';
import type { FakeFront } from './fake-front';

const settle = () => vi.advanceTimersByTimeAsync(0);

async function mount<K extends 'vsil-connect' | 'vsil-outside'>(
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

const LIST: ConnectEntry[] = [
  {
    backend: 'packet',
    value: 'eth0',
    label: 'eth0',
    detail: 'up, connected',
    usable: true,
    reason: null,
  },
  {
    backend: 'packet',
    value: 'eth1',
    label: 'eth1',
    detail: 'up, in use by a vehicle-sil bridge (process 4321)',
    usable: true,
    reason: null,
  },
  {
    backend: 'tap',
    value: 'tap:lo',
    label: 'tap:lo',
    detail: '',
    usable: false,
    reason: 'not Ethernet',
  },
  { backend: 'npcap', error: 'vehicle_sil_ethernet_bridge is not next to vehicle_sil_launch' },
];

const finding = (fields: Partial<Finding>): Finding => ({
  severity: 'note',
  code: 'x',
  file: null,
  line: null,
  participant: null,
  network: null,
  message: 'm',
  detail: null,
  ...fields,
});

/** A check result as the parser makes it: the launcher's object in a `raw` that is not enumerable. */
const checked = (findings: Finding[], because: string[] = []): CheckResult => {
  const result = { findings } as unknown as CheckResult;
  Object.defineProperty(result, 'raw', { value: { time_lock: { locked: true, because } } });
  return result;
};

const options = (select: HTMLSelectElement) =>
  [...select.options].map((o) => [o.value, o.textContent, o.disabled]);

/** Longer than the part waits for the session draft to settle before it checks. */
const settleCheck = () => vi.advanceTimersByTimeAsync(300);

/** A promise and the functions that end it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const open = async (select: HTMLSelectElement) => {
  select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
  await settle();
};
const choose = (select: HTMLSelectElement, value: string) => {
  select.value = value;
  select.dispatchEvent(new Event('change'));
};
const lines = (part: HTMLElement, list: string) =>
  [...part.querySelectorAll(`.${list} li`)].map((li) => li.textContent);

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('<vsil-connect>', () => {
  it('shows an automatic draft check refusal without refreshing or clearing the chosen NIC', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValueOnce(LIST).mockResolvedValue([]);
    front.spies.check.mockRejectedValue(
      new ActionError('target-not-listed', 'list the target again', 'refused'),
    );
    const part = await mount('vsil-connect', front, {
      network: 'ETH_EXT',
      'network-kind': 'ethernet',
    });
    const draft = front.createLaunchDraft({
      mode: 'fixed',
      file: 'simulation.yaml',
      checkMode: 'auto',
      checkDelayMs: 10,
    });
    part.draft = draft;
    await settle();

    const physical = part.querySelector<HTMLSelectElement>('[data-nic=physical]')!;
    await open(physical);
    choose(physical, 'eth0');
    await settleCheck();

    expect(physical.value).toBe('eth0');
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: { physical: 'eth0' } });
    expect(lines(part, 'vsil-findings')).toEqual(['list the target again']);
    expect(front.spies.connections).toHaveBeenCalledTimes(1);
    draft.dispose();
  });

  it('keeps choices for a network named __proto__ when listing SocketCAN targets again', async () => {
    const front = fakeFront();
    const network = '__proto__';
    front.spies.connections.mockResolvedValue([
      {
        backend: 'socketcan',
        value: 'can0',
        label: 'can0',
        detail: '',
        usable: true,
        reason: null,
      },
    ]);
    const part = await mount('vsil-connect', front, { network, 'network-kind': 'can' });
    const select = part.querySelector('select')!;
    await open(select);
    choose(select, 'can0');
    await open(select);
    await settleCheck();

    const connect = { [network]: 'can0' };
    expect(select.value).toBe('can0');
    expect(Object.entries(scope(front).draft.get().selection.connect)).toEqual([[network, 'can0']]);
    expect(front.spies.check).toHaveBeenCalledWith(
      expect.objectContaining({ connect }),
      expect.anything(),
    );
  });

  it.each(['ETH_EXT', '__proto__'])(
    'shows legacy TAP on the virtual side of %s and migrates only when edited',
    async (network) => {
      const front = fakeFront();
      const list: ConnectEntry[] = [
        LIST[0]!,
        {
          backend: 'tap',
          value: 'tap:local',
          label: 'local',
          detail: '',
          usable: true,
          reason: null,
        },
      ];
      front.spies.connections.mockResolvedValue(list);
      const part = await mount('vsil-connect', front, {
        network,
        'network-kind': 'ethernet',
      });
      const { draft } = scope(front);
      const physical = part.querySelector<HTMLSelectElement>('[data-nic=physical]')!;
      const virtual = part.querySelector<HTMLSelectElement>('[data-nic=virtual]')!;
      draft.setConnect(network, 'tap:local');
      expect(physical.value).toBe('none');
      expect(virtual.value).toBe('tap:local');
      await open(virtual);
      expect(front.spies.connections).toHaveBeenCalledTimes(1);
      expect(options(physical).map(([value]) => value)).toEqual(['none', 'eth0']);
      expect(options(virtual).map(([value]) => value)).toEqual(['none', 'tap:local']);
      expect(draft.get().selection.connect).toEqual({ [network]: 'tap:local' });

      choose(physical, 'eth0');
      expect(draft.get().selection.connect).toEqual({
        [network]: { physical: 'eth0', virtual: 'tap:local' },
      });
      expect(part.querySelector('[role=status]')?.textContent).toContain('OS routes');
      choose(virtual, 'none');
      expect(draft.get().selection.connect).toEqual({ [network]: { physical: 'eth0' } });
      expect(part.querySelector<HTMLElement>('[role=status]')?.hidden).toBe(true);

      draft.setConnect(network, { physical: 'eth0', virtual: 'tap:missing' });
      await open(virtual);
      expect(draft.get().selection.connect).toEqual({ [network]: { physical: 'eth0' } });
      expect(lines(part, 'vsil-why')[0]).toContain('cleared the virtual NIC');
      choose(physical, 'none');
      expect(draft.get().selection.connect).toEqual({ [network]: {} });
    },
  );

  it('offers Npcap adapters for both sides without assigning them by name', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(
      ['Lab A', 'Lab B'].map((value) => ({
        backend: 'npcap',
        value,
        label: value,
        detail: '',
        usable: true,
        reason: null,
      })),
    );
    const part = await mount('vsil-connect', front, {
      network: 'ETH_EXT',
      'network-kind': 'ethernet',
    });
    const { draft } = scope(front);
    const physical = part.querySelector<HTMLSelectElement>('[data-nic=physical]')!;
    const virtual = part.querySelector<HTMLSelectElement>('[data-nic=virtual]')!;
    await open(physical);
    expect(options(virtual)).toEqual(options(physical));

    choose(physical, 'Lab B');
    expect(part.querySelector('[role=status]')?.textContent).toContain(
      'sent on the physical network',
    );
    expect(virtual.querySelector<HTMLOptionElement>('option[value="Lab B"]')?.disabled).toBe(true);
    choose(virtual, 'Lab B');
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: { physical: 'Lab B' } });
    choose(virtual, 'Lab A');
    choose(physical, 'none');
    expect(draft.get().selection.connect).toEqual({ ETH_EXT: { virtual: 'Lab A' } });
    expect(part.querySelector<HTMLElement>('[role=status]')?.hidden).toBe(true);
  });

  it('offers SIL Kit only and asks for the list only when the user opens the select', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(LIST);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    expect(options(select)).toEqual([['none', 'SIL Kit only (not connected)', false]]);
    expect(part.dataset['network']).toBe('ETH_EXT');
    expect(part.dataset['chosen']).toBe('none');
    // Passing by with Tab (and Shift, Escape) starts no bridge
    select.dispatchEvent(new Event('focus'));
    for (const key of ['Tab', 'Shift', 'Escape']) {
      select.dispatchEvent(new KeyboardEvent('keydown', { key }));
    }
    await settleCheck();
    expect(front.spies.connections).not.toHaveBeenCalled();
    expect(front.spies.check).not.toHaveBeenCalled();

    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })); // the same opening: one request
    expect(select.getAttribute('aria-busy')).toBe('true');
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(1);
    expect(front.spies.connections).toHaveBeenCalledWith(
      { network: 'ETH_EXT' },
      { file: 'simulation.yaml', signal: expect.any(AbortSignal) },
    );
    expect(select.hasAttribute('aria-busy')).toBe(false);
    expect(options(select)).toEqual([
      ['none', 'SIL Kit only (not connected)', false],
      ['eth0', 'eth0 — up, connected', false],
      ['eth1', 'eth1 — up, in use by a vehicle-sil bridge (process 4321)', false],
      ['tap:lo', 'tap:lo — not Ethernet', true],
    ]);
    expect([...select.querySelectorAll('optgroup')].map((g) => g.label)).toEqual(['packet', 'tap']);
    // The backend that has no list says so, next to the select
    expect(lines(part, 'vsil-why')).toEqual([
      'npcap: vehicle_sil_ethernet_bridge is not next to vehicle_sil_launch',
    ]);
    expect(select.getAttribute('aria-describedby')).toContain(part.querySelector('.vsil-why')!.id);

    // Closing then pressing a key that opens it asks again
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(2);
  });

  it('keeps the detail of a target that cannot be used, before the reason', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue([
      {
        backend: 'tap',
        value: 'tap:lo',
        label: 'lo',
        detail: 'down',
        usable: false,
        reason: 'not Ethernet',
      },
    ]);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    await open(part.querySelector('select')!);
    expect(options(part.querySelector('select')!)[1]).toEqual([
      'tap:lo',
      'lo — down; not Ethernet',
      true,
    ]);
  });

  it('writes the choice into the session draft, checks it once it settles and shows the findings as written', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(LIST);
    front.spies.check.mockResolvedValue(
      checked(
        [
          finding({
            code: 'connect-target-shared',
            network: 'ETH_EXT',
            severity: 'warning',
            message: 'shared.',
          }),
          finding({ code: 'outside-speed-set', message: 'real time.' }),
          finding({ code: 'unused-network', network: 'ETH_EXT', message: 'not about connecting.' }),
          finding({
            code: 'connect-shared-loop',
            network: 'CAN1',
            severity: 'error',
            message: 'a loop.',
          }),
          finding({
            code: 'outside-link-down',
            network: 'CAN1',
            message: 'not a connect finding.',
          }),
          finding({
            code: 'connect-tool-missing',
            network: 'CAN9',
            message: 'not connected here.',
          }),
        ],
        ['ETH_EXT'],
      ),
    );
    front.spies.scenarios.mockResolvedValue([{ name: 's.yaml', path: 's.yaml', title: null }]);
    scope(front).draft.update({ scenario: 's.yaml', connect: { CAN1: 'can0', CAN9: 'none' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    await open(select);
    choose(select, 'eth1'); // moving through the choices with the arrows checks the last one only
    choose(select, 'eth0');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'can0', ETH_EXT: 'eth0' });
    expect(part.dataset['chosen']).toBe('eth0');
    expect(front.spies.check).not.toHaveBeenCalled();
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(1);
    expect(front.spies.check).toHaveBeenCalledWith(
      { scenario: 's.yaml', connect: { CAN1: 'can0', ETH_EXT: 'eth0' } },
      { file: 'simulation.yaml', signal: expect.any(AbortSignal) },
    );
    expect(lines(part, 'vsil-findings')).toEqual(['shared.', 'real time.', 'CAN1: a loop.']);
    const shown = [...part.querySelectorAll('.vsil-findings li')] as HTMLElement[];
    expect(shown.map((li) => li.dataset['code'])).toEqual([
      'connect-target-shared',
      'outside-speed-set',
      'connect-shared-loop',
    ]);
    expect(shown[0]!.dataset['severity']).toBe('warning');

    // Another part of the page changes the intent: checked again, and the findings follow
    front.spies.check.mockResolvedValue(
      checked([finding({ code: 'outside-not-real-time', message: 'free.' })], ['ETH_EXT']),
    );
    scope(front).draft.update({ time_policy: 'free' });
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(2);
    expect(lines(part, 'vsil-findings')).toEqual(['free.']);
    scope(front).draft.update({ time_policy: 'free' }); // the same intent again: nothing new to check
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(2);

    // SIL Kit only takes the network out of connect, and its findings go
    choose(select, 'none');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'can0' });
    expect(lines(part, 'vsil-findings')).toEqual([]);
    scope(front).draft.update({ scenario: null });
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(2);
  });

  it('leaves out the run-wide outside findings when this network does not lock the time', async () => {
    const front = fakeFront();
    front.spies.check.mockResolvedValue(
      checked([finding({ code: 'outside-speed-set', message: 'real time.' })], ['OTHER']),
    );
    scope(front).draft.update({ connect: { ETH_EXT: 'eth0' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(1);
    expect(lines(part, 'vsil-findings')).toEqual([]);
  });

  it('checks a choice that the page made itself, and the parts of a page check the same intent', async () => {
    const front = fakeFront();
    // A check takes a while (the launcher describes every participant): the second part asks while it goes. The
    // parts ask for the same intent and file, which `check()` sends once (front.spec)
    const answer = deferred<CheckResult>();
    front.spies.check.mockReturnValue(answer.promise);
    scope(front).draft.update({ connect: { CAN1: 'can0', CAN2: 'can0' } });
    const first = await mount('vsil-connect', front, { network: 'CAN1' });
    const second = await mount('vsil-connect', front, { network: 'CAN2' });
    expect(first.querySelector('select')!.value).toBe('can0');
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(2);
    expect(front.spies.check.mock.calls[0]).toEqual(front.spies.check.mock.calls[1]);
    expect(front.spies.connections).not.toHaveBeenCalled();
    answer.resolve(
      checked([
        finding({
          code: 'connect-target-shared',
          network: 'CAN1',
          severity: 'warning',
          message: 'shared.',
        }),
      ]),
    );
    await settle();
    // The finding names the first network only: both parts show it
    expect(lines(first, 'vsil-findings')).toEqual(['shared.']);
    expect(lines(second, 'vsil-findings')).toEqual(['CAN1: shared.']);
  });

  it('aborts its check when the intent changes, when the choice goes back to none and when it leaves', async () => {
    const front = fakeFront();
    // A check that waits rejects when it is aborted (as `check()` does), and is not shown as a failure
    front.spies.check.mockImplementation(
      (_intent?: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<CheckResult>((_, reject) =>
          options?.signal?.addEventListener('abort', () => reject(options.signal!.reason)),
        ),
    );
    const signal = (n: number) =>
      (front.spies.check.mock.calls[n]![1] as { signal: AbortSignal }).signal;
    scope(front).draft.update({ connect: { ETH_EXT: 'eth0' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    await settleCheck();
    expect(signal(0).aborted).toBe(false);
    // The screen changed the intent: the check of the intent before is not wanted
    scope(front).draft.update({ time_policy: 'free' });
    expect(signal(0).aborted).toBe(true);
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(2);
    expect(lines(part, 'vsil-findings')).toEqual([]);
    // Back to SIL Kit only
    choose(part.querySelector('select')!, 'none');
    expect(signal(1).aborted).toBe(true);
    scope(front).draft.update({ connect: { ETH_EXT: 'eth0' } });
    await settleCheck();
    // The part leaves
    part.remove();
    expect(signal(2).aborted).toBe(true);
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(3);
    expect(lines(part, 'vsil-findings')).toEqual([]);
    scope(front).draft.update({ time_policy: null });
  });

  it('drops the answer of a check that a newer choice has overtaken', async () => {
    const front = fakeFront();
    const late = deferred<CheckResult>();
    front.spies.check
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(
        checked([finding({ code: 'connect-x', network: 'ETH_EXT', message: 'about eth1.' })]),
      );
    front.spies.connections.mockResolvedValue(LIST);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    await open(select);
    choose(select, 'eth0');
    await settleCheck();
    choose(select, 'eth1');
    await settleCheck();
    late.resolve(
      checked([finding({ code: 'connect-x', network: 'ETH_EXT', message: 'about eth0.' })]),
    );
    await settle();
    expect(lines(part, 'vsil-findings')).toEqual(['about eth1.']);
  });

  it('after target-not-listed lists again once, and checks again a choice that is still listed', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(LIST);
    const refusal = new ActionError(
      'target-not-listed',
      'there is no list of ETH_EXT: list it again.',
      'refused',
    );
    front.spies.check.mockRejectedValueOnce(refusal).mockResolvedValue(checked([]));
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    await open(select);
    choose(select, 'eth0');
    await settleCheck();
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(2);
    expect(front.spies.check).toHaveBeenCalledTimes(2);
    expect(lines(part, 'vsil-findings')).toEqual([]);
    expect(scope(front).draft.get().selection.connect).toEqual({ ETH_EXT: 'eth0' });

    // Refused again after the new list: it stops there and shows the sentence
    front.spies.check.mockRejectedValue(refusal);
    choose(select, 'eth1');
    await settleCheck();
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(3);
    expect(front.spies.check).toHaveBeenCalledTimes(4);
    expect(lines(part, 'vsil-findings')).toEqual(['there is no list of ETH_EXT: list it again.']);
  });

  it('does not list after target-not-listed before the user has opened the choice', async () => {
    const front = fakeFront();
    front.spies.check.mockRejectedValue(
      new ActionError('target-not-listed', 'list it again.', 'refused'),
    );
    scope(front).draft.update({ connect: { ETH_EXT: 'eth0' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    await settleCheck();
    expect(lines(part, 'vsil-findings')).toEqual(['list it again.']);
    expect(front.spies.connections).not.toHaveBeenCalled();
  });

  it('says so when a new list takes the choice back to SIL Kit only, until the user chooses again', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(LIST);
    scope(front).draft.update({ connect: { ETH_EXT: 'packet:eth0' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    expect(select.value).toBe('packet:eth0');
    await open(select);
    expect(scope(front).draft.get().selection.connect).toEqual({});
    expect(select.value).toBe('none');
    expect(part.dataset['reverted']).toBe('packet:eth0');
    expect(lines(part, 'vsil-why').at(-1)).toBe(
      "'packet:eth0' is not in the list of this computer: back to SIL Kit only",
    );
    expect(lines(part, 'vsil-findings')).toEqual([]);

    scope(front).draft.update({ connect: { ETH_EXT: 'tap:lo' } });
    await open(select);
    expect(part.dataset['reverted']).toBe('tap:lo');
    expect(lines(part, 'vsil-why').at(-1)).toBe(
      "'tap:lo' cannot be used (not Ethernet): back to SIL Kit only",
    );

    choose(select, 'eth0');
    expect(part.dataset['reverted']).toBeUndefined();
    expect(lines(part, 'vsil-why')).toEqual([
      'npcap: vehicle_sil_ethernet_bridge is not next to vehicle_sil_launch',
    ]);
  });

  it('shows a choice of the page as written, and takes that option away when the choice changes', async () => {
    const front = fakeFront();
    scope(front).draft.update({ connect: { ETH_EXT: 'eth9' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    expect(part.dataset['chosen']).toBe('eth9');
    scope(front).draft.update({ connect: { ETH_EXT: 'eth8' } });
    expect(options(select).map(([value]) => value)).toEqual(['none', 'eth8']);
    scope(front).draft.update({ connect: {} });
    expect(options(select).map(([value]) => value)).toEqual(['none']);
  });

  it('shows a failed list as written, with its code in data-error, and keeps SIL Kit only', async () => {
    const front = fakeFront();
    front.spies.connections.mockRejectedValue(
      new ActionError('check-busy', 'a check is running: try again in a moment.', 'refused'),
    );
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    await open(select);
    expect(part.dataset['error']).toBe('check-busy');
    expect(lines(part, 'vsil-why')).toEqual(['a check is running: try again in a moment.']);
    expect(options(select)).toEqual([['none', 'SIL Kit only (not connected)', false]]);
    front.spies.connections.mockResolvedValue(LIST);
    await open(select);
    expect(part.dataset['error']).toBeUndefined();
  });

  it('preserves connect in the session draft on DOM disconnect and attribute change (never wipes draft on disconnect) while stopping checks', async () => {
    const front = fakeFront();
    scope(front).draft.update({ connect: { ETH_A: 'eth0', CAN1: 'can0' } });
    const part = await mount('vsil-connect', front, { network: 'ETH_A' });
    part.setAttribute('network', 'ETH_B');
    await settle();
    // Preserved across attribute change and DOM disconnect; only explicit selection or file change clears it.
    expect(scope(front).draft.get().selection.connect).toEqual({ ETH_A: 'eth0', CAN1: 'can0' });
    scope(front).draft.update({ connect: { CAN1: 'can0', ETH_B: 'eth1' } });
    part.remove();
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'can0', ETH_B: 'eth1' });
    await settleCheck();
    expect(front.spies.check).not.toHaveBeenCalled(); // nothing is checked for a part that has left
    scope(front).remove();
    await settle();
    expect(front.subscriptions()).toBe(0);
  });

  it('lists and checks the file that its file attribute names with AbortSignal, and clears connect when the session draft changes file', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(LIST);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT', file: 'connect.yaml' });
    const select = part.querySelector('select')!;
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await settle();
    expect(front.spies.connections).toHaveBeenCalledWith(
      { network: 'ETH_EXT' },
      { file: 'connect.yaml', signal: expect.any(AbortSignal) },
    );
    select.value = 'eth0';
    select.dispatchEvent(new Event('change'));
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledWith(
      { connect: { ETH_EXT: 'eth0' } },
      { file: 'connect.yaml', signal: expect.any(AbortSignal) },
    );
    scope(front).draft.setFile('other.yaml');
    await settle();
    expect(scope(front).draft.get().selection.connect).toEqual({});
    part.remove();
  });

  it('does not dispatch check with stale params while scenario paramInvalid is true, and resumes checking once fixed (U07)', async () => {
    const front = fakeFront();
    const host = scope(front);
    host.draft.update({ scenario: 'scenarios/a.yaml', params: { count: 20 } });
    await host.draft.reloadScenarios();
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    expect(host.draft.get().scenario).toBe('scenarios/a.yaml');
    front.spies.check.mockClear();

    // Mark scenario param invalid, then change connect -> checkRequest is null, 0 check calls sent
    host.draft.setValidation({ paramInvalid: true });
    expect(host.draft.get().checkRequest).toBeNull();
    host.draft.setConnect('ETH_EXT', 'eth0');
    await settleCheck();
    expect(front.spies.check).not.toHaveBeenCalled();

    // Recover param to valid value -> <vsil-connect> resumes checking cleanly with updated params
    host.draft.update({ params: { count: 30 } });
    host.draft.setValidation({ paramInvalid: false });
    await settleCheck();
    expect(front.spies.check).toHaveBeenCalledTimes(1);
    expect(front.spies.check).toHaveBeenLastCalledWith(
      { scenario: 'scenarios/a.yaml', params: { count: 30 }, connect: { ETH_EXT: 'eth0' } },
      expect.objectContaining({ file: 'simulation.yaml' }),
    );
    part.remove();
    host.remove();
  });

  it('needs the network attribute, and cleans up when it leaves', async () => {
    const front = fakeFront();
    const part = await mount('vsil-connect', front);
    expect(part.querySelector('[role=alert]')!.textContent).toContain('network="<name>"');
    part.setAttribute('network', 'ETH_EXT');
    await settle();
    expect(part.querySelector('[role=alert]')).toBeNull();
    part.remove();
    scope(front).remove();
    await settle();
    expect(front.subscriptions()).toBe(0);
    expect(part.dataset['network']).toBeUndefined();
  });

  it('drops bridge choice, invalidates late A/A->B->A lists and retries on session file change while keeping explicit-file, other-network, unrelated-intent, and sibling-session state', async () => {
    const front1 = fakeFront();
    front1.cells.status.patch({ file: 'connect.yaml' });
    front1.spies.configs.mockResolvedValue({
      files: [
        { path: 'connect.yaml', simulation: true },
        { path: 'simulation.yaml', simulation: true },
      ],
      truncated: false,
    });
    const front2 = fakeFront();
    front2.cells.status.patch({ file: 'connect.yaml' });

    const session1 = document.createElement('vsil-session');
    session1.client = front1;
    const cfg = document.createElement('vsil-config-select');
    const run = document.createElement('vsil-run-controls');
    const bridge = document.createElement('vsil-connect');
    bridge.network = 'ETH_EXT';
    const fixedBridge = document.createElement('vsil-connect');
    fixedBridge.network = 'CAN_FIXED';
    fixedBridge.file = 'fixed.yaml';
    session1.append(cfg, run, bridge, fixedBridge);

    const session2 = document.createElement('vsil-session');
    session2.client = front2;
    const siblingBridge = document.createElement('vsil-connect');
    siblingBridge.network = 'ETH_EXT';
    session2.append(siblingBridge);

    document.body.append(session1, session2);
    await settle();

    const cfgSel = cfg.querySelector('select')!;
    const ethSel = bridge.querySelector('select')!;
    const fixedSel = fixedBridge.querySelector('select')!;
    const sibSel = siblingBridge.querySelector('select')!;

    // 1. Deliberate connection on file A is preserved across unrelated speed preference updates,
    // and explicit-file `fixedBridge` (`fixed.yaml`) is isolated in its own fixed-file draft (NEVER mixed into connect.yaml).
    front1.spies.connections.mockResolvedValueOnce(LIST).mockResolvedValueOnce(LIST);
    front2.spies.connections.mockResolvedValueOnce(LIST);
    await open(ethSel);
    await open(fixedSel);
    await open(sibSel);
    choose(ethSel, 'eth0');
    choose(fixedSel, 'eth1');
    choose(sibSel, 'eth0');

    await session1.speedPreference.set(2);
    expect(session1.draft.get().selection.connect).toEqual({ ETH_EXT: 'eth0' });
    expect(fixedSel.value).toBe('eth1');

    // Because ETH_EXT is connected under default realtime policy, LaunchDraft omits speed from POST /api/run while preserving preferred speed.
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    await settle();
    expect(front1.spies.start).toHaveBeenLastCalledWith(
      { connect: { ETH_EXT: 'eth0' } },
      { file: 'connect.yaml' },
    );
    expect(session1.speedPreference.get().preferred).toBe(2);

    // 2. Switching config A -> B synchronously drops ETH_EXT before Start, while keeping isolated fixedBridge and sibling session2.
    choose(cfgSel, 'simulation.yaml');
    expect(session1.draft.get().selection.connect).toEqual({});
    expect(session2.draft.get().selection.connect).toEqual({ ETH_EXT: 'eth0' });
    expect(fixedSel.value).toBe('eth1');
    expect(options(ethSel)).toEqual([['none', 'SIL Kit only (not connected)', false]]);
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    await settle();
    expect(front1.spies.start).toHaveBeenLastCalledWith({ speed: 2 }, { file: 'simulation.yaml' });

    // 3. Late connections() response from B must NOT leak into A, and A -> B -> A must not clobber new B request state.
    const lateB = deferred<ConnectEntry[]>();
    let lateSignal: AbortSignal | undefined;
    front1.spies.connections.mockImplementationOnce(
      (_req: unknown, opts?: { file?: string; signal?: AbortSignal }) => {
        lateSignal = opts?.signal;
        return lateB.promise;
      },
    );
    ethSel.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(ethSel.getAttribute('aria-busy')).toBe('true');

    // Switch B -> A -> B while lateB is still pending -> lateSignal is aborted immediately.
    choose(cfgSel, 'connect.yaml');
    expect(lateSignal?.aborted).toBe(true);
    expect(ethSel.hasAttribute('aria-busy')).toBe(false);
    choose(cfgSel, 'simulation.yaml');

    const freshB = deferred<ConnectEntry[]>();
    front1.spies.connections.mockReturnValueOnce(freshB.promise);
    ethSel.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(ethSel.getAttribute('aria-busy')).toBe('true');

    // Late resolution from the earlier B request must be ignored and must NOT clear freshB's aria-busy.
    lateB.resolve(LIST);
    await settle();
    expect(options(ethSel)).toEqual([['none', 'SIL Kit only (not connected)', false]]);
    expect(ethSel.getAttribute('aria-busy')).toBe('true');

    // Fresh B list resolves cleanly and lets user select a new target on B.
    freshB.resolve([
      {
        backend: 'packet',
        value: 'ethB0',
        label: 'ethB0',
        detail: 'up',
        usable: true,
        reason: null,
      },
    ]);
    await settle();
    expect(ethSel.hasAttribute('aria-busy')).toBe(false);
    choose(ethSel, 'ethB0');
    run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
    expect(front1.spies.start).toHaveBeenLastCalledWith(
      { connect: { ETH_EXT: 'ethB0' } },
      { file: 'simulation.yaml' },
    );

    // 4. In-flight target-not-listed retry on B is invalidated when switching back to A.
    const retryList = deferred<ConnectEntry[]>();
    front1.spies.check.mockImplementationOnce((_intent: unknown, opts?: { file?: string }) =>
      opts?.file === 'simulation.yaml'
        ? Promise.reject(new ActionError('target-not-listed', 'list again', 'refused'))
        : Promise.resolve(checked([])),
    );
    front1.spies.connections.mockReturnValueOnce(retryList.promise);
    await settleCheck();
    const callsBeforeSwitch = front1.spies.check.mock.calls.length;
    choose(cfgSel, 'connect.yaml');
    retryList.resolve(LIST);
    await settle();
    await settleCheck();
    expect(front1.spies.check.mock.calls.length).toBe(callsBeforeSwitch);
    expect(options(ethSel)).toEqual([['none', 'SIL Kit only (not connected)', false]]);
    expect(session1.draft.get().selection.connect).toEqual({});
    expect(fixedSel.value).toBe('eth1');
  });

  for (const early of [false, true]) {
    it(
      'never carries the old bridge into a synchronous Start from a LaunchDraft observer registered ' +
        (early ? 'before' : 'after') +
        ' the elements, while keeping isolated fixed-file, sibling-session, and post-switch selections',
      async () => {
        const example = (name: string) =>
          (buildProtocolExample(name) as { response: Record<string, unknown> }).response;
        const fileA = 'connect.yaml';
        const fileB = 'simulation.yaml';
        const http = new FakeHttp();
        const sockets = new FakeWebSockets();
        const front = createFrontWithTransport({
          baseUrl: 'http://test.invalid/',
          token: 'tok',
          http: http.transport,
          socket: sockets.factory,
          batchMs: 0,
        });
        const siblingFront = fakeFront();
        const cleanups: (() => void)[] = [() => front.close()];
        try {
          const session = document.createElement('vsil-session');
          session.client = front;
          const config = document.createElement('vsil-config-select');
          const run = document.createElement('vsil-run-controls');
          const bridge = document.createElement('vsil-connect');
          bridge.network = 'ETH_EXT';
          const fixedBridge = document.createElement('vsil-connect');
          fixedBridge.network = 'CAN_FIXED';
          fixedBridge.file = 'fixed.yaml';
          session.append(config, run, bridge, fixedBridge);

          const siblingSession = document.createElement('vsil-session');
          siblingSession.client = siblingFront;
          const siblingBridge = document.createElement('vsil-connect');
          siblingBridge.network = 'ETH_EXT';
          siblingSession.append(siblingBridge);

          let fired = false;
          const arm = () => {
            const off = session.draft.subscribe((snap) => {
              if (fired || snap.file !== fileB) return;
              fired = true;
              run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
            });
            cleanups.push(off);
          };
          if (early) arm();

          document.body.append(session, siblingSession);
          await settle();
          http.expectOne('api/app').flush({ ...example('app'), initial_file: fileA });
          const ws = sockets.last();
          ws.open();
          ws.send({ ...helloMsg(), stream_seq: 1 });
          ws.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
          await settle();
          http.expectOne('api/configs').flush(example('configs'));
          await settle();
          expect(config.querySelector('select')!.value).toBe(fileA);

          // Select ETH_EXT=fake0 on file A, OTHER_NET=can1 on file A, and sibling session ETH_EXT=sib0.
          const ethSel = bridge.querySelector('select')!;
          ethSel.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
          await settle();
          http.expectOne('api/connections').flush(example('connections'));
          await settle();
          choose(ethSel, 'fake0');
          session.draft.setConnect('OTHER_NET', 'can1');
          siblingSession.draft.setConnect('ETH_EXT', 'sib0');
          expect(session.draft.get().selection.connect).toEqual({
            ETH_EXT: 'fake0',
            OTHER_NET: 'can1',
          });

          if (!early) arm();
          choose(config.querySelector('select')!, fileB);
          const firstReq = http.expectOne('api/run');
          const body = firstReq.request.body as {
            file: string;
            connect?: Record<string, string>;
          };
          // Switching A -> B atomically clears ALL file-A connect mappings (even OTHER_NET with no mounted element).
          expect(session.draft.get().selection.connect).toEqual({});
          expect(siblingSession.draft.get().selection.connect).toEqual({ ETH_EXT: 'sib0' });
          expect(body.file).toBe(fileB);
          expect(body.connect).toBeUndefined();
          firstReq.flush({ run_id: '1' });
          await settle();

          // Explicit selection written AFTER switching back to file A inside an early observer is preserved.
          let armedPostSwitch = false;
          const offPost = session.draft.subscribe((snap) => {
            if (armedPostSwitch || snap.file !== fileA) return;
            armedPostSwitch = true;
            session.draft.setConnect('ETH_EXT', 'freshA0');
            run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
          });
          cleanups.push(offPost);
          choose(config.querySelector('select')!, fileA);
          const secondBody = http.expectOne('api/run').request.body as {
            file: string;
            connect?: Record<string, string>;
          };
          expect(secondBody.file).toBe(fileA);
          expect(secondBody.connect).toEqual({ ETH_EXT: 'freshA0' });
        } finally {
          for (const fn of cleanups.splice(0)) fn();
        }
      },
    );
  }

  it('pins Vector XL 4-tuple on explicit selection, reverts on changed serial without backfill, and disables unverified XL options', async () => {
    const front = fakeFront();
    const xl10: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 10',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      },
      {
        backend: 'xl',
        value: 'virtual:2',
        label: 'virtual:2',
        detail: 'corrupt',
        usable: true,
        reason: null,
      },
    ];
    const xl23: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 23',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 23, 0] },
      },
    ];
    front.spies.connections.mockResolvedValueOnce(xl10).mockResolvedValueOnce(xl23);
    const part = await mount('vsil-connect', front, { network: 'CAN1' });
    const select = part.querySelector('select')!;

    await open(select);
    expect(select.querySelector<HTMLOptionElement>('option[value="virtual:1"]')?.disabled).toBe(
      false,
    );
    expect(select.querySelector<HTMLOptionElement>('option[value="virtual:2"]')?.disabled).toBe(
      true,
    );

    choose(select, 'virtual:1');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'virtual:1' });
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });

    // Re-list with changed serial=23 reverts to SIL Kit only instead of backfilling
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await open(select);
    expect(select.value).toBe('none');
    expect(scope(front).draft.get().selection.connect).toEqual({});
    expect(scope(front).draft.get().selection.expect_xl).toEqual({});
    expect(part.dataset['reverted']).toBe('virtual:1');

    // Explicit re-selection picks up serial=23
    choose(select, 'virtual:1');
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 23, 0] });
    expect(part.dataset['reverted']).toBeUndefined();

    // Disconnect/reconnect resets `opened` so target-not-listed does not silently auto-relist
    front.cells.status.patch({ link: 'offline' });
    front.cells.status.patch({ link: 'online' });
    front.spies.connections.mockClear();
    front.spies.check.mockRejectedValueOnce(
      new ActionError('target-not-listed', 'list it again.', 'refused'),
    );
    scope(front).draft.update({ time_policy: 'free' });
    await settleCheck();
    expect(front.spies.connections).not.toHaveBeenCalled();
  });

  it('invalidates stale DOM options across online->connecting->online without clearing pinned draft, blocks unpinned change before relist, and pins fresh 4-tuple on explicit selection', async () => {
    const front = fakeFront();
    const initialList: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 10',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      },
      {
        backend: 'xl',
        value: 'virtual:2',
        label: 'virtual:2',
        detail: 'SN 11',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 2, expect_xl: [100, 0, 11, 0] },
      },
    ];
    const freshList: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 23',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 23, 0] },
      },
      {
        backend: 'xl',
        value: 'virtual:2',
        label: 'virtual:2',
        detail: 'SN 24',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 2, expect_xl: [100, 0, 24, 0] },
      },
    ];
    front.spies.connections.mockResolvedValueOnce(initialList);
    const part = await mount('vsil-connect', front, { network: 'CAN1' });
    const select = part.querySelector('select')!;

    await open(select);
    choose(select, 'virtual:1');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'virtual:1' });
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });
    expect(options(select).map(([v]) => v)).toEqual(['none', 'virtual:1', 'virtual:2']);

    // Reconnect (online -> connecting -> online): old candidate virtual:2 is removed from DOM,
    // pinned draft stays intact with zero auto-relist and zero backfill.
    front.spies.connections.mockClear();
    front.cells.status.patch({ link: 'connecting' });
    front.cells.status.patch({ link: 'online' });
    expect(front.spies.connections).not.toHaveBeenCalled();
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'virtual:1' });
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });
    expect(options(select).map(([v]) => v)).toEqual(['none', 'virtual:1']);
    expect(select.value).toBe('virtual:1');

    // ArrowDown after reconnect starts a fresh listing; before it finishes, no stale virtual:2 exists
    // and even a standalone change for an unlisted target reverts instead of committing unpinned connect.
    const pendingFresh = deferred<ConnectEntry[]>();
    front.spies.connections.mockReturnValueOnce(pendingFresh.promise);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(front.spies.connections).toHaveBeenCalledTimes(1);
    expect(select.querySelector('option[value="virtual:2"]')).toBeNull();
    select.dispatchEvent(new Event('change'));
    expect(scope(front).draft.get().selection.connect).toEqual({});
    expect(scope(front).draft.get().selection.expect_xl).toEqual({});
    expect(select.value).toBe('none');
    expect(part.dataset['reverted']).toBe('virtual:1');

    // Fresh list resolves -> explicit re-selection commits exact fresh 4-tuple.
    pendingFresh.resolve(freshList);
    await settle();
    choose(select, 'virtual:2');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'virtual:2' });
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 24, 0] });
    expect(part.dataset['reverted']).toBeUndefined();
  });

  it('preserves candidates listed during initial connecting into online, and reverts ambiguous or unusable standalone change', async () => {
    const front = fakeFront();
    front.cells.status.patch({ link: 'connecting' });
    const xl10: ConnectEntry[] = [
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 10',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      },
    ];
    front.spies.connections.mockResolvedValueOnce(xl10);
    const part = await mount('vsil-connect', front, { network: 'CAN1' });
    const select = part.querySelector('select')!;

    await open(select);
    // Initial connecting -> online keeps startup candidates valid for normal selection.
    front.cells.status.patch({ link: 'online' });
    choose(select, 'virtual:1');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'virtual:1' });
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 10, 0] });

    // Duplicate values or unusable targets reject standalone change without writing unpinned connect.
    front.spies.connections.mockResolvedValueOnce([
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'dup A',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      },
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'dup B',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 11, 0] },
      },
      {
        backend: 'tap',
        value: 'tap:lo',
        label: 'tap:lo',
        detail: '',
        usable: false,
        reason: 'not Ethernet',
      },
      {
        backend: 'packet',
        value: 'eth0',
        label: 'eth0',
        detail: 'up',
        usable: true,
        reason: null,
      },
    ]);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await open(select);
    expect(scope(front).draft.get().selection.connect).toEqual({});
    expect(scope(front).draft.get().selection.expect_xl).toEqual({});

    choose(select, 'virtual:1');
    expect(scope(front).draft.get().selection.connect).toEqual({});
    expect(scope(front).draft.get().selection.expect_xl).toEqual({});
    expect(select.value).toBe('none');
    expect(part.dataset['reverted']).toBe('virtual:1');

    choose(select, 'tap:lo');
    expect(scope(front).draft.get().selection.connect).toEqual({});
    expect(select.value).toBe('none');
    expect(part.dataset['reverted']).toBe('tap:lo');

    // Next valid operation: usable non-XL target still commits cleanly with no expect_xl.
    choose(select, 'eth0');
    expect(scope(front).draft.get().selection.connect).toEqual({ CAN1: 'eth0' });
    expect(scope(front).draft.get().selection.expect_xl).toEqual({});
    expect(part.dataset['reverted']).toBeUndefined();
  });

  it('aborts and ignores in-flight inst-A listing (late success and late error) after disconnect->inst-B reopen, and drops invalidated target-not-listed retry', async () => {
    const front = fakeFront();
    front.cells.status.patch({
      link: 'online',
      target: { instance: 'inst-A', run_id: '1' },
    });
    const instAList = deferred<ConnectEntry[]>();
    let instASignal: AbortSignal | undefined;
    front.spies.connections.mockImplementationOnce(
      (_req: unknown, opts?: { signal?: AbortSignal }) => {
        instASignal = opts?.signal;
        return instAList.promise;
      },
    );
    const part = await mount('vsil-connect', front, { network: 'CAN1' });
    const select = part.querySelector('select')!;

    // Start listing on inst-A (in flight).
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(front.spies.connections).toHaveBeenCalledTimes(1);
    expect(select.getAttribute('aria-busy')).toBe('true');

    // Disconnect and reconnect to inst-B -> inst-A listing is aborted and invalidated immediately.
    front.cells.status.patch({ link: 'offline', target: null });
    expect(instASignal?.aborted).toBe(true);
    expect(select.hasAttribute('aria-busy')).toBe(false);
    front.cells.status.patch({
      link: 'online',
      target: { instance: 'inst-B', run_id: '2' },
    });

    // Escape + Space on inst-B must issue a fresh request instead of reusing inst-A's promise.
    const instBList = deferred<ConnectEntry[]>();
    front.spies.connections.mockReturnValueOnce(instBList.promise);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(front.spies.connections).toHaveBeenCalledTimes(2);
    expect(select.getAttribute('aria-busy')).toBe('true');

    // Late resolution from inst-A with old SN10 is ignored and must not clear inst-B's aria-busy.
    instAList.resolve([
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 10',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      },
    ]);
    await settle();
    expect(options(select).map(([v]) => v)).toEqual(['none']);
    expect(select.getAttribute('aria-busy')).toBe('true');

    // Fresh inst-B response resolves and pins SN23.
    instBList.resolve([
      {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 23',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 23, 0] },
      },
    ]);
    await settle();
    expect(select.hasAttribute('aria-busy')).toBe(false);
    choose(select, 'virtual:1');
    expect(scope(front).draft.get().selection.expect_xl).toEqual({ CAN1: [100, 0, 23, 0] });

    // Late error from an invalidated listing does not clobber data-error or notes, and
    // an invalidated target-not-listed retry does not trigger a follow-up check.
    const staleRetry = deferred<ConnectEntry[]>();
    front.spies.check.mockRejectedValueOnce(
      new ActionError('target-not-listed', 'list it again.', 'refused'),
    );
    front.spies.connections.mockReturnValueOnce(staleRetry.promise);
    await settleCheck();
    const checksBeforeDisconnect = front.spies.check.mock.calls.length;

    front.cells.status.patch({ link: 'offline', target: null });
    front.cells.status.patch({
      link: 'online',
      target: { instance: 'inst-C', run_id: '3' },
    });
    staleRetry.reject(new ActionError('check-busy', 'stale error', 'refused'));
    await settle();
    expect(part.dataset['error']).toBeUndefined();
    expect(lines(part, 'vsil-why')).toEqual([]);
    expect(front.spies.check.mock.calls.length).toBe(checksBeforeDisconnect);
  });

  it('does not re-fetch when clicking an open select to close it, and re-fetches fresh candidates on reopen (PR-8 Path A)', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValueOnce(LIST).mockResolvedValueOnce([
      {
        backend: 'packet',
        value: 'eth_fresh',
        label: 'eth_fresh',
        detail: 'up, refreshed',
        usable: true,
        reason: null,
      },
    ]);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    vi.useRealTimers();
    const select = part.querySelector('select')!;

    // 1. Open with a real click -> 1 request; wait until options arrive and aria-busy clears.
    await userEvent.click(select);
    await vi.waitFor(() => {
      expect(front.spies.connections).toHaveBeenCalledTimes(1);
      expect(select.hasAttribute('aria-busy')).toBe(false);
      expect(select.querySelector('option[value="eth0"]')).not.toBeNull();
    });
    expect(select.matches(':open')).toBe(true);

    // 2. Click <select> again to close the already-open picker -> must stay at 1 request.
    await userEvent.click(select);
    await vi.waitFor(() => expect(select.matches(':open')).toBe(false));
    expect(front.spies.connections).toHaveBeenCalledTimes(1);

    // 3. Click <select> a 3rd time to reopen -> must issue 1 new request and display fresh candidates.
    await userEvent.click(select);
    await vi.waitFor(() => {
      expect(front.spies.connections).toHaveBeenCalledTimes(2);
      expect(select.hasAttribute('aria-busy')).toBe(false);
      expect(select.querySelector('option[value="eth_fresh"]')).not.toBeNull();
    });
    expect(select.querySelector('option[value="eth0"]')).toBeNull();

    // 4. Close with Escape -> reopen with Space -> close by clicking <select> -> only 1 request for the Space open.
    front.spies.connections.mockResolvedValue(LIST);
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(select.matches(':open')).toBe(false));
    await userEvent.keyboard(' ');
    await vi.waitFor(() => {
      expect(front.spies.connections).toHaveBeenCalledTimes(3);
      expect(select.hasAttribute('aria-busy')).toBe(false);
    });
    expect(select.matches(':open')).toBe(true);

    await userEvent.click(select);
    await vi.waitFor(() => expect(select.matches(':open')).toBe(false));
    expect(front.spies.connections).toHaveBeenCalledTimes(3);

    // 5. Reopen with Alt+ArrowDown and navigate while open -> 1 new request total; keydown while :open does not re-fetch.
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await vi.waitFor(() => {
      expect(front.spies.connections).toHaveBeenCalledTimes(4);
      expect(select.hasAttribute('aria-busy')).toBe(false);
    });
    expect(select.matches(':open')).toBe(true);
    for (const init of [
      { key: 'ArrowDown' },
      { key: 'Enter' },
      { key: ' ' },
      { key: 'F4' },
      { key: 'ArrowDown', altKey: true },
    ]) {
      select.dispatchEvent(new KeyboardEvent('keydown', init));
    }
    expect(front.spies.connections).toHaveBeenCalledTimes(4);
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await vi.waitFor(() => expect(select.matches(':open')).toBe(false));
    expect(front.spies.connections).toHaveBeenCalledTimes(4);
    expect(select.value).toBe('eth0');
  });

  it('fetches once for closed-select keyboard navigation, ignores shortcuts/right-click, and re-fetches after close or blur (PR-8 Path B)', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValueOnce(LIST).mockResolvedValueOnce([
      {
        backend: 'packet',
        value: 'eth_reopen',
        label: 'eth_reopen',
        detail: 'up',
        usable: true,
        reason: null,
      },
    ]);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    const select = part.querySelector('select')!;
    select.focus();

    // Modifier shortcuts and non-primary pointer button must not fetch.
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }));
    select.dispatchEvent(new PointerEvent('pointerdown', { button: 2 }));
    await settle();
    expect(front.spies.connections).not.toHaveBeenCalled();

    // First ArrowDown on closed <select> fetches once; subsequent navigation keys & Enter in the same session do not re-fetch.
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(1);

    for (const key of ['ArrowDown', 'ArrowUp', 'PageDown', 'Home', 'End', 'e', 'Enter']) {
      select.dispatchEvent(new KeyboardEvent('keydown', { key }));
      await settle();
    }
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', repeat: true }));
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(1);

    // Leaving or pressing Escape ends the session so the next navigation re-fetches fresh targets.
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(2);
    expect(select.querySelector('option[value="eth_reopen"]')).not.toBeNull();

    // Blur also resets the closed-select session.
    front.spies.connections.mockResolvedValueOnce(LIST);
    select.dispatchEvent(new Event('blur'));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    await settle();
    expect(front.spies.connections).toHaveBeenCalledTimes(3);
  });

  it('treats Space inside closed-select type-ahead as search without re-fetching, while Space opening the picker fetches fresh', async () => {
    const usbList: ConnectEntry[] = [
      {
        backend: 'npcap',
        value: 'usb1',
        label: 'USB Ethernet',
        detail: 'up',
        usable: true,
        reason: null,
      },
      {
        backend: 'npcap',
        value: 'usb2',
        label: 'USB Ethernet 2',
        detail: 'up',
        usable: true,
        reason: null,
      },
    ];
    const mountReady = async () => {
      document.body.replaceChildren();
      vi.useFakeTimers();
      const freshFront = fakeFront();
      freshFront.spies.connections.mockResolvedValue(usbList);
      const freshPart = await mount('vsil-connect', freshFront, { network: 'ETH_EXT' });
      vi.useRealTimers();
      const freshSelect = freshPart.querySelector('select')!;

      // Populate options once, close with Escape (keeping focus on <select>), then reset count.
      await userEvent.click(freshSelect);
      await vi.waitFor(() => {
        expect(freshFront.spies.connections).toHaveBeenCalledTimes(1);
        expect(freshSelect.hasAttribute('aria-busy')).toBe(false);
        expect(freshSelect.matches(':open')).toBe(true);
      });
      await userEvent.keyboard('{Escape}');
      await vi.waitFor(() => expect(freshSelect.matches(':open')).toBe(false));
      freshFront.spies.connections.mockClear();
      return { freshFront, freshSelect };
    };

    const typeClosed = async (text: string, expectedValue: string) => {
      const { freshFront, freshSelect } = await mountReady();
      for (const ch of text) {
        await userEvent.keyboard(ch);
        await vi.waitFor(() => expect(freshSelect.hasAttribute('aria-busy')).toBe(false));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(freshSelect.matches(':open')).toBe(false);
      expect(freshFront.spies.connections).toHaveBeenCalledTimes(1);
      expect(freshSelect.value).toBe(expectedValue);
    };

    await typeClosed('usb', 'usb1');
    await typeClosed('usb e', 'usb1');
    await typeClosed('usb ethernet 2', 'usb2');

    // ArrowDown on a fresh closed <select> fetches once; pressing Space afterward opens the picker and fetches fresh.
    const { freshFront, freshSelect } = await mountReady();
    await userEvent.keyboard('{ArrowDown}');
    await vi.waitFor(() => {
      expect(freshFront.spies.connections).toHaveBeenCalledTimes(1);
      expect(freshSelect.hasAttribute('aria-busy')).toBe(false);
    });
    expect(freshSelect.matches(':open')).toBe(false);

    await userEvent.keyboard(' ');
    await vi.waitFor(() => {
      expect(freshSelect.matches(':open')).toBe(true);
      expect(freshFront.spies.connections).toHaveBeenCalledTimes(2);
      expect(freshSelect.hasAttribute('aria-busy')).toBe(false);
    });
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(freshSelect.matches(':open')).toBe(false));
  });

  it('clears pending open-session timers on file switch so a prior pointer press never lists the new file', async () => {
    const front = fakeFront();
    front.spies.connections.mockResolvedValue(LIST);
    const part = await mount('vsil-connect', front, { network: 'ETH_EXT' });
    vi.useRealTimers();
    const select = part.querySelector('select')!;

    // Switch file right after pointerdown schedules its macrotask check: the new file must not be listed automatically.
    select.addEventListener(
      'pointerdown',
      () => {
        scope(front).draft.setFile('other.yaml');
      },
      { once: true },
    );
    await userEvent.click(select);
    // Flush macrotask queue so any uncancelled pointerdown timer would have run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scope(front).draft.get().file).toBe('other.yaml');
    expect(front.spies.connections).not.toHaveBeenCalled();

    // Subsequent explicit open on the new file still lists once.
    if (select.matches(':open')) {
      await userEvent.keyboard('{Escape}');
      await vi.waitFor(() => expect(select.matches(':open')).toBe(false));
    }
    await userEvent.click(select);
    await vi.waitFor(() => expect(front.spies.connections).toHaveBeenCalledTimes(1));
    expect(front.spies.connections).toHaveBeenCalledWith(
      { network: 'ETH_EXT' },
      { file: 'other.yaml', signal: expect.any(AbortSignal) },
    );
  });
});

const outside = (fields: Partial<Outside> = {}): Outside => ({
  network: 'ETH_EXT',
  target: 'eth0',
  participant: 'bridge.ETH_EXT',
  link: 'up',
  bus: null,
  condition: 'ok',
  reasons: [],
  nothing_received: false,
  to_outside: null,
  from_outside: null,
  ...fields,
});

describe('<vsil-outside>', () => {
  it('draws nothing without rows, and one row for each connected network', async () => {
    const front = fakeFront();
    const part = await mount('vsil-outside', front);
    const root = part.querySelector<HTMLElement>('.vsil')!;
    expect(root.hidden).toBe(true);
    front.cells.outside.set([
      outside({ to_outside: 12, from_outside: 3 }),
      outside({
        network: 'CAN1',
        target: 'can0',
        link: null,
        bus: 'bus-off',
        condition: 'interrupted',
        reasons: ['bus-off', 'frames-dropped'],
        nothing_received: true,
      }),
      outside({ network: 'ETH_2', target: 'eth2', link: null }),
    ]);
    expect(root.hidden).toBe(false);
    const rows = [...part.querySelectorAll('li')] as HTMLElement[];
    expect(rows.map((r) => r.textContent)).toEqual([
      'ETH_EXT → eth0: link up, ok, to outside 12, from outside 3',
      'CAN1 → can0: bus bus-off, interrupted (bus-off, frames-dropped), to outside -, from outside -, nothing received',
      'ETH_2 → eth2: -, ok, to outside -, from outside -',
    ]);
    expect(
      rows.map((r) => [r.dataset['network'], r.dataset['condition'], r.dataset['nothingReceived']]),
    ).toEqual([
      ['ETH_EXT', 'ok', 'false'],
      ['CAN1', 'interrupted', 'true'],
      ['ETH_2', 'ok', 'false'],
    ]);
    // The counts change every second: not a live region
    expect(part.querySelector('[aria-live]')).toBeNull();
    front.cells.outside.set([]);
    expect(root.hidden).toBe(true);
    part.remove();
    expect(front.subscriptions()).toBe(0);
  });
});
