import { getLowClient } from './front-low';
import { createRunInputLifetime } from './run-input-lifetime';
import { helloMsg, summary, useFrontHarness } from './testing/front-harness';

describe('run input lifetime', () => {
  const { open, running } = useFrontHarness();

  it('keeps an idle input distinct from an input begun on the new run', async () => {
    const rig = await open();
    await rig.deliver(helloMsg(), { type: 'synced', run_id: null, last_seq: null });
    const lifetime = createRunInputLifetime(getLowClient(rig.front));
    const idle = lifetime.capture();
    expect(idle).toEqual({ target: null, ready: true });

    await rig.deliver({ type: 'session', session: summary() });
    expect(lifetime.isCurrent(idle)).toBe(false);
    const active = lifetime.capture();
    expect(active.target).toEqual({ instance: 'x', run_id: '1' });
    expect(lifetime.isCurrent(active)).toBe(true);
  });

  it('invalidates a pin if the same final target hid an intermediate run', async () => {
    const rig = await running();
    const lifetime = createRunInputLifetime(getLowClient(rig.front));
    const pressed = lifetime.capture();
    await rig.deliver(
      { type: 'session', session: summary({}, '2') },
      { type: 'session', session: summary({}, '1') },
    );
    const current = lifetime.capture();
    expect(current.target).toEqual(pressed.target);
    expect(lifetime.isSameRun(pressed)).toBe(false);
    expect(lifetime.isCurrent(current)).toBe(true);
  });

  it('invalidates the connection pin while retaining identity for reconnect-safe Stop', async () => {
    const rig = await running();
    const lifetime = createRunInputLifetime(getLowClient(rig.front));
    const pin = lifetime.capture();
    rig.socket.fail();
    await rig.turn();
    expect(lifetime.isCurrent(pin)).toBe(false);
    expect(lifetime.isSameRun(pin)).toBe(true);
  });

  it('accepts pins from another lifetime on the same client only', async () => {
    const rig = await running();
    const another = await running();
    const pin = createRunInputLifetime(getLowClient(rig.front)).capture();
    const same = createRunInputLifetime(getLowClient(rig.front));
    const different = createRunInputLifetime(getLowClient(another.front));
    expect(same.isCurrent(pin)).toBe(true);
    expect(different.isCurrent(pin)).toBe(false);
  });
});
