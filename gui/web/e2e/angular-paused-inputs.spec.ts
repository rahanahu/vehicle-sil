import { expect, test, type Page } from '@playwright/test';
import { openMockAngular } from './support/mock-angular';
import { MockGuiServer } from './support/mock-gui-server';
import { widget } from './support/variables-page';

const throttle = 'engine.throttle';
const brake = 'dashboard.brake';

async function openVariables(page: Page, server: MockGuiServer, dense: boolean) {
  await openMockAngular(page, server, '/variables');
  const row = widget(page, 'Engine', throttle);
  await expect(row.getByTestId('widget-value')).toHaveText('20 %');
  if (dense) await page.getByTestId('view-mode-workbench').click();
}

async function editThrottle(page: Page, dense: boolean, ...values: number[]) {
  const row = widget(page, 'Engine', throttle);
  const field = row.getByTestId(dense ? 'dense-number-input' : 'slider-number-input');
  for (const value of values) {
    await field.fill(String(value));
    await field.press('Enter');
  }
  await expect(row.getByTestId(dense ? 'dense-unsent' : 'widget-unsent')).toHaveText(
    '未送信（受信値 20）',
  );
}

test.describe('ordinary Angular inputs at a pause', () => {
  let server: MockGuiServer;

  test.beforeEach(async () => {
    test.skip(test.info().project.name !== 'static', 'requires the built Angular screen');
    server = new MockGuiServer({ initialRun: { runId: '1', paused: true } });
    server.peers[1]!.variables.push({ name: brake, type: 'bool' });
    server.values['Dashboard']![brake] = false;
    await server.start();
  });

  test.afterEach(async () => {
    await server?.stop();
  });

  for (const command of ['step', 'resume'] as const) {
    test(`${command} flushes only the last edits and waits for admission`, async ({ page }) => {
      const dense = command === 'resume';
      await openVariables(page, server, dense);
      server.holdWrites = true;
      await editThrottle(page, dense, 20, 50, 80);
      const brakeRow = widget(page, 'Dashboard', brake);
      await brakeRow.getByRole('switch').press('Space');
      await expect(brakeRow.getByTestId(dense ? 'dense-unsent' : 'widget-unsent')).toContainText(
        '未送信',
      );
      expect(server.recordedWrites).toHaveLength(0);

      const button = page.getByTestId(command === 'step' ? 'header-step' : 'resume');
      if (command === 'step') await page.getByTestId('header-step-ms').press('Enter');
      else await button.click();
      const held = await server.waitForHeldWrite();
      expect(held.record.body).toMatchObject({
        run_id: '1',
        instance: 'inst-a',
        writes: {
          Engine: { [throttle]: 80 },
          Dashboard: { [brake]: true },
        },
      });
      await expect(button).toBeDisabled();
      await button.evaluate((node: HTMLButtonElement) => node.click());
      expect(server.recordedWrites).toHaveLength(1);
      expect(server.recordedTimes).toHaveLength(0);

      held.accept();
      await expect
        .poll(() => server.recordedTimes.map((request) => request['command']))
        .toEqual([command]);
      await expect(
        widget(page, 'Engine', throttle).getByTestId(dense ? 'dense-unsent' : 'widget-unsent'),
      ).toHaveCount(0);
      const throttleRow = widget(page, 'Engine', throttle);
      if (dense) await expect(throttleRow.getByTestId('dense-number-input')).toHaveValue('80');
      else await expect(throttleRow.getByTestId('widget-value')).toHaveText('80 %');
      await expect(brakeRow.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    });
  }

  test('a separate tab advances without flushing this tab’s edits and expires them', async ({
    page,
  }) => {
    await openVariables(page, server, false);
    const other = await page.context().newPage();
    try {
      await openVariables(other, server, false);
      await editThrottle(page, false, 80);
      await other.getByTestId('header-step').click();
      await expect(widget(page, 'Engine', throttle).getByTestId('widget-unsent')).toHaveCount(0);
      expect(server.recordedWrites).toHaveLength(0);

      await page.getByTestId('header-step').click();
      await expect
        .poll(() => server.recordedTimes.map((request) => request['command']))
        .toEqual(['step', 'step']);
      expect(server.recordedWrites).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  test('a refused admission is visible and a fresh step makes no repeated write', async ({
    page,
  }) => {
    await openVariables(page, server, false);
    server.holdWrites = true;
    await editThrottle(page, false, 80);
    const step = page.getByTestId('header-step');
    await step.click();
    const held = await server.waitForHeldWrite();
    held.reject(409, 'write-denied', 'could not accept these inputs');
    await expect(page.getByTestId('header-action-error')).toContainText(
      'could not accept these inputs',
    );
    expect(server.recordedTimes).toHaveLength(0);
    await step.click();
    await expect
      .poll(() => server.recordedTimes.map((request) => request['command']))
      .toEqual(['step']);
    expect(server.recordedWrites).toHaveLength(1);
  });
});
