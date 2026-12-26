import { expect, test, type Locator, type Page } from '@playwright/test';
import { openMockAngular } from './support/mock-angular';
import { MockGuiServer } from './support/mock-gui-server';
import { widget } from './support/variables-page';

type Writes = Record<string, Record<string, boolean | number>>;
type Targets = Record<string, { incarnation: string; connection_id: number }>;
interface WireWrite {
  run_id: string;
  instance: string;
  writes: Writes;
  targets: Targets;
}

const initialTarget = { run_id: '1', instance: 'inst-a' };
const nextRun = { run_id: '2', instance: 'inst-a' };
const nextInstance = { run_id: '1', instance: 'inst-b' };
const engineTargets: Targets = { Engine: { incarnation: 'inc-Engine', connection_id: 1 } };

const bool = 'engine.enable';
const range = 'engine.throttle';
const count = 'engine.count';
const mode = 'engine.mode';

function angularServer(): MockGuiServer {
  const server = new MockGuiServer({ initialRun: { runId: '1' } });
  server.peers[0]!.variables.push({ name: count, type: 'integer' });
  server.values['Engine']![count] = 10;
  return server;
}

async function holdMouse(page: Page, locator: Locator, fraction = 0.5): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await locator.boundingBox())!;
  await page.mouse.move(x + width * fraction, y + height / 2);
  await page.mouse.down();
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

