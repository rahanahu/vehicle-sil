// The starter of a screen of your own (examples/gui_starter), served as it is handed out: copied to a directory and
// served with --web, with no copy of the library next to it (the page loads the parts and the library from the
// server's vsil/, which npm run build:client builds). The replaying launcher and a fake Control Server are the other
// side, so the variables are those of the fake (the starter names those of examples/ecu_main), and the test renames
// them the way README.md tells a user to rename them for their own ECU.
// What it must do: the parts run and stop, write a variable and show it; the script of its own (main.js) shows a value,
// reports a refused operation and shows the timeline of a scenario run; the page makes one connection.
import { expect, test } from '@playwright/test';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIGS,
  REPLAY_LAUNCHER,
  GuiServer,
  REPOSITORY,
  launchGuiServer,
} from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';
import { Target, stopRun } from './support/variables-page';

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,time-commands,control-links,control-server,initial-control-v1,' +
  'scenario,timeline';
const BUILD = join(REPOSITORY, 'build', 'gui-client');
// The starter's variables, and the fake's (README.md: change the variable attributes to your own)
const RENAME: [string, string][] = [
  ['Engine.engine.throttle', 'Engine.engine.demand'],
  ['Dashboard.dashboard.engine_lost', 'Engine.engine.warning'],
];

let screen: string;

test.beforeAll(() => {
  // Not in the development server's form (e2e:dev): the starter does not use the sample screens
  test.skip(test.info().project.name !== 'static', 'only once');
  for (const name of ['vehicle-sil-gui-client.mjs', 'vehicle-sil-gui-elements.mjs']) {
    if (!existsSync(join(BUILD, name))) {
      throw new Error(`${join(BUILD, name)} is missing: run npm run build:client in gui/web first`);
    }
  }
  screen = mkdtempSync(join(tmpdir(), 'vehicle-sil-gui-starter-'));
  cpSync(join(REPOSITORY, 'examples', 'gui_starter'), screen, { recursive: true });
  for (const name of ['index.html', 'main.js']) {
    let text = readFileSync(join(screen, name), 'utf8');
    for (const [from, to] of RENAME) text = text.replaceAll(from, to);
    writeFileSync(join(screen, name), text);
  }
});

test.afterAll(() => {
  if (screen) rmSync(screen, { recursive: true, force: true });
});

async function serve(config: string, features = CONTROL_FEATURES): Promise<GuiServer> {
  return launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    config: join(CONFIGS, config),
    // more: the variables that a slider and a lamp need (engine.demand has a range; engine.warning is true above 50)
    env: { REPLAY_TICK_MS: '20', REPLAY_FEATURES: features, REPLAY_VARIABLES: 'more' },
    port: 0,
    web: screen,
  });
}

