// The standalone timeline page (gui/timeline/timeline.html + page.js + vehicle-sil-timeline.js) under strict CSP.
// Model layout, refused/unknown writes, provenance, and dynamic watch-band / >2^53 logic are covered by gui/timeline/tests/*.test.mjs.
import { Locator, Page, expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY } from './support/gui-server';

const ORIGIN = 'http://timeline.test';
const TIMELINE_SRC = join(REPOSITORY, 'gui/timeline');
const PAGE = join(REPOSITORY, 'build/gui-timeline');
const REFERENCES = join(REPOSITORY, 'tests/launch/timeline');
const FIXTURES = join(TIMELINE_SRC, 'tests/fixtures');
const EMBEDDED = '<script type="application/json" id="timeline-data"></script>';
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'";

test.use({ locale: 'en-US' });

async function serve(page: Page): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(String(error)));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/embedded.html') {
      const data = readFileSync(join(REFERENCES, 'write_refused.timeline.json'), 'utf8');
      const json = JSON.parse(data);
      json.scenario.name = 'a name with </script><b>tags</b> & more';
      const text = JSON.stringify(json).replace(
        /[<>&]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
      );
      const html = readFileSync(join(PAGE, 'timeline.html'), 'utf8').replace(
        EMBEDDED,
        EMBEDDED.replace('><', `>${text}<`),
      );
      await route.fulfill({
        body: html,
        contentType: 'text/html',
        headers: { 'Content-Security-Policy': CSP },
      });
      return;
    }
    const file = pathname.startsWith('/data/')
      ? join(REFERENCES, pathname.slice('/data/'.length))
      : pathname.startsWith('/tests/fixtures/')
        ? join(TIMELINE_SRC, pathname.slice(1))
        : join(PAGE, pathname.slice(1));
    let body: Buffer;
    try {
      body = readFileSync(file);
    } catch {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    const contentType = file.endsWith('.html')
      ? 'text/html'
      : file.endsWith('.js')
        ? 'text/javascript'
        : 'application/json';
    await route.fulfill({ body, contentType, headers: { 'Content-Security-Policy': CSP } });
  });
  return problems;
}

