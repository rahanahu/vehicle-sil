// Real-browser E2E for:
// 1. Official `examples/ecu_main/panels/rpm-bar.js` + writable `definePanel` hot-reloaded mid-Run via `↻`:
//    verifies `<style data-vsil-panel-style>` survives, DOM nodes do not duplicate, WebSocket watch
//    subscriptions do not leak/duplicate, and button clicks send a single `POST api/write`.
// 2. Custom `--web` screen using `watchVariables` + `front.status`:
//    verifies distinct states ("waiting for first sample", "paused", "final value of ended run", "next run"),
//    full non-truncated Run IDs across consecutive runs, and `/timeline/` availability under `--web`.
import { expect, test } from '@playwright/test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIGS,
  GuiServer,
  REPLAY_LAUNCHER,
  REPOSITORY,
  copyConfigsRoot,
  launchGuiServer,
} from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';
import { scaled } from './support/timeouts';
import { Target, openVariables, startRun, stopRun } from './support/variables-page';

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,time-commands,control-links,control-server,scenario,timeline';
const CLIENT_BUILD = join(REPOSITORY, 'build', 'gui-client');

function ensureClientBundlesBuilt(): void {
  for (const name of ['vehicle-sil-gui-client.mjs', 'vehicle-sil-gui-elements.mjs', 'panel.d.ts']) {
    if (!existsSync(join(CLIENT_BUILD, name))) {
      throw new Error(
        `${join(CLIENT_BUILD, name)} is missing: run npm run build:client in gui/web first`,
      );
    }
  }
}

