import { expect, test, type Locator, type Page } from '@playwright/test';
import { openMockAngular } from './support/mock-angular';
import { MockGuiServer } from './support/mock-gui-server';

type Input = 'mouse' | 'Space';

async function hold(page: Page, button: Locator, input: Input): Promise<() => Promise<void>> {
  if (input === 'Space') {
    await button.focus();
    await page.keyboard.down('Space');
    return () => page.keyboard.up('Space');
  }
  await button.hover();
  await page.mouse.down();
  return () => page.mouse.up();
}

function postBodies(page: Page, endpoint: string): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === endpoint) {
      bodies.push(request.postDataJSON());
    }
  });
  return bodies;
}

async function finishInput(page: Page, release: () => Promise<void>): Promise<void> {
  await release();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
}

function checkPasses(server: MockGuiServer): void {
  server.routes.set('/api/check', {
    contentType: 'application/json',
    body: JSON.stringify({
      check: {
        vehicle_sil_check: 2,
        file: 'engine_dashboard.yaml',
        result: 'passed',
        errors: 0,
        warnings: 0,
        notes: 0,
        stop_at_ms: null,
        scenario: null,
        findings: [],
        participants: [],
        networks: [],
      },
    }),
  });
}

interface HelloFixture {
  type: 'hello';
  allowed: Record<string, unknown>;
  session: {
    id: string;
    allowed: Record<string, unknown>;
    launcher: Record<string, unknown>;
    launcher_state: Record<string, unknown>;
  } | null;
}

async function mapHello(page: Page, project: (hello: HelloFixture) => HelloFixture): Promise<void> {
  await page.routeWebSocket('**/ws', (route) => {
    const server = route.connectToServer();
    server.onMessage((data) => {
      const message = JSON.parse(data.toString()) as HelloFixture;
      route.send(message.type === 'hello' ? JSON.stringify(project(message)) : data);
    });
  });
}