function lane(page: Page, name: string): Locator {
  return page.locator('#chart .lane').filter({
    has: page.locator('.var-name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }),
  });
}

async function hoverAt(page: Page, where: Locator, t: number): Promise<void> {
  const range = (await page.locator('#range').textContent()) ?? '';
  const [, from, to] = /^Showing ([\d.]+) ms to ([\d.]+) ms/.exec(range) ?? [];
  const box = await where.locator('svg.plot').boundingBox();
  if (!box || from === undefined) throw new Error(`no chart or range: ${range}`);
  const x = box.x + ((t - Number(from)) / (Number(to) - Number(from))) * box.width;
  await page.mouse.move(x, box.y + box.height / 2);
}

async function onTopAtCentre(element: Locator): Promise<boolean> {
  await element.scrollIntoViewIfNeeded();
  return element.evaluate((e) => {
    const r = e.getBoundingClientRect();
    const where = e.getRootNode() as Document | ShadowRoot;
    return where.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e;
  });
}

test('timeline page: renders ?src= under CSP, pointer hover updates readouts without axis reflow, and cursor spans chart', async ({
  page,
}) => {
  const problems = await serve(page);
  await page.goto(`${ORIGIN}/timeline.html?src=data/fails_beside.timeline.json`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Scenario timeline');
  await expect(page.getByTestId('failure').getByRole('heading', { level: 3 })).toHaveText(
    'Step 2 failed at 140 ms',
  );
  await expect(page.locator('#chart .lane.failing .var-name')).toHaveText('Body.body.speed');

  // Compact hover updates every signal without changing the axis lane height
  await page.locator('vehicle-sil-timeline').evaluate((el) => el.setAttribute('compact', ''));
  await page.getByRole('button', { name: 'Whole run' }).click();
  const axis = page.locator('#chart .axis');
  await axis.scrollIntoViewIfNeeded();
  const height = (await axis.boundingBox())?.height;
  const level = lane(page, 'Body.level').locator('.hover-readout');
  const speed = lane(page, 'Body.body.speed').locator('.hover-readout');
  await hoverAt(page, axis, 25);
  await expect(level).toContainText('sent 14 · seen 14');
  await expect(speed).toContainText('seen 140');
  expect((await axis.boundingBox())?.height).toBe(height);

  // Cursor line spans the chart vertically across variable lanes
  await page.goto(`${ORIGIN}/timeline.html?src=data/waits.timeline.json`);
  const chart = page.locator('#chart');
  await hoverAt(page, chart.locator('.axis'), 90);
  const cursor = chart.locator('.cursor-line');
  await expect(cursor).toBeVisible();
  const line = (await cursor.boundingBox())!;
  const board = (await chart.boundingBox())!;
  expect(line.y + line.height).toBeCloseTo(board.y + board.height - 1);
  expect(problems).toEqual([]);
});

test('timeline page: SVG z-order keeps not-applied/not-known write marks clickable on top and ?lang=ja wraps long readouts', async ({
  page,
}) => {
  const problems = await serve(page);
  await page.goto(
    `${ORIGIN}/timeline.html?src=tests/fixtures/state_not_applied.timeline.json&lang=ja`,
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await page.getByRole('button', { name: '実行の全体' }).click();

  for (const name of ['Body.mode', 'Body.lamp']) {
    const where = lane(page, name);
    expect(
      await onTopAtCentre(where.locator('g.mark.write rect')),
      `${name}: write mark covered`,
    ).toBe(true);
    expect(
      await onTopAtCentre(where.locator('rect.state.sent.not-known')),
      `${name}: not-known point covered`,
    ).toBe(true);
  }

  await page.locator('#chart').focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
  const readout = lane(page, 'Body.mode').locator('.readout');
  await expect(readout).toHaveText(/^送った値 on \(1\)（ECU に入ったか不明）/);
  expect(await readout.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  expect(problems).toEqual([]);
});

test('timeline page: keyboard filechooser, embedded JSON, XSS sanitization under CSP, and invalid/cross-origin rejection', async ({
  page,
}) => {
  const problems = await serve(page);
  await page.goto(`${ORIGIN}/timeline.html`);

  // Keyboard-only file open
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Open a file' })).toBeFocused();
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  await (await chooser).setFiles(join(FIXTURES, 'dropped_ramp.timeline.json'));
  await expect(page.locator('#facts')).toContainText('timeline file dropped_ramp.timeline.json');

  // Embedded <script type="application/json"> safely decodes escaped HTML tags as text
  await page.goto(`${ORIGIN}/embedded.html`);
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(
    'a name with </script><b>tags</b> & more',
  );
  expect(await page.locator('b').count()).toBe(0);

  // Uploaded XSS payload stays plain text and never executes under CSP
  await page.goto(`${ORIGIN}/timeline.html`);
  const data = JSON.parse(readFileSync(join(REFERENCES, 'write_refused.timeline.json'), 'utf8'));
  const evil = '<img src=x onerror="window.__evil=1"></script><script>window.__evil=2</script>';
  data.scenario.name = evil;
  data.steps[1].message = evil;
  await page.locator('#file').setInputFiles({
    name: 'evil.timeline.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(data)),
  });
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(evil);
  expect(
    await page.evaluate(() => (window as unknown as { __evil?: number }).__evil),
  ).toBeUndefined();
  expect(await page.locator('img, script:not([src]):not([type="application/json"])').count()).toBe(
    0,
  );

  // Legacy format 1 clears prior view; cross-origin ?src= is refused
  const v1Data = { ...data, vehicle_sil_timeline: 1 };
  delete (v1Data as Record<string, unknown>)['recorded_to_ms'];
  await page.locator('#file').setInputFiles({
    name: 'next.timeline.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(v1Data)),
  });
  await expect(page.getByRole('alert')).toContainText(/format 1/);
  await expect(page.locator('#view')).toBeHidden();

  await page.goto(
    `${ORIGIN}/timeline.html?src=${encodeURIComponent('http://elsewhere.test/a.json')}`,
  );
  await expect(page.getByRole('alert')).toContainText(
    "?src= must name a file on this page's own server (http://timeline.test)",
  );
  expect(problems).toEqual([]);
});

test('timeline page: Download JSON button saves the displayed timeline in EN and JA', async ({
  page,
}) => {
  const problems = await serve(page);
  await page.goto(`${ORIGIN}/timeline.html?src=data/fails_beside.timeline.json`);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download JSON' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('fails_beside.timeline.json');
  expect(readFileSync((await download.path())!, 'utf8')).toBe(
    readFileSync(join(REFERENCES, 'fails_beside.timeline.json'), 'utf8'),
  );

  await page.goto(`${ORIGIN}/timeline.html?src=data/fails_beside.timeline.json&lang=ja`);
  const [jaDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'JSON をダウンロード' }).click(),
  ]);
  expect(jaDownload.suggestedFilename()).toBe('fails_beside.timeline.json');
  expect(problems).toEqual([]);
});