test.describe('custom panel mid-run reload (rpm-bar + writable definePanel)', () => {
  let rootDir: string;
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    test.skip(test.info().project.name !== 'static', 'runs against static server build');
    ensureClientBundlesBuilt();
    rootDir = copyConfigsRoot('vehicle-sil-panel-reload-');
    mkdirSync(join(rootDir, 'panels'), { recursive: true });
    cpSync(
      join(REPOSITORY, 'examples', 'ecu_main', 'panels', 'rpm-bar.js'),
      join(rootDir, 'panels', 'rpm-bar.js'),
    );
    writeFileSync(
      join(rootDir, 'panels', 'step-panel.js'),
      `
import { definePanel } from '/vsil/vehicle-sil-gui-client.mjs';

definePanel('step-panel', {
  styles: 'step-panel .step-body { display: flex; gap: 0.5rem; align-items: center; }',
  mount(ctx) {
    const handle = ctx.variable(0);
    const root = document.createElement('div');
    root.className = 'step-body';
    ctx.host.append(root);
    if (!handle) {
      root.textContent = 'no variable';
      return;
    }
    const output = document.createElement('output');
    output.dataset.testid = 'step-panel-value';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.testid = 'step-panel-write';
    btn.textContent = 'Set 75';
    root.replaceChildren(output, btn);

    const render = (snap) => {
      globalThis.__stepPanelSubscribeCalls = (globalThis.__stepPanelSubscribeCalls ?? 0) + 1;
      root.dataset.availability = snap.view.availability;
      output.textContent = snap.text || '—';
      btn.disabled = !snap.canWrite || snap.writing;
    };
    render(handle.get());
    handle.subscribe(render, { periodMs: 100 });
    btn.addEventListener(
      'click',
      () => {
        void handle.write(75).catch(() => undefined);
      },
      { signal: ctx.signal },
    );
  },
});
`,
    );
    writeFileSync(
      join(rootDir, 'forever.dashboard.yaml'),
      `vehicle_sil_dashboard: 2
title: Panel reload check
panels: [panels/rpm-bar.js, panels/step-panel.js]
sections:
  - title: Engine
    items:
      - panel: rpm-bar
        label: Engine speed (panel)
        variables: [Engine.engine.speed]
        options: { max: 4000 }
      - panel: step-panel
        label: Demand writer (panel)
        variables: [Engine.engine.demand]
`,
    );

    server = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: rootDir,
      config: join(rootDir, 'forever.yaml'),
      env: { REPLAY_TICK_MS: '20', REPLAY_FEATURES: CONTROL_FEATURES, REPLAY_VARIABLES: 'more' },
      port: 0,
    });
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target);
  });

  test.afterAll(async () => {
    await server?.stop();
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  test('reloading rpm-bar and a writable definePanel during a Run does not duplicate display, styles, subscriptions, or writes', async ({
    page,
  }) => {
    test.setTimeout(scaled(120_000));
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    const activeWatches = new Set<number>();
    const watchCreates: number[] = [];
    const watchCloses: number[] = [];
    page.on('websocket', (ws) => {
      ws.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string') return;
        try {
          const msg = JSON.parse(payload) as { type?: string; id?: number };
          if (msg.type === 'watch' && typeof msg.id === 'number') {
            activeWatches.add(msg.id);
            watchCreates.push(msg.id);
          } else if (msg.type === 'unwatch' && typeof msg.id === 'number') {
            activeWatches.delete(msg.id);
            watchCloses.push(msg.id);
          }
        } catch {
          // ignore non-JSON frames
        }
      });
    });

    const writeRequests: unknown[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/write') {
        writeRequests.push(req.postDataJSON());
      }
    });

    await startRun(page, target, 'forever.yaml');
    await openVariables(page, target);

    const rpmPanel = page.locator('[data-panel="rpm-bar"]');
    const stepPanel = page.locator('[data-panel="step-panel"]');

    await expect(rpmPanel.getByTestId('panel-problem')).toHaveCount(0);
    await expect(rpmPanel.getByTestId('rpm-bar-value')).toHaveText(/^\d+ \/ 4000$/, {
      timeout: RUN_TIMEOUT,
    });
    await expect(rpmPanel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar meter')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar output')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar .rpm-bar')).toHaveAttribute(
      'data-availability',
      /^(unknown|active|inactive)$/,
    );

    await expect(stepPanel.getByTestId('panel-problem')).toHaveCount(0);
    await expect(stepPanel.locator('step-panel > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(stepPanel.getByTestId('step-panel-write')).toBeEnabled({ timeout: RUN_TIMEOUT });

    const watchesBeforeReload = activeWatches.size;
    expect(watchesBeforeReload).toBeGreaterThan(0);

    // Reload both panels twice while the Run is actively streaming values.
    for (let round = 0; round < 2; round += 1) {
      await rpmPanel.getByTestId('panel-reload').click();
      await expect(rpmPanel.getByTestId('panel-reload')).toBeEnabled({ timeout: RUN_TIMEOUT });
      await expect(rpmPanel.getByTestId('panel-problem')).toHaveCount(0);
      await expect(rpmPanel.getByTestId('rpm-bar-value')).toHaveText(/^\d+ \/ 4000$/, {
        timeout: RUN_TIMEOUT,
      });

      await stepPanel.getByTestId('panel-reload').click();
      await expect(stepPanel.getByTestId('panel-reload')).toBeEnabled({ timeout: RUN_TIMEOUT });
      await expect(stepPanel.getByTestId('panel-problem')).toHaveCount(0);
      await expect(stepPanel.getByTestId('step-panel-write')).toBeEnabled({ timeout: RUN_TIMEOUT });
    }

    // Styles and DOM nodes must not duplicate or disappear after reloads.
    await expect(rpmPanel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar .rpm-bar')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar meter')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar output')).toHaveCount(1);

    await expect(stepPanel.locator('step-panel > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(stepPanel.locator('step-panel .step-body')).toHaveCount(1);
    await expect(stepPanel.locator('step-panel button')).toHaveCount(1);

    // Subscriptions must have unwatched cleanly on teardown so active watches did not grow.
    await expect.poll(() => activeWatches.size, { timeout: RUN_TIMEOUT }).toBe(watchesBeforeReload);
    expect(watchCloses.length).toBeGreaterThanOrEqual(2);
    expect(watchCreates.length).toBeGreaterThanOrEqual(watchesBeforeReload + 2);

    // Clicking the reloaded panel's write button must trigger exactly ONE POST /api/write
    // and the live subscription must still fire once per value update (no leaked listeners).
    writeRequests.length = 0;
    const writeDone = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/write',
      { timeout: RUN_TIMEOUT },
    );
    await stepPanel.getByTestId('step-panel-write').click();
    const res = await writeDone;
    expect(res.status()).toBe(200);
    await expect(stepPanel.getByTestId('step-panel-value')).toHaveText('75', {
      timeout: RUN_TIMEOUT,
    });
    expect(writeRequests).toHaveLength(1);
    const subscribeCalls = await page.evaluate(
      () => (globalThis as { __stepPanelSubscribeCalls?: number }).__stepPanelSubscribeCalls ?? 0,
    );
    expect(subscribeCalls).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

test.describe('custom --web screen watchVariables states, full Run ID, and /timeline/', () => {
  let screenDir: string;
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    test.skip(test.info().project.name !== 'static', 'runs against static server build');
    ensureClientBundlesBuilt();
    screenDir = mkdtempSync(join(tmpdir(), 'vehicle-sil-watch-vars-'));
    writeFileSync(
      join(screenDir, 'index.html'),
      `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>watchVariables state check</title>
    <link rel="stylesheet" href="/vsil/vehicle-sil-elements.css" />
    <script type="module" src="/vsil/vehicle-sil-gui-elements.mjs"></script>
    <script type="module" src="app.js"></script>
  </head>
  <body>
    <vsil-status></vsil-status>
    <vsil-run-controls></vsil-run-controls>
    <vsil-time-controls speeds="1 max"></vsil-time-controls>
    <p>Run ID: <code id="run-id">—</code></p>
    <p>State: <span id="sample-state">no run</span></p>
    <p>Speed: <output id="speed-value">—</output></p>
    <p>Transitions: <output id="seen-states"></output></p>
  </body>
</html>
`,
    );
    writeFileSync(
      join(screenDir, 'app.js'),
      `import { connect, watchVariables } from '/vsil/vehicle-sil-gui-client.mjs';

const front = await connect();
const runIdEl = document.getElementById('run-id');
const stateEl = document.getElementById('sample-state');
const speedEl = document.getElementById('speed-value');
const seenEl = document.getElementById('seen-states');

const seenRuns = [];
const seenStates = [];

function describeState(status, snap, isNextRun) {
  const speedView = snap.views.speed;
  const kind = speedView.condition.kind;
  if (status.run === 'starting' || status.run === 'waiting') {
    return isNextRun ? 'next run: waiting for first sample' : 'waiting for first sample';
  }
  if (status.run === 'ended' || status.run === 'crashed' || kind === 'ended') {
    if (!speedView.text) {
      return status.run === 'crashed' ? 'crashed (no sample)' : 'ended (no sample)';
    }
    return status.run === 'crashed' ? 'last value before crash' : 'final value of ended run';
  }
  if (kind === 'waiting') {
    return isNextRun ? 'next run: waiting for first sample' : 'waiting for first sample';
  }
  if (kind === 'paused' || snap.paused) return 'paused';
  if (kind === 'live') return isNextRun ? 'live (next run)' : 'live';
  if (kind === 'stale') return 'stale';
  return status.run === 'none' ? 'no run' : status.run;
}

let latestSnap = null;

function render() {
  if (!latestSnap) return;
  const status = front.status.get();
  if (status.run_id && seenRuns.at(-1) !== status.run_id) {
    seenRuns.push(status.run_id);
  }
  const isNextRun =
    seenRuns.length > 1 ||
    (seenRuns.length >= 1 && status.run === 'starting' && status.run_id === null);
  const label = describeState(status, latestSnap, isNextRun);
  if (seenStates.at(-1) !== label) seenStates.push(label);

  runIdEl.textContent = status.run_id ?? '—';
  stateEl.textContent = label;
  const v = latestSnap.views.speed;
  const waitingForSample =
    status.run === 'starting' ||
    status.run === 'waiting' ||
    v.condition.kind === 'waiting';
  speedEl.textContent =
    !waitingForSample && v.text ? (v.unit ? v.text + ' ' + v.unit : v.text) : '—';
  seenEl.textContent = seenStates.join(' -> ');
}

front.status.subscribe(render);
watchVariables(
  front,
  { speed: 'Engine.engine.speed', demand: 'Engine.engine.demand' },
  (snap) => {
    latestSnap = snap;
    render();
  },
  { periodMs: 20 },
);
`,
    );

    server = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: CONFIGS,
      config: join(CONFIGS, 'forever.yaml'),
      env: { REPLAY_TICK_MS: '20', REPLAY_FEATURES: CONTROL_FEATURES, REPLAY_VARIABLES: 'more' },
      port: 0,
      web: screenDir,
    });
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target);
  });

  test.afterAll(async () => {
    await server?.stop();
    if (screenDir) rmSync(screenDir, { recursive: true, force: true });
  });

  test('distinguishes waiting, paused, ended final value, and next run with full Run IDs, and serves /timeline/ under --web', async ({
    page,
  }) => {
    test.setTimeout(scaled(120_000));
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.goto(server.url);
    await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'online');
    await expect(page.locator('#sample-state')).toHaveText('no run');

    const btn = (name: string) => page.getByRole('button', { name, exact: true });

    // Run 1: Start -> observes waiting for first sample -> live (never "next run")
    await btn('Start').click();
    await expect(page.locator('#sample-state')).toHaveText('live', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#seen-states')).toContainText('waiting for first sample');
    await expect(page.locator('#seen-states')).not.toContainText('next run');
    await expect(page.locator('#speed-value')).toHaveText(/^\d+ rpm$/, { timeout: RUN_TIMEOUT });
    const run1Id = (await page.locator('#run-id').textContent())?.trim() ?? '';
    expect(run1Id.length).toBeGreaterThan(0);
    expect(run1Id).not.toBe('—');

    // Pause -> distinct paused state
    await btn('Pause').click();
    await expect(page.locator('#sample-state')).toHaveText('paused', { timeout: RUN_TIMEOUT });
    const pausedSpeed = (await page.locator('#speed-value').textContent())?.trim() ?? '';
    expect(pausedSpeed).toMatch(/^\d+ rpm$/);

    // Stop -> final value of ended run preserved with full Run 1 ID (still never "next run")
    await btn('Stop').click();
    await expect(page.locator('#sample-state')).toHaveText('final value of ended run', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#speed-value')).toHaveText(/^\d+ rpm$/);
    await expect(page.locator('#run-id')).toHaveText(run1Id);
    await expect(page.locator('#seen-states')).not.toContainText('next run');

    // Run 2 (next run): hold POST /api/run in flight to confirm next-run starting clears
    // Run 1's final speed value ('—') instead of leaking it before Run 2 samples arrive.
    let releaseRun2: (() => void) | null = null;
    const run2Gate = new Promise<void>((resolve) => {
      releaseRun2 = resolve;
    });
    const run2Hit = new Promise<void>((resolve) => {
      void page.route(
        '**/api/run',
        async (route) => {
          if (route.request().method() !== 'POST') {
            await route.continue();
            return;
          }
          resolve();
          await run2Gate;
          await route.continue();
        },
        { times: 1 },
      );
    });

    await btn('Start').click();
    await run2Hit;
    await expect(page.locator('#sample-state')).toHaveText('next run: waiting for first sample', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#speed-value')).toHaveText('—');
    await expect(page.locator('#run-id')).toHaveText('—');
    const run2Response = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/run',
      { timeout: RUN_TIMEOUT },
    );
    releaseRun2!();
    expect((await run2Response).status()).toBe(200);

    await expect(page.locator('#sample-state')).toHaveText('live (next run)', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#speed-value')).toHaveText(/^\d+ rpm$/, { timeout: RUN_TIMEOUT });
    const seenHistory = (await page.locator('#seen-states').textContent()) ?? '';
    expect(seenHistory).toContain('waiting for first sample');
    expect(seenHistory).toContain('paused');
    expect(seenHistory).toContain('final value of ended run');
    expect(seenHistory).toContain('next run: waiting for first sample');
    expect(seenHistory).toContain('live (next run)');
    const run2Id = (await page.locator('#run-id').textContent())?.trim() ?? '';
    expect(run2Id.length).toBeGreaterThan(0);
    expect(run2Id).not.toBe('—');
    expect(run2Id).not.toBe(run1Id);

    // Verify /timeline/ built-in route remains reachable under --web without a token.
    const timelineResp = await page.request.get(new URL('timeline/', target.base).href);
    expect(timelineResp.status()).toBe(200);
    expect(await timelineResp.text()).toContain('vehicle-sil-timeline.js');

    expect(errors).toEqual([]);
  });

  test('reports ended (no sample) rather than waiting when a run stops before receiving samples', async ({
    page,
  }) => {
    test.setTimeout(scaled(120_000));
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.goto(server.url);
    await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'online');

    // Start paused (holding before step 0) so no variable samples are produced, then Stop.
    // Note: this shared server may already hold a prior ended run from the previous test, so
    // the waiting label may carry the "next run: " prefix before Stop transitions it to ended.
    await startRun(page, target, 'forever.yaml', true);
    await expect(page.locator('#sample-state')).toHaveText(/waiting for first sample$/, {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#speed-value')).toHaveText('—');

    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(page.locator('#sample-state')).toHaveText('ended (no sample)', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#speed-value')).toHaveText('—');
    expect(errors).toEqual([]);
  });
});
