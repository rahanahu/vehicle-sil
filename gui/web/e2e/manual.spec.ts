// 自分で起動する participant（manual-participants）を、本物の GUI サーバーと stub_launcher.py で通す。
import { expect, test } from './support/gui-test';
import {
  RUN_TIMEOUT,
  choose,
  languageOf,
  openAdvancedOptions,
  openRun,
  press,
  result,
  selectRunTab,
  start,
  stopButton,
  stopIfRunning,
} from './support/run-page';

test.describe.configure({ mode: 'parallel' });

test.beforeEach(async ({ page, locale }) => {
  const lang = languageOf(locale);
  await openRun(page, lang);
  await stopIfRunning(page, lang);
});

test('manual participant enabled via switch shows launch command and reports did-not-join on stop', async ({
  page,
}) => {
  await choose(page, 'simulation.yaml');
  await selectRunTab(page, 'diagnostics');
  const manual = page.getByTestId('manual-Dashboard').getByRole('switch');
  const checked = page.waitForRequest(
    (r) => r.url().endsWith('/api/check') && r.postDataJSON()?.manual?.includes('Dashboard'),
  );
  await manual.click();
  await checked;
  await expect(page.getByTestId('check-participant-Dashboard')).toContainText(
    'ランチャーは起動しません',
  );

  const sent = page.waitForRequest((r) => r.url().endsWith('/api/run'));
  const session = await start(page);
  expect((await sent).postDataJSON()).toMatchObject({ manual: ['Dashboard'] });
  const status = page.getByTestId('status-Dashboard');
  await expect(status).toContainText('自分で起動する: 参加を待っています', {
    timeout: RUN_TIMEOUT,
  });
  const command = page.getByTestId('manual-command-Dashboard');
  await expect(command.locator('pre')).toContainText('--name Dashboard --registry-uri');
  await expect(command.locator('code.directory')).not.toBeEmpty();

  await press(stopButton(page));
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'diagnostics');
  await expect(status).toContainText('参加しなかった（自分で起動）');
  await expect(command).toHaveCount(0);
});

test('config manual: true locks switch on, joins later, and reminds user to stop process after end', async ({
  page,
}) => {
  await choose(page, 'manual.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  await selectRunTab(page, 'diagnostics');
  const manual = page.getByTestId('manual-Dashboard').getByRole('switch');
  await expect(manual).toBeChecked();
  await expect(manual).toBeDisabled();
  const session = await start(page);
  await selectRunTab(page, 'overview');
  await expect(result(page, session).getByTestId('result')).toContainText('成功', {
    timeout: RUN_TIMEOUT,
  });
  await selectRunTab(page, 'diagnostics');
  await expect(page.getByTestId('status-Dashboard')).toContainText('参加した（自分で起動）');
  await expect(page.getByTestId('manual-stays-Dashboard')).toContainText(
    '自分で終わらせてください',
  );
});

test('network registry shows note finding and separates VEHICLE_SIL_LISTEN_ON_NETWORK env var', async ({
  page,
}) => {
  await choose(page, 'network.yaml');
  await selectRunTab(page, 'diagnostics');
  await expect(
    page
      .getByTestId('check-card')
      .getByTestId('finding')
      .filter({ hasText: 'registry-on-network' }),
  ).toHaveAttribute('data-severity', '2');

  const session = await start(page);
  const command = page.getByTestId('manual-command-Dashboard');
  const variable = command
    .getByTestId('manual-environment-Dashboard')
    .getByTestId('manual-variable-VEHICLE_SIL_LISTEN_ON_NETWORK');
  await expect(variable.locator('.variable-name')).toHaveText('VEHICLE_SIL_LISTEN_ON_NETWORK', {
    timeout: RUN_TIMEOUT,
  });
  await expect(variable.locator('.variable-value')).toHaveText('1');
  await expect(variable.getByRole('button')).toHaveAttribute(
    'title',
    'VEHICLE_SIL_LISTEN_ON_NETWORK=1',
  );
  await expect(command.locator('pre')).not.toContainText('VEHICLE_SIL_LISTEN_ON_NETWORK');

  await press(stopButton(page));
  await expect(command).toHaveCount(0);
  await selectRunTab(page, 'overview');
  await expect(result(page, session)).toBeVisible({ timeout: RUN_TIMEOUT });
});
