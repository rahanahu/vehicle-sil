import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchGuiServer } from '../support/gui-server';
import { choose, press, result, start, stopButton } from '../support/run-page';
import { scaled } from '../support/timeouts';

const channel = (page: Page) => page.getByTestId('direct-channel').filter({ hasText: 'virtual:1' });
const panel = (page: Page) => page.locator('app-direct-panel');

test('vehicle-free direct selection, two screens, Run stop and exact stop-all', async ({
  page,
  context,
}) => {
  test.setTimeout(scaled(150000));
  const launcher = resolve(process.env['VEHICLE_SIL_GUI_LAUNCHER']!);
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT']!;
  const build = resolve(launcher, '../../..');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const sil = join(build, 'examples/diagnostic/vehicle_sil_diagnostic' + suffix);
  const direct = join(build, 'tests/vector_xl/vehicle_sil_diagnostic_xl_on_fake' + suffix);
  const bridge = join(build, 'tests/vector_xl/vehicle_sil_vector_xl_bridge_on_fake' + suffix);
  test.skip(
    ![sil, direct, bridge].every((p) => existsSync(p)),
    'needs the built diagnostic and Fake XL pair',
  );
  const file = 'direct-' + randomUUID() + '.yaml';
  writeFileSync(
    join(root, file),
    'vehicle_sil_peer: 1\nname: Diag\ncommand: [' + JSON.stringify(sil) + ']\n',
  );
  const server = await launchGuiServer({
    root,
    launcher,
    port: 0,
    args: ['--direct-xl', file, sil, direct, bridge],
    env: { VEHICLE_SIL_FAKE_DEVICE_SCOPE: randomUUID() },
  });
  const second = await context.newPage();
  const prepare = async (p: Page) => {
    await p.getByTestId('direct-prepare').click();
    await expect(channel(p)).toBeEnabled({ timeout: scaled(25000) });
  };
  const connect = async (p: Page) => {
    const response = p.waitForResponse((r) => r.url().endsWith('/api/direct/start'));
    await channel(p).click();
    return (await response).status();
  };
  try {
    for (const p of [page, second]) {
      await p.goto(server.url);
      await p.getByTestId('direct-panel').click();
    }
    await prepare(page);
    await panel(page).getByRole('button', { name: '取消', exact: true }).click();
    await expect(channel(page)).toHaveCount(0);
    await prepare(page);
    await prepare(second);
    expect(await connect(page)).toBe(200);
    expect(await connect(second)).toBe(409);
    await expect(panel(second)).toContainText('D1 · Diag');
    await choose(page, 'forever.yaml');
    const id = await start(page);
    await press(stopButton(page));
    await expect(result(page, id)).toContainText('操作で停止');
    await expect(panel(page)).toContainText('D1 · Diag');
    const next = await start(page);
    await expect(panel(page)).toContainText('Run ' + next);
    const both = page.getByTestId('direct-stop-all');
    const batch = page.waitForRequest((r) => r.url().endsWith('/api/direct/stop-all'));
    await both.click();
    expect((await batch).postDataJSON().targets).toEqual(['D1']);
    await expect(result(page, next)).toContainText('操作で停止');
    await expect(panel(page)).toContainText('回収済み');
    await prepare(page);
    expect(await connect(page)).toBe(200);
    await expect(panel(page)).toContainText('D2 · Diag');
    // Hold the other screen's stale stop across a replacement. A 409 must not retry.
    await expect(panel(second)).toContainText('D2 · Diag');
    const old = await second.request.get(new URL('api/direct', server.url).href, {
      headers: { Authorization: 'Bearer ' + server.token },
    });
    expect((await old.json()).targets[0].target).toBe('D2');
    await second.route('**/api/direct', (route) => route.fulfill({ response: old }));
    await both.click();
    await expect(panel(page)).not.toContainText('D2 · Diag');
    await prepare(page);
    expect(await connect(page)).toBe(200);
    await expect(panel(page)).toContainText('D3 · Diag');
    const rejected = second.waitForResponse((r) => r.url().endsWith('/api/direct/stop-all'));
    await second.getByTestId('direct-stop-all').click();
    expect((await rejected).status()).toBe(409);
    await expect(panel(second)).toContainText('拒否 · selection-stale');
    await second.unroute('**/api/direct');
    await expect(panel(second)).toContainText('D3 · Diag');
    // A lost reply must not be retried. Run stop proceeds independently.
    let requests = 0;
    await page.route('**/api/direct/stop-all', (route) => {
      requests++;
      return route.abort();
    });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve));
    await page.route('**/api/stop-session', async (route) => {
      await held;
      await route.continue();
    });
    const last = await start(page);
    await expect(panel(page)).toContainText('Run ' + last);
    await both.click();
    try {
      await expect(panel(page)).toContainText('送達不明');
      await expect(page.getByTestId('direct-prepare')).toBeDisabled();
      await expect(both).toBeDisabled();
    } finally {
      resume();
    }
    await expect(result(page, last)).toContainText('操作で停止');
    expect(requests).toBe(1);
    await page.unroute('**/api/stop-session');
    await page.unroute('**/api/direct/stop-all');
    // Conversely, a refused Run stop cannot block the direct child from being reaped.
    const alive = await start(page);
    await expect(panel(page)).toContainText('Run ' + alive);
    await page.route('**/api/stop-session', (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: { code: 'session-changed', message: 'changed', detail: { mutated: false } },
        },
      }),
    );
    await both.click();
    await expect(panel(page)).toContainText('拒否');
    await expect(panel(page)).toContainText('D3 · sent · 回収済み');
    await expect(panel(second)).not.toContainText('D3 · Diag');
    await page.unroute('**/api/stop-session');
    await press(stopButton(page));
    await expect(result(page, alive)).toContainText('操作で停止');
  } finally {
    await second.close();
    await server.stop();
    unlinkSync(join(root, file));
  }
});

