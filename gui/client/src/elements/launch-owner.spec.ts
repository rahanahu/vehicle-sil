import { createLaunchDraft, createSpeedPreference } from '../index';
import { settle } from '../testing/elements-harness';
import { fakeFront } from './fake-front';
import './index';

// A string-key adapter forwards the entire public interface but loses provenance.
function unmarked<T extends object>(handle: T): T {
  return Object.fromEntries(Object.entries(handle)) as T;
}

for (const parent of [false, true]) {
  for (const kind of ['foreign', 'unknown', 'mixed'] as const) {
    it(`ignores ${kind} launch handles, then accepts same-client copies (parent=${parent})`, async () => {
      const a = fakeFront();
      const b = fakeFront();
      const draft = createLaunchDraft(a, { mode: 'server-default' });
      const speed = createSpeedPreference(a);
      const own = createLaunchDraft(b, { mode: 'fixed', file: 'b.yaml' });
      const preferred = createSpeedPreference(b);
      const host = document.createElement('vsil-session');
      host.client = b;
      const cfg = document.createElement('vsil-config-select');
      const run = document.createElement('vsil-run-controls');
      const time = document.createElement('vsil-time-controls');
      const input =
        kind === 'unknown'
          ? unmarked(draft)
          : kind === 'mixed'
            ? { ...own, start: draft.start }
            : { ...draft };
      const pref =
        kind === 'unknown'
          ? unmarked(speed)
          : kind === 'mixed'
            ? { ...preferred, setPreferred: speed.setPreferred }
            : { ...speed };
      await settle();
      const before = draft.get();
      if (parent) {
        host.draft = input;
        host.speedPreference = pref;
      } else {
        run.draft = cfg.draft = input;
        time.speedPreference = pref;
      }
      host.append(cfg, run, time);
      document.body.append(host);
      await settle();
      const start = () => run.querySelector<HTMLButtonElement>('[data-action=start]')!;
      const setSpeed = () => {
        const el = time.querySelector('select')!;
        el.value = '5';
        el.dispatchEvent(new Event('change'));
      };
      expect(cfg.dataset['reason']).toBe('client-mismatch');
      expect(time.querySelector('select')!.dataset['reason']).toBe('client-mismatch');
      setSpeed();
      expect(start().dataset['reason']).toBe('client-mismatch');
      start().click();
      await settle();
      expect(draft.get()).toBe(before);
      expect(speed.get().preferred).toBeNull();
      for (const f of [a, b]) {
        expect(f.spies.start).not.toHaveBeenCalled();
        expect(f.spies.setSpeed).not.toHaveBeenCalled();
      }
      cfg.remove();
      (parent ? host : run).draft = { ...own };
      (parent ? host : time).speedPreference = { ...preferred };
      await settle();
      setSpeed();
      start().click();
      await settle();
      expect(preferred.get().preferred).toBe(5);
      expect(b.spies.start.mock.calls).toEqual([[{}, { file: 'b.yaml' }]]);
      expect(a.spies.start).not.toHaveBeenCalled();
      host.remove();
      await settle();
      for (const handle of [draft, own, speed, preferred]) {
        expect(handle.get().disposed).toBe(false);
        handle.dispose();
      }
    });
  }
}

it('pins a valid copy and ignores clicks re-entering from old draft disposal', async () => {
  const a = fakeFront(),
    b = fakeFront();
  const host = document.createElement('vsil-session');
  host.client = a;
  const old = host.draft;
  const speed = host.speedPreference;
  host.draft = { ...old };
  host.speedPreference = { ...speed };
  expect(host.draft).toBe(old);
  expect(host.speedPreference).toBe(speed);
  const own = createLaunchDraft(a, { mode: 'fixed', file: 'a.yaml' });
  const pref = createSpeedPreference(a);
  const other = createLaunchDraft(b, { mode: 'fixed', file: 'b.yaml' });
  const next = createSpeedPreference(b);
  const run = document.createElement('vsil-run-controls');
  const time = document.createElement('vsil-time-controls');
  const copy = { ...own },
    speedCopy = { ...pref };
  run.draft = copy;
  time.speedPreference = speedCopy;
  host.append(run, time);
  document.body.append(host);
  await settle();
  const start = run.querySelector<HTMLButtonElement>('[data-action=start]')!;
  const select = time.querySelector('select')!;
  const choose = (value: string) => {
    select.value = value;
    select.dispatchEvent(new Event('change'));
  };
  Object.assign(copy, other);
  Object.assign(speedCopy, next);
  choose('5');
  start.click();
  await settle();
  expect(a.spies.start.mock.calls).toEqual([[{}, { file: 'a.yaml' }]]);
  expect(pref.get().preferred).toBe(5);
  let reentered = false;
  old.subscribe((s) => {
    if (s.disposed) {
      reentered = true;
      start.click();
      choose('1');
    }
  });
  host.client = b;
  await settle();
  expect(reentered).toBe(true);
  expect(pref.get().preferred).toBe(5);
  expect(next.get().preferred).toBeNull();
  expect(a.spies.start).toHaveBeenCalledTimes(1);
  expect(b.spies.start).not.toHaveBeenCalled();
  run.draft = other;
  await settle();
  run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
  await settle();
  expect(b.spies.start.mock.calls).toEqual([[{}, { file: 'b.yaml' }]]);
  host.remove();
  for (const handle of [own, pref, other, next]) handle.dispose();
});

