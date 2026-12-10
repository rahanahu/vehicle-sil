// Browser-unique tests for <vehicle-sil-timeline> under strict CSP (no inline styles):
// Shadow DOM CSS isolation, [hidden] override, custom-element upgrade/reparenting, fetch security/cancellation, Download JSON, and pointer rail resize.
import { Locator, Page, expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY } from './support/gui-server';

const ORIGIN = 'http://element.test';
const TIMELINE = join(REPOSITORY, 'build/gui-timeline');
const REFERENCES = join(REPOSITORY, 'tests/launch/timeline');
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'";

test.use({ locale: 'en-US' });

async function serve(
  page: Page,
  html = '',
  script = '',
  css = '',
  answer?: (
    path: string,
    headers: Record<string, string>,
  ) => { status?: number; body: string; headers?: Record<string, string> } | null | undefined,
): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
  });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    const own = answer?.(pathname, route.request().headers());
    const files: Record<string, [string | Buffer, string] | undefined> = {
      '/test.html': [
        `<!doctype html><html lang="en"><head><meta charset="utf-8" />
        <link rel="stylesheet" href="test.css" /></head><body>${html}
        <script src="vehicle-sil-timeline.js"></script><script src="test.js"></script></body></html>`,
        'text/html',
      ],
      '/test.js': [script, 'text/javascript'],
      '/test.css': [css, 'text/css'],
      '/example.html': [readFileSync(join(TIMELINE, 'example.html')), 'text/html'],
      '/run.timeline.json': [
        readFileSync(join(REFERENCES, 'fails_beside.timeline.json')),
        'application/json',
      ],
      '/vehicle-sil-timeline.js': [
        readFileSync(join(TIMELINE, 'vehicle-sil-timeline.js')),
        'text/javascript',
      ],
    };
    if (own) {
      await route.fulfill({
        status: own.status ?? 200,
        body: own.body,
        contentType: 'application/json',
        headers: own.headers,
      });
      return;
    }
    let file = files[pathname];
    if (!file && pathname.startsWith('/data/')) {
      try {
        file = [
          readFileSync(join(REFERENCES, pathname.slice('/data/'.length))),
          'application/json',
        ];
      } catch {
        file = undefined;
      }
    }
    if (!file) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    await route.fulfill({
      body: file[0],
      contentType: file[1],
      headers: { 'Content-Security-Policy': CSP },
    });
  });
  return problems;
}

const RECORD = `
window.__events = [];
for (const el of document.querySelectorAll('vehicle-sil-timeline'))
  for (const type of ['load', 'error', 'cursorchange', 'stepselect', 'viewchange'])
    el.addEventListener(type, (e) => window.__events.push([el.id, e.type, e.detail]));
`;

async function events(page: Page): Promise<[string, string, unknown][]> {
  return page.evaluate(
    () => (window as unknown as { __events: [string, string, unknown][] }).__events,
  );
}

async function set(page: Page, id: string, values: Record<string, unknown>): Promise<void> {
  await page.evaluate(
    ([id, values]) => Object.assign(document.getElementById(id as string)!, values),
    [id, values] as const,
  );
}

function lanes(el: Locator): Locator {
  return el.locator('#chart .lane:not(.axis):not(.steps) .var-name');
}