test('SDK on-demand direct diagnostics without Run, zero polling, survives Run stop, and stale refusal', async ({
  page,
  context,
}) => {
  test.setTimeout(scaled(150000));
  const launcher = resolve(process.env['VEHICLE_SIL_GUI_LAUNCHER']!);
  const root = process.env['VEHICLE_SIL_GUI_E2E_ROOT']!;
  const build = resolve(launcher, '../../..');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const sil = join(build, 'examples/diagnostic/vehicle_sil_diagnostic' + suffix);
  const direct = join(build, 'tests/vector_xl/vehicle_sil_diagnostic_xl_on_fake' + suffix);
  const bridge = join(build, 'tests/vector_xl/vehicle_sil_vector_xl_bridge_on_fake' + suffix);
  test.skip(
    ![sil, direct, bridge].every((p) => existsSync(p)),
    'needs the built diagnostic and Fake XL pair',
  );
  const file = 'direct-sdk-' + randomUUID() + '.yaml';
  writeFileSync(
    join(root, file),
    'vehicle_sil_peer: 1\nname: Diag\ncommand: [' + JSON.stringify(sil) + ']\n',
  );
  const server = await launchGuiServer({
    root,
    launcher,
    port: 0,
    args: ['--direct-xl', file, sil, direct, bridge],
    env: { VEHICLE_SIL_FAKE_DEVICE_SCOPE: randomUUID() },
  });
  const base = new URL('/', server.url).href;
  const second = await context.newPage();
  let statusGets = 0;
  let stopPosts = 0;
  const countReq = (req: { method(): string; url(): string }) => {
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'GET' && pathname.endsWith('/api/direct')) statusGets++;
    if (req.method() === 'POST' && pathname.endsWith('/api/direct/stop-all')) stopPosts++;
  };
  page.on('request', countReq);
  try {
    await page.goto(server.url);
    await second.goto(server.url);

    // 1) Open -> prepare -> start -> zero polling while open -> survive normal Run stop -> stopAll -> re-acquire
    const phase1 = await page.evaluate(
      async ({ base, token }) => {
        const [{ connect }, { createDirectDiagnostics }] = await Promise.all([
          import(`${base}vsil/vehicle-sil-gui-client.mjs`),
          import(`${base}vsil/vehicle-sil-gui-ui.mjs`),
        ]);
        const front = await connect({ baseUrl: base, token });
        const ctrl = createDirectDiagnostics(front);
        try {
          const opened = await ctrl.setOpen(true);
          const candidate = opened.candidates[0];
          const prep = await ctrl.prepare(candidate);
          const ch = prep.preparation.channels.find((c: { label: string }) =>
            c.label.includes('virtual:1'),
          );
          if (!ch) throw new Error('virtual:1 channel not found');
          const started = await ctrl.start(ch.id, { version: prep.preparation.version });
          const runBefore = front.status.get().run;

          // Wait 2.2s while open to prove zero background polling timers
          await new Promise((r) => setTimeout(r, 2200));

          // Start & stop a normal SIL Run; direct target must remain running
          const run = await front.run.start({}, { file: 'forever.yaml', waitUntil: 'ready' });
          await run.stop();
          await run.done();
          const afterRunStop = await ctrl.refresh();
          const survived = afterRunStop.targets.some(
            (t: { target: string; state: string }) =>
              t.target === started.target && t.state === 'running',
          );

          // Stop exact target and verify release completion
          const stopped = await ctrl.stopAll();
          const afterStop = ctrl.get();

          // Re-acquire the same channel cleanly after release
          const prep2 = await ctrl.prepare(candidate);
          const ch2 = prep2.preparation.channels.find((c: { label: string }) =>
            c.label.includes('virtual:1'),
          );
          if (!ch2 || ch2.busy) throw new Error('virtual:1 not re-acquirable after release');
          const started2 = await ctrl.start(ch2.id, { version: prep2.preparation.version });

          return {
            runBefore,
            firstTarget: started.target,
            survived,
            allDirectReleased: stopped.allDirectReleased,
            targetsAfterStop: afterStop.targets.length,
            secondTarget: started2.target,
            stalePlan: ctrl.get().stopPlan,
          };
        } finally {
          ctrl.close();
          front.close();
        }
      },
      { base, token: server.token },
    );

    expect(phase1.runBefore).toBe('none');
    expect(phase1.firstTarget).toBe('D1');
    expect(phase1.survived).toBe(true);
    expect(phase1.allDirectReleased).toBe(true);
    expect(phase1.targetsAfterStop).toBe(0);
    expect(phase1.secondTarget).toBe('D2');
    // Strictly on-demand GET /api/direct: open (1) + start D1 (1) + manual refresh (1) + stopAll (1) + start D2 (1) = 5
    expect(statusGets).toBe(5);
    expect(stopPosts).toBe(1);

    // 2) Second screen stops D2 behind page's back; stale stop from page receives 409 selection-stale with 0 retry
    const secondStopped = await second.evaluate(
      async ({ base, token }) => {
        const [{ connect }, { createDirectDiagnostics }] = await Promise.all([
          import(`${base}vsil/vehicle-sil-gui-client.mjs`),
          import(`${base}vsil/vehicle-sil-gui-ui.mjs`),
        ]);
        const front = await connect({ baseUrl: base, token });
        const ctrl = createDirectDiagnostics(front);
        try {
          await ctrl.setOpen(true);
          const out = await ctrl.stopAll();
          return out.allDirectReleased;
        } finally {
          ctrl.close();
          front.close();
        }
      },
      { base, token: server.token },
    );
    expect(secondStopped).toBe(true);

    const stopPostsBeforeStale = stopPosts;
    const staleResult = await page.evaluate(
      async ({ base, token, plan }) => {
        const { connect } = await import(`${base}vsil/vehicle-sil-gui-client.mjs`);
        const front = await connect({ baseUrl: base, token });
        try {
          await front.direct.stopAll({ instance: plan.instance, targets: plan.targets });
          return { refused: false, code: null };
        } catch (err: unknown) {
          const e = err as { code?: string; outcome?: string };
          return { refused: e.outcome === 'refused', code: e.code ?? null };
        } finally {
          front.close();
        }
      },
      { base, token: server.token, plan: phase1.stalePlan },
    );
    expect(staleResult).toEqual({ refused: true, code: 'selection-stale' });
    expect(stopPosts - stopPostsBeforeStale).toBe(1);
  } finally {
    page.off('request', countReq);
    await second.close();
    await server.stop();
    unlinkSync(join(root, file));
  }
});
