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

test.describe('dense numeric input across live value updates and transitions', () => {
  let server: MockGuiServer;

  test.beforeEach(async () => {
    test.skip(test.info().project.name !== 'static', 'requires the built Angular screen');
    server = new MockGuiServer({ initialRun: { runId: '1', paused: true } });
    await server.start();
  });

  test.afterEach(async () => {
    await server?.stop();
  });

  async function pushLiveThrottle(
    page: Page,
    throttleValue: number,
    speedSentinel: number,
  ): Promise<void> {
    server.values['Engine']![throttle] = throttleValue;
    server.values['Engine']!['engine.speed'] = speedSentinel;
    server.broadcastValues();
    await expect(widget(page, 'Engine', 'engine.speed').getByTestId('dense-value')).toHaveText(
      speedSentinel.toFixed(2),
    );
  }

  test('preserves selected text across incoming live values for typing, clipboard paste, single-digit replacement, and Playwright fill', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openVariables(page, server, true);

    const row = widget(page, 'Engine', throttle);
    const field = row.getByTestId('dense-number-input');
    await expect(field).toHaveValue('20');

    const selectionState = () =>
      field.evaluate((el: HTMLInputElement) => ({
        value: el.value,
        start: el.selectionStart,
        end: el.selectionEnd,
        active: document.activeElement === el,
      }));

    // 1. Typing after Ctrl+A + incoming WS values(70): keeps selection 0..2 and produces '75' (never '7075').
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    expect(await selectionState()).toEqual({ value: '20', start: 0, end: 2, active: true });
    await pushLiveThrottle(page, 70, 2700);
    expect(await selectionState()).toEqual({ value: '20', start: 0, end: 2, active: true });

    await page.keyboard.type('75');
    await expect(field).toHaveValue('75');
    await page.keyboard.press('Enter');
    await expect(row.getByTestId('dense-unsent')).toHaveText('未送信（受信値 70）');
    expect(server.recordedWrites).toHaveLength(0);

    // Flush via Step and verify exact write payload, target, count, and reflected value.
    await page.getByTestId('header-step').click();
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(1);
    expect(server.recordedWrites[0]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 75 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    await expect(field).toHaveValue('75');
    await expect(widget(page, 'Engine', 'engine.speed').getByTestId('dense-value')).toHaveText(
      '2850.00',
    );

    // 2. Real Ctrl+V clipboard paste after Ctrl+A + incoming WS values(30), committed via blur.
    await page.evaluate(() => navigator.clipboard.writeText('65'));
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    expect(await selectionState()).toEqual({ value: '75', start: 0, end: 2, active: true });
    await pushLiveThrottle(page, 30, 1500);
    expect(await selectionState()).toEqual({ value: '75', start: 0, end: 2, active: true });

    await page.keyboard.press('ControlOrMeta+v');
    await expect(field).toHaveValue('65');
    await page.keyboard.press('Tab');
    await expect(row.getByTestId('dense-unsent')).toHaveText('未送信（受信値 30）');
    expect(server.recordedWrites).toHaveLength(1);

    await page.getByTestId('header-step').click();
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(2);
    expect(server.recordedWrites[1]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 65 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    await expect(field).toHaveValue('65');

    // 3. In-range single-digit replacement: incoming '7' while selected -> typing '5' -> stages '5' (never '75').
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    await pushLiveThrottle(page, 7, 810);
    expect(await selectionState()).toEqual({ value: '65', start: 0, end: 2, active: true });

    await page.keyboard.type('5');
    await expect(field).toHaveValue('5');
    await page.keyboard.press('Enter');
    await expect(row.getByTestId('dense-unsent')).toHaveText('未送信（受信値 7）');
    expect(server.recordedWrites).toHaveLength(2);

    await page.getByTestId('header-step').click();
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(3);
    expect(server.recordedWrites[2]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 5 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    await expect(field).toHaveValue('5');

    // 4. Playwright fill() while already focused after step still replaces cleanly.
    await field.fill('45');
    await field.press('Enter');
    await expect(row.getByTestId('dense-unsent')).toHaveText('未送信（受信値 5）');
    await page.getByTestId('header-step').click();
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(4);
    expect(server.recordedWrites[3]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 45 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    await expect(field).toHaveValue('45');
  });

  test('guards bare-focus blur and Enter, supports Escape and IME composition, and discards stale drafts across transitions', async ({
    page,
  }) => {
    await openVariables(page, server, true);

    const row = widget(page, 'Engine', throttle);
    const field = row.getByTestId('dense-number-input');
    await expect(field).toHaveValue('20');

    // Bare-focus + live update + blur: zero writes, refreshes to live value.
    await field.click();
    await pushLiveThrottle(page, 70, 2700);
    await expect(field).toHaveValue('20');
    await page.keyboard.press('Tab');
    await expect(field).toHaveValue('70');
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(0);

    // Bare-focus + live update + Enter while paused: zero writes, refreshes to live value.
    await field.click();
    await pushLiveThrottle(page, 40, 1800);
    await expect(field).toHaveValue('70');
    await page.keyboard.press('Enter');
    await expect(field).toHaveValue('40');
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(0);

    // Escape cancels invalid draft, clears error, refreshes to live value, and keeps focus latched.
    await field.fill('999');
    await field.press('Enter');
    await expect(row.getByTestId('dense-error')).toBeVisible();
    await pushLiveThrottle(page, 35, 1650);
    await page.keyboard.press('Escape');
    await expect(row.getByTestId('dense-error')).toHaveCount(0);
    await expect(field).toHaveValue('35');
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    expect(server.recordedWrites).toHaveLength(0);

    // Still focused after Escape: next live update does not clobber selection.
    await page.keyboard.press('ControlOrMeta+a');
    await pushLiveThrottle(page, 55, 2250);
    await expect(field).toHaveValue('35');

    // IME composition: neither clobbered by live values nor prematurely submitted/cancelled.
    await field.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.value = '4';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await pushLiveThrottle(page, 80, 3000);
    await expect(field).toHaveValue('4');
    await field.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(field).toHaveValue('4');
    await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
    await field.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await page.keyboard.press('Escape');
    await expect(field).toHaveValue('80');

    // Another tab stepping discards uncommitted draft and focus latch with zero writes.
    const other = await page.context().newPage();
    try {
      await openMockAngular(other, server, '/variables');
      await expect(widget(other, 'Engine', throttle).getByTestId('dense-number-input')).toHaveValue(
        '80',
      );
      await field.click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('55');
      await expect(field).toHaveValue('55');

      server.values['Engine']![throttle] = 85;
      server.values['Engine']!['engine.speed'] = 3150;
      await other.getByTestId('header-step').click();
      server.broadcastValues();

      await expect(field).toHaveValue('85');
      await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
      expect(server.recordedWrites).toHaveLength(0);

      // Continuous focus across the other tab's step (no blur or re-click): Ctrl+A re-latches
      // focusValue so incoming live values do not collapse selection before typing '45'.
      expect(await field.evaluate((el) => document.activeElement === el)).toBe(true);
      await page.keyboard.press('ControlOrMeta+a');
      await pushLiveThrottle(page, 90, 3300);
      expect(
        await field.evaluate((el: HTMLInputElement) => ({
          value: el.value,
          start: el.selectionStart,
          end: el.selectionEnd,
          active: document.activeElement === el,
        })),
      ).toEqual({ value: '85', start: 0, end: 2, active: true });
      await page.keyboard.type('45');
      await expect(field).toHaveValue('45');
      await page.keyboard.press('Enter');
      await expect(row.getByTestId('dense-unsent')).toHaveText('未送信（受信値 90）');
      await page.keyboard.press('Escape');
      await other.getByTestId('header-step').click();
      await expect(row.getByTestId('dense-unsent')).toHaveCount(0);
      expect(server.recordedWrites).toHaveLength(0);
    } finally {
      await other.close();
    }

    // Resume to running: bare-focus Enter sends zero writes and refreshes to live value.
    await page.getByTestId('resume').click();
    await expect.poll(() => server.recordedTimes.at(-1)?.['command']).toBe('resume');
    await pushLiveThrottle(page, 50, 2100);
    await expect(field).toHaveValue('50');

    await field.click();
    await pushLiveThrottle(page, 60, 2400);
    await expect(field).toHaveValue('50');
    await page.keyboard.press('Enter');
    await expect(field).toHaveValue('60');
    expect(server.recordedWrites).toHaveLength(0);

    // Peer restart, reconnect, and run switch discard uncommitted drafts with zero writes.
    await field.fill('33');
    server.peers[0]!.incarnation = 'inc-Engine-2';
    server.peers[0]!.connectionId = 2;
    server.values['Engine']![throttle] = 62;
    server.values['Engine']!['engine.speed'] = 2460;
    server.setPeerConnected('Engine', true);
    await expect(field).toHaveValue('62');
    await page.keyboard.press('Tab');
    expect(server.recordedWrites).toHaveLength(0);

    await field.fill('44');
    const prevConnections = server.totalWsConnections;
    server.dropWebSockets();
    await expect.poll(() => server.totalWsConnections).toBeGreaterThan(prevConnections);
    await expect(field).not.toHaveValue('44');
    server.broadcastValues();
    await expect(field).toHaveValue('62');
    await page.keyboard.press('Tab');
    expect(server.recordedWrites).toHaveLength(0);

    await field.fill('66');
    server.switchTarget({
      runId: '2',
      paused: false,
      values: { Engine: { [throttle]: 15, 'engine.speed': 1050 } },
    });
    await expect(field).not.toHaveValue('66');
    server.broadcastValues();
    await expect(field).toHaveValue('15');
    await page.keyboard.press('Tab');
    expect(server.recordedWrites).toHaveLength(0);

    // Fresh edit on the new run and peer target writes once with exact target and value.
    await field.fill('25');
    await field.press('Enter');
    await expect.poll(() => server.recordedWrites.length).toBe(1);
    expect(server.recordedWrites[0]!.body).toMatchObject({
      run_id: '2',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 25 } },
      targets: { Engine: { incarnation: 'inc-Engine-2', connection_id: 2 } },
    });
    await expect(field).toHaveValue('25');

    // Window/tab blur while document.activeElement remains the input commits without re-latching
    // focusValue, so both subsequent live updates and 409-refused fallbacks refresh cleanly.
    await field.fill('55');
    await field.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(new FocusEvent('blur'));
    });
    await expect.poll(() => server.recordedWrites.length).toBe(2);
    expect(server.recordedWrites[1]!.body).toMatchObject({
      run_id: '2',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 55 } },
      targets: { Engine: { incarnation: 'inc-Engine-2', connection_id: 2 } },
    });
    await pushLiveThrottle(page, 80, 3000);
    await expect(field).toHaveValue('80');

    server.holdWrites = true;
    await field.fill('55');
    await field.evaluate((el: HTMLInputElement) => {
      el.dispatchEvent(new FocusEvent('blur'));
    });
    const refused = await server.waitForHeldWrite();
    refused.reject(409, 'write-denied', 'cannot write now');
    server.holdWrites = false;
    await pushLiveThrottle(page, 25, 1350);
    await expect(field).toHaveValue('25');
  });

  test('preserves focused selection across async running write settlement and live ticks', async ({
    page,
  }) => {
    server.runState = 'running';
    server.autoApplyWrites = false;
    server.values['Engine']![throttle] = 7;
    await openMockAngular(page, server, '/variables');
    await expect(widget(page, 'Engine', throttle).getByTestId('widget-value')).toHaveText('7 %');
    await page.getByTestId('view-mode-workbench').click();

    const row = widget(page, 'Engine', throttle);
    const field = row.getByTestId('dense-number-input');
    await expect(field).toHaveValue('7');

    const selectionState = () =>
      field.evaluate((el: HTMLInputElement) => ({
        value: el.value,
        start: el.selectionStart,
        end: el.selectionEnd,
        active: document.activeElement === el,
      }));

    // 1. Enter 40 -> Ctrl+A -> operation:applied arrives while prior reading is still 7 ->
    // typing '5' + Enter writes exactly 5 (never 75) to the exact target.
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('40');
    await page.keyboard.press('Enter');
    await expect.poll(() => server.recordedWrites.length).toBe(1);
    expect(server.recordedWrites[0]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 40 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });

    await page.keyboard.press('ControlOrMeta+a');
    expect(await selectionState()).toEqual({ value: '40', start: 0, end: 2, active: true });

    const firstSeq = server.opSeq;
    server.broadcastSeq({
      type: 'operation',
      run_id: '1',
      seq: firstSeq,
      state: 'applied',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: server.simMs,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await pushLiveThrottle(page, 7, 811);
    expect(await selectionState()).toEqual({ value: '40', start: 0, end: 2, active: true });

    await page.keyboard.type('5');
    await expect(field).toHaveValue('5');
    await page.keyboard.press('Enter');
    await expect.poll(() => server.recordedWrites.length).toBe(2);
    expect(server.recordedWrites[1]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 5 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });

    // 2. After applyOperation + post-sample live tick values(41), Ctrl+A selection stays protected
    // so typing '60' replaces cleanly (never '4160') and reflects 60 once applied.
    await page.keyboard.press('ControlOrMeta+a');
    expect(await selectionState()).toEqual({ value: '5', start: 0, end: 1, active: true });

    server.applyOperation(server.opSeq);
    await expect(widget(page, 'Engine', 'engine.speed').getByTestId('dense-value')).toHaveText(
      '750.00',
    );
    await pushLiveThrottle(page, 41, 1830);
    expect(await selectionState()).toEqual({ value: '5', start: 0, end: 1, active: true });

    await page.keyboard.type('60');
    await expect(field).toHaveValue('60');
    await page.keyboard.press('Enter');
    await expect.poll(() => server.recordedWrites.length).toBe(3);
    expect(server.recordedWrites[2]!.body).toMatchObject({
      run_id: '1',
      instance: 'inst-a',
      writes: { Engine: { [throttle]: 60 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    server.applyOperation(server.opSeq);
    await page.keyboard.press('Tab');
    await expect(field).toHaveValue('60');
    await expect(widget(page, 'Engine', 'engine.speed').getByTestId('dense-value')).toHaveText(
      '2400.00',
    );
  });
});