it('invalidates a fixed borrower before disposing the parent draft', async () => {
  const a = fakeFront(),
    b = fakeFront();
  const host = document.createElement('vsil-session');
  host.client = a;
  const run = document.createElement('vsil-run-controls');
  run.file = 'fixed.yaml';
  host.append(run);
  document.body.append(host);
  const old = host.draft;
  const other = createLaunchDraft(b);
  await settle();
  const start = run.querySelector<HTMLButtonElement>('[data-action=start]')!;
  old.subscribe((s) => {
    if (s.disposed) start.click();
  });
  host.draft = { ...other };
  await settle();
  expect(a.spies.start).not.toHaveBeenCalled();
  expect(b.spies.start).not.toHaveBeenCalled();
  host.draft = null;
  await settle();
  run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
  await settle();
  expect(a.spies.start.mock.calls).toEqual([[{}, { file: 'fixed.yaml' }]]);
  host.remove();
  other.dispose();
});

it('never edits the previous draft when selector promotion re-enters value assignment', async () => {
  const front = fakeFront();
  const cfg = document.createElement('vsil-config-select');
  const old = createLaunchDraft(front);
  const next = createLaunchDraft(front, { mode: 'server-default' });
  cfg.client = front;
  cfg.draft = old;
  document.body.append(cfg);
  await settle();
  const previous = old.get().revision;
  let changed = false;
  next.subscribe((s) => {
    if (s.mode === 'selector' && !changed) {
      changed = true;
      cfg.value = 'simulation.yaml';
    }
  });
  cfg.draft = { ...next };
  await settle();
  expect(changed).toBe(true);
  expect(old.get().revision).toBe(previous);
  expect(next.get().file).toBe('simulation.yaml');
  cfg.remove();
  old.dispose();
  next.dispose();
});

it('rejects a stale adapter before reading its state, including pending config edits', async () => {
  const front = fakeFront();
  const host = document.createElement('vsil-session');
  host.client = front;
  const run = document.createElement('vsil-run-controls');
  host.append(run);
  document.body.append(host);
  await settle();
  const own = createLaunchDraft(front, { mode: 'fixed', file: 'own.yaml' });
  const stale = {
    ...own,
    get() {
      throw new Error('read rejected adapter');
    },
  };
  host.draft = Object.defineProperty({ ...own }, 'start', {
    get() {
      throw new Error('expired method');
    },
  });
  await settle();
  expect(run.querySelector<HTMLButtonElement>('[data-action=start]')!.dataset['reason']).toBe(
    'client-mismatch',
  );
  host.draft = stale;
  const cfg = document.createElement('vsil-config-select');
  cfg.value = 'simulation.yaml';
  host.append(cfg);
  await settle();
  expect(cfg.dataset['reason']).toBe('client-mismatch');
  const start = () => run.querySelector<HTMLButtonElement>('[data-action=start]')!;
  expect(start().dataset['reason']).toBe('client-mismatch');
  start().click();
  expect(front.spies.start).not.toHaveBeenCalled();
  host.draft = null;
  await settle();
  expect(cfg.dataset['reason']).not.toBe('client-mismatch');
  cfg.remove();
  host.draft = own;
  await settle();
  start().click();
  await settle();
  expect(front.spies.start.mock.calls).toEqual([[{}, { file: 'own.yaml' }]]);
  host.remove();
  own.dispose();
});

it('keeps the next client preference installed during previous draft disposal', async () => {
  const a = fakeFront(),
    b = fakeFront();
  const host = document.createElement('vsil-session');
  host.client = a;
  host.file = 'own.yaml';
  const old = host.draft;
  const run = document.createElement('vsil-run-controls');
  host.append(run);
  document.body.append(host);
  await settle();
  const previous = host.speedPreference;
  old.subscribe((s) => {
    if (s.disposed) void host.speedPreference;
  });
  previous.subscribe((s) => {
    if (s.disposed) {
      const next = host.speedPreference;
      next.setPreferred(2);
      host.speedPreference = { ...next };
    }
  });
  host.client = b;
  await settle();
  const other = createSpeedPreference(a, { initialPreferred: 5 });
  const copy = { ...host.speedPreference };
  expect(Reflect.set(copy.preferred, 'get', other.preferred.get)).toBe(false);
  host.draft.update({ record_can: true });
  run.querySelector<HTMLButtonElement>('[data-action=start]')!.click();
  await settle();
  expect(host.speedPreference.get().preferred).toBe(2);
  expect(b.spies.start.mock.calls).toEqual([
    [{ record_can: true, speed: 2 }, { file: 'own.yaml' }],
  ]);
  expect(a.spies.start).not.toHaveBeenCalled();
  host.remove();
  other.dispose();
  await settle();
  expect(a.subscriptions() + b.subscriptions()).toBe(0);
});

it('never exposes a new preference to a retiring draft', async () => {
  const a = fakeFront(),
    b = fakeFront();
  const host = document.createElement('vsil-session');
  host.client = a;
  host.file = 'a.yaml';
  document.body.append(host);
  const old = host.draft;
  const pref = createSpeedPreference(b, { initialPreferred: 5 });
  host.speedPreference = pref;
  const observations: boolean[] = [];
  old.subscribe((s) => {
    observations.push(s.disposed);
    if (s.canStart) void old.start();
  });
  host.client = b;
  await settle();
  expect(a.spies.start).not.toHaveBeenCalled();
  expect(observations).toEqual([true]);
  expect(host.draft.get().startRequest?.intent.speed).toBe(5);
  host.remove();
  await settle();
  pref.dispose();
  expect(a.subscriptions() + b.subscriptions()).toBe(0);
});
