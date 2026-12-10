// シェルのレイアウト検査。画面を足したら ROUTES に足す（すべての主要ブレークポイントで崩れないことを確かめる）。
import { Page, expect, test } from './support/gui-test';
import { guiToken } from './support/gui-server';
import { VIEWPORTS, Viewport, findLayoutProblems } from './support/layout';

test.describe.configure({ mode: 'parallel' });

const ROUTES = [
  { path: '_test/layout', heading: 'レイアウトの試験', english: 'Layout test' },
  { path: '', heading: '実行', english: 'Run' },
  { path: 'variables', heading: '変数', english: 'Variables' },
  { path: 'can', heading: 'CAN モニター', english: 'CAN monitor' },
  { path: 'design', heading: 'ネットワークの設計', english: 'Network design' },
];

// 360px (narrow), 599/600px (drawer <-> tabs boundary), 1024px (tablet/desktop), 1200/1920px (wide)
const KEY_VIEWPORTS = VIEWPORTS.filter((v) => [360, 599, 600, 1024, 1200, 1920].includes(v.width));
const SHOTS_DIR = process.env['VEHICLE_SIL_GUI_SHOTS'];
const SCREENSHOT_WIDTHS = [360, 1024, 1920];

async function open(page: Page, path: string, heading: string) {
  await page.goto(`/${path}#token=${guiToken()}`);
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
}

async function resetScroll(page: Page) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.querySelector('mat-sidenav-content')?.scrollTo(0, 0);
  });
}

async function checkRoutesAcrossViewports(page: Page, lang: 'ja' | 'en') {
  const nav = page.getByTestId('nav');
  for (const route of ROUTES) {
    const heading = lang === 'ja' ? route.heading : route.english;
    await open(page, route.path, heading);
    for (const viewport of KEY_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await resetScroll(page);
      await expect(nav).toHaveAttribute('data-nav-mode', viewport.navMode);
      await expect(page.getByTestId('app-title')).toBeVisible();
      if (lang === 'en') {
        await expect(page.getByTestId('language-menu')).toBeInViewport({ ratio: 1 });
      }
      await expect
        .poll(() => findLayoutProblems(page), {
          message: `${lang} ${route.path || 'run'} at ${viewport.width}x${viewport.height}`,
        })
        .toEqual([]);
      if (SHOTS_DIR && SCREENSHOT_WIDTHS.includes(viewport.width)) {
        await page.screenshot({
          path: `${SHOTS_DIR}/layout-${lang}-${route.path.replace(/\W+/g, '-') || 'run'}-${viewport.width}.png`,
          fullPage: true,
        });
      }
    }
  }
}

test('all routes lay out without overflow or overlap across breakpoints (ja)', async ({ page }) => {
  await checkRoutesAcrossViewports(page, 'ja');
});

test.describe('in English', () => {
  test.use({ locale: 'en-US' });

  test('all routes lay out without overflow or overlap across breakpoints (en)', async ({
    page,
  }) => {
    await checkRoutesAcrossViewports(page, 'en');
  });
});

async function checkNavigation(page: Page, viewport: Viewport) {
  const nav = page.getByTestId('nav');
  const toggle = page.getByTestId('nav-toggle');
  const firstLink = nav.getByRole('link').first();

  if (viewport.navMode === 'drawer') {
    await expect(nav).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(nav).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await firstLink.focus();
    await page.keyboard.press('Escape');
    await expect(nav).toBeHidden();
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    return;
  }

  await expect(toggle).toHaveCount(0);
  await expect(nav).toBeVisible();
  const label = nav.getByText((await firstLink.getAttribute('aria-label')) ?? '');
  await expect(label).toBeVisible();
  await firstLink.focus();
  await page.keyboard.press('Escape');
  await expect(firstLink).toBeFocused();
  await expect(nav).toBeVisible();
}

test('navigation follows drawer/tabs breakpoint (599 <-> 600), content width stays monotonic, and resize stays clean', async ({
  page,
}) => {
  const drawerVp = VIEWPORTS.find((v) => v.width === 599)!;
  const tabsVp = VIEWPORTS.find((v) => v.width === 600)!;

  await page.setViewportSize({ width: drawerVp.width, height: drawerVp.height });
  await open(page, ROUTES[0].path, ROUTES[0].heading);
  await checkNavigation(page, drawerVp);

  await page.setViewportSize({ width: tabsVp.width, height: tabsVp.height });
  await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', 'tabs');
  await checkNavigation(page, tabsVp);

  // Content width never shrinks as window grows, and back-and-forth resize stays clean
  const widths: number[] = [];
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', viewport.navMode);
    widths.push((await page.getByTestId('content').boundingBox())?.width ?? 0);
  }
  for (let i = 1; i < widths.length; i++) {
    expect(
      widths[i],
      `content at ${VIEWPORTS[i].width}px vs ${VIEWPORTS[i - 1].width}px`,
    ).toBeGreaterThanOrEqual(widths[i - 1] - 1);
  }

  await page.setViewportSize({ width: 480, height: 800 });
  await expect(page.getByTestId('nav')).toHaveAttribute('data-nav-mode', 'drawer');
  await expect.poll(() => findLayoutProblems(page)).toEqual([]);
});

test('layout detector catches overflow and card-overflow regressions', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 720 });
  await open(page, ROUTES[0].path, ROUTES[0].heading);
  await page.evaluate(() => {
    const block = document.createElement('div');
    block.style.width = '900px';
    block.textContent = 'fixed';
    document.querySelector('main')?.append(block);
    const word = document.createElement('span');
    word.style.whiteSpace = 'nowrap';
    word.textContent = 'X'.repeat(120);
    document.querySelector('main mat-card mat-card-content')?.append(word);
  });
  const text = (await findLayoutProblems(page)).join('\n');
  expect(text).toMatch(/sticks out of <main>/);
  expect(text).toMatch(/scrolls sideways/);
  expect(text).toMatch(/sticks out of <mat-card/);
});

test('dark color scheme preference and light/dark theme toggle persist in localStorage', async ({
  page,
}) => {
  const bodyLuminance = () =>
    page.evaluate(() => {
      const rgb = getComputedStyle(document.body).backgroundColor;
      const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? []).map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    });

  await page.emulateMedia({ colorScheme: 'dark' });
  await open(page, ROUTES[0].path, ROUTES[0].heading);
  expect(await bodyLuminance()).toBeLessThan(80);

  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(bodyLuminance).toBeGreaterThan(180);

  await page.getByTestId('theme-toggle').click();
  await expect.poll(bodyLuminance).toBeLessThan(80);
  expect(await page.evaluate(() => localStorage.getItem('vehicle-sil-gui-theme'))).toBe('dark');

  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: ROUTES[0].heading })).toBeVisible();
  expect(await bodyLuminance()).toBeLessThan(80);

  await page.getByTestId('theme-toggle').click();
  await expect.poll(bodyLuminance).toBeGreaterThan(180);
  expect(await page.evaluate(() => localStorage.getItem('vehicle-sil-gui-theme'))).toBeNull();
});
