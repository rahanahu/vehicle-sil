// Real Chromium 2-tab mouse operation E2E tests against a real Python GUI Server and built Angular screen.
// Verifies per-tab Front/ManualInputs isolation, stop-point draft invalidation, and continued operation after
// closing one tab on the same Run without cross-tab locking or simultaneous batching.
import { expect, test, type Page } from '@playwright/test';
import { CONFIGS, GuiServer, REPLAY_LAUNCHER, launchGuiServer } from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';
import {
  Target,
  openVariables,
  scrollWidgetIntoView,
  startRun,
  stopRun,
  waitForVariables,
  widget,
} from './support/variables-page';

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,run-stop-at,manual-participants,scenario,time-commands,control-links,control-server,initial-control-v1';

interface CapturedWrite {
  readonly tab: 'A' | 'B';
  readonly body: {
    readonly run_id?: string;
    readonly instance?: string;
    readonly writes?: Record<string, Record<string, unknown>>;
  };
}

test.describe.configure({ mode: 'serial' });

let server: GuiServer;
let target: Target;

test.beforeAll(async () => {
  test.skip(test.info().project.name !== 'static', 'requires the built Angular screen');
  server = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: CONFIGS,
    env: {
      REPLAY_TICK_MS: '10',
      REPLAY_FEATURES: CONTROL_FEATURES,
      REPLAY_VARIABLES: 'more',
    },
    port: 0,
  });
  target = { base: new URL('/', server.url).href, token: server.token };
});

test.afterAll(async () => {
  await server?.stop();
});

test.afterEach(async ({ page }) => {
  if (target) await stopRun(page, target);
});

async function openReadyVariablesTab(page: Page): Promise<void> {
  await openVariables(page, target);
  await expect(page.getByTestId('dashboard-section')).toHaveText(['Engine', 'Dashboard'], {
    timeout: RUN_TIMEOUT,
  });
}

async function switchFor(page: Page, peer: string, name: string) {
  await scrollWidgetIntoView(page, peer, name);
  return widget(page, peer, name).getByRole('switch', { name });
}

test('two tabs operate different ECUs sequentially with mouse clicks and Tab B continues after Tab A closes', async ({
  page: tabA,
}) => {
  await startRun(tabA, target, 'forever.yaml');
  await waitForVariables(tabA, target, 'Engine');
  await waitForVariables(tabA, target, 'Dashboard');

  const tabB = await tabA.context().newPage();
  try {
    await openReadyVariablesTab(tabA);
    await openReadyVariablesTab(tabB);

    // Tab A operates Engine via mouse click; both tabs observe the updated value.
    const engineSwitchA = await switchFor(tabA, 'Engine', 'engine.enabled');
    const engineSwitchB = await switchFor(tabB, 'Engine', 'engine.enabled');
    await expect(engineSwitchA).toHaveAttribute('aria-checked', 'false');
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'false');

    await engineSwitchA.click();
    await expect(widget(tabA, 'Engine', 'engine.enabled').getByTestId('widget-write')).toHaveText(
      /反映しました/,
      { timeout: RUN_TIMEOUT },
    );
    await expect(engineSwitchA).toHaveAttribute('aria-checked', 'true');
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'true', { timeout: RUN_TIMEOUT });

    // Tab B operates Dashboard via mouse click; both tabs observe the updated value.
    const dashboardSwitchA = await switchFor(tabA, 'Dashboard', 'dashboard.enabled');
    const dashboardSwitchB = await switchFor(tabB, 'Dashboard', 'dashboard.enabled');
    await expect(dashboardSwitchA).toHaveAttribute('aria-checked', 'false');
    await expect(dashboardSwitchB).toHaveAttribute('aria-checked', 'false');

    await dashboardSwitchB.click();
    await expect(
      widget(tabB, 'Dashboard', 'dashboard.enabled').getByTestId('widget-write'),
    ).toHaveText(/反映しました/, { timeout: RUN_TIMEOUT });
    await expect(dashboardSwitchB).toHaveAttribute('aria-checked', 'true');
    await expect(dashboardSwitchA).toHaveAttribute('aria-checked', 'true', {
      timeout: RUN_TIMEOUT,
    });

    // Closing Tab A leaves Tab B connected and able to continue operating the same Run.
    await tabA.close();

    await scrollWidgetIntoView(tabB, 'Dashboard', 'dashboard.enabled');
    await expect(dashboardSwitchB).toHaveAttribute('aria-checked', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await dashboardSwitchB.click();
    await expect(dashboardSwitchB).toHaveAttribute('aria-checked', 'false', {
      timeout: RUN_TIMEOUT,
    });
    await scrollWidgetIntoView(tabB, 'Engine', 'engine.enabled');
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await engineSwitchB.click();
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'false', {
      timeout: RUN_TIMEOUT,
    });
  } finally {
    if (!tabB.isClosed()) await tabB.close();
  }
});

