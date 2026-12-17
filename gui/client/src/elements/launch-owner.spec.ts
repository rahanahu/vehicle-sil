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
