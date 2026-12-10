// 2-run timeline comparison on `/` and `/can` Before ⇄ After roundtrip E2E tests
// running against a live vehicle-sil-gui server and subprocess launcher.
import { Page, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import {
  RUN_TIMEOUT,
  inSync,
  languageOf,
  openRun,
  serverSession,
  stopIfRunning,
  stopOnServer,
} from './support/run-page';

async function runScenarioAndWaitEnded(
  page: Page,
  intent: Record<string, unknown>,
): Promise<string> {
  const headers = { Authorization: `Bearer ${guiToken()}`, Origin: new URL(page.url()).origin };
  const resp = await page.request.post('/api/run', {
    headers,
    data: { file: 'simulation.yaml', disable: [], ...intent },
  });
  expect(resp.status(), await resp.text()).toBe(200);
  const { run_id: runId } = (await resp.json()) as { run_id: string };
  await expect
    .poll(
      async () => {
        const s = await serverSession(page);
        return s && s.id === runId ? s.state : null;
      },
      { timeout: RUN_TIMEOUT },
    )
    .toBe('ended');
  return runId;
}

function makeLocalTimelineJson(options: {
  name: string;
  status: 'passed' | 'failed';
  pressureAt50: number;
  canPayloadHex: string;
}): Buffer {
  const doc = {
    vehicle_sil_timeline: 3,
    recorded_to_ms: 200,
    file: 'simulation.yaml',
    scenario: {
      name: options.name,
      file: `scenarios/${options.name}.yaml`,
      status: options.status,
      over_at_ms: 200,
    },
    variables: [
      {
        name: 'Brake.hyd.pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'output',
        unit: 'bar',
        written: false,
        watched: true,
        recorded: true,
      },
    ],
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: options.status,
        at_ms: 50,
        text: 'expect Brake.hyd.pressure ge 80',
      },
    ],
    series: [
      {
        variable: 'Brake.hyd.pressure',
        source: 'sampled',
        points: [
          [0, 0],
          [50, options.pressureAt50],
          [200, options.pressureAt50],
        ],
      },
    ],
    events: [],
    can_frames: [
      {
        at_ms: 50,
        network: 'CAN1',
        id: 0x201,
        extended: false,
        dlc: 2,
        data: options.canPayloadHex,
      },
      {
        at_ms: 180,
        network: 'CAN1',
        id: 0x201,
        extended: false,
        dlc: 2,
        data: options.canPayloadHex,
      },
    ],
    faults: [],
  };
  return Buffer.from(JSON.stringify(doc), 'utf-8');
}

test.beforeEach(async ({ page, locale }) => {
  await openRun(page, languageOf(locale));
  await stopIfRunning(page, languageOf(locale));
});

test.afterEach(async ({ page }) => {
  await stopOnServer(page).catch(() => undefined);
});

