// Real Chromium + real Python GUI Server + stub_launcher.py E2E regressions for LaunchDraft & SpeedPreference
// Web Components (D1, D2, and D3/D4/D6/D7 smoke).
// Loads the built `/vsil/vehicle-sil-gui-client.mjs`, `/vsil/vehicle-sil-gui-elements.mjs`, and
// `/vsil/vehicle-sil-elements.css` served by `vehicle-sil-gui --web`.
import { expect, test, type Page } from '@playwright/test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GuiServer,
  REPLAY_LAUNCHER,
  REPOSITORY,
  copyConfigsRoot,
  launchGuiServer,
} from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';
import { scaled } from './support/timeouts';
import { Target, stopRun } from './support/variables-page';

const BUILD_DIR = join(REPOSITORY, 'build', 'gui-client');
const REQUIRED_BUNDLES = [
  'vehicle-sil-gui-client.mjs',
  'vehicle-sil-gui-elements.mjs',
  'vehicle-sil-elements.css',
];

const MODES_SCENARIO_YAML = `# Scenario shared by both simulation-step10.yaml and simulation.yaml for D1/D2/D6 E2E.
vehicle_sil_scenario: 2
name: drive modes
params:
  target_speed: 1700
cases:
  eco:
    params:
      target_speed: 1500
  sport:
    params:
      target_speed: 2500
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Engine.engine.speed: { le: 4000 } }
`;

const TEST_PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>LaunchDraft E2E</title>
    <link rel="stylesheet" href="/vsil/vehicle-sil-elements.css" />
    <script type="module" src="./main.js"></script>
  </head>
  <body>
    <div id="mount"></div>
  </body>
