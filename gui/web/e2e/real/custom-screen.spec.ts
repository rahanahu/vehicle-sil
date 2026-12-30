// Real SIL verification of examples/gui_custom against vehicle_sil_launch + Engine/Dashboard ECUs.
// Verifies:
// - 0 ms initial hold (`holding`) is distinct from normal Pause
// - Normal Pause 10% -> 75% edit sends 0 write POSTs while editing
// - Another screen's Step does not send this screen's pending edit (discards it instead)
// - Same ManualInputs Step 10 ms sends 1 write POST, reflects 75% throttle without confusing it with
//   RPM convergence (< 2300 rpm at +10 ms), and reaches 2,300 rpm after sufficient virtual time
// - Rapid 15% -> 85% while running reaches 85% and 2,500 rpm
import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GuiServer, REPOSITORY, launchGuiServer } from '../support/gui-server';
import { RUN_TIMEOUT } from '../support/run-page';

const BUILD = join(REPOSITORY, 'build', 'gui-client');

test.describe('examples/gui_custom with real Engine/Dashboard SIL ECUs', () => {
  let server: GuiServer;

  test.beforeAll(async () => {
    const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
    const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT'];
    if (!launcher || !root) {
      throw new Error('VEHICLE_SIL_GUI_LAUNCHER and VEHICLE_SIL_GUI_E2E_ROOT are required');
    }
    for (const name of ['vehicle-sil-gui-client.mjs', 'vehicle-sil-gui-ui.mjs']) {
      if (!existsSync(join(BUILD, name))) {
        throw new Error(
          `${join(BUILD, name)} is missing: run npm run build:client in gui/web first`,
        );
      }
    }
    server = await launchGuiServer({
      launcher: resolve(launcher),
      root,
      config: join(root, 'forever.yaml'),
      port: 0,
      web: join(REPOSITORY, 'examples', 'gui_custom'),
    });
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  test('pause 10%->75%, 10 ms step reflection vs 2,300 rpm convergence, other-screen step isolation, and rapid 15%->85%', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    const writePosts: { writes?: Record<string, Record<string, unknown>> }[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/write')) {
        writePosts.push(req.postDataJSON() as { writes?: Record<string, Record<string, unknown>> });
      }
    });

    await page.goto(server.url);
    await expect(page.locator('#link-state')).toHaveText('online', { timeout: RUN_TIMEOUT });

    // 1. Start paused at 0 ms: initial hold (`holding` / `waiting`) is distinct from normal pause.
    await page.locator('#btn-start-paused').click();
    await expect(page.locator('#run-state')).toHaveText('paused', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-state')).toContainText(/^(holding|waiting) ·/, {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#rpm-value')).toHaveText('—');

    // Step 100 ms twice after setting throttle to 10 % so Engine settles at 1,000 rpm (800 + 10*20)
    // and we are at a normal pause (holding === false, t >= 200 ms).
    const numeric = page.locator('#throttle-input');
    await expect(numeric).toBeEnabled({ timeout: RUN_TIMEOUT });
    await numeric.fill('10');
    await page.locator('#throttle-apply').click();
    await page.locator('#btn-step-100').click();
    await expect(page.locator('#sim-clock')).toHaveText('100 ms', { timeout: RUN_TIMEOUT });
    await page.locator('#btn-step-100').click();
    await expect(page.locator('#sim-clock')).toHaveText('200 ms', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-state')).toContainText('paused ·', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#throttle-measured')).toHaveText('10 %', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-value')).toHaveText('1000 rpm', { timeout: RUN_TIMEOUT });

    // 2. Normal Pause 10% -> 75%: 0 write POSTs during edit.
    const writesAtPause = writePosts.length;
    await page.locator('#preset-75').click();
    await expect(page.locator('#draft-status')).toContainText('unsent 75 %');
    expect(writePosts.length).toBe(writesAtPause);

    // 3. Independent Step from another client does NOT send this screen's pending 75 % edit.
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
    await expect(page.locator('#sim-clock')).toHaveText('210 ms', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#draft-status')).toContainText('discarded', {
      timeout: RUN_TIMEOUT,
    });
    await expect(page.locator('#throttle-measured')).toHaveText('10 %', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-value')).toHaveText('1000 rpm', { timeout: RUN_TIMEOUT });
    expect(writePosts.length).toBe(writesAtPause);

    // 4. Re-edit 10% -> 75% (still 0 write POSTs), then Step 10 ms on the SAME ManualInputs:
    //    exactly 1 write POST; throttle becomes 75% while RPM is only 1,050 rpm (not yet 2,300 rpm).
    await page.locator('#preset-75').click();
    await expect(page.locator('#draft-status')).toContainText('unsent 75 %');
    expect(writePosts.length).toBe(writesAtPause);

    await page.locator('#btn-step-10').click();
    await expect(page.locator('#sim-clock')).toHaveText('220 ms', { timeout: RUN_TIMEOUT });
    expect(writePosts.length).toBe(writesAtPause + 1);
    expect(writePosts.at(-1)?.writes?.['Engine']?.['engine.throttle']).toBe(75);
    await expect(page.locator('#throttle-measured')).toHaveText('75 %', { timeout: RUN_TIMEOUT });
    // 10 ms step reflects throttle=75% and advances speed by one 50 rpm step (1000 -> 1050 rpm).
    await expect(page.locator('#rpm-value')).toHaveText('1050 rpm', { timeout: RUN_TIMEOUT });

    // 5. Advance sufficient virtual time (3 x 100 ms = +300 ms, 30 steps > 25 needed): reaches 2,300 rpm.
    for (const expectedMs of ['320 ms', '420 ms', '520 ms']) {
      await page.locator('#btn-step-100').click();
      await expect(page.locator('#sim-clock')).toHaveText(expectedMs, { timeout: RUN_TIMEOUT });
    }
    await expect(page.locator('#rpm-value')).toHaveText('2300 rpm', { timeout: RUN_TIMEOUT });

    // 6. Resume and rapidly operate 15% -> 85%: ends at 85% and converges to 2,500 rpm (800 + 85*20).
    await page.locator('#btn-resume').click();
    await expect(page.locator('#run-state')).toHaveText('running', { timeout: RUN_TIMEOUT });
    await page.locator('#preset-15').click();
    await page.locator('#preset-85').click();
    await expect(page.locator('#throttle-measured')).toHaveText('85 %', { timeout: RUN_TIMEOUT });
    await expect(page.locator('#rpm-value')).toHaveText('2500 rpm', { timeout: RUN_TIMEOUT });

    await page.locator('#btn-stop').click();
    await expect(page.locator('#run-state')).toHaveText('ended', { timeout: RUN_TIMEOUT });
    expect(errors).toEqual([]);
  });
});