test.describe('Angular desktop run actions', () => {
  let server: MockGuiServer;

  test.beforeEach(() => {
    test.skip(test.info().project.name !== 'static', 'uses the built Angular screen');
  });

  test.afterEach(async () => {
    await server?.stop();
  });

  for (const action of ['stop', 'pause'] as const) {
    for (const input of ['mouse', 'Space'] as const) {
      for (const boundary of ['run', 'instance'] as const) {
        test(`${action} discards held ${input} across a different ${boundary}`, async ({
          page,
        }) => {
          server = new MockGuiServer({ initialRun: { runId: '1' } });
          await server.start();
          const bodies = postBodies(page, action === 'stop' ? '/api/stop-session' : '/api/time');
          await openMockAngular(page, server);
          const button = page.getByTestId('control-bar').getByTestId(action);
          await expect(button).toBeEnabled();
          const release = await hold(page, button, input);
          const target =
            boundary === 'run'
              ? { runId: '2', instance: 'inst-a' }
              : { runId: '1', instance: 'inst-b' };
          server.switchTarget({ ...target, simMs: 321 });
          await expect(page.getByTestId('control-bar')).toContainText('0.321');
          await expect(button).toBeEnabled();
          await finishInput(page, release);
          expect(bodies).toEqual([]);

          if (input === 'Space') await button.press('Space');
          else await button.click();
          await expect
            .poll(() => bodies)
            .toEqual([
              expect.objectContaining({
                instance: target.instance,
                run_id: target.runId,
                ...(action === 'pause' ? { command: 'pause' } : {}),
              }),
            ]);
        });
      }
    }
  }

  test('a current mouse click and an older held Space cannot Pause twice', async ({ page }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    const bodies = postBodies(page, '/api/time');
    await openMockAngular(page, server);
    const pause = page.getByTestId('control-bar').getByTestId('pause');
    await expect(pause).toBeEnabled();
    const release = await hold(page, pause, 'Space');

    server.switchTarget({ runId: '2', simMs: 321 });
    await expect(page.getByTestId('control-bar')).toContainText('0.321');
    await pause.click();
    await finishInput(page, release);
    await expect
      .poll(() => bodies)
      .toEqual([expect.objectContaining({ command: 'pause', instance: 'inst-a', run_id: '2' })]);

    const resume = page.getByTestId('control-bar').getByTestId('resume');
    await expect(resume).toBeEnabled();
    await resume.press('Space');
    await expect
      .poll(() => bodies)
      .toEqual([
        expect.objectContaining({ command: 'pause', instance: 'inst-a', run_id: '2' }),
        expect.objectContaining({ command: 'resume', instance: 'inst-a', run_id: '2' }),
      ]);
  });

  for (const firstButton of ['left', 'right'] as const) {
    const secondButton = firstButton === 'left' ? 'right' : 'left';
    test(`a ${firstButton} then ${secondButton} mouse chord cannot Pause a new run`, async ({
      page,
    }) => {
      server = new MockGuiServer({ initialRun: { runId: '1' } });
      await server.start();
      const bodies = postBodies(page, '/api/time');
      await openMockAngular(page, server);
      const pause = page.getByTestId('control-bar').getByTestId('pause');
      await expect(pause).toBeEnabled();
      await pause.evaluate((button) =>
        button.addEventListener('contextmenu', (event) => event.preventDefault()),
      );
      await pause.hover();
      await page.mouse.down({ button: firstButton });
      await page.mouse.down({ button: secondButton });
      server.switchTarget({ runId: '2', simMs: 321 });
      await expect(page.getByTestId('control-bar')).toContainText('0.321');
      await finishInput(page, async () => {
        await page.mouse.up({ button: 'left' });
        await page.mouse.up({ button: 'right' });
      });
      expect(bodies).toEqual([]);

      await pause.click();
      await expect
        .poll(() => bodies)
        .toEqual([expect.objectContaining({ command: 'pause', instance: 'inst-a', run_id: '2' })]);
    });
  }

  for (const boundary of ['run', 'instance'] as const) {
    test(`the mock rejects a time command targeting a replaced ${boundary}`, async ({
      request,
    }) => {
      server = new MockGuiServer({ initialRun: { runId: '1' } });
      await server.start();
      const target =
        boundary === 'run'
          ? { runId: '2', instance: 'inst-a' }
          : { runId: '1', instance: 'inst-b' };
      server.switchTarget(target);
      const rev = server.rev;
      const response = await request.post(`${server.baseUrl}/api/time`, {
        data: { command: 'pause', instance: 'inst-a', run_id: '1', wait: true },
      });
      expect(response.status()).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: 'session-changed', detail: { mutated: false } },
      });
      expect(server.runState).toBe('running');
      expect(server.rev).toBe(rev);

      const current = await request.post(`${server.baseUrl}/api/time`, {
        data: { command: 'pause', instance: target.instance, run_id: target.runId, wait: true },
      });
      expect(current.status()).toBe(200);
      expect(server.runState).toBe('paused');
    });
  }

  test('an Enter repeat cannot act on a replacement run', async ({ page }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    const bodies = postBodies(page, '/api/time');
    await openMockAngular(page, server);
    const pause = page.getByTestId('control-bar').getByTestId('pause');
    await expect(pause).toBeEnabled();
    await pause.focus();
    await page.keyboard.down('Enter');
    const first = expect.objectContaining({ command: 'pause', instance: 'inst-a', run_id: '1' });
    await expect.poll(() => bodies).toEqual([first]);
    // The request event is not a server-side completion: wait for Run 1's confirmed Pause.
    await expect(page.getByTestId('control-bar').getByTestId('resume')).toBeEnabled();

    server.switchTarget({ runId: '2', simMs: 321 });
    await expect(page.getByTestId('control-bar')).toContainText('0.321');
    await expect(pause).toBeEnabled();
    await page.keyboard.down('Enter');
    await finishInput(page, () => page.keyboard.up('Enter'));
    expect(bodies).toEqual([first]);

    await pause.press('Enter');
    await expect
      .poll(() => bodies)
      .toEqual([
        first,
        expect.objectContaining({ command: 'pause', instance: 'inst-a', run_id: '2' }),
      ]);
  });

  test('canceling Space does not consume the next standalone click', async ({ page }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    const bodies = postBodies(page, '/api/time');
    await openMockAngular(page, server);
    const pause = page.getByTestId('control-bar').getByTestId('pause');
    await expect(pause).toBeEnabled();
    await pause.evaluate((button) =>
      button.addEventListener('keyup', (event) => event.preventDefault(), { once: true }),
    );
    await pause.focus();
    await page.keyboard.down('Space');
    await finishInput(page, () => page.keyboard.up('Space'));
    expect(bodies).toEqual([]);

    await pause.evaluate((button: HTMLButtonElement) => button.click());
    await expect
      .poll(() => bodies)
      .toEqual([expect.objectContaining({ command: 'pause', instance: 'inst-a', run_id: '1' })]);
  });

  test('Step in the diagnostics card discards a held click and still submits with Enter', async ({
    page,
  }) => {
    server = new MockGuiServer({ initialRun: { runId: '1', paused: true } });
    await server.start();
    const bodies = postBodies(page, '/api/time');
    await openMockAngular(page, server);
    await page.getByTestId('run-subtab-diagnostics').click();
    const panel = page.getByTestId('time-card');
    const stepField = panel.getByTestId('step-ms');
    await stepField.fill('25');
    const release = await hold(page, panel.getByTestId('step'), 'mouse');
    server.switchTarget({ runId: '2', paused: true, simMs: 321 });
    await expect(page.getByTestId('control-bar')).toContainText('0.321');
    await finishInput(page, release);
    expect(bodies).toEqual([]);

    await stepField.press('Enter');
    await expect
      .poll(() => bodies)
      .toEqual([
        expect.objectContaining({ command: 'step', ms: 25, instance: 'inst-a', run_id: '2' }),
      ]);
  });

  test('Start discards a held click when the next-run draft changes', async ({ page }) => {
    server = new MockGuiServer();
    checkPasses(server);
    await server.start();
    await openMockAngular(page, server);
    const start = page.getByTestId('start');
    await expect(start).toBeEnabled();
    const release = await hold(page, start, 'mouse');
    const speed = page.getByTestId('header-speed-max');
    await speed.evaluate((element: HTMLButtonElement) => element.click());
    await expect(speed).toHaveAttribute('aria-pressed', 'true');
    await expect(start).toBeEnabled();
    await finishInput(page, release);
    expect(server.recordedRuns).toEqual([]);

    await start.click();
    await expect
      .poll(() => server.recordedRuns)
      .toEqual([
        expect.objectContaining({
          file: 'engine_dashboard.yaml',
          speed: 'max',
          if_current: { instance: 'inst-a', run_id: null },
        }),
      ]);
  });

  test('custom active speed preserves decimal typing across renders', async ({ page }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    await openMockAngular(page, server);
    const input = page.getByTestId('header-custom-speed');
    await input.click();
    await input.pressSequentially('5.');
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await input.press('6');
    await page.getByTestId('header-custom-speed-apply').click();
    await expect
      .poll(() => server.recordedTimes)
      .toEqual([expect.objectContaining({ command: 'speed', value: 5.6 })]);
    await expect(input).toHaveValue('');
  });

  test('custom speed cannot move to a replacement run before the edit renders', async ({
    page,
  }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    await openMockAngular(page, server);
    const input = page.getByTestId('header-custom-speed');
    await input.click();
    await input.press('3');
    server.switchTarget({ runId: '2', simMs: 321 });
    await expect(page.getByTestId('control-bar')).toContainText('0.321');
    await input.press('6');
    await page.getByTestId('header-custom-speed-apply').click();
    expect(server.recordedTimes).toEqual([]);
    await input.click();
    await input.press('4');
    await page.getByTestId('header-custom-speed-apply').click();
    await expect
      .poll(() => server.recordedTimes)
      .toEqual([expect.objectContaining({ command: 'speed', value: 4, run_id: '2' })]);
  });

  test('custom idle speed preserves exponent typing across renders', async ({ page }) => {
    server = new MockGuiServer();
    checkPasses(server);
    await server.start();
    await openMockAngular(page, server);
    const input = page.getByTestId('header-custom-speed');
    await input.click();
    for (const key of ['1', 'e', '-', '4']) {
      await input.press(key);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    }
    await page.getByTestId('header-custom-speed-apply').click();
    await expect(page.getByTestId('header-confirmed-speed')).toContainText('0.0001x');
    await expect(input).toHaveValue('');
    await page.getByTestId('start').click();
    await expect
      .poll(() => server.recordedRuns)
      .toEqual([expect.objectContaining({ speed: 0.0001 })]);
  });

  for (const instance of ['inst-a', 'inst-b']) {
    test(`Start discards held Space when the idle connection reopens on ${instance}`, async ({
      page,
    }) => {
      server = new MockGuiServer();
      checkPasses(server);
      await server.start();
      await openMockAngular(page, server);
      const start = page.getByTestId('start');
      await expect(start).toBeEnabled();
      const release = await hold(page, start, 'Space');
      server.instance = instance;
      server.dropWebSockets();
      await expect(start).toBeDisabled();
      await expect.poll(() => server.totalWsConnections).toBeGreaterThan(1);
      await expect(start).toBeEnabled();
      await finishInput(page, release);
      expect(server.recordedRuns).toEqual([]);

      await start.press('Space');
      await expect
        .poll(() => server.recordedRuns)
        .toEqual([
          expect.objectContaining({
            file: 'engine_dashboard.yaml',
            if_current: { instance, run_id: null },
          }),
        ]);
    });
  }

  test('the Run page disconnect-and-start button drops a press across reconnect', async ({
    page,
  }) => {
    server = new MockGuiServer();
    checkPasses(server);
    await server.start();
    const monitorBlock = {
      ok: false,
      reason: 'can-monitor-active',
      message: 'external CAN monitor',
    };
    const idleAvailable = { ok: true, reason: null, message: null };
    let monitor = true;
    await mapHello(page, (hello) => ({
      ...hello,
      allowed: { ...hello.allowed, start: monitor ? monitorBlock : idleAvailable },
    }));
    const disconnects = postBodies(page, '/api/can-monitor/stop');
    await page.route('**/api/can-monitor/stop', async (route) => {
      monitor = false;
      await route.fulfill({ json: { instance: server.instance, monitor: null } });
      for (const socket of server.sockets) {
        socket.send(
          JSON.stringify({
            type: 'allowed',
            stream_seq: server.streamSeq++,
            run_id: null,
            allowed: {
              start: idleAvailable,
              stop: monitorBlock,
              force: monitorBlock,
              save: { ...idleAvailable, caution: null },
            },
          }),
        );
      }
    });
    await openMockAngular(page, server);
    const button = page.getByTestId('run-disconnect-monitor-and-start');
    const release = await hold(page, button, 'Space');
    server.instance = 'inst-b';
    server.dropWebSockets();
    await expect(button).toBeHidden();
    await expect(button).toBeEnabled();
    await finishInput(page, release);
    expect(disconnects).toEqual([]);
    expect(server.recordedRuns).toEqual([]);

    await button.click();
    await expect.poll(() => disconnects).toEqual([{}]);
    await expect
      .poll(() => server.recordedRuns)
      .toEqual([
        expect.objectContaining({
          file: 'engine_dashboard.yaml',
          if_current: { instance: 'inst-b', run_id: null },
        }),
      ]);
  });

  test('the Force Stop confirmation expires when the underlying run changes', async ({ page }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    await mapHello(page, (hello) => {
      const session = hello.session!;
      return {
        ...hello,
        allowed: { ...hello.allowed, force: { ok: true, reason: null } },
        session: {
          ...session,
          stop: 'requested',
          launcher_state: { ...session.launcher_state, stop: { requests: 1, by: null } },
          allowed: { ...session.allowed, force: { ok: true, reason: null } },
        },
      };
    });
    const bodies = postBodies(page, '/api/stop-session');
    await openMockAngular(page, server);
    const force = page.getByTestId('force-stop');
    const confirm = page.getByTestId('force-stop-confirm');
    await force.click();
    await expect(confirm).toBeVisible();
    const release = await hold(page, confirm, 'Space');
    server.switchTarget({ runId: '2', simMs: 321 });
    await expect(confirm).toBeHidden();
    await finishInput(page, release);
    expect(bodies).toEqual([]);

    await force.click();
    await confirm.click();
    await expect
      .poll(() => bodies)
      .toEqual([expect.objectContaining({ instance: 'inst-a', run_id: '2', force: true })]);
  });

  test('Reset does not replace the run selected at mouse down', async ({ page }) => {
    server = new MockGuiServer({ initialRun: { runId: '1' } });
    await server.start();
    await mapHello(page, (hello) => {
      const session = hello.session!;
      const scenario = { file: `scenario-${session.id}.yaml`, steps: [], status: 'passed' };
      const allowed = { ...hello.allowed, start: { ok: true, reason: null } };
      return {
        ...hello,
        allowed,
        session: {
          ...session,
          allowed,
          state: 'ended',
          launcher: { ...session.launcher, running: false, process_alive: false, exit_code: 0 },
          phase: 'ended',
          launcher_state: null,
          scenario,
          intent: { scenario: scenario.file },
        },
      };
    });
    await openMockAngular(page, server);
    checkPasses(server);
    const reset = page.getByTestId('reset-run');
    const release = await hold(page, reset, 'mouse');
    server.switchTarget({ runId: '2' });
    await expect(page.getByText('scenario-2.yaml', { exact: true }).first()).toBeVisible();
    await expect(reset).toBeEnabled();
    await finishInput(page, release);
    expect(server.recordedRuns).toEqual([]);

    await reset.click();
    await expect
      .poll(() => server.recordedRuns)
      .toEqual([
        expect.objectContaining({
          file: 'engine_dashboard.yaml',
          scenario: 'scenario-2.yaml',
          if_current: { instance: 'inst-a', run_id: '2' },
        }),
      ]);
  });
});
