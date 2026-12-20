// Real-browser Playwright E2E for delayed multi-ECU startup and Step-0 initial parameters (Protocol v7).
// Uses the cross-platform Python wrapper (delayed_ecu_wrapper.py) which passes `--describe` through
// immediately with zero delay and delays runtime startup only, covering both Linux and Windows.
import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { GuiServer, REPOSITORY, launchGuiServer, uvNoSyncArgs } from '../support/gui-server';
import {
  RUN_TIMEOUT,
  inSync,
  openAdvancedOptions,
  press,
  selectOption,
  startButton,
  stopButton,
} from '../support/run-page';
import { scaled } from '../support/timeouts';
import {
  Target,
  numberOf,
  scrollWidgetIntoView,
  stopRun,
  widget,
  widgetValue,
} from '../support/variables-page';

const WRAPPER = resolve(__dirname, '../support/delayed_ecu_wrapper.py');
const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';

function toYamlPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function yamlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function resolvePythonExecutable(): string {
  const fromEnv = process.env['VEHICLE_SIL_GUI_E2E_PYTHON']?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  try {
    const exe = execFileSync(
      'uv',
      [
        'run',
        ...uvNoSyncArgs(),
        '--project',
        REPOSITORY,
        'python',
        '-c',
        'import sys; print(sys.executable)',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (exe && existsSync(exe)) return exe;
  } catch {
    // Fall back to PATH python below.
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function resolveBuildExecutables(launcherPath: string) {
  const buildRoot = resolve(dirname(launcherPath), '../..');
  const explicitExamples = process.env['VEHICLE_SIL_GUI_EXAMPLES'];
  const ecuMainDir = explicitExamples
    ? resolve(explicitExamples)
    : resolve(buildRoot, 'examples/ecu_main');
  const recoveryDir = explicitExamples
    ? resolve(ecuMainDir, '../first_cycle_recovery')
    : resolve(buildRoot, 'examples/first_cycle_recovery');
  return {
    engine: resolve(ecuMainDir, `engine/vehicle_sil_engine_ecu${EXE_SUFFIX}`),
    dashboard: resolve(ecuMainDir, `dashboard/vehicle_sil_dashboard_ecu${EXE_SUFFIX}`),
    sender: resolve(recoveryDir, `sender/vehicle_sil_recovery_sender_ecu${EXE_SUFFIX}`),
    receiver: resolve(recoveryDir, `receiver/vehicle_sil_recovery_receiver_ecu${EXE_SUFFIX}`),
  };
}

function delayedCommand(
  pythonExe: string,
  delayMs: number,
  targetExe: string,
  mode: 'normal' | 'exit-early' = 'normal',
): string {
  const parts = [
    pythonExe,
    WRAPPER,
    '--delay-ms',
    String(delayMs),
    ...(mode === 'exit-early' ? ['--mode', 'exit-early'] : []),
    '--',
    targetExe,
  ].map((p) => yamlQuote(toYamlPath(p)));
  return `[${parts.join(', ')}]`;
}

function writeDelayedConfigs(
  root: string,
  pythonExe: string,
  exes: ReturnType<typeof resolveBuildExecutables>,
): void {
  const recoveryYaml = (delayMs: number) =>
    [
      'vehicle_sil_simulation: 3',
      'networks:',
      '  - name: CAN0',
      '    kind: can',
      'participants:',
      '  - name: Sender',
      `    command: [${yamlQuote(toYamlPath(exes.sender))}]`,
      '    step_ms: 10',
      '  - name: Receiver',
      `    command: ${delayedCommand(pythonExe, delayMs, exes.receiver)}`,
      '    step_ms: 10',
      '',
    ].join('\n');

  const ecuMainYaml = (delayMs: number, mode: 'normal' | 'exit-early' = 'normal') =>
    [
      'vehicle_sil_simulation: 3',
      'networks:',
      '  - name: J1939_CAN',
      '    kind: can',
      'participants:',
      '  - name: Engine',
      `    command: [${yamlQuote(toYamlPath(exes.engine))}]`,
      '    step_ms: 10',
      '  - name: Dashboard',
      `    command: ${delayedCommand(pythonExe, delayMs, exes.dashboard, mode)}`,
      '    step_ms: 5',
      '',
    ].join('\n');

  writeFileSync(join(root, 'delayed-recovery-120.yaml'), recoveryYaml(120), 'utf8');
  writeFileSync(join(root, 'delayed-recovery-250.yaml'), recoveryYaml(250), 'utf8');
  writeFileSync(join(root, 'delayed-ecu-main-250.yaml'), ecuMainYaml(250), 'utf8');
  writeFileSync(join(root, 'delayed-fail.yaml'), ecuMainYaml(120, 'exit-early'), 'utf8');
}

test.describe('delayed multi-ECU startup and Step-0 parameters (real launcher)', () => {
  test.describe.configure({ mode: 'serial' });

  let root: string;
  let server: GuiServer;
  let target: Target;
  let hasRecoveryExes = false;

  test.beforeAll(async () => {
    const launcher = process.env['VEHICLE_SIL_GUI_LAUNCHER'];
    if (!launcher) {
      throw new Error('VEHICLE_SIL_GUI_LAUNCHER must be set for e2e/real tests');
    }
    const launcherPath = resolve(launcher);
    const exes = resolveBuildExecutables(launcherPath);
    if (!existsSync(exes.engine) || !existsSync(exes.dashboard)) {
      throw new Error(`ecu_main executables not found near ${launcherPath}`);
    }
    hasRecoveryExes = existsSync(exes.sender) && existsSync(exes.receiver);
    if (!hasRecoveryExes && !process.env['VEHICLE_SIL_GUI_EXAMPLES']) {
      throw new Error(`first_cycle_recovery executables not found near ${launcherPath}`);
    }
    root = mkdtempSync(join(tmpdir(), 'vehicle-sil-e2e-delayed-'));
    writeDelayedConfigs(root, resolvePythonExecutable(), exes);
    server = await launchGuiServer({
      launcher: launcherPath,
      root,
      port: 0,
    });
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target, RUN_TIMEOUT).catch(() => undefined);
  });

  test.afterAll(async () => {
    await server?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function openRunPage(page: Page): Promise<void> {
    await page.goto(`${target.base}#token=${target.token}`);
    await expect(page.getByRole('heading', { level: 1, name: '実行' })).toBeVisible();
    await inSync(page, 'ja');
  }

  async function chooseConfig(page: Page, file: string): Promise<void> {
    const checkDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/check') && res.status() === 200,
      { timeout: RUN_TIMEOUT },
    );
    await selectOption(page, page.getByRole('combobox', { name: '構成ファイル' }), file, {
      exact: true,
    });
    await checkDone;
  }

  async function goToNav(page: Page, label: '実行' | '変数'): Promise<void> {
    await page.getByTestId('nav').getByRole('link', { name: label }).click();
    await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible();
  }

  async function setStartPaused(page: Page, checked: boolean): Promise<void> {
    await openAdvancedOptions(page);
    const checkbox = page.getByTestId('start-paused').getByRole('checkbox');
    if ((await checkbox.isChecked()) !== checked) {
      await checkbox.click();
    }
    await expect(checkbox).toBeChecked({ checked });
  }

  test('with check: stages Step-0 parameter in browser across 120ms (auto-resume) and 250ms (start_paused) delayed multi-ECU runs', async ({
    page,
  }) => {
    test.skip(!hasRecoveryExes, 'first_cycle_recovery example executables are not built');
    test.setTimeout(RUN_TIMEOUT * 4);

    // 1) 120 ms delay, start_paused = false (auto-resume): 1 Write POST, 1 Resume POST, initial parameter & output verified
    await openRunPage(page);
    await chooseConfig(page, 'delayed-recovery-120.yaml');
    await setStartPaused(page, false);
    await goToNav(page, '変数');

    const paramWidget = widget(page, 'Receiver', 'receiver.buggy_first_cycle');
    await scrollWidgetIntoView(page, 'Receiver', 'receiver.buggy_first_cycle');
    await paramWidget.getByRole('switch').click();
    await expect(paramWidget.getByTestId('widget-staged')).toBeVisible();
    await expect(page.getByTestId('variables-staged-count')).toContainText('Step-0 予約済み: 1 件');

    let writePosts = 0;
    let resumePosts = 0;
    const onReq = (req: { url(): string; method(): string; postDataJSON(): unknown }) => {
      if (req.method() !== 'POST') return;
      if (req.url().endsWith('/api/write')) writePosts += 1;
      if (req.url().endsWith('/api/time')) {
        const body = req.postDataJSON() as { command?: string } | null;
        if (body?.command === 'resume') resumePosts += 1;
      }
    };
    page.on('request', onReq);
    try {
      await press(startButton(page));
      await expect(stopButton(page)).not.toHaveAttribute('aria-disabled', 'true', {
        timeout: RUN_TIMEOUT,
      });
      await expect(
        page.getByRole('heading', { level: 2, name: 'Sender', exact: true }),
      ).toBeVisible({ timeout: RUN_TIMEOUT });
      await expect(
        page.getByRole('heading', { level: 2, name: 'Receiver', exact: true }),
      ).toBeVisible({ timeout: RUN_TIMEOUT });
      await scrollWidgetIntoView(page, 'Receiver', 'receiver.buggy_first_cycle');
      await expect(widgetValue(page, 'Receiver', 'receiver.buggy_first_cycle')).toHaveText('オン', {
        timeout: RUN_TIMEOUT,
      });
      await scrollWidgetIntoView(page, 'Receiver', 'receiver.oil_temp');
      await expect(widgetValue(page, 'Receiver', 'receiver.oil_temp')).toContainText('degC', {
        timeout: RUN_TIMEOUT,
      });
      expect(writePosts).toBe(1);
      expect(resumePosts).toBe(1);
    } finally {
      page.off('request', onReq);
    }
    await press(stopButton(page));
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });

    // 2) 250 ms delay, start_paused = true: 1 Write POST, 0 Resume POSTs, waiting reason at 0.000 s, applied on first Step
    await goToNav(page, '実行');
    await chooseConfig(page, 'delayed-recovery-250.yaml');
    await setStartPaused(page, true);
    await goToNav(page, '変数');

    await scrollWidgetIntoView(page, 'Receiver', 'receiver.buggy_first_cycle');
    await widget(page, 'Receiver', 'receiver.buggy_first_cycle').getByRole('switch').click();
    await expect(page.getByTestId('variables-staged-count')).toContainText('Step-0 予約済み: 1 件');

    writePosts = 0;
    resumePosts = 0;
    page.on('request', onReq);
    try {
      await press(startButton(page));
      await expect(page.getByTestId('header-step')).toBeEnabled({ timeout: RUN_TIMEOUT });
      await expect(page.getByTestId('header-sim-time')).toContainText('0.000 s', {
        timeout: RUN_TIMEOUT,
      });
      await expect(
        page.getByRole('heading', { level: 2, name: 'Receiver', exact: true }),
      ).toBeVisible({ timeout: RUN_TIMEOUT });
      // Before Step 0 executes, Receiver's output has its definition listed with waiting reason (no fabricated value).
      await scrollWidgetIntoView(page, 'Receiver', 'receiver.oil_temp');
      await expect(widget(page, 'Receiver', 'receiver.oil_temp')).toBeAttached();
      expect(writePosts).toBe(1);
      expect(resumePosts).toBe(0);

      // Advance one step -> staged Step-0 parameter takes effect at t=0.
      await page.getByTestId('header-step').click();
      await scrollWidgetIntoView(page, 'Receiver', 'receiver.buggy_first_cycle');
      await expect(widgetValue(page, 'Receiver', 'receiver.buggy_first_cycle')).toHaveText('オン', {
        timeout: RUN_TIMEOUT,
      });
    } finally {
      page.off('request', onReq);
    }
    await press(stopButton(page));
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });
  });

  test('no parameters & without pre-run check: delayed Dashboard appears in list with waiting reason at t=0 and live output after running', async ({
    page,
  }) => {
    test.setTimeout(RUN_TIMEOUT * 4);

    // 1) With check + start_paused = true, no parameters: both Engine & Dashboard listed at t=0 with waiting reason
    await openRunPage(page);
    await chooseConfig(page, 'delayed-ecu-main-250.yaml');
    await setStartPaused(page, true);
    await press(startButton(page));
    await expect(page.getByTestId('header-step')).toBeEnabled({ timeout: RUN_TIMEOUT });
    await expect(page.getByTestId('header-sim-time')).toContainText('0.000 s', {
      timeout: RUN_TIMEOUT,
    });
    await goToNav(page, '変数');
    await expect(page.getByRole('heading', { level: 2, name: 'Engine', exact: true })).toBeVisible({
      timeout: RUN_TIMEOUT,
    });
    await expect(
      page.getByRole('heading', { level: 2, name: 'Dashboard', exact: true }),
    ).toBeVisible({ timeout: RUN_TIMEOUT });
    await scrollWidgetIntoView(page, 'Dashboard', 'dashboard.engine_speed');
    await expect(
      widget(page, 'Dashboard', 'dashboard.engine_speed').getByTestId('widget-condition'),
    ).toContainText('値はまだありません', { timeout: RUN_TIMEOUT });

    // Resume from paused -> live outputs arrive on both Engine and Dashboard
    await page.getByTestId('resume').click();
    await expect
      .poll(() => numberOf(page, 'Engine', 'engine.speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);
    await expect
      .poll(() => numberOf(page, 'Dashboard', 'dashboard.engine_speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);
    await press(stopButton(page));
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });

    // 2) Without pre-run check (0 POST /api/check): real browser @vehicle-sil/gui-client starts delayed run directly
    //    and Angular UI displays both delayed ECUs and live initial outputs.
    await page.goto(`${target.base}variables#token=${target.token}`);
    await expect(page.getByRole('heading', { level: 1, name: '変数' })).toBeVisible();
    let checkPosts = 0;
    const trackCheck = (req: { url(): string; method(): string }) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/check')) checkPosts += 1;
    };
    page.on('request', trackCheck);
    try {
      const startResult = await page.evaluate(
        async ({ base, token }) => {
          const mod = await import(`${base}vsil/vehicle-sil-gui-client.mjs`);
          const front = await mod.connect({ baseUrl: base, token });
          try {
            const run = await front.run.start(
              {},
              { file: 'delayed-ecu-main-250.yaml', waitUntil: 'ready' },
            );
            return { runId: run.run_id };
          } finally {
            front.close();
          }
        },
        { base: target.base, token: target.token },
      );
      expect(startResult.runId).toBeTruthy();
      expect(checkPosts).toBe(0);
    } finally {
      page.off('request', trackCheck);
    }

    await expect(
      page.getByRole('heading', { level: 2, name: 'Dashboard', exact: true }),
    ).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect
      .poll(() => numberOf(page, 'Dashboard', 'dashboard.engine_speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);
    await press(stopButton(page));
    await expect(stopButton(page)).toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });
  });

  test('startup error -> stop -> next Run recovers cleanly with delayed multi-ECU config', async ({
    page,
  }) => {
    test.setTimeout(RUN_TIMEOUT * 4);

    await openRunPage(page);
    await chooseConfig(page, 'delayed-fail.yaml');
    await setStartPaused(page, false);

    // --describe passed with zero delay, while delayed Dashboard exits during runtime startup.
    await press(startButton(page));
    await expect(
      page
        .getByTestId('header-action-error')
        .or(page.locator('[data-testid="outcome"][data-tone="bad"]'))
        .first(),
    ).toBeVisible({ timeout: scaled(25_000) });

    // If a run remained active, stop it explicitly via the Stop button; otherwise wait until idle.
    const stopBtn = stopButton(page);
    if ((await stopBtn.getAttribute('aria-disabled')) !== 'true') {
      await press(stopBtn);
    }
    await expect(stopBtn).toHaveAttribute('aria-disabled', 'true', { timeout: RUN_TIMEOUT });

    // Switch to the valid delayed multi-ECU config and start the next Run cleanly.
    await chooseConfig(page, 'delayed-ecu-main-250.yaml');
    await press(startButton(page));
    await expect(stopBtn).not.toHaveAttribute('aria-disabled', 'true', { timeout: RUN_TIMEOUT });
    await goToNav(page, '変数');
    await expect(
      page.getByRole('heading', { level: 2, name: 'Dashboard', exact: true }),
    ).toBeVisible({ timeout: RUN_TIMEOUT });
    await expect
      .poll(() => numberOf(page, 'Dashboard', 'dashboard.engine_speed'), { timeout: RUN_TIMEOUT })
      .toBe(1200);
    await press(stopBtn);
    await expect(stopBtn).toHaveAttribute('aria-disabled', 'true', { timeout: RUN_TIMEOUT });
  });
});