for (const dense of [false, true]) {
  test.describe(dense ? 'dense variable controls' : 'standard variable controls', () => {
    let server: MockGuiServer;
    let writes: WireWrite[];

    test.beforeEach(async ({ page }) => {
      test.skip(test.info().project.name !== 'static', 'requires the built Angular screen');
      server = angularServer();
      await server.start();
      writes = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/write') {
          writes.push(request.postDataJSON() as WireWrite);
        }
      });
      await openMockAngular(page, server, '/variables');
      await expect(widget(page, 'Engine', count).getByTestId('widget-value')).toHaveText('10');
      if (dense) await page.getByTestId('view-mode-workbench').click();
    });

    test.afterEach(async () => {
      await server?.stop();
    });

    function control(page: Page, name: string, denseTestId: string): Locator {
      const row = widget(page, 'Engine', name);
      return row.getByTestId(dense ? denseTestId : 'widget-control');
    }

    async function swap(page: Page, sameRunId = false): Promise<void> {
      server.switchTarget({
        runId: sameRunId ? '1' : '2',
        instance: sameRunId ? 'inst-b' : 'inst-a',
        values: { Engine: { [count]: 23 } },
      });
      const row = widget(page, 'Engine', count);
      if (dense) await expect(row.getByTestId('dense-number-input')).toHaveValue('23');
      else await expect(row.getByTestId('widget-value')).toHaveText('23');
    }

    async function verifyRecovery(
      page: Page,
      expected: Writes,
      recover: () => Promise<void>,
      target = nextRun,
    ): Promise<void> {
      await settle(page);
      const stale = writes.splice(0);
      await recover();
      await expect.poll(() => writes.length).toBeGreaterThan(0);
      await settle(page);
      expect(stale, 'request bodies from the old interaction').toEqual([]);
      expect(writes).toEqual([{ ...target, writes: expected, targets: engineTargets }]);
    }

    for (const input of ['mouse', 'space'] as const) {
      for (const sameRunId of [false, true]) {
        test(`switch ${input} across ${sameRunId ? 'an instance change' : 'a Run change'}`, async ({
          page,
        }) => {
          const toggle = dense
            ? control(page, bool, 'dense-switch')
            : control(page, bool, '').getByRole('switch');
          await expect(toggle).toHaveAttribute('aria-checked', 'false');
          if (input === 'space') {
            await toggle.focus();
            await page.keyboard.down('Space');
          } else {
            await holdMouse(page, toggle);
          }
          await swap(page, sameRunId);
          if (input === 'space') await page.keyboard.up('Space');
          else await page.mouse.up();
          await verifyRecovery(
            page,
            { Engine: { [bool]: true } },
            () => (input === 'space' ? toggle.press('Space') : toggle.click()),
            sameRunId ? nextInstance : nextRun,
          );
        });
      }
    }

    test('range drag across an instance change', async ({ page }) => {
      const slider = control(page, range, 'dense-slider');
      await expect(slider).toBeEnabled();
      await expect(slider).toHaveValue('20');
      await holdMouse(page, slider, 0.58);
      await expect(slider).not.toHaveValue('20');
      await swap(page, true);
      const { x, y, width, height } = (await slider.boundingBox())!;
      await page.mouse.move(x + width * 0.8, y + height / 2);
      await page.mouse.up();
      await verifyRecovery(
        page,
        { Engine: { [range]: 100 } },
        () => slider.press('End'),
        nextInstance,
      );
    });

    test('enum selection across a Run change', async ({ page }) => {
      const select = control(page, mode, 'dense-select');
      await expect(select).toBeEnabled();
      if (dense) await select.press('Space');
      else {
        await select.click();
        await holdMouse(page, page.getByRole('option', { name: 'Eco' }));
      }
      await swap(page);
      if (dense) {
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
      } else {
        await page.mouse.up();
      }
      await verifyRecovery(page, { Engine: { [mode]: 2 } }, async () => {
        if (dense) await select.selectOption('2');
        else {
          await select.click();
          await page.getByRole('option', { name: 'Sport' }).click();
        }
      });
    });

    if (!dense) {
      test('a held digit cannot restart the numeric slider edit on a new Run', async ({ page }) => {
        const field = widget(page, 'Engine', range).getByTestId('slider-number-input');
        await field.fill('');
        await page.keyboard.down('5');
        await swap(page);
        await page.keyboard.down('5');
        await page.keyboard.up('5');
        await page.keyboard.press('Enter');
        await verifyRecovery(page, { Engine: { [range]: 42 } }, async () => {
          await field.fill('42');
          await page.keyboard.press('Enter');
        });
      });
    }

    test('a held digit cannot restart a draft on another Run', async ({ page }) => {
      const field = control(page, count, 'dense-number-input');
      const commit = dense ? 'Tab' : 'Enter';
      await field.fill('');
      await page.keyboard.down('5');
      await swap(page);
      await page.keyboard.down('5');
      await page.keyboard.up('5');
      await page.keyboard.press(commit);
      await verifyRecovery(page, { Engine: { [count]: 42 } }, async () => {
        await field.fill('42');
        await page.keyboard.press(commit);
      });
    });

    for (const commit of dense ? ['Enter', 'blur'] : ['Enter', 'button']) {
      test(`number ${commit} across an instance change`, async ({ page }) => {
        const field = control(page, count, 'dense-number-input');
        const submit = widget(page, 'Engine', count).getByTestId('widget-submit');
        await field.fill('55');
        if (commit === 'button') await holdMouse(page, submit);
        // For the dense text input, wait on a different control while the old draft is focused.
        server.switchTarget({
          runId: '1',
          instance: 'inst-b',
          values: { Engine: { [range]: 35 } },
        });
        await expect(control(page, range, 'dense-slider')).toHaveValue('35');
        if (commit === 'blur') await page.keyboard.press('Tab');
        else if (commit === 'button') await page.mouse.up();
        else await page.keyboard.press('Enter');
        await verifyRecovery(
          page,
          { Engine: { [count]: 42 } },
          async () => {
            await field.fill('42');
            if (commit === 'blur') await page.keyboard.press('Tab');
            else if (commit === 'button') await submit.click();
            else await field.press('Enter');
          },
          nextInstance,
        );
      });
    }

    test('number draft across a Run change and back before rendering', async ({ page }) => {
      const field = control(page, count, 'dense-number-input');
      await field.fill('55');
      server.switchTarget({ runId: '2' });
      server.switchTarget({ runId: '1', values: { Engine: { [range]: 35 } } });
      await expect(control(page, range, 'dense-slider')).toHaveValue('35');
      if (dense) await page.keyboard.press('Tab');
      else await page.keyboard.press('Enter');
      await verifyRecovery(
        page,
        { Engine: { [count]: 42 } },
        async () => {
          await field.fill('42');
          if (dense) await page.keyboard.press('Tab');
          else await field.press('Enter');
        },
        initialTarget,
      );
    });

    test('range drag commits on release outside the control within the same Run', async ({
      page,
    }) => {
      const slider = control(page, range, 'dense-slider');
      await expect(slider).toHaveValue('20');
      await holdMouse(page, slider, 0.52);
      const { x, y, width, height } = (await slider.boundingBox())!;
      await page.mouse.move(x + width + 20, y + height + 10);
      await page.mouse.up();
      await expect
        .poll(() => writes)
        .toEqual([
          {
            run_id: '1',
            instance: 'inst-a',
            writes: { Engine: { [range]: 100 } },
            targets: engineTargets,
          },
        ]);
    });

    if (!dense) {
      test('Material switch label and same-target reconnect', async ({ page }) => {
        const host = control(page, bool, '');
        const label = host.locator('label');
        const toggle = host.getByRole('switch');
        await expect(toggle).toBeEnabled();
        await holdMouse(page, label);
        server.dropWebSockets();
        await expect.poll(() => server.totalWsConnections).toBe(2);
        await expect(toggle).toBeEnabled();
        await page.mouse.up();
        await verifyRecovery(
          page,
          { Engine: { [bool]: true } },
          () => label.click(),
          initialTarget,
        );
      });

      for (const kind of ['connection', 'gates']) {
        test(`bus ${kind} across a Run change`, async ({ page }) => {
          const button =
            kind === 'connection'
              ? page.getByTestId('bus-toggle').getByRole('switch')
              : page.getByTestId('bus-gate-mode-rx-cut');
          await expect(button).toBeEnabled();
          await holdMouse(page, button);
          await swap(page);
          await page.mouse.up();
          const values: Record<string, boolean> =
            kind === 'connection'
              ? { 'ecu.connected': false }
              : {
                  'ecu.bus.CAN1.connected': true,
                  'ecu.bus.CAN1.tx': true,
                  'ecu.bus.CAN1.rx': false,
                };
          await verifyRecovery(page, { Engine: values }, () => button.click());
        });
      }
    }
  });
}