test('compares normal vs failed server runs on /, toggles Before ⇄ After on /can preserving filters/mode/view, and returns to / without inverting', async ({
  page,
}) => {
  // 1. Run baseline (passing) and target (failing with post-failure tail + CAN) on the live server
  const beforeRunId = await runScenarioAndWaitEnded(page, {
    scenario: 'scenarios/throttle.yaml',
    record_can: true,
    record_events: true,
  });
  const afterRunId = await runScenarioAndWaitEnded(page, {
    scenario: 'scenarios/fails.yaml',
    record_can: true,
    record_events: true,
    record_after_fail_ms: 100,
  });

  // 2. Start comparison from the Run screen scenario card (pins both ?timeline= and ?compare=)
  await openRun(page);
  await inSync(page);
  const scenarioCard = page.getByTestId('scenario-card');
  await expect(scenarioCard.getByTestId('scenario-outcome')).toContainText(
    'シナリオは失敗しました',
    {
      timeout: RUN_TIMEOUT,
    },
  );
  await scenarioCard.getByTestId('scenario-compare-btn').click();
  await page
    .getByTestId('scenario-compare-option')
    .filter({ hasText: beforeRunId })
    .first()
    .click();

  await expect(page).toHaveURL(
    new RegExp(`timeline=api%2Ftimeline%2F${afterRunId}.*compare=api%2Ftimeline%2F${beforeRunId}`),
  );
  const compareCard = page.getByTestId('timeline-compare-card');
  await expect(compareCard).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(compareCard.getByTestId('compare-earliest-divergence')).toContainText('100 ms', {
    timeout: RUN_TIMEOUT,
  });
  await expect(compareCard.getByTestId('compare-step-diffs')).toContainText('#2');
  await expect(compareCard.getByTestId('compare-variable-diffs')).toContainText(
    'Engine.engine.speed',
  );

  // Verify baseline ghost waveform overlay renders inside <vehicle-sil-timeline>
  await expect
    .poll(() => compareCard.getByTestId('timeline-element').locator('.ghost-line').count(), {
      timeout: RUN_TIMEOUT,
    })
    .toBeGreaterThan(0);

  // Hide output signal via Inputs preset, then jump to diverged variable -> clears filter and pins 150 ms
  await compareCard.getByTestId('timeline-preset-inputs').click();
  await expect(compareCard.getByTestId('timeline-preset-inputs')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await compareCard
    .locator('[data-testid="compare-var-jump"][data-variable="Engine.engine.speed"]')
    .click();
  await expect(compareCard.getByTestId('timeline-preset-all')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(compareCard.getByTestId('timeline-readout')).toContainText('カーソル: 150.0 ms');

  // 3. Jump to /can for After at the earliest divergence (100 ms)
  await compareCard.getByTestId('compare-open-can-after').click();
  await expect(page).toHaveURL(
    new RegExp(
      `/can\\?timeline=api%2Ftimeline%2F${afterRunId}&compare=api%2Ftimeline%2F${beforeRunId}&compareRole=after&at=100`,
    ),
  );
  await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-compare-bar')).toBeVisible();
  await expect(page.getByTestId('can-compare-after')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('can-compare-before')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('can-focus-badge')).toContainText('100.000');
  await expect(page.getByTestId('can-open-timeline-tab')).toHaveAttribute(
    'href',
    new RegExp(
      `^timeline/\\?src=%2Fapi%2Ftimeline%2F${afterRunId}&compare=%2Fapi%2Ftimeline%2F${beforeRunId}&at=100&lang=ja$`,
    ),
  );

  // 4. Switch to J1939 mode and set Bus + PGN filters, then toggle to Before
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('filter-bus').selectOption('J1939_CAN');
  await page.getByTestId('filter-j1939-pgn').fill('0xF004');
  await expect(page.getByTestId('can-row').first()).toBeVisible({ timeout: RUN_TIMEOUT });

  await page.getByTestId('can-compare-before').click();
  await expect(page).toHaveURL(
    new RegExp(
      `/can\\?timeline=api%2Ftimeline%2F${beforeRunId}&compare=api%2Ftimeline%2F${afterRunId}&compareRole=before&mode=j1939&view=trace&at=100`,
    ),
  );
  await expect(page.getByTestId('can-compare-before')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('filter-bus')).toHaveValue('J1939_CAN');
  await expect(page.getByTestId('filter-j1939-pgn')).toHaveValue('0xF004');
  await expect(page.getByTestId('can-row').first()).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-open-timeline-tab')).toHaveAttribute(
    'href',
    new RegExp(
      `^timeline/\\?src=%2Fapi%2Ftimeline%2F${afterRunId}&compare=%2Fapi%2Ftimeline%2F${beforeRunId}&at=100&lang=ja$`,
    ),
  );

  // 5. Switch to Latest view, select a row, and toggle ⇄ back to After -> preserves view=latest and at=100 without auto-opening trace inspector
  await page.getByTestId('view-latest').click();
  await expect(page.getByTestId('can-latest-row').first()).toBeVisible({ timeout: RUN_TIMEOUT });
  await page.getByTestId('can-latest-row').first().click();
  await page.getByTestId('can-compare-swap').click();
  await expect(page).toHaveURL(
    new RegExp(
      `/can\\?timeline=api%2Ftimeline%2F${afterRunId}&compare=api%2Ftimeline%2F${beforeRunId}&compareRole=after&mode=j1939&view=latest&at=100`,
    ),
  );
  await expect(page.getByTestId('view-latest')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('can-inspector')).toHaveCount(0);

  // 6. Toggle to Before and return to / -> After and Before MUST NOT invert
  await page.getByTestId('can-compare-before').click();
  await expect(page.getByTestId('can-compare-before')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('can-return-timeline').click();
  await expect(page).toHaveURL(
    new RegExp(
      `/\\?timeline=api%2Ftimeline%2F${afterRunId}&compare=api%2Ftimeline%2F${beforeRunId}&at=100$`,
    ),
  );
  await expect(compareCard).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(compareCard.getByTestId('timeline-readout')).toContainText('カーソル: 100.0 ms', {
    timeout: RUN_TIMEOUT,
  });
});

test('compares two local .timeline.json files across / and /can Before ⇄ After with zero HTTP requests to local:*', async ({
  page,
}) => {
  const localRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('local:') || req.url().includes('local%3A')) {
      localRequests.push(req.url());
    }
  });

  // Start from one retained run so the compare menu is visible, then replace both sides with local files
  await runScenarioAndWaitEnded(page, {
    scenario: 'scenarios/throttle.yaml',
    record_can: true,
  });
  await openRun(page);
  await inSync(page);

  const scenarioCard = page.getByTestId('scenario-card');
  await expect(scenarioCard.getByTestId('scenario-compare-btn')).toBeVisible({
    timeout: RUN_TIMEOUT,
  });
  await scenarioCard.getByTestId('scenario-compare-file-input').setInputFiles({
    name: 'before-local.timeline.json',
    mimeType: 'application/json',
    buffer: makeLocalTimelineJson({
      name: 'local-before',
      status: 'passed',
      pressureAt50: 90,
      canPayloadHex: '1122',
    }),
  });

  const compareCard = page.getByTestId('timeline-compare-card');
  await expect(compareCard).toBeVisible({ timeout: RUN_TIMEOUT });

  // Upload a second local file into After slot so both sides are local:*
  await compareCard.getByTestId('compare-after-file-input').setInputFiles({
    name: 'after-local.timeline.json',
    mimeType: 'application/json',
    buffer: makeLocalTimelineJson({
      name: 'local-after',
      status: 'failed',
      pressureAt50: 40,
      canPayloadHex: 'AA55',
    }),
  });

  await expect(page).toHaveURL(/timeline=local(?::|%3A)after.*compare=local(?::|%3A)before/);
  await expect(compareCard.getByTestId('compare-earliest-divergence')).toContainText('50 ms', {
    timeout: RUN_TIMEOUT,
  });

  // Jump to /can for local:after at 50 ms
  await expect(compareCard.getByTestId('compare-open-can-after')).toBeEnabled();
  await compareCard.getByTestId('compare-open-can-after').click();
  await expect(page).toHaveURL(
    /\/can\?timeline=local(?::|%3A)after&compare=local(?::|%3A)before&compareRole=after&at=50/,
  );
  await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(page.getByTestId('can-row').first()).toContainText('AA 55');
  await expect(page.getByTestId('can-open-timeline-at')).toBeVisible();
  await expect(page.getByTestId('can-open-timeline-tab')).toHaveCount(0);

  // Switch to local:before and verify payload changes without any HTTP fetch
  await page.getByTestId('can-compare-before').click();
  await expect(page).toHaveURL(
    /\/can\?timeline=local(?::|%3A)before&compare=local(?::|%3A)after&compareRole=before&mode=raw&view=trace&at=50/,
  );
  await expect(page.getByTestId('can-row').first()).toContainText('11 22');

  // Return to / from inspector -> preserves local:after as timeline and local:before as compare
  await page.getByTestId('can-open-timeline-at').click();
  await expect(page).toHaveURL(
    /\/\?timeline=local(?::|%3A)after&compare=local(?::|%3A)before&at=50$/,
  );
  await expect(compareCard).toBeVisible({ timeout: RUN_TIMEOUT });
  await expect(compareCard.getByTestId('timeline-readout')).toContainText('カーソル: 50.0 ms', {
    timeout: RUN_TIMEOUT,
  });

  expect(localRequests).toEqual([]);
});

