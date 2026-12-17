import { test, expect } from '@playwright/test';
import { MockGuiServer } from './support/mock-gui-server';

for (const override of [false, true]) {
  test(`a copied draft cannot cross servers (override=${override})`, async ({ page }) => {
    const a = new MockGuiServer();
    const b = new MockGuiServer();
    await a.start();
    try {
      await b.start();
      b.routes.set('/', {
        contentType: 'text/html',
        body: `<!doctype html>
      <vsil-session id="a" url="${a.urlFor('/')}" file="private.yaml"><vsil-status></vsil-status></vsil-session>
      <vsil-session id="b" file="other.yaml"><vsil-status></vsil-status><vsil-run-controls></vsil-run-controls></vsil-session>
      <script type="module" src="/vsil/vehicle-sil-gui-elements.mjs"></script>`,
      });
      await page.goto(b.urlFor('/'));
      await expect(page.locator('vsil-status[data-link=online]')).toHaveCount(2);
      await page.evaluate((useOverride) => {
        const run = document.querySelector('vsil-run-controls')!;
        run.draft = { ...document.querySelector('vsil-session')!.draft };
        if (useOverride) run.intent = { record_can: true };
      }, override);
      const start = page.locator('[data-action=start]');
      await expect(start).toHaveAttribute('data-reason', 'client-mismatch');
      await start.evaluate((el) => (el as HTMLButtonElement).click());
      expect(a.recordedRuns).toEqual([]);
      expect(b.recordedRuns).toEqual([]);
      await page.evaluate(() => {
        document.querySelector('vsil-run-controls')!.draft = null;
      });
      await expect(start).toHaveAttribute('aria-disabled', 'false');
      await start.click();
      await expect.poll(() => b.recordedRuns.length).toBe(1);
      expect(b.recordedRuns[0]?.['file']).toBe('other.yaml');
      expect(b.recordedRuns[0]?.['record_can']).toBe(override ? true : undefined);
      expect(a.recordedRuns).toEqual([]);
    } finally {
      await b.stop();
      await a.stop();
    }
  });
}
