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

test('manual participants: switch-enabled command + stop before join, config manual: true join/stay, and network registry env var', async ({
  page,
  locale,
}) => {
  const lang = languageOf(locale);
  await openRun(page, lang);
  await stopIfRunning(page, lang);

  // 1. Participant switched to manual on simulation.yaml: shows command, stopped before join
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
  const session1 = await start(page);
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
  await expect(result(page, session1)).toBeVisible({ timeout: RUN_TIMEOUT });
  await selectRunTab(page, 'diagnostics');
  await expect(status).toContainText('参加しなかった（自分で起動）');
  await expect(command).toHaveCount(0);

  // 2. Config manual: true (manual.yaml): switch locked on, joins later and stays after end
  await choose(page, 'manual.yaml');
  await openAdvancedOptions(page);
  await page.getByTestId('stop-at-ms').fill('1000');
  await selectRunTab(page, 'diagnostics');
  await expect(manual).toBeChecked();
  await expect(manual).toBeDisabled();
  const session2 = await start(page);
  await selectRunTab(page, 'overview');
  await expect(result(page, session2).getByTestId('result')).toContainText('成功', {
    timeout: RUN_TIMEOUT,
  });
  await selectRunTab(page, 'diagnostics');
  await expect(status).toContainText('参加した（自分で起動）');
  await expect(page.getByTestId('manual-stays-Dashboard')).toContainText(
    '自分で終わらせてください',
  );

  // 3. Network registry (network.yaml): note finding + separated env var copy button
  await choose(page, 'network.yaml');
  await selectRunTab(page, 'diagnostics');
  await expect(
    page
      .getByTestId('check-card')
      .getByTestId('finding')
      .filter({ hasText: 'registry-on-network' }),
  ).toHaveAttribute('data-severity', '2');

  const session3 = await start(page);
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
  await expect(result(page, session3)).toBeVisible({ timeout: RUN_TIMEOUT });
});
