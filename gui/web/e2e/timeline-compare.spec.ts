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

test('does not drift carried at=800 to auto-selected 600 ms J1939 message after closing inspector or switching to Raw tab', async ({
  page,
}) => {
  const mkRetention = (latestMs: number, total: number) => ({
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 1_048_576,
    retained_bytes: 2_048,
    chunk_count: 1,
    total_frames: total,
    retained_frames: total,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: total,
    oldest_ms: 0,
    latest_ms: latestMs,
    oldest_at_ns: 0,
    latest_at_ns: latestMs * 1_000_000,
  });
  const mkMsg = (seq: number, atMs: number, data: string) => ({
    seq,
    first_seq: seq,
    last_seq: seq,
    at_ns: atMs * 1_000_000,
    at_ms: atMs,
    started_at_ns: atMs * 1_000_000,
    started_at_ms: atMs,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'J1939_CAN',
    transport: 'single',
    status: 'complete',
    abort_reason: 0,
    priority: 6,
    pgn: 0xfeee,
    pgn_hex: '0xFEEE',
    pdu1: false,
    sa: 0,
    sa_hex: '0x00',
    da: null,
    da_hex: null,
    da_kind: 'none',
    length: 8,
    expected_length: 8,
    packets_expected: 1,
    packets_received: 1,
    frame_count: 1,
    retransmit_count: 0,
    conflicting_packets: 0,
    data,
  });

  const afterRet = mkRetention(810, 2);
  const beforeRet = mkRetention(600, 1);
  const afterMsgs = [mkMsg(1, 800, '5000000000000000'), mkMsg(2, 810, '5A00000000000000')];
  const beforeMsgs = [mkMsg(1, 600, '4600000000000000')];

  await page.route('**/api/timeline/run-e2e-after-810', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 3,
        recorded_to_ms: 810,
        file: 'simulation.yaml',
        scenario: {
          name: 'recovery-after',
          file: 'scenarios/recovery.yaml',
          status: 'failed',
          over_at_ms: 810,
        },
        variables: [],
        steps: [],
        series: [],
        events: [],
        can_log: { format: 1, ...afterRet },
        can_frames: [],
        faults: [],
      }),
    });
  });

  await page.route('**/api/timeline/run-e2e-before-600', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 3,
        recorded_to_ms: 600,
        file: 'simulation.yaml',
        scenario: {
          name: 'recovery-before',
          file: 'scenarios/recovery.yaml',
          status: 'passed',
          over_at_ms: 600,
        },
        variables: [],
        steps: [],
        series: [],
        events: [],
        can_log: { format: 1, ...beforeRet },
        can_frames: [],
        faults: [],
      }),
    });
  });

  await page.route('**/api/runs/run-e2e-*/can/**', async (route) => {
    const url = new URL(route.request().url());
    const isBefore = url.pathname.includes('run-e2e-before-600');
    const ret = isBefore ? beforeRet : afterRet;
    const msgs = isBefore ? beforeMsgs : afterMsgs;
    if (url.pathname.endsWith('/can/summary')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          format: 1,
          retention: ret,
          networks: [
            {
              name: 'J1939_CAN',
              total_frames: msgs.length,
              dropped_frames: 0,
              untimed_dropped: 0,
              dropped_from_ns: null,
              dropped_before_ns: null,
              dropped_from_ms: null,
              dropped_before_ms: null,
            },
          ],
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/buckets')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          from_ns: 0,
          to_ns: ret.latest_at_ns,
          from_ms: 0,
          to_ms: ret.latest_ms,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        }),
      });
      return;
    }
    const detailMatch = /\/can\/j1939\/messages\/(\d+)$/.exec(url.pathname);
    if (detailMatch) {
      const seq = Number(detailMatch[1]);
      const found = msgs.find((m) => m.seq === seq) ?? msgs[0];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          message: found,
          frames: [],
          evicted: false,
          partial_frames_evicted: false,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/j1939/messages')) {
      const dir = url.searchParams.get('direction');
      const fromMs = url.searchParams.get('from_ms');
      const items =
        dir === 'forward' && fromMs !== null
          ? msgs.filter((m) => m.at_ms >= Number(fromMs))
          : dir === 'backward' && url.searchParams.get('to_ms') !== null
            ? msgs.filter((m) => m.at_ms <= Number(url.searchParams.get('to_ms')))
            : msgs;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          networks: ['J1939_CAN'],
          items,
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          cursor_at_ns: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/frames')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          networks: ['J1939_CAN'],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        }),
      });
      return;
    }
    await route.continue();
  });

  // 1. Open After at failure 810 ms in J1939 mode, click 800 ms row, then switch to Before
  await page.goto(
    `/can?timeline=api/timeline/run-e2e-after-810&compare=api/timeline/run-e2e-before-600&compareRole=after&mode=j1939&view=trace&at=810#token=${guiToken()}`,
  );
  const row800 = page.locator('[data-testid="can-row"][data-seq="1"]');
  await expect(row800).toBeVisible({ timeout: RUN_TIMEOUT });
  await row800.click();
  await expect(page.getByTestId('inspector-j1939-time')).toHaveText('800.000');

  // 2. Switch to Before -> carries at=800; Before's 600 ms J1939 message is within 250 ms and auto-selected
  await page.getByTestId('can-compare-before').click();
  await expect(page).toHaveURL(/compareRole=before.*at=800/);
  await expect(page.getByTestId('inspector-j1939-time')).toHaveText('600.000');

  // 3A. Close inspector -> switch to After MUST preserve at=800 (NOT 600)
  await page.getByTestId('inspector-close').click();
  await expect(page.getByTestId('can-inspector')).toHaveCount(0);
  await page.getByTestId('can-compare-after').click();
  await expect(page).toHaveURL(/compareRole=after.*at=800/);
  await expect(page.getByTestId('inspector-j1939-time')).toHaveText('800.000');

  // 3B. Switch back to Before (auto-selects 600 ms again) -> switch to Raw tab -> switch to After MUST preserve at=800
  await page.getByTestId('can-compare-before').click();
  await expect(page).toHaveURL(/compareRole=before.*at=800/);
  await expect(page.getByTestId('inspector-j1939-time')).toHaveText('600.000');
  await page.getByTestId('mode-raw').click();
  await expect(page.getByTestId('mode-raw')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('can-compare-after').click();
  await expect(page).toHaveURL(/compareRole=after.*mode=raw.*at=800/);
});