test('plain example, strict CSP, Shadow DOM CSS isolation, colorScheme, Download JSON, and [hidden]', async ({
  page,
}) => {
  const problems = await serve(page);
  await page.goto(`${ORIGIN}/example.html`);
  const ex = page.locator('vehicle-sil-timeline');
  await expect(ex.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
    'Step 2 failed at 140 ms',
  );
  await expect(ex.getByRole('button', { name: 'Whole run' })).toHaveCSS('border-radius', '6px');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    ex.getByRole('button', { name: 'Download JSON' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('run.timeline.json');
  expect(readFileSync((await download.path())!, 'utf8')).toBe(
    readFileSync(join(REFERENCES, 'fails_beside.timeline.json'), 'utf8'),
  );
  if (process.env['VEHICLE_SIL_GUI_SHOTS']) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({
      path: `${process.env['VEHICLE_SIL_GUI_SHOTS']}/element-plain-light-1280.png`,
      fullPage: true,
    });
  }
  expect(problems).toEqual([]);

  // Shadow DOM CSS isolation, --vst-* custom properties, theme="auto" colorScheme, and [hidden] override
  const cssProblems = await serve(
    page,
    `<p class="muted" id="outside">outside</p>
     <vehicle-sil-timeline id="t" src="data/fails_beside.timeline.json"></vehicle-sil-timeline>
     <vehicle-sil-timeline id="h" hidden></vehicle-sil-timeline>`,
    '',
    `button { color: rgb(255, 0, 0) !important; }
     .lane { display: none; }
     vehicle-sil-timeline { display: block; }
     body { --vst-bad: rgb(1, 2, 3); }`,
  );
  await page.goto(`${ORIGIN}/test.html`);
  const el = page.locator('#t');
  await expect(el.getByTestId('failure')).toBeVisible();
  await expect(el.getByRole('button', { name: 'Whole run' })).not.toHaveCSS(
    'color',
    'rgb(255, 0, 0)',
  );
  await expect(el.locator('#chart .lane').first()).toBeVisible();
  await expect(page.locator('#outside')).toHaveCSS('color', 'rgb(0, 0, 0)');
  await expect(el.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveCSS(
    'color',
    'rgb(1, 2, 3)',
  );

  const light = 'rgb(247, 247, 245)';
  const dark = 'rgb(19, 21, 24)';
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(el).toHaveCSS('background-color', light);
  await page.evaluate(() => (document.documentElement.style.colorScheme = 'light dark'));
  await expect(el).toHaveCSS('background-color', dark);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(el).toHaveCSS('background-color', light);
  await page.evaluate(() => {
    document.getElementById('t')!.setAttribute('theme', 'dark');
    document.body.style.setProperty('--vst-bad', 'light-dark(rgb(1, 2, 3), rgb(4, 5, 6))');
  });
  await expect(el).toHaveCSS('background-color', dark);
  await expect(el.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveCSS(
    'color',
    'rgb(4, 5, 6)',
  );

  // [hidden] forces display: none even when host page sets display: block
  const hidden = page.locator('#h');
  await expect(hidden).toBeHidden();
  expect(await hidden.evaluate((node) => getComputedStyle(node).display)).toBe('none');
  await hidden.evaluate((node) => ((node as HTMLElement).hidden = false));
  await expect(hidden).toBeVisible();
  expect(cssProblems).toEqual([]);
});

test('two elements on one page keep isolated state/events, and properties set before upgrade apply', async ({
  page,
}) => {
  const problems = await serve(
    page,
    `<vehicle-sil-timeline id="a" src="data/fails_beside.timeline.json" from="100" to="140"></vehicle-sil-timeline>
     <vehicle-sil-timeline id="b" lang="ja"></vehicle-sil-timeline>`,
    `${RECORD}
     fetch('data/motions.timeline.json').then((r) => r.json()).then((json) => {
       const b = document.getElementById('b');
       b.fileName = 'motions.timeline.json';
       b.data = json;
     });`,
  );
  await page.goto(`${ORIGIN}/test.html`);
  const a = page.locator('#a');
  const b = page.locator('#b');
  await expect(a.getByTestId('failure')).toBeVisible();
  await expect(b.getByTestId('passed').getByRole('heading')).toHaveText('通りました: 6 個の手順');
  await expect(a.locator('#range')).toHaveText(/^Showing 100 ms to 140 ms of /);

  await a.locator('#chart').focus();
  await page.keyboard.press('ArrowRight');
  await expect(a.locator('#cursor-time')).toHaveText(/^Cursor /);
  await expect(b.locator('#cursor-time')).toHaveText('仮想時刻');

  await b.locator('#chart .lane.steps g.step[data-step="4"]').click();
  await expect
    .poll(async () => (await events(page)).at(-1)?.slice(1))
    .toEqual(['stepselect', { step: 4 }]);
  expect(problems).toEqual([]);

  // Property assigned before customElements.define() upgrades the element
  const raw = readFileSync(join(REFERENCES, 'fails_beside.timeline.json'), 'utf8');
  await page.route(`${ORIGIN}/late.html`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': CSP },
      body: '<!doctype html><body><vehicle-sil-timeline></vehicle-sil-timeline><script src="late.js"></script></body>',
    }),
  );
  await page.route(`${ORIGIN}/late.js`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `document.querySelector('vehicle-sil-timeline').data = ${JSON.stringify(raw)};
        const s = document.createElement('script'); s.src = 'vehicle-sil-timeline.js'; document.body.append(s);`,
    }),
  );
  await page.goto(`${ORIGIN}/late.html`);
  await expect(page.locator('vehicle-sil-timeline').getByTestId('failure')).toBeVisible();
});