test('while paused: Tab A Step sends only Tab A edits, invalidates Tab B stale draft, and Tab B continues after Tab A closes', async ({
  page: tabA,
}) => {
  await startRun(tabA, target, 'forever.yaml');
  await waitForVariables(tabA, target, 'Engine');
  await waitForVariables(tabA, target, 'Dashboard');

  const tabB = await tabA.context().newPage();
  const capturedWrites: CapturedWrite[] = [];
  const recordWrite =
    (tab: 'A' | 'B') => (req: { url(): string; method(): string; postDataJSON(): unknown }) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/write')) {
        capturedWrites.push({
          tab,
          body: req.postDataJSON() as CapturedWrite['body'],
        });
      }
    };
  tabA.on('request', recordWrite('A'));
  tabB.on('request', recordWrite('B'));

  try {
    await openReadyVariablesTab(tabA);
    await openReadyVariablesTab(tabB);

    // Pause the active Run via real mouse click on Tab A and wait for both tabs to observe the confirmed pause.
    await tabA.getByTestId('pause').click();
    await expect(tabA.getByTestId('header-step')).toBeEnabled({ timeout: RUN_TIMEOUT });
    await expect(tabB.getByTestId('header-step')).toBeEnabled({ timeout: RUN_TIMEOUT });

    // Edit Engine on Tab A and Dashboard on Tab B while paused: both stay buffered locally (0 POST /api/write).
    const engineSwitchA = await switchFor(tabA, 'Engine', 'engine.enabled');
    const engineSwitchB = await switchFor(tabB, 'Engine', 'engine.enabled');
    const dashboardSwitchA = await switchFor(tabA, 'Dashboard', 'dashboard.enabled');
    const dashboardSwitchB = await switchFor(tabB, 'Dashboard', 'dashboard.enabled');

    await engineSwitchA.click();
    await expect(
      widget(tabA, 'Engine', 'engine.enabled').getByTestId('widget-unsent'),
    ).toContainText('未送信');

    await dashboardSwitchB.click();
    await expect(
      widget(tabB, 'Dashboard', 'dashboard.enabled').getByTestId('widget-unsent'),
    ).toContainText('未送信');
    expect(capturedWrites).toHaveLength(0);

    // (i) Tab A's Step sends Tab A's Engine edit only — never Tab B's unsent Dashboard edit.
    const stepTimeReqA = tabA.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith('/api/time'),
    );
    await tabA.getByTestId('header-step').click();
    await stepTimeReqA;

    await expect(widget(tabA, 'Engine', 'engine.enabled').getByTestId('widget-unsent')).toHaveCount(
      0,
      { timeout: RUN_TIMEOUT },
    );
    await expect(engineSwitchA).toHaveAttribute('aria-checked', 'true', { timeout: RUN_TIMEOUT });

    expect(capturedWrites).toHaveLength(1);
    expect(capturedWrites[0]!.tab).toBe('A');
    expect(capturedWrites[0]!.body.writes).toEqual({
      Engine: { 'engine.enabled': true },
    });

    // (ii) Observing the updated stop point on Tab B invalidates/discards Tab B's stale unsent draft.
    await scrollWidgetIntoView(tabB, 'Dashboard', 'dashboard.enabled');
    await expect(
      widget(tabB, 'Dashboard', 'dashboard.enabled').getByTestId('widget-unsent'),
    ).toHaveCount(0, { timeout: RUN_TIMEOUT });
    await expect(dashboardSwitchB).toHaveAttribute('aria-checked', 'false');
    await scrollWidgetIntoView(tabB, 'Engine', 'engine.enabled');
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'true', { timeout: RUN_TIMEOUT });
    await scrollWidgetIntoView(tabA, 'Dashboard', 'dashboard.enabled');
    await expect(dashboardSwitchA).toHaveAttribute('aria-checked', 'false');

    // Stepping on Tab B now sends zero writes because its stale draft was discarded.
    const stepTimeReqB = tabB.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith('/api/time'),
    );
    await tabB.getByTestId('header-step').click();
    await stepTimeReqB;
    await expect(tabB.getByTestId('header-step')).toBeEnabled({ timeout: RUN_TIMEOUT });
    expect(capturedWrites).toHaveLength(1);

    // (iii) Closing Tab A leaves Tab B connected and able to edit, Step, and Resume normally.
    await tabA.close();

    await scrollWidgetIntoView(tabB, 'Dashboard', 'dashboard.enabled');
    await dashboardSwitchB.click();
    await expect(
      widget(tabB, 'Dashboard', 'dashboard.enabled').getByTestId('widget-unsent'),
    ).toContainText('未送信');

    const stepAfterClose = tabB.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith('/api/time'),
    );
    await tabB.getByTestId('header-step').click();
    await stepAfterClose;

    await expect(
      widget(tabB, 'Dashboard', 'dashboard.enabled').getByTestId('widget-unsent'),
    ).toHaveCount(0, { timeout: RUN_TIMEOUT });
    await expect(dashboardSwitchB).toHaveAttribute('aria-checked', 'true', {
      timeout: RUN_TIMEOUT,
    });
    expect(capturedWrites).toHaveLength(2);
    expect(capturedWrites[1]!.tab).toBe('B');
    expect(capturedWrites[1]!.body.writes).toEqual({
      Dashboard: { 'dashboard.enabled': true },
    });

    // Resume on Tab B and confirm live mouse operation works after resuming.
    await tabB.getByTestId('resume').click();
    await expect(tabB.getByTestId('pause')).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await scrollWidgetIntoView(tabB, 'Engine', 'engine.enabled');
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await expect(engineSwitchB).not.toHaveAttribute('aria-disabled', 'true', {
      timeout: RUN_TIMEOUT,
    });
    await engineSwitchB.click();
    await expect(engineSwitchB).toHaveAttribute('aria-checked', 'false', {
      timeout: RUN_TIMEOUT,
    });
  } finally {
    if (!tabB.isClosed()) await tabB.close();
  }
});