test('keeps focus auto-select reactive across Before/After round-trip after picking a J1939 Raw constituent frame', async ({
  page,
}) => {
  const mkRetention = (oldestMs: number, latestMs: number, total: number) => ({
    available: true,
    recording: false,
    closed: true,
    clean_close: true,
    max_bytes: 1_048_576,
    retained_bytes: 2_048,
    chunk_count: 1,
    total_frames: total,
    retained_frames: total,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: total,
    oldest_ms: oldestMs,
    latest_ms: latestMs,
    oldest_at_ns: oldestMs * 1_000_000,
    latest_at_ns: latestMs * 1_000_000,
  });

  const afterRet = mkRetention(700, 850, 6);
  const beforeRet = mkRetention(700, 760, 2);

  const msg800 = {
    seq: 20,
    first_seq: 18,
    last_seq: 20,
    at_ns: 800_000_000,
    at_ms: 800,
    started_at_ns: 750_000_000,
    started_at_ms: 750,
    ack_at_ns: null,
    ack_at_ms: null,
    network: 'J1939_CAN',
    transport: 'bam',
    status: 'complete',
    abort_reason: 0,
    priority: 6,
    pgn: 0xfeca,
    pgn_hex: '0xFECA',
    pdu1: false,
    sa: 0,
    sa_hex: '0x00',
    da: null,
    da_hex: null,
    da_kind: 'global',
    length: 10,
    expected_length: 10,
    packets_expected: 2,
    packets_received: 2,
    frame_count: 3,
    retransmit_count: 0,
    conflicting_packets: 0,
    data: '0102030405060708090A',
  };

  const constituent750 = {
    frame: {
      seq: 18,
      at_ns: 750_000_000,
      at_ms: 750,
      network: 'J1939_CAN',
      id: 0x1cecff00,
      id_hex: '0x1CECFF00',
      extended: true,
      dlc: 8,
      data: '200A0002FFCAFE00',
      rtr: false,
      fd: false,
      j1939: null,
    },
    role: 'bam',
    tp_seq: null,
    retransmit: false,
    conflicting: false,
    bad_packet: false,
    from_responder: false,
    direction: 'initiator',
  };

  const afterFrame800 = {
    seq: 20,
    at_ns: 800_000_000,
    at_ms: 800,
    network: 'J1939_CAN',
    id: 0x1cebff00,
    id_hex: '0x1CEBFF00',
    extended: true,
    dlc: 8,
    data: '0208090AFFFFFFFF',
    rtr: false,
    fd: false,
    j1939: null,
  };

  const beforeFrame700 = {
    ...constituent750.frame,
    seq: 1,
    at_ns: 700_000_000,
    at_ms: 700,
  };
  const beforeFrame760 = {
    ...constituent750.frame,
    seq: 2,
    at_ns: 760_000_000,
    at_ms: 760,
  };

  await page.route('**/api/timeline/run-e2e-after-tp', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 3,
        recorded_to_ms: 900,
        file: 'simulation.yaml',
        scenario: {
          name: 'tp-after',
          file: 'scenarios/tp.yaml',
          status: 'failed',
          over_at_ms: 800,
        },
        variables: [],
        steps: [],
        series: [],
        events: [],
        can_log: { format: 1, ...afterRet },
        can_frames: [],
        faults: [],
      }),
    });
  });

  await page.route('**/api/timeline/run-e2e-before-tp', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vehicle_sil_timeline: 3,
        recorded_to_ms: 800,
        file: 'simulation.yaml',
        scenario: {
          name: 'tp-before',
          file: 'scenarios/tp.yaml',
          status: 'passed',
          over_at_ms: 800,
        },
        variables: [],
        steps: [],
        series: [],
        events: [],
        can_log: { format: 1, ...beforeRet },
        can_frames: [],
        faults: [],
      }),
    });
  });

  await page.route('**/api/runs/run-e2e-*-tp/can/**', async (route) => {
    const url = new URL(route.request().url());
    const isBefore = url.pathname.includes('run-e2e-before-tp');
    const ret = isBefore ? beforeRet : afterRet;
    const rawItems = isBefore
      ? [beforeFrame700, beforeFrame760]
      : [constituent750.frame, afterFrame800];
    if (url.pathname.endsWith('/can/summary')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          format: 1,
          retention: ret,
          networks: [
            {
              name: 'J1939_CAN',
              total_frames: ret.total_frames,
              dropped_frames: 0,
              untimed_dropped: 0,
              dropped_from_ns: null,
              dropped_before_ns: null,
              dropped_from_ms: null,
              dropped_before_ms: null,
            },
          ],
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/buckets')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          from_ns: ret.oldest_at_ns,
          to_ns: ret.latest_at_ns,
          from_ms: ret.oldest_ms,
          to_ms: ret.latest_ms,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/j1939/messages/20')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          networks: ['J1939_CAN'],
          found: true,
          message: msg800,
          frames: [constituent750],
          evicted: false,
          partial_frames_evicted: false,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/j1939/messages')) {
      const dir = url.searchParams.get('direction');
      const items = isBefore ? [] : dir === 'forward' ? [msg800] : [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          networks: ['J1939_CAN'],
          items,
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          cursor_at_ns: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/can/frames')) {
      const dir = url.searchParams.get('direction');
      const fromMs = url.searchParams.get('from_ms');
      const items =
        dir === 'forward' && fromMs !== null
          ? rawItems.filter((f) => f.at_ms >= Number(fromMs))
          : dir === 'backward' && url.searchParams.get('to_ms') !== null
            ? rawItems.filter((f) => f.at_ms <= Number(url.searchParams.get('to_ms')))
            : rawItems;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          retention: ret,
          networks: ['J1939_CAN'],
          items,
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        }),
      });
      return;
    }
    await route.continue();
  });

  // 1. Open After (J1939 800 ms) -> auto-selects 800 ms J1939 message
  await page.goto(
    `/can?timeline=api/timeline/run-e2e-after-tp&compare=api/timeline/run-e2e-before-tp&compareRole=after&mode=j1939&view=trace&at=800#token=${guiToken()}`,
  );
  await expect(page.getByTestId('inspector-j1939-time')).toHaveText('800.000', {
    timeout: RUN_TIMEOUT,
  });

  // 2. Pick Raw constituent frame at 750 ms -> switches to Raw CAN and opens 750 ms inspector
  await page.getByTestId('inspector-j1939-frame-row').click();
  await expect(page.getByTestId('mode-raw')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('inspector-time')).toHaveText('750.000');

  // 3. Click Before -> carries at=750, auto-selects nearest frame (760 ms), and opens can-inspector
  await page.getByTestId('can-compare-before').click();
  await expect(page).toHaveURL(/compareRole=before.*mode=raw.*at=750/);
  await expect(page.getByTestId('can-inspector')).toHaveCount(1);
  await expect(page.getByTestId('inspector-time')).toHaveText('760.000');

  // 4. Click After -> carries at=750 (no drift), auto-selects 750 ms, and opens can-inspector
  await page.getByTestId('can-compare-after').click();
  await expect(page).toHaveURL(/compareRole=after.*mode=raw.*at=750/);
  await expect(page.getByTestId('can-inspector')).toHaveCount(1);
  await expect(page.getByTestId('inspector-time')).toHaveText('750.000');

  // 5. Return to Timeline -> preserves at=750
  await page.getByTestId('can-return-timeline').click();
  await expect(page).toHaveURL(
    /\/\?timeline=api(?:%2F|\/)timeline(?:%2F|\/)run-e2e-after-tp&compare=api(?:%2F|\/)timeline(?:%2F|\/)run-e2e-before-tp&at=750/,
  );
});