test('src token/headers, redirect refusal without credential leak, late-response discard, and reparent reload', async ({
  page,
}) => {
  const elsewhere: string[] = [];
  const asked: Record<string, string>[] = [];
  const problems = await serve(
    page,
    `<div id="a"><vehicle-sil-timeline id="t"></vehicle-sil-timeline></div><div id="b"></div>`,
    RECORD,
    '',
    (path, headers) => {
      if (path === '/moved.json')
        return { status: 302, body: '', headers: { Location: 'http://elsewhere.test/run.json' } };
      if (path === '/api/timeline/1') {
        asked.push(headers);
        if (headers['authorization'] !== 'Bearer secret')
          return { status: 401, body: '{"error":{"code":"unauthorized","message":"no"}}' };
        return {
          status: 200,
          body: readFileSync(join(REFERENCES, 'write_refused.timeline.json'), 'utf8'),
        };
      }
      return null;
    },
  );
  await page.route('http://elsewhere.test/**', async (route) => {
    elsewhere.push(route.request().url());
    await route.fulfill({ body: '{}' });
  });

  let requests = 0;
  let markSlowReq!: () => void;
  const slowReq = new Promise<void>((r) => (markSlowReq = r));
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => (releaseSlow = r));
  await page.route(`${ORIGIN}/slow.json`, async (route) => {
    if (++requests === 1) {
      markSlowReq();
      await slowGate;
    }
    await route
      .fulfill({ body: readFileSync(join(REFERENCES, 'motions.timeline.json')) })
      .catch(() => undefined);
  });

  await page.goto(`${ORIGIN}/test.html`);
  const el = page.locator('#t');

  // Redirect is refused and never leaks token/headers cross-origin
  await set(page, 't', { token: 'secret', headers: { 'X-Key': 'mine' }, src: '/moved.json' });
  await expect(el.getByRole('alert')).toContainText('does not follow redirects');
  expect(elsewhere).toEqual([]);

  // Token + custom headers reach same-origin endpoint; sessionStorage fallback works too
  await set(page, 't', {
    src: '/api/timeline/1',
    token: 'secret',
    headers: { 'X-Screen': 'mine' },
  });
  await expect(el.getByRole('heading', { level: 2 })).toHaveText('an ECU refuses a write');
  expect(asked.at(-1)).toMatchObject({ authorization: 'Bearer secret', 'x-screen': 'mine' });

  // Stale slow fetch is discarded when newer data replaces it (and fileName changed mid-fetch survives)
  await set(page, 't', { src: 'slow.json' });
  await slowReq;
  try {
    await set(page, 't', {
      fileName: 'shown.json',
      data: readFileSync(join(REFERENCES, 'fails_beside.timeline.json'), 'utf8'),
    });
    await expect(el.getByTestId('failure')).toBeVisible();
    await expect(el.locator('#facts')).toContainText('shown.json');
  } finally {
    releaseSlow();
  }
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
  await expect(el.getByTestId('failure')).toBeVisible();

  // Reparenting DOM node reloads cleanly
  await set(page, 't', { data: null, src: 'slow.json' });
  await page.evaluate(() => document.getElementById('b')!.append(document.getElementById('t')!));
  await expect(el.getByTestId('passed')).toBeVisible();
  expect(problems.filter((p) => !/status of 401/.test(p))).toEqual([]);
});