test('preserves J1939 tab and 800 ms focus across Before/After switches without jumping to ~100 ms when target has no matching frame', async ({
  page,
}) => {
  const afterDoc = Buffer.from(
    JSON.stringify({
      vehicle_sil_timeline: 3,
      recorded_to_ms: 900,
      file: 'simulation.yaml',
      scenario: {
        name: 'recovery-after',
        file: 'scenarios/recovery.yaml',
        status: 'failed',
        over_at_ms: 810,
      },
      variables: [
        {
          name: 'Pump.pump.actual_output',
          participant: 'Pump',
          type: 'real',
          causality: 'output',
          unit: '%',
          written: false,
          watched: true,
          recorded: true,
        },
      ],
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'failed',
          at_ms: 810,
          text: 'expect Pump.pump.actual_output ge 50',
        },
      ],
      series: [
        {
          variable: 'Pump.pump.actual_output',
          source: 'sampled',
          points: [
            [0, 0],
            [100, 10],
            [800, 40],
            [810, 40],
          ],
        },
      ],
      events: [],
      can_frames: [
        {
          at_ms: 100,
          network: 'J1939_CAN',
          id: 0x18feee00,
          extended: true,
          dlc: 8,
          data: '3C00000000000000',
        },
        {
          at_ms: 800,
          network: 'J1939_CAN',
          id: 0x18feee00,
          extended: true,
          dlc: 8,
          data: '5000000000000000',
        },
        {
          at_ms: 810,
          network: 'J1939_CAN',
          id: 0x18feee00,
          extended: true,
          dlc: 8,
          data: '5A00000000000000',
        },
      ],
      faults: [],
    }),
    'utf-8',
  );
  const beforeShortDoc = Buffer.from(
    JSON.stringify({
      vehicle_sil_timeline: 3,
      recorded_to_ms: 100,
      file: 'simulation.yaml',
      scenario: {
        name: 'recovery-before',
        file: 'scenarios/recovery.yaml',
        status: 'passed',
        over_at_ms: 100,
      },
      variables: [
        {
          name: 'Pump.pump.actual_output',
          participant: 'Pump',
          type: 'real',
          causality: 'output',
          unit: '%',
          written: false,
          watched: true,
          recorded: true,
        },
      ],
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'passed',
          at_ms: 100,
          text: 'expect Pump.pump.actual_output ge 50',
        },
      ],
      series: [
        {
          variable: 'Pump.pump.actual_output',
          source: 'sampled',
          points: [
            [0, 0],
            [100, 60],
          ],
        },
      ],
      events: [],
      can_frames: [
        {
          at_ms: 100,
          network: 'J1939_CAN',
          id: 0x18feee00,
          extended: true,
          dlc: 8,
          data: '3C00000000000000',
        },
      ],
      faults: [],
    }),
    'utf-8',
  );

  // Seed one retained run so compare controls are available, then load both local timelines
  await runScenarioAndWaitEnded(page, {
    scenario: 'scenarios/throttle.yaml',
    record_can: true,
  });
  await openRun(page);
  await inSync(page);

  const scenarioCard = page.getByTestId('scenario-card');
  await expect(scenarioCard.getByTestId('scenario-compare-btn')).toBeVisible({
    timeout: RUN_TIMEOUT,
  });
  await scenarioCard.getByTestId('scenario-compare-file-input').setInputFiles({
    name: 'before-100.timeline.json',
    mimeType: 'application/json',
    buffer: beforeShortDoc,
  });

  const compareCard = page.getByTestId('timeline-compare-card');
  await expect(compareCard).toBeVisible({ timeout: RUN_TIMEOUT });
  await compareCard.getByTestId('compare-after-file-input').setInputFiles({
    name: 'after-810.timeline.json',
    mimeType: 'application/json',
    buffer: afterDoc,
  });

  // Open CAN for After via SPA compare button, then jump to failure time (810 ms)
  await expect(compareCard.getByTestId('compare-open-can-after')).toBeEnabled();
  await compareCard.getByTestId('compare-open-can-after').click();
  await expect(page.getByTestId('can-replay-banner')).toBeVisible({ timeout: RUN_TIMEOUT });
  await page.getByTestId('can-replay-failure-btn').click();
  await expect(page.getByTestId('can-focus-badge')).toContainText('810.000');

  // Switch to J1939 tab and inspect the 800 ms recovery frame
  await page.getByTestId('mode-j1939').click();
  await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
  const row800 = page.getByTestId('can-row').filter({ hasText: '800.000' }).first();
  await expect(row800).toBeVisible();
  await row800.click();
  await expect(page.getByTestId('inspector-time')).toHaveText('800.000');

  // Switch to Before (which only has frames up to 100 ms): MUST keep J1939 tab & 800 ms focus without jumping to 100 ms
  await page.getByTestId('can-compare-before').click();
  await expect(page).toHaveURL(
    /\/can\?timeline=local(?::|%3A)before&compare=local(?::|%3A)after&compareRole=before&mode=j1939&view=trace&at=800/,
  );
  await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('can-focus-badge')).toContainText('800.000');
  await expect(page.getByTestId('can-focus-no-match')).toBeVisible();
  await expect(page.locator('[data-testid="can-row"][data-focus-nearest="true"]')).toHaveCount(0);
  await expect(page.getByTestId('can-inspector')).toHaveCount(0);

  const shotPath = process.env['VEHICLE_SIL_CAN_COMPARE_NOMATCH_SHOT'];
  if (shotPath) {
    await page.screenshot({ path: shotPath, fullPage: false });
  }

  // Switch back to After: MUST still carry at=800 (NOT 100) and select the 800 ms recovery frame
  await page.getByTestId('can-compare-after').click();
  await expect(page).toHaveURL(
    /\/can\?timeline=local(?::|%3A)after&compare=local(?::|%3A)before&compareRole=after&mode=j1939&view=trace&at=800/,
  );
  await expect(page.getByTestId('mode-j1939')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('inspector-time')).toHaveText('800.000');
});
