// Serves examples/gui_custom with `vehicle-sil-gui --web` against the stand-in launcher and
// verifies zero-build custom HTML/CSS operation in Chromium: CSP compliance, unconnected controls,
// ordinary bindRange + ManualInputs (rapid 15%->85%, Enter without double-send + same-value re-apply,
// Pause 10%->75% with 0 writes on edit and 1 write on Step/Resume), explicit enqueue, momentary,
// recent waveform (createWaveforms), and Stop.
import { expect, test } from '@playwright/test';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

let screenDir: string;

test.beforeAll(() => {
  test.skip(test.info().project.name !== 'static', 'only once');
  for (const name of ['vehicle-sil-gui-client.mjs', 'vehicle-sil-gui-ui.mjs']) {
    if (!existsSync(join(BUILD, name))) {
      throw new Error(`${join(BUILD, name)} is missing: run npm run build:client in gui/web first`);
    }
  }
  screenDir = mkdtempSync(join(tmpdir(), 'vehicle-sil-gui-custom-'));
  cpSync(join(REPOSITORY, 'examples', 'gui_custom'), screenDir, { recursive: true });
  // Map Engine.engine.throttle -> Engine.engine.demand for the stand-in control server.
  const screenJs = join(screenDir, 'screen.js');
  writeFileSync(
    screenJs,
    readFileSync(screenJs, 'utf8').replaceAll('Engine.engine.throttle', 'Engine.engine.demand'),
  );
});

test.afterAll(() => {
  if (screenDir) rmSync(screenDir, { recursive: true, force: true });
});

async function serveCustom(config: string): Promise<GuiServer> {
  return launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    config: join(CONFIGS, config),
    env: { REPLAY_TICK_MS: '20', REPLAY_FEATURES: CONTROL_FEATURES, REPLAY_VARIABLES: 'more' },
    port: 0,
    web: screenDir,
  });
}