</html>
`;

const TEST_PAGE_MAIN_JS = `import * as client from '/vsil/vehicle-sil-gui-client.mjs';
import * as elements from '/vsil/vehicle-sil-gui-elements.mjs';
window.__vsilClient = client;
window.__vsilElements = elements;
document.body.dataset.vsilLoaded = 'true';
`;

interface SeenLauncherRequest {
  index: number;
  argv: string[];
  request: Record<string, unknown>;
}

interface CapturedRunPost {
  body: Record<string, unknown>;
}

function readSeenServeRequests(seenDir: string): SeenLauncherRequest[] {
  const entries = readdirSync(seenDir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  const out: SeenLauncherRequest[] = [];
  for (const name of entries) {
    const raw = JSON.parse(readFileSync(join(seenDir, name), 'utf8')) as {
      argv: string[];
      text: string;
    };
    if (raw.argv[0] !== 'serve') continue;
    out.push({
      index: Number.parseInt(name, 10),
      argv: raw.argv,
      request: JSON.parse(raw.text) as Record<string, unknown>,
    });
  }
  return out;
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function attachRunPostRecorder(page: Page): CapturedRunPost[] {
  const posts: CapturedRunPost[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/run') {
      posts.push({ body: (req.postDataJSON() ?? {}) as Record<string, unknown> });
    }
  });
  return posts;
}

function attachErrorRecorder(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  return errors;
}

let webDir: string;
let configsDir: string;
let seenRequestsDir: string;
let server: GuiServer;
let target: Target;

test.beforeAll(async () => {
  test.skip(test.info().project.name !== 'static', 'only once');
  for (const name of REQUIRED_BUNDLES) {
    if (!existsSync(join(BUILD_DIR, name))) {
      throw new Error(`${join(BUILD_DIR, name)} is missing: run npm run build:client in gui/web`);
    }
  }
  webDir = mkdtempSync(join(tmpdir(), 'vehicle-sil-launch-draft-web-'));
  writeFileSync(join(webDir, 'index.html'), TEST_PAGE_HTML, 'utf8');
  writeFileSync(join(webDir, 'main.js'), TEST_PAGE_MAIN_JS, 'utf8');

  configsDir = copyConfigsRoot('vehicle-sil-launch-draft-configs-');
  mkdirSync(join(configsDir, 'scenarios'), { recursive: true });
  writeFileSync(join(configsDir, 'scenarios', 'modes.yaml'), MODES_SCENARIO_YAML, 'utf8');

  seenRequestsDir = mkdtempSync(join(tmpdir(), 'vehicle-sil-launch-draft-seen-'));

  server = await launchGuiServer({
    launcher: REPLAY_LAUNCHER,
    root: configsDir,
    config: join(configsDir, 'simulation-step10.yaml'),
    env: {
      REPLAY_TICK_MS: '10',
      REPLAY_SEEN_REQUESTS: seenRequestsDir,
    },
    port: 0,
    web: webDir,
  });
  target = { base: new URL('/', server.url).href, token: server.token };
});

test.afterEach(async ({ page }) => {
  if (target) await stopRun(page, target);
});

test.afterAll(async () => {
  await server?.stop();
  if (webDir) rmSync(webDir, { recursive: true, force: true });
  if (configsDir) rmSync(configsDir, { recursive: true, force: true });
  if (seenRequestsDir) rmSync(seenRequestsDir, { recursive: true, force: true });
});

test.describe('LaunchDraft & SpeedPreference Web Components (real Chromium + Python GUI server + stub_launcher)', () => {
  for (const subscribeOrder of ['before-mount', 'after-mount'] as const) {
    test(`D1 (${subscribeOrder}): selecting scenarios/modes.yaml on simulation-step10.yaml, switching to simulation.yaml + starting inside subscriber sends 0 stale scenario and respects unconfirmed gate`, async ({
      page,
    }) => {
      test.setTimeout(scaled(90_000));
      const errors = attachErrorRecorder(page);
      const runPosts = attachRunPostRecorder(page);
      const baselineSeen = readSeenServeRequests(seenRequestsDir).length;

      // Hold GET /api/configs initially to verify unconfirmed gate (0 POST /api/run while loading).
      const configsGate = createGate();
      const configsGateHit = createGate();
      const configsContinued = createGate();
      let configsIntercepted = false;
      await page.route('**/api/configs', async (route) => {
        if (!configsIntercepted) {
          configsIntercepted = true;
          configsGateHit.release();
          await configsGate.promise;
          await route.continue();
          configsContinued.release();
          return;
        }
        await route.continue();
      });

      await page.goto(server.url);
      await expect(page.locator('body')).toHaveAttribute('data-vsil-loaded', 'true');

      // Mount <vsil-session> with <vsil-status>, <vsil-config-select>, <vsil-run-controls start-paused>.
      await page.evaluate(() => {
        const mount = document.getElementById('mount')!;
        mount.innerHTML = `
          <vsil-session id="sess">
            <vsil-status id="st"></vsil-status>
            <vsil-config-select id="cfg"></vsil-config-select>
            <vsil-run-controls id="rc" start-paused></vsil-run-controls>
          </vsil-session>
        `;
      });

      await configsGateHit.promise;
      const startBtn = page.locator('#rc [data-action="start"]');
      await expect(page.locator('#st')).toHaveAttribute('data-link', 'online');
      await expect(startBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(startBtn).toHaveAttribute('data-reason', 'configs-loading');

      // Clicking Start while configs are unconfirmed MUST send 0 POST /api/run and 0 launcher runs.
      // Use force:true because aria-disabled="true" causes Playwright's default click() to wait for enabled.
      await startBtn.click({ force: true });
      const unconfirmedState = await page.evaluate(() => {
        const sess = document.getElementById('sess') as HTMLElement & {
          draft: { get: () => { fileStatus: string; canStart: boolean } };
        };
        const snap = sess.draft.get();
        return { fileStatus: snap.fileStatus, canStart: snap.canStart };
      });
      expect(unconfirmedState).toEqual({ fileStatus: 'loading', canStart: false });
      expect(runPosts).toHaveLength(0);
      expect(readSeenServeRequests(seenRequestsDir)).toHaveLength(baselineSeen);

      // Release GET /api/configs -> confirmed on simulation-step10.yaml.
      configsGate.release();
      await configsContinued.promise;
      await expect(page.locator('#cfg select')).toHaveValue('simulation-step10.yaml');
      await expect(startBtn).toHaveAttribute('aria-disabled', 'false');

      // Register subscriber BEFORE or AFTER mounting <vsil-scenario-select>.
      await page.evaluate((order) => {
        const sess = document.getElementById('sess') as HTMLElement & {
          draft: {
            get: () => {
              file: string | null;
              fileStatus: string;
              canStart: boolean;
              selection: {
                scenario: string | null;
                case: string | null;
                params: Record<string, string>;
              };
            };
            setFile: (file: string) => void;
            subscribe: (
              fn: (snap: { file: string | null; selection: { scenario: string | null } }) => void,
            ) => () => void;
          };
        };
        const rc = document.getElementById('rc')!;

        const registerSubscriber = () => {
          let triggered = false;
          const record: {
            sawModesOnStep10: boolean;
            afterSwitchSnap: {
              file: string | null;
              scenario: string | null;
              caseVal: string | null;
              params: Record<string, string>;
              canStart: boolean;
            } | null;
          } = { sawModesOnStep10: false, afterSwitchSnap: null };
          (window as unknown as Record<string, unknown>).__d1Record = record;

          const off = sess.draft.subscribe((snap) => {
            if (
              !triggered &&
              snap.file === 'simulation-step10.yaml' &&
              snap.selection.scenario === 'scenarios/modes.yaml'
            ) {
              triggered = true;
              record.sawModesOnStep10 = true;
              // Inside subscriber callback: switch to simulation.yaml and trigger Start immediately!
              sess.draft.setFile('simulation.yaml');
              const now = sess.draft.get();
              record.afterSwitchSnap = {
                file: now.file,
                scenario: now.selection.scenario,
                caseVal: now.selection.case,
                params: { ...now.selection.params },
                canStart: now.canStart,
              };
              rc.querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
              off();
            }
          });
        };

        const mountScenarioSelect = () => {
          const scen = document.createElement('vsil-scenario-select');
          scen.id = 'scen';
          sess.append(scen);
        };

        if (order === 'before-mount') {
          registerSubscriber();
          mountScenarioSelect();
        } else {
          mountScenarioSelect();
          registerSubscriber();
        }
      }, subscribeOrder);

      // Wait for <vsil-scenario-select> to list scenarios/modes.yaml for simulation-step10.yaml.
      const scenSelect = page.locator('#scen select');
      await expect(scenSelect.locator('option[value="scenarios/modes.yaml"]')).toHaveCount(1);

      // Select scenarios/modes.yaml on simulation-step10.yaml -> triggers subscriber -> switches to simulation.yaml -> Starts!
      await scenSelect.selectOption('scenarios/modes.yaml');

      // Wait for run to register and reach paused state.
      await expect(page.locator('#st')).toHaveAttribute('data-run', 'paused', {
        timeout: RUN_TIMEOUT,
      });

      // 1. Verify UI display reflects simulation.yaml and NO scenario selected.
      await expect(page.locator('#cfg select')).toHaveValue('simulation.yaml');
      await expect(scenSelect).toHaveValue('');

      // 2. Verify subscriber observed clean atomic invalidation & public session.draft state.
      const browserSnapshot = await page.evaluate(() => {
        const sess = document.getElementById('sess') as HTMLElement & {
          draft: {
            get: () => {
              file: string | null;
              fileStatus: string;
              selection: {
                scenario: string | null;
                case: string | null;
                params: Record<string, string>;
                record_after_fail_ms: number | null;
              };
            };
          };
          front: {
            status: {
              get: () => {
                file: string | null;
                run_id: string | null;
              };
            };
          } | null;
        };
        const snap = sess.draft.get();
        const status = sess.front?.status.get() ?? null;
        return {
          d1Record: (window as unknown as Record<string, unknown>).__d1Record,
          draft: {
            file: snap.file,
            fileStatus: snap.fileStatus,
            scenario: snap.selection.scenario,
            caseVal: snap.selection.case,
            params: snap.selection.params,
            recordAfterFailMs: snap.selection.record_after_fail_ms,
          },
          frontStatus: status ? { file: status.file, runId: status.run_id } : null,
        };
      });
      const sessionResp = await page.request.get(new URL('api/session', target.base).href, {
        headers: { Authorization: `Bearer ${target.token}` },
      });
      expect(sessionResp.status()).toBe(200);
      const registeredSession = (
        (await sessionResp.json()) as {
          session: { file: string | null; intent: Record<string, unknown> } | null;
        }
      ).session;

      expect(browserSnapshot.d1Record).toEqual({
        sawModesOnStep10: true,
        afterSwitchSnap: {
          file: 'simulation.yaml',
          scenario: null,
          caseVal: null,
          params: {},
          canStart: true,
        },
      });
      expect(browserSnapshot.draft).toEqual({
        file: 'simulation.yaml',
        fileStatus: 'confirmed',
        scenario: null,
        caseVal: null,
        params: {},
        recordAfterFailMs: null,
      });

      // 3. Verify actual POST /api/run: exactly 1 clean POST, ZERO stale scenario!
      expect(runPosts).toHaveLength(1);
      expect(runPosts[0]!.body['file']).toBe('simulation.yaml');
      expect(runPosts[0]!.body['start_paused']).toBe(true);
      expect(runPosts[0]!.body).not.toHaveProperty('scenario');
      expect(runPosts[0]!.body).not.toHaveProperty('case');
      expect(runPosts[0]!.body).not.toHaveProperty('params');
      expect(runPosts[0]!.body).not.toHaveProperty('record_after_fail_ms');

      // 4. Verify registered session conditions on the GUI server and Front status.
      expect(browserSnapshot.frontStatus?.file).toBe('simulation.yaml');
      expect(registeredSession).not.toBeNull();
      expect(registeredSession!.file).toBe('simulation.yaml');
      expect(registeredSession!.intent).not.toHaveProperty('scenario');
      expect(registeredSession!.intent['start_paused']).toBe(true);

      // 5. Verify what actually reached stub_launcher.py via REPLAY_SEEN_REQUESTS.
      const newSeen = readSeenServeRequests(seenRequestsDir).slice(baselineSeen);
      expect(newSeen).toHaveLength(1);
      expect(newSeen[0]!.argv.at(-1)).toMatch(/simulation\.yaml$/);
      expect(newSeen[0]!.request).not.toHaveProperty('scenario');
      expect(newSeen[0]!.request).not.toHaveProperty('case');
      expect(newSeen[0]!.request).not.toHaveProperty('params');
      expect(newSeen[0]!.request).not.toHaveProperty('record_after_fail_ms');
      expect(newSeen[0]!.request['start_paused']).toBe(true);

      // Adjacent gate check: while scenarios list for simulation-step10.yaml is held loading for an explicit scenario,
      // Start MUST stay blocked (0 POST) until scenarios confirm, then 1 clean POST succeeds.
      await page.locator('#rc [data-action="stop"]').click();
      await expect(page.locator('#st')).toHaveAttribute('data-run', 'ended', {
        timeout: RUN_TIMEOUT,
      });

      const scenGate = createGate();
      const scenGateHit = createGate();
      const scenContinued = createGate();
      let heldOnce = false;
      await page.route('**/api/scenarios*', async (route) => {
        if (!heldOnce && route.request().url().includes('simulation-step10.yaml')) {
          heldOnce = true;
          scenGateHit.release();
          await scenGate.promise;
          await route.continue();
          scenContinued.release();
          return;
        }
        await route.continue();
      });

      await page.evaluate(() => {
        const sess = document.getElementById('sess') as HTMLElement & {
          draft: {
            setFile: (file: string) => void;
            update: (patch: Record<string, unknown>) => void;
          };
        };
        sess.draft.setFile('simulation-step10.yaml');
        sess.draft.update({ scenario: 'scenarios/modes.yaml', case: 'eco' });
      });
      await scenGateHit.promise;
      await expect(startBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(startBtn).toHaveAttribute('data-reason', 'scenarios-loading');
      await startBtn.click({ force: true });
      expect(runPosts).toHaveLength(1);
      expect(readSeenServeRequests(seenRequestsDir).slice(baselineSeen)).toHaveLength(1);

      scenGate.release();
      await scenContinued.promise;
      // #812/#809 contract: static scenario + start_paused is explicitly refused (never silently dropped).
      await expect(startBtn).toHaveAttribute('aria-disabled', 'true');
      await expect(startBtn).toHaveAttribute('data-reason', 'start-paused-with-scenario');
      await startBtn.click({ force: true });
      expect(runPosts).toHaveLength(1);
      expect(readSeenServeRequests(seenRequestsDir).slice(baselineSeen)).toHaveLength(1);

      // User explicitly clears start-paused -> Start unlocks and launches the preserved scenario + case.
      await page.locator('#rc input[data-option="start-paused"]').uncheck();
      await expect(startBtn).toHaveAttribute('aria-disabled', 'false');
      await startBtn.click();
      await expect(page.locator('#st')).toHaveAttribute('data-run', 'ended', {
        timeout: RUN_TIMEOUT,
      });
      await expect(page.locator('#st')).toHaveAttribute('data-result', 'ok');
      expect(runPosts).toHaveLength(2);
      expect(runPosts[1]!.body).toMatchObject({
        file: 'simulation-step10.yaml',
        scenario: 'scenarios/modes.yaml',
        case: 'eco',
      });
      expect(runPosts[1]!.body).not.toHaveProperty('start_paused');
      const seenAfterConfirm = readSeenServeRequests(seenRequestsDir).slice(baselineSeen);
      expect(seenAfterConfirm).toHaveLength(2);
      expect(seenAfterConfirm[1]!.request).toMatchObject({
        scenario: 'scenarios/modes.yaml',
        case: 'eco',
      });
      expect(seenAfterConfirm[1]!.request).not.toHaveProperty('start_paused');

      expect(errors).toEqual([]);
    });
  }

  test('D2: detach, move to another parent, and 0-mounted-selector cases on file switch leak 0 file-scoped fields to HTTP or stub_launcher.py, and reattach + Start works cleanly', async ({
    page,
  }) => {
    test.setTimeout(scaled(120_000));
    const errors = attachErrorRecorder(page);
    const runPosts = attachRunPostRecorder(page);
    const baselineSeen = readSeenServeRequests(seenRequestsDir).length;

    await page.goto(server.url);
    await expect(page.locator('body')).toHaveAttribute('data-vsil-loaded', 'true');

    await page.evaluate(() => {
      const mount = document.getElementById('mount')!;
      mount.innerHTML = `
        <vsil-session id="sess">
          <vsil-status id="st"></vsil-status>
          <vsil-config-select id="cfg"></vsil-config-select>
          <vsil-scenario-select id="scen"></vsil-scenario-select>
          <vsil-case-select id="caseSel"></vsil-case-select>
          <vsil-connect id="conn" network="ETH_EXT"></vsil-connect>
          <vsil-run-controls id="rc" start-paused record-can></vsil-run-controls>
          <div id="inner-wrapper"></div>
        </vsil-session>
        <div id="outside-wrapper"></div>
      `;
    });

    const status = page.locator('#st');
    const cfgSelect = page.locator('#cfg select');
    const scenSelect = page.locator('#scen select');
    const connSelect = page.locator('#conn select');
    const startBtn = page.locator('#rc [data-action="start"]');
    const stopBtn = page.locator('#rc [data-action="stop"]');

    await expect(status).toHaveAttribute('data-link', 'online');
    await expect(cfgSelect.locator('option[value="connect.yaml"]')).toHaveCount(1);

    const populateAllFileScopedOnConnect = async () => {
      await cfgSelect.selectOption('connect.yaml');
      await expect(scenSelect.locator('option[value="scenarios/modes.yaml"]')).toHaveCount(1);
      await scenSelect.selectOption('scenarios/modes.yaml');
      await expect(page.locator('#caseSel select option[value="sport"]')).toHaveCount(1);
      await page.locator('#caseSel select').selectOption('sport');
      // Open <vsil-connect> to fetch ETH_EXT bridge targets and pick fake0.
      await connSelect.click();
      await expect(connSelect.locator('option[value="fake0"]')).toHaveCount(1);
      await connSelect.selectOption('fake0');
      await page.evaluate(() => {
        const sess = document.getElementById('sess') as HTMLElement & {
          draft: { update: (patch: Record<string, unknown>) => void };
        };
        sess.draft.update({
          params: { target_speed: '2400' },
          record_after_fail_ms: 250,
        });
      });
    };

    const assertCleanSimulationPostAndLauncher = (postIndex: number, seenIndex: number) => {
      const post = runPosts[postIndex]!.body;
      expect(post['file']).toBe('simulation.yaml');
      expect(post['start_paused']).toBe(true);
      expect(post['record_can']).toBe(true);
      for (const forbidden of ['scenario', 'case', 'params', 'record_after_fail_ms', 'connect']) {
        expect(post, `HTTP POST #${postIndex} must not leak ${forbidden}`).not.toHaveProperty(
          forbidden,
        );
      }
      const seen = readSeenServeRequests(seenRequestsDir).slice(baselineSeen)[seenIndex]!;
      expect(seen.argv.at(-1)).toMatch(/simulation\.yaml$/);
      expect(seen.request['start_paused']).toBe(true);
      expect(seen.request['record_can']).toBe(true);
      for (const forbidden of ['scenario', 'case', 'params', 'record_after_fail_ms', 'connect']) {
        expect(
          seen.request,
          `stub_launcher request #${seenIndex} must not leak ${forbidden}`,
        ).not.toHaveProperty(forbidden);
      }
    };

    // Case 1: DETACH selectors before switching connect.yaml -> simulation.yaml.
    await populateAllFileScopedOnConnect();
    await page.evaluate(() => {
      const stash = document.createDocumentFragment();
      for (const id of ['scen', 'caseSel', 'conn']) {
        const el = document.getElementById(id)!;
        stash.append(el);
      }
      (window as unknown as Record<string, unknown>).__detached = stash;
    });
    await cfgSelect.selectOption('simulation.yaml');
    await expect(startBtn).toHaveAttribute('aria-disabled', 'false');
    await startBtn.click();
    await expect(status).toHaveAttribute('data-run', 'paused', { timeout: RUN_TIMEOUT });
    expect(runPosts).toHaveLength(1);
    assertCleanSimulationPostAndLauncher(0, 0);

    // Stop, REATTACH selectors into <vsil-session>, verify clean UI & Start works cleanly.
    await stopBtn.click();
    await expect(status).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await page.evaluate(() => {
      const sess = document.getElementById('sess')!;
      const stash = (window as unknown as Record<string, DocumentFragment>).__detached!;
      sess.append(stash);
    });
    await expect(scenSelect).toHaveValue('');
    await expect(connSelect).toHaveValue('none');
    await expect(startBtn).toHaveAttribute('aria-disabled', 'false');

    // Case 2: MOVE selectors to another parent (inner wrapper, then outside <vsil-session>) and switch file.
    await populateAllFileScopedOnConnect();
    await page.evaluate(() => {
      const inner = document.getElementById('inner-wrapper')!;
      const outside = document.getElementById('outside-wrapper')!;
      inner.append(document.getElementById('scen')!);
      outside.append(document.getElementById('caseSel')!, document.getElementById('conn')!);
    });
    await cfgSelect.selectOption('simulation.yaml');
    await expect(startBtn).toHaveAttribute('aria-disabled', 'false');
    await startBtn.click();
    await expect(status).toHaveAttribute('data-run', 'paused', { timeout: RUN_TIMEOUT });
    expect(runPosts).toHaveLength(2);
    assertCleanSimulationPostAndLauncher(1, 1);

    // Stop, move selectors back into <vsil-session>, and verify reattach + Start with a newly chosen scenario works!
    await stopBtn.click();
    await expect(status).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await page.evaluate(() => {
      const sess = document.getElementById('sess')!;
      sess.append(
        document.getElementById('scen')!,
        document.getElementById('caseSel')!,
        document.getElementById('conn')!,
      );
    });
    await expect(scenSelect.locator('option[value="scenarios/modes.yaml"]')).toHaveCount(1);
    await expect(scenSelect).toHaveValue('');
    await scenSelect.selectOption('scenarios/modes.yaml');
    await expect(page.locator('#caseSel select option[value="eco"]')).toHaveCount(1);
    await page.locator('#caseSel select').selectOption('eco');
    // #812/#809 contract: static scenario + start_paused refuses Start until user explicitly turns off start-paused.
    await expect(startBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(startBtn).toHaveAttribute('data-reason', 'start-paused-with-scenario');
    await startBtn.click({ force: true });
    expect(runPosts).toHaveLength(2);
    await page.locator('#rc input[data-option="start-paused"]').uncheck();
    await expect(startBtn).toHaveAttribute('aria-disabled', 'false', { timeout: RUN_TIMEOUT });
    await startBtn.click();
    await expect(status).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await expect(status).toHaveAttribute('data-result', 'ok');
    expect(runPosts).toHaveLength(3);
    expect(runPosts[2]!.body).toMatchObject({
      file: 'simulation.yaml',
      scenario: 'scenarios/modes.yaml',
      case: 'eco',
      record_can: true,
    });
    expect(runPosts[2]!.body).not.toHaveProperty('connect');
    expect(runPosts[2]!.body).not.toHaveProperty('start_paused');
    const seenReattach = readSeenServeRequests(seenRequestsDir).slice(baselineSeen)[2]!;
    expect(seenReattach.request).toMatchObject({
      scenario: 'scenarios/modes.yaml',
      case: 'eco',
      record_can: true,
    });
    expect(seenReattach.request).not.toHaveProperty('connect');
    expect(seenReattach.request).not.toHaveProperty('start_paused');

    // Case 3: 0-MOUNTED-SELECTOR case (fresh <vsil-session> with zero scenario/case/connect elements ever mounted).
    await page.evaluate(() => {
      const mount = document.getElementById('mount')!;
      mount.innerHTML = `
        <vsil-session id="sess-zero">
          <vsil-status id="st0"></vsil-status>
          <vsil-config-select id="cfg0"></vsil-config-select>
          <vsil-run-controls id="rc0" start-paused record-can></vsil-run-controls>
        </vsil-session>
      `;
    });
    await expect(page.locator('#st0')).toHaveAttribute('data-link', 'online');
    await expect(page.locator('#cfg0 select option[value="connect.yaml"]')).toHaveCount(1);
    await page.locator('#cfg0 select').selectOption('connect.yaml');
    await page.evaluate(() => {
      const sess = document.getElementById('sess-zero') as HTMLElement & {
        draft: {
          update: (patch: Record<string, unknown>) => void;
          setConnect: (network: string, target: string) => void;
        };
      };
      sess.draft.update({
        scenario: 'scenarios/modes.yaml',
        case: 'sport',
        params: { target_speed: '2400' },
        record_after_fail_ms: 250,
      });
      sess.draft.setConnect('ETH_EXT', 'fake0');
    });
    // Switch file with 0 selectors mounted -> all file-scoped fields must be stripped!
    await page.locator('#cfg0 select').selectOption('simulation.yaml');
    await expect(page.locator('#rc0 [data-action="start"]')).toHaveAttribute(
      'aria-disabled',
      'false',
    );
    await page.locator('#rc0 [data-action="start"]').click();
    await expect(page.locator('#st0')).toHaveAttribute('data-run', 'paused', {
      timeout: RUN_TIMEOUT,
    });
    expect(runPosts).toHaveLength(4);
    assertCleanSimulationPostAndLauncher(3, 3);

    expect(errors).toEqual([]);
  });

  test('D3/D4/D6/D7 smoke: isolated sessions on shared Front, fixed-file 0 GET /api/configs, Free-Run strip & restore, and SpeedPreference outside LaunchDraft', async ({
    page,
  }) => {
    test.setTimeout(scaled(120_000));
    const errors = attachErrorRecorder(page);
    const runPosts = attachRunPostRecorder(page);
    const configGets: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/configs') {
        configGets.push(req.url());
      }
    });
    const baselineSeen = readSeenServeRequests(seenRequestsDir).length;

    await page.goto(server.url);
    await expect(page.locator('body')).toHaveAttribute('data-vsil-loaded', 'true');

    // D4: Fixed-file <vsil-session file="simulation.yaml"> without <vsil-config-select> sends 0 GET /api/configs.
    await page.evaluate(() => {
      const mount = document.getElementById('mount')!;
      mount.innerHTML = `
        <vsil-session id="fixed-sess" file="simulation.yaml">
          <vsil-status id="fixed-st"></vsil-status>
          <vsil-scenario-select id="fixed-scen"></vsil-scenario-select>
          <vsil-case-select id="fixed-case"></vsil-case-select>
          <vsil-run-controls id="fixed-rc" start-paused></vsil-run-controls>
          <vsil-time-controls id="fixed-tc" speeds="0.5 1 2 max"></vsil-time-controls>
        </vsil-session>
      `;
    });

    const fixedStatus = page.locator('#fixed-st');
    const fixedScen = page.locator('#fixed-scen select');
    const fixedCase = page.locator('#fixed-case select');
    const fixedStart = page.locator('#fixed-rc [data-action="start"]');
    const fixedStop = page.locator('#fixed-rc [data-action="stop"]');
    const freeRunCheckbox = page.locator('#fixed-rc input[data-option="free-run"]');
    const speedSelect = page.locator('#fixed-tc select');

    await expect(fixedStatus).toHaveAttribute('data-link', 'online');
    await expect(fixedScen.locator('option[value="scenarios/modes.yaml"]')).toHaveCount(1);
    expect(configGets).toHaveLength(0);

    // D6 + D7: Pick scenario + case + params + record_after_fail_ms, choose speed=2 via <vsil-time-controls>,
    // then toggle Free-Run ON -> Start must strip scenario fields AND include speed=2 (from SpeedPreference, not draft).
    await fixedScen.selectOption('scenarios/modes.yaml');
    await expect(fixedCase.locator('option[value="sport"]')).toHaveCount(1);
    await fixedCase.selectOption('sport');
    await page.evaluate(() => {
      const sess = document.getElementById('fixed-sess') as HTMLElement & {
        draft: { update: (patch: Record<string, unknown>) => void };
      };
      sess.draft.update({
        params: { target_speed: '2400' },
        record_after_fail_ms: 250,
      });
    });
    await speedSelect.selectOption('2');
    await freeRunCheckbox.check();
    await expect(freeRunCheckbox).toBeChecked();
    await expect(fixedStart).toHaveAttribute('aria-disabled', 'false');

    // Verify SpeedPreference is isolated outside LaunchDraft selection.
    const preStartCheck = await page.evaluate(() => {
      const sess = document.getElementById('fixed-sess') as HTMLElement & {
        draft: { get: () => { selection: Record<string, unknown> } };
        speedPreference: { preferred: { get: () => number | 'max' | null } };
      };
      return {
        hasSpeedInSelection: 'speed' in sess.draft.get().selection,
        draftScenario: sess.draft.get().selection['scenario'],
        draftFreeRun: sess.draft.get().selection['freeRun'],
        preferredSpeed: sess.speedPreference.preferred.get(),
      };
    });
    expect(preStartCheck).toEqual({
      hasSpeedInSelection: false,
      draftScenario: 'scenarios/modes.yaml',
      draftFreeRun: true,
      preferredSpeed: 2,
    });

    await fixedStart.click();
    await expect(fixedStatus).toHaveAttribute('data-run', 'paused', { timeout: RUN_TIMEOUT });
    await expect(fixedScen).toBeDisabled();
    await expect(fixedCase).toBeDisabled();
    await expect(freeRunCheckbox).toBeDisabled();
    expect(runPosts).toHaveLength(1);
    expect(runPosts[0]!.body).toMatchObject({
      file: 'simulation.yaml',
      start_paused: true,
      speed: 2,
    });
    for (const stripped of ['scenario', 'case', 'params', 'record_after_fail_ms']) {
      expect(runPosts[0]!.body).not.toHaveProperty(stripped);
    }
    const seenFreeRun = readSeenServeRequests(seenRequestsDir).slice(baselineSeen)[0]!;
    expect(seenFreeRun.request).toMatchObject({ start_paused: true, speed: 2 });
    for (const stripped of ['scenario', 'case', 'params', 'record_after_fail_ms']) {
      expect(seenFreeRun.request).not.toHaveProperty(stripped);
    }

    // D6 restore: stop, uncheck Free-Run -> preserved scenario conflicts with start_paused (refused with explicit reason,
    // 0 POST), then unchecking start-paused launches with previously preserved scenario + case + params!
    await fixedStop.click();
    await expect(fixedStatus).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await expect(fixedScen).toBeEnabled();
    await expect(freeRunCheckbox).toBeEnabled();
    await freeRunCheckbox.uncheck();
    await expect(fixedStart).toHaveAttribute('aria-disabled', 'true');
    await expect(fixedStart).toHaveAttribute('data-reason', 'start-paused-with-scenario');
    await fixedStart.click({ force: true });
    expect(runPosts).toHaveLength(1);
    await page.locator('#fixed-rc input[data-option="start-paused"]').uncheck();
    await expect(fixedStart).toHaveAttribute('aria-disabled', 'false');
    await fixedStart.click();
    await expect(fixedStatus).toHaveAttribute('data-run', 'ended', { timeout: RUN_TIMEOUT });
    await expect(fixedStatus).toHaveAttribute('data-result', 'ok');
    expect(runPosts).toHaveLength(2);
    expect(runPosts[1]!.body).toMatchObject({
      file: 'simulation.yaml',
      scenario: 'scenarios/modes.yaml',
      case: 'sport',
      params: { target_speed: '2400' },
      record_after_fail_ms: 250,
      speed: 2,
    });
    expect(runPosts[1]!.body).not.toHaveProperty('start_paused');
    const seenRestored = readSeenServeRequests(seenRequestsDir).slice(baselineSeen)[1]!;
    expect(seenRestored.request).toMatchObject({
      scenario: 'scenarios/modes.yaml',
      case: 'sport',
      params: { target_speed: '2400' },
      record_after_fail_ms: 250,
      speed: 2,
    });
    expect(seenRestored.request).not.toHaveProperty('start_paused');
    expect(configGets).toHaveLength(0);

    // D3: Two <vsil-session> elements sharing one Front keep completely isolated LaunchDraft instances.
    const d3Result = await page.evaluate(async () => {
      const mount = document.getElementById('mount')!;
      mount.innerHTML = '';
      const clientMod = (
        window as unknown as {
          __vsilClient: { connect: () => Promise<unknown> };
        }
      ).__vsilClient;
      const sharedFront = await clientMod.connect();

      const sessA = document.createElement('vsil-session') as HTMLElement & {
        client: unknown;
        file: string | null;
        draft: {
          get: () => { file: string | null; selection: { scenario: string | null } };
          update: (patch: Record<string, unknown>) => void;
        };
      };
      sessA.client = sharedFront;
      sessA.file = 'simulation-step10.yaml';

      const sessB = document.createElement('vsil-session') as HTMLElement & {
        client: unknown;
        file: string | null;
        draft: {
          get: () => { file: string | null; selection: { scenario: string | null } };
        };
      };
      sessB.client = sharedFront;
      sessB.file = 'simulation.yaml';

      mount.append(sessA, sessB);
      sessA.draft.update({ scenario: 'scenarios/modes.yaml' });
      return {
        distinctDrafts: sessA.draft !== sessB.draft,
        aFile: sessA.draft.get().file,
        aScenario: sessA.draft.get().selection.scenario,
        bFile: sessB.draft.get().file,
        bScenario: sessB.draft.get().selection.scenario,
      };
    });
    expect(d3Result).toEqual({
      distinctDrafts: true,
      aFile: 'simulation-step10.yaml',
      aScenario: 'scenarios/modes.yaml',
      bFile: 'simulation.yaml',
      bScenario: null,
    });

    expect(errors).toEqual([]);
  });
});