test('compact mode trailing signal names stay unclipped and left rail resizes by pointer drag & double-click reset', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const longSignalDoc = {
    vehicle_sil_timeline: 2,
    vehicle_sil: '0.9.0',
    file: 'simulation.yaml',
    variant: null,
    params: [],
    time_step_ms: 10,
    scenario: {
      file: 'scenarios/drive.yaml',
      name: 'long signal names',
      status: 'passed',
      over_at_ms: 200,
      end_ms: 200,
    },
    recorded_to_ms: 200,
    variables: [
      {
        name: 'Dashboard.dash.display_speed_kph',
        participant: 'Dashboard',
        type: 'real',
        causality: 'output',
        unit: 'km/h',
        min: 0,
        max: 240,
        items: [],
        ecu_step_ms: 5,
        written: false,
        watched: true,
      },
      {
        name: 'Transmission.trans.engine_comm_lost',
        participant: 'Transmission',
        type: 'bool',
        causality: 'output',
        unit: '',
        min: null,
        max: null,
        items: [],
        ecu_step_ms: 10,
        written: false,
        watched: true,
      },
    ],
    steps: [],
    series: [
      {
        variable: 'Dashboard.dash.display_speed_kph',
        source: 'sampled',
        encoding: 'changes',
        samples: 2,
        first_ms: 0,
        last_ms: 200,
        not_applied_from: null,
        columns: ['at_ms', 'value'],
        points: [
          [0, 0],
          [200, 88],
        ],
      },
      {
        variable: 'Transmission.trans.engine_comm_lost',
        source: 'sampled',
        encoding: 'changes',
        samples: 2,
        first_ms: 0,
        last_ms: 200,
        not_applied_from: null,
        columns: ['at_ms', 'value'],
        points: [
          [0, false],
          [120, true],
        ],
      },
    ],
    lines: [],
    findings: [],
    limits: { points_per_series: 10000, points_total: 100000, dropped: [] },
  };

  const problems = await serve(
    page,
    '<vehicle-sil-timeline id="t" compact></vehicle-sil-timeline>',
    RECORD,
    '',
    (path) =>
      path === '/long.timeline.json' ? { body: JSON.stringify(longSignalDoc) } : undefined,
  );
  await page.goto(`${ORIGIN}/test.html`);
  await set(page, 't', { src: 'long.timeline.json' });

  const el = page.locator('#t');
  await expect(lanes(el)).toHaveText([
    'Dashboard.dash.display_speed_kph',
    'Transmission.trans.engine_comm_lost',
  ]);
  const tails = el.locator('.var-name .var-tail');
  await expect(tails).toHaveText(['display_speed_kph', 'engine_comm_lost']);
  const clipped = await tails.evaluateAll((nodes) =>
    nodes.map((n) => (n as HTMLElement).scrollWidth > (n as HTMLElement).clientWidth + 1),
  );
  expect(clipped).toEqual([false, false]);

  const head = el.locator('.lane:not(.axis):not(.steps) .lane-head').first();
  const plotSvg = el.locator('.lane:not(.axis):not(.steps) .lane-plot svg').first();
  const resizer = el.getByTestId('timeline-rail-resizer');
  await expect(resizer).toBeVisible();

  const initialHeadW = (await head.boundingBox())!.width;
  const initialSvgW = (await plotSvg.boundingBox())!.width;
  const resizerBox = (await resizer.boundingBox())!;

  const startX = resizerBox.x + resizerBox.width / 2;
  const startY = resizerBox.y + resizerBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 120, startY, { steps: 6 });
  await page.mouse.up();

  await expect
    .poll(async () => (await head.boundingBox())!.width)
    .toBeGreaterThan(initialHeadW + 100);
  const widenedHeadW = (await head.boundingBox())!.width;
  const shrunkSvgW = (await plotSvg.boundingBox())!.width;
  expect(Math.abs(widenedHeadW - initialHeadW - (initialSvgW - shrunkSvgW))).toBeLessThanOrEqual(4);

  const movedBox = (await resizer.boundingBox())!;
  await page.mouse.dblclick(movedBox.x + movedBox.width / 2, movedBox.y + movedBox.height / 2);
  await expect
    .poll(async () => Math.abs((await head.boundingBox())!.width - initialHeadW))
    .toBeLessThanOrEqual(2);
  expect(problems).toEqual([]);
});
