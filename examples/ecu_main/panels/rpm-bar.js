// Custom dashboard panel for the browser GUI ("Custom panels" in docs/gui-screens.md):
// shows one numeric variable as a bar using the hot-reload-safe `definePanel` API.
// `simulation.dashboard.yaml` loads this module and passes `variables` and `options` (`{ max }`).
//
// For local type-checking (`tsc --noEmit --checkJs`), see the `tsconfig.json` example at the
// top of `/vsil/panel.d.ts` (`tools/current/client/panel.d.ts` in the prebuilt tools).

/**
 * @typedef {import('/vsil/panel.d.ts').PanelContext<{ max?: number }>} RpmBarContext
 * @typedef {import('/vsil/panel.d.ts').PanelVariableSnapshot} PanelVariableSnapshot
 */
import { definePanel } from '/vsil/vehicle-sil-gui-client.mjs';

definePanel('rpm-bar', {
  styles: `
    rpm-bar .rpm-bar {
      display: grid;
      gap: 0.25rem;
    }
    rpm-bar .rpm-bar meter {
      inline-size: 100%;
    }
    rpm-bar .rpm-bar[data-availability='inactive'] output {
      opacity: 0.7;
    }
  `,
  /** @param {RpmBarContext} ctx */
  mount(ctx) {
    const handle = ctx.variable(0);
    const max = Number(ctx.options.max) > 0 ? Number(ctx.options.max) : 100;

    // Append a dedicated container instead of calling `ctx.host.replaceChildren(...)`,
    // which would remove the `<style data-vsil-panel-style>` element injected by `definePanel`.
    const root = document.createElement('div');
    root.className = 'rpm-bar';
    const meter = document.createElement('meter');
    meter.min = 0;
    meter.max = max;
    meter.setAttribute(
      'aria-label',
      handle ? `${handle.ref.peer} ${handle.ref.name}` : 'no variable',
    );
    const text = document.createElement('output');
    text.dataset.testid = 'rpm-bar-value';
    text.textContent = handle ? '—' : 'no variable: give one under variables:';
    root.replaceChildren(meter, text);
    ctx.host.append(root);

    if (!handle) return;

    /** @param {PanelVariableSnapshot} snap */
    const render = (snap) => {
      root.dataset.availability = snap.view.availability;
      if (typeof snap.value !== 'number') {
        meter.value = 0;
        text.textContent = '—';
        return;
      }
      meter.value = Math.min(Math.max(snap.value, 0), max);
      text.textContent = `${snap.value} / ${max}`;
    };

    render(handle.get());
    // Subscriptions on `PanelVariableHandle` are cleaned up automatically on unmount and hot-reload.
    handle.subscribe(render, { periodMs: 100 });
  },
});
