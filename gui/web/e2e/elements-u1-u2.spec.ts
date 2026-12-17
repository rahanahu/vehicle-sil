// Real-browser Playwright Chromium E2E for PR 5b U1 (all 6 write elements + <vsil-bus-gates> + <vsil-session>)
// and U2 (<vsil-momentary> release guarantee & release_unconfirmed) using real mouse/keyboard/blur/DOM-move/session-swap.
import { expect, test } from '@playwright/test';
import { MockGuiServer } from './support/mock-gui-server';

const U1_U2_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>PR 5b U1/U2 Real-Browser Harness</title>
    <link rel="stylesheet" href="/vsil/vehicle-sil-elements.css" />
    <style>
      vsil-slider input[type="range"] { width: 320px; }
    </style>
  </head>
  <body>
    <vsil-session id="session">
      <vsil-status id="status"></vsil-status>
      <div id="shared-box">
        <vsil-slider id="slider-change" variable="Engine.engine.throttle" min="0" max="100" step="1" commit-on="change"></vsil-slider>
        <vsil-slider id="slider-input" variable="Engine.engine.throttle" min="0" max="100" step="1" commit-on="input"></vsil-slider>
        <vsil-number id="num-throttle" variable="Engine.engine.throttle" min="0" max="100"></vsil-number>
      </div>
      <vsil-number id="num-rpm" variable="Engine.engine.rpm_cmd" min="0" max="6000"></vsil-number>
      <vsil-select id="sel-mode" variable="Engine.engine.mode"></vsil-select>
      <vsil-switch id="sw-enable" variable="Engine.engine.enable" on="ON" off="OFF"></vsil-switch>
      <vsil-write id="wr-enable" variable="Engine.engine.enable" value="true" label="Force ON" quiet="already"></vsil-write>
      <vsil-momentary id="mom-horn" variable="Engine.engine.horn" label="Horn"></vsil-momentary>
      <vsil-bus-gates id="bus-gates"></vsil-bus-gates>
      <div id="relocate-target"></div>
    </vsil-session>
    <script type="module">
      import '/vsil/vehicle-sil-gui-elements.mjs';
      window.__events = [];
      const box = document.getElementById('shared-box');
      for (const type of ['vsil-write-queued', 'vsil-write-result']) {
        box.addEventListener(type, (ev) => {
          window.__events.push({
            type,
            targetId: ev.target && ev.target.id,
            detail: ev.detail,
          });
        });
      }
      window.__perElEvents = { 'slider-change': [], 'num-throttle': [] };
      for (const id of ['slider-change', 'num-throttle']) {
        const el = document.getElementById(id);
        for (const type of ['vsil-write-queued', 'vsil-write-result']) {
          el.addEventListener(type, (ev) => {
            window.__perElEvents[id].push({ type, ok: ev.detail.ok, seq: ev.detail.seq });
          });
        }
      }
    </script>
  </body>