test.describe('examples/gui_custom served via --web', () => {
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    if (!screenDir) return;
    server = await serveCustom('forever.yaml');
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target);
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test('disables controls when opened without a valid token and sends no start', async ({
    page,
  }) => {
    const isolated = await serveCustom('forever.yaml');
    try {
      const tokenless = new URL(isolated.url);
      tokenless.hash = '';
      const runPosts: string[] = [];
      page.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith('/api/run')) runPosts.push(req.url());
      });
      await page.goto(tokenless.href);
      await expect(page.locator('#link-state')).toHaveText('rejected', { timeout: RUN_TIMEOUT });
      await expect(page.locator('#btn-start')).toBeDisabled();
      await expect(page.locator('#btn-pause')).toBeDisabled();
      await expect(page.locator('#btn-step-10')).toBeDisabled();
      await expect(page.locator('#btn-stop')).toBeDisabled();
      expect(runPosts).toEqual([]);
    } finally {
      await isolated.stop();
    }
  });

  test('runs ordinary input, pause staging, explicit enqueue, momentary, and recent waveform with zero CSP/page errors', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    const writeBodies: unknown[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/write')) {
        writeBodies.push(req.postDataJSON());
      }
    });

    await page.goto(server.url);
    await expect(page.locator('#link-state')).toHaveText('online', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#btn-start')).toBeEnabled();
    await expect(page.locator('#btn-stop')).toBeDisabled();

    // Start running
    await page.locator('#btn-start').click();
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#throttle-slider')).toBeEnabled({ timeout: RUN_TIMEOUT });

    // Rapid 15% -> 85% via bindRange slider ends at 85%
    const slider = page.locator('#throttle-slider');
    await slider.evaluate((el: HTMLInputElement) => {
      el.value = '15';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.value = '85';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('#throttle-measured')).toHaveText(/^85\b/, { timeout: RUN_TIMEOUT });

    // Rapid 15% -> 85% via presets also ends at 85%
    await page.locator('#preset-15').click();
    await page.locator('#preset-85').click();
    await expect(page.locator('#throttle-measured')).toHaveText(/^85\b/, { timeout: RUN_TIMEOUT });

    // Numeric form Enter does not double-send, Esc cancels without sending, and intentional same-value re-apply sends once more
    const countBeforeEnter = writeBodies.length;
    const numeric = page.locator('#throttle-input');
    await numeric.fill('85');
    await numeric.press('Enter');
    await numeric.blur();
    await expect.poll(() => writeBodies.length).toBe(countBeforeEnter + 1);
    await numeric.fill('42');
    await numeric.press('Escape');
    await expect(numeric).toHaveValue('85');
    expect(writeBodies.length).toBe(countBeforeEnter + 1);
    await page.locator('#throttle-apply').click();
    await expect.poll(() => writeBodies.length).toBe(countBeforeEnter + 2);

    // Pause -> edit 10% -> 75%: 0 write POSTs during edit, external Step discards draft with notification
    await page.locator('#btn-pause').click();
    await expect(page.locator('#run-state')).toHaveText('paused', { timeout: RUN_TIMEOUT });
    const countAtPause = writeBodies.length;
    await numeric.fill('10');
    await page.locator('#throttle-apply').click();
    await page.locator('#preset-75').click();
    await expect(page.locator('#draft-status')).toContainText('unsent 75 %');
    expect(writeBodies.length).toBe(countAtPause);

    const origin = new URL('/', server.url).origin;
    const sessionRes = await page.request.get(`${origin}/api/session`, {
      headers: { Authorization: `Bearer ${server.token}` },
    });
    const sessionJson = (await sessionRes.json()) as {
      instance: string;
      session: { id: string; launcher_state: { time_epoch: number } };
    };
    const extStepRes = await page.request.post(`${origin}/api/time`, {
      headers: {
        Authorization: `Bearer ${server.token}`,
        Origin: origin,
        'Content-Type': 'application/json',
      },
      data: {
        instance: sessionJson.instance,
        run_id: sessionJson.session.id,
        command: 'step',
        ms: 10,
        id: 999,
        if_time_epoch: sessionJson.session.launcher_state.time_epoch,
      },
    });
    expect(extStepRes.ok()).toBe(true);
    await expect(page.locator('#draft-status')).toContainText('discarded', {
      timeout: RUN_TIMEOUT,
    });
    expect(writeBodies.length).toBe(countAtPause);

    // Re-edit 10% -> 75% and Step on THIS screen's ManualInputs: 1 write POST
    await numeric.fill('10');
    await page.locator('#throttle-apply').click();
    await page.locator('#preset-75').click();
    await expect(page.locator('#draft-status')).toContainText('unsent 75 %');
    expect(writeBodies.length).toBe(countAtPause);

    await page.locator('#btn-step-100').click();
    await expect.poll(() => writeBodies.length, { timeout: RUN_TIMEOUT }).toBe(countAtPause + 1);
    await expect(page.locator('#throttle-measured')).toHaveText(/^75\b/, { timeout: RUN_TIMEOUT });

    // Pause -> edit 10% -> 75% via bindRange slider, then Resume: 0 write POSTs during edit, 1 write POST on Resume
    const countBeforeResumeEdit = writeBodies.length;
    await slider.evaluate((el: HTMLInputElement) => {
      el.value = '10';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.value = '75';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('#draft-status')).toContainText('unsent 75 %');
    expect(writeBodies.length).toBe(countBeforeResumeEdit);

    // Explicit immediate enqueue while paused shows queued #seq (not applied)
    await page.locator('#btn-enqueue-50').click();
    await expect(page.locator('#explicit-status')).toContainText(/queued #\d+/, {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#explicit-status')).not.toContainText(/applied #\d+/);

    // Resume flushes the paused 75% draft in one write POST
    const countBeforeResume = writeBodies.length;
    await page.locator('#btn-resume').click();
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });
    await expect
      .poll(() => writeBodies.length, { timeout: RUN_TIMEOUT })
      .toBe(countBeforeResume + 1);

    // Momentary pointer + Space keyboard hold/release (and Space on another button does not trigger momentary)
    const mom = page.locator('#btn-momentary');
    await mom.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
    await expect(page.locator('#momentary-status')).toContainText('pressed');
    await mom.dispatchEvent('pointerup', { button: 0, pointerId: 1 });
    await expect(page.locator('#momentary-status')).toContainText('released');

    await mom.focus();
    await page.keyboard.down('Space');
    await expect(page.locator('#momentary-status')).toContainText('pressed');
    await page.keyboard.up('Space');
    await expect(page.locator('#momentary-status')).toContainText('released');

    // Space on another button (Pause) must not misfire momentary 80%
    const countBeforeSpacePause = writeBodies.length;
    await page.locator('#btn-pause').focus();
    await page.keyboard.press('Space');
    await expect(page.locator('#run-state')).toHaveText('paused', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#momentary-status')).toHaveText('released');
    expect(writeBodies.length).toBe(countBeforeSpacePause);

    await expect(page.locator('#wave-meta')).toContainText(/^[1-9]\d* pts/, {
      timeout: RUN_TIMEOUT,
    });

    // Stop cleanly and verify ended state and explicit-status reset
    await page.locator('#btn-stop').click();
    await expect(page.locator('#run-state')).toHaveText('ended', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-state')).toContainText(/^ended ·/);
    await expect(page.locator('#rpm-value')).toHaveText('—');
    await expect(page.locator('#explicit-status')).toHaveText('idle');

    // Start paused again and verify no stale value lingers from the previous run
    await page.locator('#btn-start-paused').click();
    await expect(page.locator('#run-state')).toHaveText('paused', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-value')).toHaveText('—');
    await expect(page.locator('#throttle-measured')).toHaveText('—');
    await expect(page.locator('#throttle-input')).toHaveValue('');
    await page.locator('#btn-stop').click();
    await expect(page.locator('#run-state')).toHaveText('ended', { timeout: RUN_TIMEOUT });
    expect(errors).toEqual([]);
  });

  test('recovers active-run control after mid-run page reload without accidental start or writes', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    const runPosts: string[] = [];
    const writePosts: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/run')) runPosts.push(req.url());
      if (req.method() === 'POST' && req.url().endsWith('/api/write')) writePosts.push(req.url());
    });

    await page.goto(server.url);
    await expect(page.locator('#link-state')).toHaveText('online', { timeout: RUN_TIMEOUT });

    // Start a run, confirm live readings + waveform segments, then reload mid-run.
    await page.locator('#btn-start').click();
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });
    await page.locator('#preset-75').click();
    await expect(page.locator('#throttle-measured')).toHaveText(/^75\b/, { timeout: RUN_TIMEOUT });
    await expect(page.locator('#wave-meta')).toContainText(/^[1-9]\d* pts · [1-9]\d* segs/, {
      timeout: RUN_TIMEOUT,
    });

    const runsBeforeReload = runPosts.length;
    const writesBeforeReload = writePosts.length;

    await page.reload();

    // After reload: token from sessionStorage reconnects, controls recover with 0 new starts/writes.
    await expect(page.locator('#link-state')).toHaveText('online', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#throttle-measured')).toHaveText(/^75\b/, { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-value')).toHaveText(/^\d+ rpm$/, { timeout: RUN_TIMEOUT });
    await expect(page.locator('#btn-start')).toBeDisabled();
    await expect(page.locator('#btn-pause')).toBeEnabled();
    await expect(page.locator('#btn-stop')).toBeEnabled();
    expect(runPosts).toHaveLength(runsBeforeReload);
    expect(writePosts).toHaveLength(writesBeforeReload);

    // Pause, stage a throttle edit, Step, Resume, and Stop all work cleanly after reload.
    await page.locator('#btn-pause').click();
    await expect(page.locator('#run-state')).toHaveText('paused', { timeout: RUN_TIMEOUT });
    await page.locator('#preset-15').click();
    await expect(page.locator('#draft-status')).toContainText('unsent 15 %');
    expect(writePosts).toHaveLength(writesBeforeReload);

    await page.locator('#btn-step-100').click();
    await expect(page.locator('#throttle-measured')).toHaveText(/^15\b/, { timeout: RUN_TIMEOUT });
    expect(writePosts).toHaveLength(writesBeforeReload + 1);

    await page.locator('#btn-resume').click();
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });

    await page.locator('#btn-stop').click();
    await expect(page.locator('#run-state')).toHaveText('ended', { timeout: RUN_TIMEOUT });
    expect(runPosts).toHaveLength(runsBeforeReload);
    expect(errors).toEqual([]);
  });
});