test.describe('forever.yaml with control server', () => {
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    if (!screen) return;
    server = await serve('forever.yaml');
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target);
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test('a starter opened without the token reports rejection and sends no start', async ({
    page,
  }) => {
    const isolated = await serve('forever.yaml');
    try {
      const open = new URL(isolated.url);
      open.hash = '';
      const posts: string[] = [];
      page.on('request', (req) => {
        if (req.method() === 'POST') posts.push(req.url());
      });
      await page.goto(open.href);
      await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'rejected');
      await expect(page.locator('vsil-status [role=alert]')).toHaveCount(1);
      await expect(page.locator('vsil-status [role=alert]')).toHaveText(/\S/);
      const button = page.locator('vsil-run-controls [data-action=start]');
      await expect(button).toHaveAttribute('aria-disabled', 'true');
      await expect(button).toHaveAttribute('data-reason', 'rejected');
      await button.evaluate((b) => (b as HTMLElement).click());
      await expect(page.locator('vsil-status')).toHaveAttribute('data-run', 'none');
      expect(posts.filter((u) => u.endsWith('/api/run'))).toEqual([]);
      await page.goto('about:blank');
      await page.goto(isolated.url);
      await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'online');
      await expect(button).toHaveAttribute('aria-disabled', 'false');
      await button.click();
      await expect(page.locator('vsil-status')).toHaveAttribute('data-run', 'running');
      expect(posts.filter((u) => u.endsWith('/api/run'))).toHaveLength(1);
    } finally {
      await isolated.stop();
    }
  });

  test('the starter runs, pauses, steps, resumes, stops, and keeps the in-run direct-write button honest', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    // The starter has no copy of the library: it comes from the server
    expect(readdirSync(screen).filter((name) => name.endsWith('.mjs'))).toEqual([]);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const sockets: string[] = [];
    page.on('websocket', (socket) => sockets.push(socket.url()));
    const writePosts: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/write')) writePosts.push(req.url());
    });
    await page.goto(server.url);
    const status = page.locator('vsil-status');
    await expect(status).toHaveAttribute('data-link', 'online');
    expect(new URL(page.url()).hash).toBe(''); // the token left the URL
    await expect(status).toHaveAttribute('data-run', 'none');
    // The attribute of the time part reaches its list of speeds
    await expect(page.locator('vsil-time-controls select option')).toHaveText([
      '-',
      '1×',
      '5×',
      'fastest',
    ]);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const floor = page.locator('#floor');
    const floorNote = page.locator('#floor-note');
    const floorError = page.locator('#floor-error');
    const rpmGauge = page.locator('#rpm');
    const rpmFill = page.locator('#rpm-fill');
    const rpmNeedle = page.locator('#rpm-needle');
    const rpmText = page.locator('#rpm-text');
    const rpmNote = page.locator('#rpm-note');

    // Before a run: custom gauge has no current reading (clears value, unit, fill, needle, and aria-valuenow)
    await expect(rpmGauge).toHaveAttribute('role', 'meter');
    await expect(rpmGauge).toHaveAttribute('data-current', 'false');
    await expect(rpmGauge).toHaveAttribute('data-stale', 'true');
    await expect(rpmGauge).not.toHaveAttribute('aria-valuenow', /.*/);
    await expect(rpmGauge).toHaveAttribute('aria-valuetext', 'No current reading');
    await expect(rpmText).toHaveText('—');
    await expect(rpmFill).toBeHidden();
    await expect(rpmNeedle).toBeHidden();

    // Before a run: the in-run direct-write button is visibly disabled with an honest reason and sends no write
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'not-running');
    await expect(floorNote).toBeVisible();
    await expect(floorNote).toHaveText(/Start a run/i);
    await floor.click({ force: true });
    await expect(floorError).toHaveText('');
    expect(writePosts).toHaveLength(0);

    await button('Start').click();
    await expect(status).toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });

    // (a) In-run direct write success + built-in slider/lamp/display parts
    const slider = page.locator('vsil-slider input');
    const sliderOutput = page.locator('vsil-slider output');
    const warning = page.locator('vsil-value[variable="Engine.engine.warning"]');
    await expect(slider).toBeEnabled();
    await expect(floor).toHaveAttribute('aria-disabled', 'false');
    await expect(floorNote).toBeHidden();
    await expect(warning).toHaveAttribute('data-on', 'false');
    await slider.fill('70');
    await expect(warning).toHaveAttribute('data-on', 'true');
    await slider.fill('30');
    await expect(warning).toHaveAttribute('data-on', 'false');

    // The in-run direct-write button writes 100 through the same connection, and the parts show it
    await floor.click();
    await expect(slider).toHaveValue('100');
    await expect(sliderOutput).toHaveText('100 %');
    await expect(warning).toHaveAttribute('data-on', 'true');
    await expect(floorError).toHaveText('');
    // The custom accessible gauge driven by view.current_value
    await expect(rpmText).toHaveText(/^\d+ rpm$/);
    await expect(rpmGauge).toHaveAttribute('data-current', 'true');
    await expect(rpmGauge).toHaveAttribute('data-stale', 'false');
    await expect(rpmGauge).toHaveAttribute('aria-valuenow', /^\d+$/);
    await expect(rpmGauge).toHaveAttribute('aria-valuetext', /^\d+ rpm$/);
    await expect(rpmFill).toBeVisible();
    await expect(rpmNeedle).toBeVisible();

    // (b) Paused state: direct write disables with slider guidance, preserves staged slider edit (40), sends no write
    await button('Pause').click();
    await expect(status).toHaveAttribute('data-run', 'paused', { timeout: RUN_TIMEOUT });
    // At a confirmed pause point with a sample, `current_value` stays valid while `note` explains the paused time
    await expect(rpmGauge).toHaveAttribute('data-current', 'true');
    await expect(rpmGauge).toHaveAttribute('data-stale', 'false');
    await expect(rpmGauge).toHaveAttribute('aria-valuenow', /^\d+$/);
    await expect(rpmNeedle).toBeVisible();
    await expect(rpmNote).toBeVisible();
    await expect(rpmNote).toHaveText(/\S/);
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'run-paused');
    await expect(floorNote).toBeVisible();
    await expect(floorNote).toContainText(/Paused/i);
    await expect(floorNote).toContainText(/slider/i);
    await expect(floorNote).toContainText(/Step|Resume/i);

    await slider.fill('40');
    await expect(slider).toHaveValue('40');
    await expect(sliderOutput).toHaveText('100 %'); // staged for Step / Resume, not sent yet

    const writesBeforePausedClick = writePosts.length;
    await floor.click({ force: true });
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'run-paused');
    await expect(floorError).toHaveText('');
    await expect(slider).toHaveValue('40'); // staged slider edit is preserved
    await expect(sliderOutput).toHaveText('100 %'); // 100 was not sent or queued
    expect(writePosts).toHaveLength(writesBeforePausedClick);

    // (c) Next valid operation after Step (applies staged 40) and Resume (re-enables direct write to 100)
    await button('Step').click();
    await expect(sliderOutput).toHaveText('40 %', { timeout: RUN_TIMEOUT });
    await expect(warning).toHaveAttribute('data-on', 'false');
    await expect(status).toHaveAttribute('data-run', 'paused');
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'run-paused');

    // Verify 0 rpm is preserved as a valid current reading (never confused with null/missing):
    // fake Control Server computes speed = int(demand*10 + offset) + start_ms; enqueue demand=0 and offset=-(sim_ms+10), then step 10 ms.
    await page.evaluate(async () => {
      const session = document.querySelector('vsil-session') as unknown as {
        front: {
          clock: { get(): { sim_ms: number | null } };
          enqueueVariables(writes: Record<string, number>): Promise<unknown>;
          time: { step(ms: number): Promise<unknown> };
        };
      };
      const simMs = session.front.clock.get().sim_ms;
      if (typeof simMs !== 'number') {
        throw new Error(`expected numeric sim_ms, got ${String(simMs)}`);
      }
      await session.front.enqueueVariables({
        'Engine.engine.demand': 0,
        'Engine.engine.offset': -(Math.round(simMs) + 10),
      });
      await session.front.time.step(10);
    });
    await expect(rpmText).toHaveText('0 rpm', { timeout: RUN_TIMEOUT });
    await expect(rpmGauge).toHaveAttribute('data-current', 'true');
    await expect(rpmGauge).toHaveAttribute('data-stale', 'false');
    await expect(rpmGauge).toHaveAttribute('aria-valuenow', '0');
    await expect(rpmGauge).toHaveAttribute('aria-valuetext', '0 rpm');
    await expect(rpmNeedle).toBeVisible();

    await button('Resume').click();
    await expect(status).toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });
    await expect(floor).toHaveAttribute('aria-disabled', 'false');
    await expect(floorNote).toBeHidden();
    await floor.click();
    await expect(slider).toHaveValue('100');
    await expect(sliderOutput).toHaveText('100 %');
    await expect(warning).toHaveAttribute('data-on', 'true');
    await expect(floorError).toHaveText('');

    // A part writes: the button
    await button('Cut engine from the bus').click();
    await expect(button('Cut engine from the bus')).toHaveAttribute('aria-disabled', 'true');

    await button('Stop').click();
    await expect(status).not.toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });
    await expect(slider).toBeDisabled();
    await expect(status).toHaveAttribute('data-run', 'ended');
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'not-running');
    await expect(floorError).toHaveText('');
    // On run end, view.current_value becomes null: custom gauge clears value, unit, fill, needle, and ARIA value
    await expect(rpmGauge).toHaveAttribute('data-current', 'false');
    await expect(rpmGauge).toHaveAttribute('data-stale', 'true');
    await expect(rpmGauge).not.toHaveAttribute('aria-valuenow', /.*/);
    await expect(rpmGauge).toHaveAttribute('aria-valuetext', 'No current reading');
    await expect(rpmText).toHaveText('—');
    await expect(rpmFill).toBeHidden();
    await expect(rpmNeedle).toBeHidden();
    expect(sockets).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('the direct-write button keeps errors on pause, clears on resume and stop, and pins writes across run replacement', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    const runIds: string[] = [];
    page.on('response', async (res) => {
      if (res.request().method() === 'POST' && res.url().endsWith('/api/run') && res.ok()) {
        const body = (await res.json()) as { run_id?: string };
        if (body.run_id) runIds.push(body.run_id);
      }
    });

    await page.goto(server.url);
    const status = page.locator('vsil-status');
    await expect(status).toHaveAttribute('data-link', 'online');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const floor = page.locator('#floor');
    const floorError = page.locator('#floor-error');
    const slider = page.locator('vsil-slider input');
    const sliderOutput = page.locator('vsil-slider output');

    // Run 1: inject /api/write failures; Pause keeps the error, Resume clears it, Stop clears it
    let failuresLeft = 2;
    await page.route('**/api/write', async (route) => {
      if (failuresLeft > 0 && route.request().method() === 'POST') {
        failuresLeft -= 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'internal', message: 'simulated direct write failure' },
          }),
        });
        return;
      }
      await route.continue();
    });

    await button('Start').click();
    await expect(status).toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });
    await expect(floor).toHaveAttribute('aria-disabled', 'false');
    await expect.poll(() => runIds.length).toBeGreaterThanOrEqual(1);
    await floor.click();
    await expect(floorError).toContainText('simulated direct write failure');
    await expect(sliderOutput).not.toHaveText('100 %');

    await button('Pause').click();
    await expect(status).toHaveAttribute('data-run', 'paused', { timeout: RUN_TIMEOUT });
    await expect(floorError).toContainText('simulated direct write failure');
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'run-paused');

    await button('Resume').click();
    await expect(status).toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });
    await expect(floorError).toHaveText('');
    await expect(floor).toHaveAttribute('aria-disabled', 'false');

    await floor.click();
    await expect(floorError).toContainText('simulated direct write failure');
    await expect(sliderOutput).not.toHaveText('100 %');

    await button('Stop').click();
    await expect(status).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await expect(floorError).toHaveText('');
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await page.unroute('**/api/write');

    // Run 2 -> Run 3 replacement: hold Run 2's in-flight /api/write until Run 3 is active, then fail it
    const writeTargets: (string | undefined)[] = [];
    let holdNextWrite = true;
    let resolveHeldArrived!: () => void;
    const heldArrived = new Promise<void>((resolve) => {
      resolveHeldArrived = resolve;
    });
    let releaseHeldWrite!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHeldWrite = resolve;
    });

    await page.route('**/api/write', async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as { run_id?: string };
        writeTargets.push(body?.run_id);
        if (holdNextWrite) {
          holdNextWrite = false;
          resolveHeldArrived();
          await holdGate;
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'session-changed', message: 'stale run write rejected' },
            }),
          });
          return;
        }
      }
      await route.continue();
    });

    await button('Start').click();
    await expect(status).toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });
    await expect(floor).toHaveAttribute('aria-disabled', 'false');
    await expect.poll(() => runIds.length).toBeGreaterThanOrEqual(2);
    const run2Id = runIds.at(-1);
    expect(run2Id).toBeTruthy();

    await floor.click();
    await heldArrived;
    await expect(floor).toHaveAttribute('aria-disabled', 'true');
    await expect(floor).toHaveAttribute('data-reason', 'sending');

    // Stop Run 2 and start Run 3 while Run 2's write is still in flight
    await button('Stop').click();
    await expect(status).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await button('Start').click();
    await expect(status).toHaveAttribute('data-run', 'running', { timeout: RUN_TIMEOUT });
    await expect(floor).toHaveAttribute('aria-disabled', 'false');
    await expect.poll(() => runIds.length).toBeGreaterThanOrEqual(3);
    const run3Id = runIds.at(-1);
    expect(run3Id).toBeTruthy();
    expect(run3Id).not.toBe(run2Id);

    // Release Run 2's stale write failure: Run 3 must show no stale error and still accept writes for Run 3
    releaseHeldWrite();
    await floor.click();
    await expect(slider).toHaveValue('100');
    await expect(sliderOutput).toHaveText('100 %');
    await expect(floorError).toHaveText('');
    expect(writeTargets).toEqual([run2Id, run3Id]);

    await button('Stop').click();
    await expect(status).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await page.unroute('**/api/write');
    expect(pageErrors).toEqual([]);
  });
});

test.describe('simulation.yaml scenario', () => {
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    if (!screen) return;
    server = await serve('simulation.yaml');
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target);
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test('the starter runs a scenario and shows its timeline', async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(server.url);
    await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'online');
    const timeline = page.locator('vehicle-sil-timeline');
    await expect(timeline).toBeHidden(); // no scenario run yet
    const scenario = page.locator('vsil-scenario-select select');
    await expect(scenario.locator('option', { hasText: 'fails.yaml' })).toHaveCount(1);
    await scenario.selectOption({ label: 'fails.yaml' });
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page.locator('vsil-scenario-result')).toHaveAttribute('data-status', 'failed', {
      timeout: RUN_TIMEOUT,
    });
    await expect(timeline.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
      /^Step 2 failed at [\d.]+ ms$/,
      { timeout: RUN_TIMEOUT },
    );
    await expect(timeline).toBeVisible();
    await expect(timeline.locator('#help')).toBeHidden();
    const shots = process.env['VEHICLE_SIL_GUI_SHOTS'];
    if (shots) {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: `${shots}/element-starter-light-1280.png`, fullPage: true });
    }
    expect(errors).toEqual([]);
  });
});