</html>`;

test.describe('PR 5b Real-Browser U1 & U2 (6 write elements + <vsil-bus-gates> + <vsil-session>)', () => {
  test.beforeAll(() => {
    test.skip(test.info().project.name !== 'static', 'only once');
  });

  test('U1: real mouse/keyboard interactions pin across A->B run switch and same-run_id instance switch, sync multi-element status with single initiator event, and survive DOM move & <vsil-session> swap', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    const serverA = new MockGuiServer({
      instance: 'inst-a',
      initialRun: { runId: '1', paused: false, simMs: 100 },
      routes: { '/': { contentType: 'text/html; charset=utf-8', body: U1_U2_HTML } },
    });
    const serverB = new MockGuiServer({
      instance: 'inst-z',
      initialRun: { runId: '99', paused: false, simMs: 500 },
      initialValues: {
        Engine: {
          'engine.throttle': 77,
          'engine.speed': 2000,
          'engine.rpm_cmd': 3300,
          'engine.mode': 2,
          'engine.enable': true,
          'engine.horn': false,
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': true,
        },
      },
    });
    await serverA.start();
    await serverB.start();

    try {
      await page.goto(serverA.urlFor('/'));
      await expect(page.locator('#status')).toHaveAttribute('data-link', 'online');
      await expect(page.locator('#slider-change input')).toHaveValue('20');
      await expect(page.locator('#num-rpm input')).toHaveValue('1000');

      // 1. <vsil-slider commit-on="change">: real mouse drag start on Run 1 -> switch to Run 2 mid-drag -> out-of-bounds release sends 0 writes to Run 2!
      const scInput = page.locator('#slider-change input');
      const scBox = (await scInput.boundingBox())!;
      const scY = scBox.y + scBox.height / 2;
      await page.mouse.move(scBox.x + scBox.width * 0.2, scY);
      await page.mouse.down();
      await page.mouse.move(scBox.x + scBox.width * 0.75, scY);
      serverA.switchTarget({
        runId: '2',
        instance: 'inst-a',
        values: { Engine: { 'engine.throttle': 15 } },
      });
      // Release outside slider bounding box -> must NOT send Run 1's value to Run 2!
      await expect(scInput).toHaveValue('15');
      await page.mouse.move(scBox.x + scBox.width + 60, scY + 60);
      await page.mouse.up();
      await expect(scInput).toHaveValue('15');
      expect(serverA.recordedWrites).toHaveLength(0);

      // 2. Legitimate single drag on Run 2 -> commits ONCE (vs continuous input coalescing), syncs data-write-status on BOTH slider & sibling number, emits events ONLY from initiator!
      await page.mouse.move(scBox.x + scBox.width * 0.15, scY);
      await page.mouse.down();
      await page.mouse.move(scBox.x + scBox.width + 60, scY + 60);
      await page.mouse.up();
      const sliderWrite = await serverA.waitForRecordedWrite(1);
      expect(sliderWrite.body).toMatchObject({
        instance: 'inst-a',
        run_id: '2',
        writes: { Engine: { 'engine.throttle': 100 } },
      });
      expect(serverA.recordedWrites).toHaveLength(1);
      await expect(page.locator('#slider-change')).toHaveAttribute('data-write-status', 'applied');
      await expect(page.locator('#num-throttle')).toHaveAttribute('data-write-status', 'applied');

      const dedup = await page.evaluate(() => ({
        box: (window as unknown as { __events: { type: string; targetId: string }[] }).__events,
        perEl: (
          window as unknown as {
            __perElEvents: Record<string, { type: string }[]>;
          }
        ).__perElEvents,
      }));
      expect(dedup.box.map((e) => `${e.type}:${e.targetId}`)).toEqual([
        'vsil-write-queued:slider-change',
        'vsil-write-result:slider-change',
      ]);
      expect(dedup.perEl['slider-change']!.map((e) => e.type)).toEqual([
        'vsil-write-queued',
        'vsil-write-result',
      ]);
      expect(dedup.perEl['num-throttle']).toEqual([]);

      // 3. <vsil-number>: real typing mid-edit -> switch to same run_id='2' DIFFERENT instance 'inst-b' -> Enter sends 0 writes & restores inst-b value; fresh edit succeeds!
      const rpmInput = page.locator('#num-rpm input');
      await rpmInput.click();
      await rpmInput.fill('4500');
      serverA.switchTarget({
        runId: '2',
        instance: 'inst-b',
        values: { Engine: { 'engine.rpm_cmd': 1800 } },
      });
      await expect(rpmInput).toHaveValue('1800');
      await rpmInput.press('Enter');
      expect(serverA.recordedWrites).toHaveLength(1); // still only the slider write!

      await rpmInput.fill('2400');
      await rpmInput.press('Enter');
      const rpmWrite = await serverA.waitForRecordedWrite(2);
      expect(rpmWrite.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2400 } });
      expect(rpmWrite.instance).toBe('inst-b');
      await expect(page.locator('#num-rpm')).toHaveAttribute('data-write-status', 'applied');

      // 4. <vsil-switch>, <vsil-write>, <vsil-bus-gates>: real mouse press on inst-b -> switch to Run 3 before mouseup -> 0 writes; then legitimate Space/click on Run 3 succeeds!
      const swBtn = page.locator('#sw-enable button');
      const swBox = (await swBtn.boundingBox())!;
      await page.mouse.move(swBox.x + swBox.width / 2, swBox.y + swBox.height / 2);
      await page.mouse.down();
      serverA.switchTarget({
        runId: '3',
        instance: 'inst-b',
        values: { Engine: { 'engine.enable': false, 'engine.rpm_cmd': 3100 } },
      });
      // Wait deterministically for the browser to observe Run 3 before releasing mouse.
      await expect(rpmInput).toHaveValue('3100');
      await page.mouse.up();
      expect(serverA.recordedWrites).toHaveLength(2); // 0 writes from stale switch press!

      // Keyboard Space activation on <vsil-switch> on Run 3 succeeds cleanly.
      await swBtn.focus();
      await page.keyboard.press('Space');
      const swWrite = await serverA.waitForRecordedWrite(3);
      expect(swWrite.body.writes).toEqual({ Engine: { 'engine.enable': true } });
      await expect(page.locator('#sw-enable')).toHaveAttribute('data-on', 'true');
      // <vsil-write quiet="already"> is now disabled with hidden accessible note.
      await expect(page.locator('#wr-enable button')).toHaveAttribute('aria-disabled', 'true');
      await expect(page.locator('#wr-enable .vsil-note')).toBeHidden();

      // <vsil-bus-gates>: press mouse.down -> switch to Run 4 before mouse.up -> 0 writes; fresh click on Run 4 succeeds.
      const rxCutBtn = page.locator('#bus-gates button[data-mode="rx-cut"]');
      const bgBox = (await rxCutBtn.boundingBox())!;
      await page.mouse.move(bgBox.x + bgBox.width / 2, bgBox.y + bgBox.height / 2);
      await page.mouse.down();
      serverA.switchTarget({
        runId: '4',
        instance: 'inst-b',
        values: { Engine: { 'engine.rpm_cmd': 3200 } },
      });
      await expect(rpmInput).toHaveValue('3200');
      await page.mouse.up();
      expect(serverA.recordedWrites).toHaveLength(3);

      await rxCutBtn.click();
      const bgWrite = await serverA.waitForRecordedWrite(4);
      expect(bgWrite.body.writes).toEqual({
        Engine: {
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': true,
          'ecu.bus.CAN1.rx': false,
        },
      });
      await expect(page.locator('#bus-gates li.vsil-bus-row')).toHaveAttribute(
        'data-mode',
        'rx-cut',
      );

      // 5. <vsil-select> real selection + DOM move/reinsert into #relocate-target continues working without closing parent session.
      await page.evaluate(() => {
        const sel = document.getElementById('sel-mode')!;
        document.getElementById('relocate-target')!.append(sel);
      });
      const selEl = page.locator('#relocate-target #sel-mode select');
      await expect(selEl).toBeEnabled();
      await selEl.selectOption('2');
      const selWrite = await serverA.waitForRecordedWrite(5);
      expect(selWrite.body.writes).toEqual({ Engine: { 'engine.mode': 2 } });

      // 6. Parent <vsil-session> swap to serverB: serverA socket closes, children rebind to serverB's live values!
      const serverBUrl = serverB.urlFor('/');
      await page.evaluate((nextUrl) => {
        const session = document.getElementById('session') as HTMLElement & { url: string };
        session.url = nextUrl;
      }, serverBUrl);
      await serverA.waitForZeroSockets();
      await expect(page.locator('#slider-change input')).toHaveValue('77');
      await expect(page.locator('#num-rpm input')).toHaveValue('3300');
      expect(errors).toEqual([]);
    } finally {
      await serverA.stop();
      await serverB.stop();
    }
  });

  test('U2: <vsil-momentary> real mouse+Space multi-source refcount, early release before ON ack, WS drop release_unconfirmed with 0 compensating OFF, and pagehide keepalive', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    const server = new MockGuiServer({
      instance: 'inst-m',
      initialRun: { runId: '1', paused: false, simMs: 100 },
      routes: { '/': { contentType: 'text/html; charset=utf-8', body: U1_U2_HTML } },
    });
    await server.start();

    try {
      await page.goto(server.urlFor('/'));
      await expect(page.locator('#status')).toHaveAttribute('data-link', 'online');
      const mom = page.locator('#mom-horn');
      const btn = mom.locator('button');
      await expect(btn).toHaveAttribute('aria-disabled', 'false');

      // 1. Real mouse press + Space key multi-source refcount -> mouse.up sends 0 OFF -> Space keyup sends 1 OFF.
      const box = (await btn.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      const on1 = await server.waitForRecordedWrite(1);
      expect(on1.body).toMatchObject({
        instance: 'inst-m',
        run_id: '1',
        writes: { Engine: { 'engine.horn': true } },
      });
      await expect(mom).toHaveAttribute('data-pressed', 'true');

      await btn.focus();
      await page.keyboard.down('Space');
      await page.mouse.up();
      // Space is still holding it -> must stay pressed and NOT send OFF yet.
      await expect(mom).toHaveAttribute('data-pressed', 'true');
      expect(server.recordedWrites).toHaveLength(1);

      await page.keyboard.up('Space');
      const off1 = await server.waitForRecordedWrite(2);
      expect(off1.body).toMatchObject({
        instance: 'inst-m',
        run_id: '1',
        writes: { Engine: { 'engine.horn': false } },
      });
      await expect(mom).toHaveAttribute('data-pressed', 'false');

      // 2. Early release BEFORE ON HTTP ack -> sends single OFF after ON ack; re-press refused until OFF ack!
      server.holdWrites = true;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      const heldOn = await server.waitForHeldWrite();
      await page.mouse.move(box.x + box.width + 60, box.y + box.height + 60);
      await page.mouse.up();
      // Still waiting for ON ack -> no OFF sent yet.
      expect(server.recordedWrites).toHaveLength(3);
      heldOn.accept();
      const heldOff = await server.waitForHeldWrite();
      expect(heldOff.record.body).toMatchObject({
        instance: 'inst-m',
        run_id: '1',
        writes: { Engine: { 'engine.horn': false } },
      });
      // Re-press while OFF is unacknowledged must be refused (0 extra writes).
      await page.mouse.down();
      await page.mouse.up();
      expect(server.recordedWrites).toHaveLength(4);
      server.holdWrites = false;
      heldOff.accept();
      // Wait for OFF ack to settle before next press.
      await expect(mom).toHaveAttribute('data-pressed', 'false');
      await expect(mom).not.toHaveAttribute('data-write-status', 'sending');
      await expect(btn).toHaveAttribute('aria-disabled', 'false');

      // 3. WS drop while pressed -> data-release-unconfirmed="true" + visible note; reconnect sends 0 compensating OFF and preserves unconfirmed!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await server.waitForRecordedWrite(5);
      await expect(mom).toHaveAttribute('data-pressed', 'true');
      server.dropWebSockets();
      await expect(mom).toHaveAttribute('data-release-unconfirmed', 'true');
      await expect(mom.locator('.vsil-note')).toBeVisible();
      await page.mouse.up();
      // Wait for automatic reconnect to complete -> ZERO compensating OFF sent!
      await expect(page.locator('#status')).toHaveAttribute('data-link', 'online');
      expect(server.recordedWrites).toHaveLength(5);
      await expect(mom).toHaveAttribute('data-release-unconfirmed', 'true');

      // 4. Switch to Run 2 -> 0 OFF to Run 2; press on Run 2 then navigate away (pagehide) -> keepalive OFF observed on server!
      server.switchTarget({ runId: '2', instance: 'inst-m' });
      await expect(mom).not.toHaveAttribute('data-release-unconfirmed', 'true');
      expect(server.recordedWrites).toHaveLength(5);

      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      const onRun2 = await server.waitForRecordedWrite(6);
      expect(onRun2.body).toMatchObject({
        instance: 'inst-m',
        run_id: '2',
        writes: { Engine: { 'engine.horn': true } },
      });

      // Navigate away -> triggers real browser `pagehide` -> best-effort keepalive OFF hits server!
      await page.goto('about:blank');
      const keepaliveOff = await server.waitForRecordedWrite(7);
      expect(keepaliveOff.body).toMatchObject({
        instance: 'inst-m',
        run_id: '2',
        writes: { Engine: { 'engine.horn': false } },
      });
      expect(errors).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test('U1 real-browser CDP regressions: <vsil-number> Enter autoRepeat across A->B, <vsil-select> boundary ArrowDown/same-option click recovery, and <vsil-slider> standalone ArrowRight autoRepeat', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    const server = new MockGuiServer({
      instance: 'inst-cdp',
      initialRun: { runId: '1', paused: false, simMs: 100 },
      routes: { '/': { contentType: 'text/html; charset=utf-8', body: U1_U2_HTML } },
    });
    await server.start();

    try {
      await page.goto(server.urlFor('/'));
      await expect(page.locator('#status')).toHaveAttribute('data-link', 'online');
      const cdp = await page.context().newCDPSession(page);

      const dispatchEnter = async (autoRepeat: boolean) => {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r',
          autoRepeat,
        });
      };
      const releaseEnter = async () => {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      };

      // 1A. <vsil-number>: edit '3500' on Run 1 -> switch to Run 2 -> hold Enter (autoRepeat: false -> true) -> 0 writes to Run 2!
      const rpmInput = page.locator('#num-rpm input');
      await expect(rpmInput).toHaveValue('1000');
      await rpmInput.click();
      await rpmInput.fill('3500');
      server.switchTarget({
        runId: '2',
        instance: 'inst-cdp',
        values: { Engine: { 'engine.rpm_cmd': 1800 } },
      });
      await expect(rpmInput).toHaveValue('1800');
      await dispatchEnter(false);
      await dispatchEnter(true);
      await dispatchEnter(true);
      await releaseEnter();
      expect(server.recordedWrites).toHaveLength(0);

      // 1B. <vsil-number>: out-of-range '9999' on Run 2 -> hold Enter (validation error keeps focus) -> switch to Run 3 -> continuing Enter autoRepeat -> 0 writes!
      await rpmInput.fill('9999');
      await dispatchEnter(false);
      await expect(page.locator('#num-rpm')).toHaveAttribute('data-write-status', 'not-applied');
      server.switchTarget({
        runId: '3',
        instance: 'inst-cdp',
        values: { Engine: { 'engine.rpm_cmd': 2100, 'engine.mode': 2 } },
      });
      await expect(rpmInput).toHaveValue('2100');
      await dispatchEnter(true);
      await dispatchEnter(true);
      await releaseEnter();
      expect(server.recordedWrites).toHaveLength(0);

      // Fresh edit + Enter on Run 3 succeeds!
      await rpmInput.fill('2500');
      await dispatchEnter(false);
      await releaseEnter();
      const w1 = await server.waitForRecordedWrite(1);
      expect(w1.runId).toBe('3');
      expect(w1.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2500 } });

      // 2. <vsil-select>: boundary ArrowDown at last option ('2') on Run 3 -> switch to Run 4 -> Run 4 first ArrowUp succeeds!
      const selEl = page.locator('#sel-mode select');
      await expect(selEl).toHaveValue('2');
      await selEl.focus();
      await page.keyboard.press('ArrowDown'); // boundary no-op (no change)
      server.switchTarget({
        runId: '4',
        instance: 'inst-cdp',
        values: { Engine: { 'engine.mode': 2, 'engine.throttle': 10 } },
      });
      await expect(page.locator('#slider-input input')).toHaveValue('10');
      await page.keyboard.press('ArrowUp');
      const w2 = await server.waitForRecordedWrite(2);
      expect(w2.runId).toBe('4');
      expect(w2.body.writes).toEqual({ Engine: { 'engine.mode': 1 } });
      await expect(selEl).toHaveValue('1');

      // 3. <vsil-slider commit-on="input">: standalone CDP ArrowRight autoRepeat: true (no prior autoRepeat: false) -> 0 writes!
      const sliderInput = page.locator('#slider-input input');
      await sliderInput.focus();
      await expect(sliderInput).toHaveValue('10');
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'ArrowRight',
        code: 'ArrowRight',
        windowsVirtualKeyCode: 39,
        nativeVirtualKeyCode: 39,
        autoRepeat: true,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'ArrowRight',
        code: 'ArrowRight',
        windowsVirtualKeyCode: 39,
        nativeVirtualKeyCode: 39,
      });
      await expect(sliderInput).toHaveValue('10');
      expect(server.recordedWrites).toHaveLength(2);

      // Legitimate non-repeat ArrowRight succeeds on Run 4!
      await page.keyboard.press('ArrowRight');
      const w3 = await server.waitForRecordedWrite(3);
      expect(w3.runId).toBe('4');
      expect(w3.body.writes).toEqual({ Engine: { 'engine.throttle': 11 } });
      expect(errors).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test('U1 real-browser <vsil-number> regressions: Focus Fixup after Enter submit does not lock out Set click, and submit-focused Enter/Space/autoRepeat recover cleanly', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    const server = new MockGuiServer({
      instance: 'inst-num-r2',
      initialRun: { runId: '1', paused: false, simMs: 100 },
      routes: { '/': { contentType: 'text/html; charset=utf-8', body: U1_U2_HTML } },
    });
    await server.start();

    try {
      await page.goto(server.urlFor('/'));
      await expect(page.locator('#status')).toHaveAttribute('data-link', 'online');
      const cdp = await page.context().newCDPSession(page);

      const pressKey = async (key: 'Enter' | ' ', autoRepeat = false): Promise<void> => {
        const isEnter = key === 'Enter';
        const code = isEnter ? 'Enter' : 'Space';
        const vk = isEnter ? 13 : 32;
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          text: isEnter ? '\r' : ' ',
          unmodifiedText: isEnter ? '\r' : ' ',
          autoRepeat,
        });
      };
      const releaseKey = async (key: 'Enter' | ' '): Promise<void> => {
        const isEnter = key === 'Enter';
        const code = isEnter ? 'Enter' : 'Space';
        const vk = isEnter ? 13 : 32;
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
        });
      };

      const rpmPart = page.locator('#num-rpm');
      const rpmInput = rpmPart.locator('input');
      const rpmSubmit = rpmPart.locator('button[type="submit"]');
      await expect(rpmInput).toHaveValue('1000');

      // 1. Input value edit -> normal Enter submit (triggers input.disabled = true Focus Fixup without blur) ->
      //    after write completes, Set button click must also submit (not locked out by stuck inputEnterHeld).
      await rpmInput.click();
      await rpmInput.fill('2500');
      await pressKey('Enter', false);
      await releaseKey('Enter');
      const w1 = await server.waitForRecordedWrite(1);
      expect(w1.runId).toBe('1');
      expect(w1.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2500 } });
      await expect(rpmPart).toHaveAttribute('data-write-status', 'applied');
      await expect(rpmInput).toHaveValue('2500');
      await expect(rpmSubmit).toBeEnabled();

      await rpmSubmit.click();
      const w2 = await server.waitForRecordedWrite(2);
      expect(w2.runId).toBe('1');
      expect(w2.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2500 } });
      await expect(rpmPart).toHaveAttribute('data-write-status', 'applied');
      await expect(rpmSubmit).toBeEnabled();

      // 2. Submit button focused -> Enter submit (submit.disabled = true Focus Fixup without blur) ->
      //    after write completes, Set button click must also submit (not locked out by stuck submitHeldKeys).
      await rpmSubmit.focus();
      await expect(rpmSubmit).toBeFocused();
      await pressKey('Enter', false);
      await releaseKey('Enter');
      const w3 = await server.waitForRecordedWrite(3);
      expect(w3.runId).toBe('1');
      expect(w3.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2500 } });
      await expect(rpmPart).toHaveAttribute('data-write-status', 'applied');
      await expect(rpmSubmit).toBeEnabled();

      await rpmSubmit.click();
      const w4 = await server.waitForRecordedWrite(4);
      expect(w4.runId).toBe('1');
      expect(w4.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2500 } });
      await expect(rpmPart).toHaveAttribute('data-write-status', 'applied');
      await expect(rpmSubmit).toBeEnabled();

      // 3. Edit input in Run 1 -> move focus to submit -> Run 1->Run 2 switch ->
      //    1st Enter on submit is invalidated (0 HTTP) -> 2nd Enter succeeds on Run 2 -> Space succeeds on Run 2.
      await rpmInput.click();
      await rpmInput.fill('4000');
      await rpmSubmit.focus();
      await expect(rpmSubmit).toBeFocused();
      server.switchTarget({
        runId: '2',
        instance: 'inst-num-r2',
        values: { Engine: { 'engine.rpm_cmd': 2600 } },
      });
      await expect(rpmInput).toHaveValue('2600');
      await expect(rpmSubmit).toBeFocused();

      // 1st Enter consumes Run 1 edit invalidation (0 writes).
      await pressKey('Enter', false);
      await releaseKey('Enter');
      expect(server.recordedWrites).toHaveLength(4);
      await expect(rpmSubmit).toBeFocused();

      // 2nd Enter while still focused on submit succeeds on Run 2!
      await pressKey('Enter', false);
      await releaseKey('Enter');
      const w5 = await server.waitForRecordedWrite(5);
      expect(w5.runId).toBe('2');
      expect(w5.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2600 } });
      await expect(rpmSubmit).toBeEnabled();

      // Space on submit also succeeds on Run 2!
      await rpmSubmit.focus();
      await expect(rpmSubmit).toBeFocused();
      await pressKey(' ', false);
      await releaseKey(' ');
      const w6 = await server.waitForRecordedWrite(6);
      expect(w6.runId).toBe('2');
      expect(w6.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2600 } });
      await expect(rpmSubmit).toBeEnabled();

      // 4. Submit focused -> standalone autoRepeat: true Enter -> keyUp (0 writes) ->
      //    legitimate non-repeat Enter and Space succeed without leaving focus.
      await rpmSubmit.focus();
      await expect(rpmSubmit).toBeFocused();
      await pressKey('Enter', true);
      await releaseKey('Enter');
      expect(server.recordedWrites).toHaveLength(6);
      await expect(rpmSubmit).toBeFocused();

      await pressKey('Enter', false);
      await releaseKey('Enter');
      const w7 = await server.waitForRecordedWrite(7);
      expect(w7.runId).toBe('2');
      expect(w7.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2600 } });
      await expect(rpmSubmit).toBeEnabled();

      await rpmSubmit.focus();
      await expect(rpmSubmit).toBeFocused();
      await pressKey(' ', true);
      await releaseKey(' ');
      expect(server.recordedWrites).toHaveLength(7);
      await expect(rpmSubmit).toBeFocused();

      await pressKey(' ', false);
      await releaseKey(' ');
      const w8 = await server.waitForRecordedWrite(8);
      expect(w8.runId).toBe('2');
      expect(w8.body.writes).toEqual({ Engine: { 'engine.rpm_cmd': 2600 } });
      expect(errors).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test('U2 x LaunchDraft: changing <vsil-session> file attribute while holding <vsil-momentary> on Run A sends 0 unrequested OFF writes', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    const server = new MockGuiServer({
      instance: 'inst-sess-file',
      initialRun: { runId: '1', paused: false, simMs: 100 },
      routes: { '/': { contentType: 'text/html; charset=utf-8', body: U1_U2_HTML } },
    });
    await server.start();

    try {
      await page.goto(server.urlFor('/'));
      await expect(page.locator('#status')).toHaveAttribute('data-link', 'online');
      const mom = page.locator('#mom-horn');
      const btn = mom.locator('button');
      await expect(btn).toHaveAttribute('aria-disabled', 'false');

      // Press and hold <vsil-momentary> on Run A -> ON write sent.
      const box = (await btn.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      const onWrite = await server.waitForRecordedWrite(1);
      expect(onWrite.body.writes).toEqual({ Engine: { 'engine.horn': true } });
      await expect(mom).toHaveAttribute('data-pressed', 'true');

      // Mutate <vsil-session> file attribute (which recreates owned LaunchDraft without replacing Front).
      const draftFileAfter = await page.evaluate(async () => {
        const sess = document.getElementById('session') as HTMLElement & {
          file: string | null;
          draft: { get: () => { file: string | null } };
        };
        sess.file = 'bench_alt.yaml';
        // Flush microtasks to verify no deferred borrower teardown runs on Front-only parts.
        await Promise.resolve();
        await Promise.resolve();
        return sess.draft.get().file;
      });
      expect(draftFileAfter).toBe('bench_alt.yaml');

      // Held <vsil-momentary> MUST remain pressed with 0 unrequested OFF writes to Run A!
      await expect(mom).toHaveAttribute('data-pressed', 'true');
      expect(server.recordedWrites).toHaveLength(1);

      // Next valid operation: releasing mouse sends the single expected OFF write cleanly.
      await page.mouse.up();
      const offWrite = await server.waitForRecordedWrite(2);
      expect(offWrite.body.writes).toEqual({ Engine: { 'engine.horn': false } });
      await expect(mom).toHaveAttribute('data-pressed', 'false');
      expect(errors).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});

test.describe('U1 desktop button activation', () => {
  for (const scenario of ['add association', 'replace association', 'number Apply'] as const) {
    test(`drops a press across Run replacement and ${scenario}, then accepts one new press`, async ({
      page,
    }) => {
      const number = scenario === 'number Apply';
      const initialFor = scenario === 'add association' ? '' : number ? 'apply' : 'other';
      const server = new MockGuiServer({
        initialRun: { runId: '1' },
        routes: {
          '/': {
            contentType: 'text/html',
            body: `<!doctype html><vsil-session>
              <vsil-number variable="Engine.engine.rpm_cmd"></vsil-number>
              <vsil-switch variable="Engine.engine.enable"></vsil-switch>
              <button id="other" type="button">Other</button>
              <label for="${initialFor}">Activate</label>
              </vsil-session><script type="module" src="/vsil/vehicle-sil-gui-elements.mjs"></script>`,
          },
        },
      });
      await server.start();
      try {
        await page.goto(server.urlFor('/'));
        const button = page.locator(number ? 'vsil-number button' : 'vsil-switch button');
        const input = page.locator('vsil-number input');
        const label = page.locator('label');
        await expect(input).toHaveValue('1000');
        await expect(button).toBeEnabled();
        await button.evaluate((element) => {
          element.id = 'apply';
          element.addEventListener('click', (event) => {
            if (event.isTrusted) {
              const count = Number(element.getAttribute('data-clicks') ?? '0');
              element.setAttribute('data-clicks', String(count + 1));
            }
          });
        });
        const requests: unknown[] = [];
        page.on('request', (request) => {
          if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/write') {
            requests.push(request.postDataJSON());
          }
        });

        if (number) await input.fill('1230');
        await label.hover();
        await page.mouse.down();
        server.switchTarget({
          instance: number ? 'inst-b' : 'inst-a',
          runId: number ? '1' : '2',
          values: { Engine: { 'engine.enable': false, 'engine.rpm_cmd': 2200 } },
        });
        await expect(input).toHaveValue('2200');
        await expect(button).toBeEnabled();
        if (!number) await label.evaluate((element) => element.setAttribute('for', 'apply'));
        await page.mouse.up();

        // Browser-generated label forwarding must reach the button, but it must not write.
        await expect(button).toHaveAttribute('data-clicks', '1');
        await page.evaluate(() => fetch('/api/app'));
        expect.soft(requests).toEqual([]);

        await label.click();
        await expect(button).toHaveAttribute('data-clicks', '2');
        await expect
          .poll(() => requests)
          .toEqual([
            expect.objectContaining(
              number
                ? {
                    instance: 'inst-b',
                    run_id: '1',
                    writes: { Engine: { 'engine.rpm_cmd': 2200 } },
                  }
                : {
                    instance: 'inst-a',
                    run_id: '2',
                    writes: { Engine: { 'engine.enable': true } },
                  },
            ),
          ]);
      } finally {
        await server.stop();
      }
    });
  }

  test('keeps independent clicks, form Enter and selectOption after a canceled Space', async ({
    page,
  }) => {
    const server = new MockGuiServer({
      initialRun: { runId: '1' },
      routes: { '/': { contentType: 'text/html', body: U1_U2_HTML } },
    });
    await server.start();
    try {
      await page.goto(server.urlFor('/'));
      const part = page.locator('#sw-enable');
      const button = part.locator('button');
      await expect(button).toHaveAttribute('aria-disabled', 'false');
      await button.evaluate((element) => {
        element.id = 'enable-button';
        const label = document.createElement('label');
        label.htmlFor = element.id;
        label.textContent = 'Enable engine';
        element.after(label);
        element.addEventListener(
          'keyup',
          (event) => {
            if (event instanceof KeyboardEvent && event.key === ' ') event.preventDefault();
          },
          { once: true },
        );
        element.dispatchEvent(
          new PointerEvent('click', { pointerId: 1, detail: 1, bubbles: true }),
        );
      });
      await button.press('Space');
      await page.evaluate(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await fetch('/api/app');
      });
      expect(server.recordedWrites).toHaveLength(0);

      await button.evaluate((element) => element.click());
      expect((await server.waitForRecordedWrite(1)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '1',
        writes: { Engine: { 'engine.enable': expect.any(Boolean) } },
      });
      await expect(part).toHaveAttribute('data-write-status', 'applied');
      await page
        .locator('label[for="enable-button"]')
        .evaluate((label) => (label as HTMLLabelElement).click());
      expect((await server.waitForRecordedWrite(2)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '1',
        writes: { Engine: { 'engine.enable': expect.any(Boolean) } },
      });

      const numberInput = page.locator('#num-rpm input');
      await numberInput.fill('2370');
      await numberInput.press('Enter');
      expect((await server.waitForRecordedWrite(3)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '1',
        writes: { Engine: { 'engine.rpm_cmd': 2370 } },
      });

      await page.locator('#sel-mode select').selectOption('2');
      expect((await server.waitForRecordedWrite(4)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '1',
        writes: { Engine: { 'engine.mode': 2 } },
      });
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(4);
    } finally {
      await server.stop();
    }
  });

  test('a held digit cannot restart a number edit on another Run', async ({ page }) => {
    const server = new MockGuiServer({
      initialRun: { runId: '1' },
      routes: { '/': { contentType: 'text/html', body: U1_U2_HTML } },
    });
    await server.start();
    try {
      await page.goto(server.urlFor('/'));
      const field = page.locator('#num-rpm input');
      await expect(field).toHaveValue('1000');
      await field.fill('');
      await page.keyboard.down('5');
      server.switchTarget({ runId: '2', values: { Engine: { 'engine.rpm_cmd': 23 } } });
      await expect(field).toHaveValue('23');
      await page.keyboard.down('5');
      await page.keyboard.up('5');
      await page.keyboard.press('Enter');
      await expect(field).toHaveValue('23');
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(0);
      await field.fill('42');
      await field.press('Enter');
      expect((await server.waitForRecordedWrite(1)).body).toMatchObject({
        run_id: '2',
        writes: { Engine: { 'engine.rpm_cmd': 42 } },
      });
    } finally {
      await server.stop();
    }
  });

  test('Escape restores the unsent value and Step sends it from the built elements', async ({
    page,
  }) => {
    const body = U1_U2_HTML.replace(
      '</vsil-session>',
      '<vsil-time-controls label-step="Advance"></vsil-time-controls></vsil-session>',
    );
    const server = new MockGuiServer({
      initialRun: { runId: '1', paused: true, simMs: 100 },
      routes: { '/': { contentType: 'text/html', body } },
    });
    await server.start();
    try {
      await page.goto(server.urlFor('/'));
      const part = page.locator('#num-rpm');
      const field = part.locator('input');
      await expect(field).toHaveValue('1000');
      await field.fill('2000');
      await field.press('Enter');
      await field.fill('3000');
      await field.press('Escape');
      await expect(field).toHaveValue('2000');
      await expect(part.locator('.vsil-unsent')).toBeVisible();
      await expect(part.locator('.vsil-unsent')).toHaveText('Unsent: 2000 (measured: 1000)');
      expect(server.recordedWrites).toHaveLength(0);
      await page.getByRole('button', { name: 'Advance' }).click();
      await expect.poll(() => server.recordedTimes).toMatchObject([{ command: 'step' }]);
      expect(server.recordedWrites).toMatchObject([
        { body: { run_id: '1', writes: { Engine: { 'engine.rpm_cmd': 2000 } } } },
      ]);
      await expect(part.locator('.vsil-unsent')).toBeHidden();
    } finally {
      await server.stop();
    }
  });

  test('pins either mouse button chord and coalesces mouse plus Space; Enter repeat cannot retarget', async ({
    page,
  }) => {
    const server = new MockGuiServer({
      initialRun: { runId: '1' },
      routes: { '/': { contentType: 'text/html', body: U1_U2_HTML } },
    });
    await server.start();
    try {
      await page.goto(server.urlFor('/'));
      const part = page.locator('#sw-enable');
      const button = part.locator('button');
      const input = page.locator('#num-rpm input');
      await expect(button).toHaveAttribute('aria-disabled', 'false');
      await button.evaluate((element) => {
        element.addEventListener('contextmenu', (event) => event.preventDefault());
      });

      for (const [first, second, runId, rpm] of [
        ['right', 'left', '2', 2000],
        ['left', 'right', '3', 3000],
      ] as const) {
        await button.hover();
        await page.mouse.down({ button: first });
        await page.mouse.down({ button: second });
        server.switchTarget({
          runId,
          values: { Engine: { 'engine.enable': false, 'engine.rpm_cmd': rpm } },
        });
        await expect(input).toHaveValue(String(rpm));
        await page.mouse.up({ button: 'left' });
        await page.mouse.up({ button: 'right' });
        await page.evaluate(() => fetch('/api/app'));
        expect(server.recordedWrites).toHaveLength(Number(runId) - 2);
        // The same chord begun on the new run proves each order can activate.
        await page.mouse.down({ button: first });
        await page.mouse.down({ button: second });
        await page.mouse.up({ button: 'left' });
        await page.mouse.up({ button: 'right' });
        expect((await server.waitForRecordedWrite(Number(runId) - 1)).body).toMatchObject({
          instance: 'inst-a',
          run_id: runId,
          writes: { Engine: { 'engine.enable': expect.any(Boolean) } },
        });
      }
      await expect(part).toHaveAttribute('data-write-status', 'applied');

      await button.focus();
      await page.keyboard.down('Space');
      await button.click();
      await page.keyboard.up('Space');
      expect((await server.waitForRecordedWrite(3)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '3',
        writes: { Engine: { 'engine.enable': expect.any(Boolean) } },
      });
      await expect(part).toHaveAttribute('data-write-status', 'applied');
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(3);

      await page.keyboard.down('Enter');
      expect((await server.waitForRecordedWrite(4)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '3',
        writes: { Engine: { 'engine.enable': expect.any(Boolean) } },
      });
      server.switchTarget({
        runId: '4',
        instance: 'inst-b',
        values: { Engine: { 'engine.enable': false, 'engine.rpm_cmd': 4000 } },
      });
      await expect(input).toHaveValue('4000');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(4);

      await button.press('Enter');
      expect((await server.waitForRecordedWrite(5)).body).toMatchObject({
        instance: 'inst-b',
        run_id: '4',
        writes: { Engine: { 'engine.enable': expect.any(Boolean) } },
      });
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(5);
    } finally {
      await server.stop();
    }
  });

  test('pins Space despite stopped keydown propagation and accepts a new Enter before Space is released', async ({
    page,
  }) => {
    const server = new MockGuiServer({
      initialRun: { runId: '1' },
      routes: { '/': { contentType: 'text/html', body: U1_U2_HTML } },
    });
    await server.start();
    try {
      await page.goto(server.urlFor('/'));
      const part = page.locator('#sw-enable');
      const button = part.locator('button');
      const input = page.locator('#num-rpm input');
      await expect(button).toHaveAttribute('aria-disabled', 'false');
      await page.evaluate(() => {
        for (const type of ['keydown', 'keyup']) {
          window.addEventListener(type, (event) => event.stopPropagation(), {
            capture: true,
            once: true,
          });
        }
      });
      await button.focus();
      await page.keyboard.down('Space');
      server.switchTarget({ runId: '2', values: { Engine: { 'engine.rpm_cmd': 2000 } } });
      await expect(input).toHaveValue('2000');
      await page.keyboard.up('Space');
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(0);

      await button.press('Space');
      expect((await server.waitForRecordedWrite(1)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '2',
      });
      await expect(button).toHaveAttribute('aria-disabled', 'false');

      await page.keyboard.down('Space');
      server.switchTarget({ runId: '3', values: { Engine: { 'engine.rpm_cmd': 3000 } } });
      await expect(input).toHaveValue('3000');
      await button.press('Enter');
      expect((await server.waitForRecordedWrite(2)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '3',
      });
      await expect(button).toHaveAttribute('aria-disabled', 'false');
      await page.keyboard.up('Space');
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(2);
      await button.click();
      expect((await server.waitForRecordedWrite(3)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '3',
      });

      await expect(button).toHaveAttribute('aria-disabled', 'false');
      await button.focus();
      await page.keyboard.down('Space');
      await input.focus();
      await button.focus();
      await page.keyboard.up('Space');
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(3);

      await button.press('Space');
      expect((await server.waitForRecordedWrite(4)).body).toMatchObject({
        instance: 'inst-a',
        run_id: '3',
      });
      await page.evaluate(() => fetch('/api/app'));
      expect(server.recordedWrites).toHaveLength(4);
    } finally {
      await server.stop();
    }
  });
});
