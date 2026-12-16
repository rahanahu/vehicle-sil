// Real-browser Playwright Chromium E2E for the unmodified approved Screen A (`screen-a-wc.{html,ts}`).
// Serves `elements-screen-a/screen-a-wc.html` verbatim and compiles `elements-screen-a/screen-a-wc.ts`
// without modification, loading the real built `/vsil/vehicle-sil-gui-elements.mjs` and
// `/vsil/vehicle-sil-elements.css` bundles from `build/gui-client/`.
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MockGuiServer } from './support/mock-gui-server';

const SCREEN_A_DIR = join(__dirname, 'elements-screen-a');
const SCREEN_A_HTML = readFileSync(join(SCREEN_A_DIR, 'screen-a-wc.html'), 'utf-8');
const SCREEN_A_TS_PATH = join(SCREEN_A_DIR, 'screen-a-wc.ts');

let compiledScreenAJs = '';

test.beforeAll(async () => {
  test.skip(test.info().project.name !== 'static', 'only once');
  const result = await build({
    entryPoints: [SCREEN_A_TS_PATH],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    plugins: [
      {
        name: 'vsil-server-bundles',
        setup(b) {
          b.onResolve({ filter: /^@vehicle-sil\/gui-client\/elements$/ }, () => ({
            path: '/vsil/vehicle-sil-gui-elements.mjs',
            external: true,
          }));
          b.onResolve({ filter: /^@vehicle-sil\/gui-client\/elements\.css$/ }, () => ({
            path: 'vsil-css-noop',
            namespace: 'vsil-noop',
          }));
          b.onLoad({ filter: /.*/, namespace: 'vsil-noop' }, () => ({
            contents: '',
            loader: 'js',
          }));
        },
      },
    ],
  });
  compiledScreenAJs = result.outputFiles[0]!.text;
});

test.describe('Unmodified approved Screen A (screen-a-wc.html + screen-a-wc.ts)', () => {
  let server: MockGuiServer;

  test.beforeEach(async () => {
    server = new MockGuiServer({
      routes: {
        '/': { contentType: 'text/html; charset=utf-8', body: SCREEN_A_HTML },
        '/screen-a-wc.js': {
          contentType: 'text/javascript; charset=utf-8',
          body: compiledScreenAJs,
        },
        '/dynamic': {
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/vsil/vehicle-sil-elements.css" />
  </head>
  <body>
    <div id="host"></div>
    <script type="module">
      import { mountScreenAWebComponents } from './screen-a-wc.js';
      window.__unmountScreenA = mountScreenAWebComponents(document.getElementById('host'));
    </script>
  </body>
</html>`,
        },
      },
    });
    await server.start();
  });

  test.afterEach(async () => {
    await server.stop();
  });

  test('runs full Screen A flow: config select, start-paused, slider commit-on="input" coalesced queued->step->applied, multi-ECU meters & disconnect stale, WS reconnect, stop, and session cleanup', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await page.goto(server.urlFor('/'));

    const status = page.locator('vsil-status');
    const configSelect = page.locator('vsil-config-select select');
    const runControls = page.locator('vsil-run-controls');
    const timeControls = page.locator('vsil-time-controls');
    const sliderEl = page.locator('vsil-slider');
    const sliderInput = sliderEl.locator('input[type="range"]');
    const engineMeter = page.locator('vsil-meter[variable="Engine.engine.speed"]');
    const dashMeter = page.locator('vsil-meter[variable="Dashboard.dashboard.engine_speed"]');

    await expect(status).toHaveAttribute('data-link', 'online');
    await expect(status).toHaveAttribute('data-run', 'none');
    expect(server.totalWsConnections).toBe(1);

    // 1. Config selection updates start intent; Start sends start_paused + record_can.
    await expect(configSelect.locator('option')).toHaveCount(2);
    await configSelect.selectOption('bench_alt.yaml');
    await runControls.locator('button').first().click();

    await expect(status).toHaveAttribute('data-run', 'paused');
    expect(server.recordedRuns).toHaveLength(1);
    expect(server.recordedRuns[0]).toMatchObject({
      file: 'bench_alt.yaml',
      start_paused: true,
      record_can: true,
    });
    await expect(sliderInput).toBeEnabled();
    await expect(engineMeter.locator('output')).toHaveText('800 rpm');
    await expect(dashMeter.locator('output')).toHaveText('800 rpm');
    await expect(engineMeter).toHaveAttribute('data-stale', 'false');
    await expect(dashMeter).toHaveAttribute('data-stale', 'false');

    // 2. Real mouse drag on commit-on="input" slider while paused: coalesces in-flight writes and enters 'queued' (never 'run-paused' error).
    server.holdWrites = true;
    const box = (await sliderInput.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, y);
    const firstHeld = await server.waitForHeldWrite();
    // Move through intermediate positions while first write is in flight -> must coalesce into latest only!
    await page.mouse.move(box.x + box.width * 0.65, y);
    await page.mouse.move(box.x + box.width * 0.85, y);
    await page.mouse.up();

    await expect(sliderEl).toHaveAttribute('data-write-status', 'sending');
    firstHeld.accept(1, false);
    const secondHeld = await server.waitForHeldWrite();
    server.holdWrites = false;
    secondHeld.accept(2, false);

    // Only 2 HTTP writes (first + coalesced latest), and while paused status is 'queued' (not failed/not-applied).
    expect(server.recordedWrites).toHaveLength(2);
    await expect(sliderEl).toHaveAttribute('data-write-status', 'queued');
    const finalThrottle = Number(secondHeld.record.body.writes['Engine']?.['engine.throttle'] ?? 0);
    expect(finalThrottle).toBeGreaterThan(60);

    // 3. Step 10 ms via <vsil-time-controls> applies queued writes and updates both <vsil-meter>s.
    const stepBtn = timeControls.getByRole('button', { name: 'Step', exact: true });
    await expect(stepBtn).toHaveAttribute('aria-disabled', 'false');
    await stepBtn.click();
    await expect.poll(() => server.recordedTimes.length).toBeGreaterThanOrEqual(1);
    await expect(sliderEl).toHaveAttribute('data-write-status', 'applied');
    const expectedSpeed = Math.round(600 + finalThrottle * 30);
    await expect(engineMeter.locator('output')).toHaveText(`${expectedSpeed} rpm`);
    await expect(dashMeter.locator('output')).toHaveText(`${expectedSpeed} rpm`);

    // 4. Dashboard ECU disconnect marks Dashboard meter stale with explicit reason, leaving Engine meter live.
    server.setPeerConnected('Dashboard', false);
    await expect(dashMeter).toHaveAttribute('data-stale', 'true');
    await expect(dashMeter.locator('.vsil-note')).toBeVisible();
    await expect(engineMeter).toHaveAttribute('data-stale', 'false');

    // 5. WebSocket disconnect + automatic reconnect restores online status cleanly.
    server.dropWebSockets();
    await expect(status).toHaveAttribute('data-link', 'online');
    await expect(status).toHaveAttribute('data-run', 'paused');

    // 6. Stop run disables slider.
    await runControls.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(status).toHaveAttribute('data-run', 'ended');
    await expect(sliderInput).toBeDisabled();

    // 7. Removing <vsil-session> closes its owned Front and WebSocket cleanly.
    await page.evaluate(() => {
      document.getElementById('ecu-operator-session')?.remove();
    });
    await server.waitForZeroSockets();
    expect(errors).toEqual([]);
  });

  test('mountScreenAWebComponents() dynamically mounts and cleanly closes its session on unmount', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await page.goto(server.urlFor('/dynamic'));
    await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'online');
    expect(server.totalWsConnections).toBe(1);

    await page.evaluate(() => {
      (window as unknown as { __unmountScreenA: () => void }).__unmountScreenA();
    });
    await server.waitForZeroSockets();
    expect(errors).toEqual([]);
  });
});
