// Real-browser E2E for:
// 1. Official `examples/ecu_main/panels/rpm-bar.js` + writable `definePanel` hot-reloaded mid-Run via `↻`:
//    verifies `<style data-vsil-panel-style>` survives, DOM nodes do not duplicate, WebSocket watch
//    subscriptions do not leak/duplicate, and button clicks send a single `POST api/write`.
// 2. Published Recipe 5 (`client.variables(...)` + `client.status.subscribe`) extracted directly from
//    `gui/client/README.md` and `gui/client/README.ja.md` and executed under `--web`:
//    verifies waiting for first sample, live, ECU disconnect cached value shown as stale (not live),
//    paused, final value of ended run, next-run starting (while snapshot is unchanged -> does NOT
//    leak previous Run's final value), ended with no sample, full non-truncated Run IDs, EN/JA
//    parity, and `/timeline/` availability under `--web`.
import { expect, test, type WebSocketRoute } from '@playwright/test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import {
  CONFIGS,
  GuiServer,
  REPLAY_LAUNCHER,
  REPOSITORY,
  copyConfigsRoot,
  launchGuiServer,
} from './support/gui-server';
import { RUN_TIMEOUT } from './support/run-page';
import { scaled } from './support/timeouts';
import { Target, openVariables, startRun, stopRun } from './support/variables-page';

const CONTROL_FEATURES =
  'events,stdin-commands,request,stdin-run-until,state,check-variables,speed,start-paused,manual-participants,time-commands,control-links,control-server,initial-control-v1,scenario,timeline';
const CLIENT_BUILD = join(REPOSITORY, 'build', 'gui-client');

function ensureClientBundlesBuilt(): void {
  for (const name of [
    'vehicle-sil-gui-client.mjs',
    'vehicle-sil-gui-elements.mjs',
    'vehicle-sil-gui-panel.mjs',
    'panel.d.ts',
  ]) {
    if (!existsSync(join(CLIENT_BUILD, name))) {
      throw new Error(
        `${join(CLIENT_BUILD, name)} is missing: run npm run build:client in gui/web first`,
      );
    }
  }
}

test.describe('custom panel mid-run reload (rpm-bar + writable definePanel)', () => {
  let rootDir: string;
  let server: GuiServer;
  let target: Target;

  test.beforeAll(async () => {
    test.skip(test.info().project.name !== 'static', 'runs against static server build');
    ensureClientBundlesBuilt();
    rootDir = copyConfigsRoot('vehicle-sil-panel-reload-');
    mkdirSync(join(rootDir, 'panels'), { recursive: true });
    cpSync(
      join(REPOSITORY, 'examples', 'ecu_main', 'panels', 'rpm-bar.js'),
      join(rootDir, 'panels', 'rpm-bar.js'),
    );
    writeFileSync(
      join(rootDir, 'panels', 'step-panel.js'),
      `
import { definePanel } from '/vsil/vehicle-sil-gui-panel.mjs';

definePanel('step-panel', {
  styles: 'step-panel .step-body { display: flex; gap: 0.5rem; align-items: center; }',
  mount(ctx) {
    const handle = ctx.variable(0);
    const root = document.createElement('div');
    root.className = 'step-body';
    ctx.host.append(root);
    if (!handle) {
      root.textContent = 'no variable';
      return;
    }
    const output = document.createElement('output');
    output.dataset.testid = 'step-panel-value';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.testid = 'step-panel-write';
    btn.textContent = 'Set 75';
    root.replaceChildren(output, btn);

    const render = (snap) => {
      globalThis.__stepPanelSubscribeCalls = (globalThis.__stepPanelSubscribeCalls ?? 0) + 1;
      root.dataset.availability = snap.view.availability;
      output.textContent = snap.text || '—';
      btn.disabled = !snap.can_write || snap.writing;
    };
    render(handle.get());
    handle.subscribe(render, { periodMs: 100 });
    btn.addEventListener(
      'click',
      () => {
        void handle.write(75).catch(() => undefined);
      },
      { signal: ctx.signal },
    );
  },
});
`,
    );
    writeFileSync(
      join(rootDir, 'forever.dashboard.yaml'),
      `vehicle_sil_dashboard: 2
title: Panel reload check
panels: [panels/rpm-bar.js, panels/step-panel.js]
sections:
  - title: Engine
    items:
      - panel: rpm-bar
        label: Engine speed (panel)
        variables: [Engine.engine.speed]
        options: { max: 4000 }
      - panel: step-panel
        label: Demand writer (panel)
        variables: [Engine.engine.demand]
`,
    );

    server = await launchGuiServer({
      launcher: REPLAY_LAUNCHER,
      root: rootDir,
      config: join(rootDir, 'forever.yaml'),
      env: { REPLAY_TICK_MS: '20', REPLAY_FEATURES: CONTROL_FEATURES, REPLAY_VARIABLES: 'more' },
      port: 0,
    });
    target = { base: new URL('/', server.url).href, token: server.token };
  });

  test.afterEach(async ({ page }) => {
    if (target) await stopRun(page, target);
  });

  test.afterAll(async () => {
    await server?.stop();
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  test('reloading rpm-bar and a writable definePanel during a Run does not duplicate display, styles, subscriptions, or writes', async ({
    page,
  }) => {
    test.setTimeout(scaled(120_000));
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    const activeWatches = new Set<number>();
    const watchCreates: number[] = [];
    const watchCloses: number[] = [];
    page.on('websocket', (ws) => {
      ws.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string') return;
        try {
          const msg = JSON.parse(payload) as { type?: string; id?: number };
          if (msg.type === 'watch' && typeof msg.id === 'number') {
            activeWatches.add(msg.id);
            watchCreates.push(msg.id);
          } else if (msg.type === 'unwatch' && typeof msg.id === 'number') {
            activeWatches.delete(msg.id);
            watchCloses.push(msg.id);
          }
        } catch {
          // ignore non-JSON frames
        }
      });
    });

    const writeRequests: unknown[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/write') {
        writeRequests.push(req.postDataJSON());
      }
    });

    await startRun(page, target, 'forever.yaml');
    await openVariables(page, target);

    const rpmPanel = page.locator('[data-panel="rpm-bar"]');
    const stepPanel = page.locator('[data-panel="step-panel"]');

    await expect(rpmPanel.getByTestId('panel-problem')).toHaveCount(0);
    await expect(rpmPanel.getByTestId('rpm-bar-value')).toHaveText(/^\d+ \/ 4000$/, {
      timeout: RUN_TIMEOUT,
    });
    await expect(rpmPanel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar meter')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar output')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar .rpm-bar')).toHaveAttribute(
      'data-availability',
      /^(unknown|active|inactive)$/,
    );

    await expect(stepPanel.getByTestId('panel-problem')).toHaveCount(0);
    await expect(stepPanel.locator('step-panel > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(stepPanel.getByTestId('step-panel-write')).toBeEnabled({ timeout: RUN_TIMEOUT });

    const watchesBeforeReload = activeWatches.size;
    expect(watchesBeforeReload).toBeGreaterThan(0);

    // Reload both panels twice while the Run is actively streaming values.
    for (let round = 0; round < 2; round += 1) {
      await rpmPanel.getByTestId('panel-reload').click();
      await expect(rpmPanel.getByTestId('panel-reload')).toBeEnabled({ timeout: RUN_TIMEOUT });
      await expect(rpmPanel.getByTestId('panel-problem')).toHaveCount(0);
      await expect(rpmPanel.getByTestId('rpm-bar-value')).toHaveText(/^\d+ \/ 4000$/, {
        timeout: RUN_TIMEOUT,
      });

      await stepPanel.getByTestId('panel-reload').click();
      await expect(stepPanel.getByTestId('panel-reload')).toBeEnabled({ timeout: RUN_TIMEOUT });
      await expect(stepPanel.getByTestId('panel-problem')).toHaveCount(0);
      await expect(stepPanel.getByTestId('step-panel-write')).toBeEnabled({ timeout: RUN_TIMEOUT });
    }

    // Styles and DOM nodes must not duplicate or disappear after reloads.
    await expect(rpmPanel.locator('rpm-bar > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar .rpm-bar')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar meter')).toHaveCount(1);
    await expect(rpmPanel.locator('rpm-bar output')).toHaveCount(1);

    await expect(stepPanel.locator('step-panel > style[data-vsil-panel-style]')).toHaveCount(1);
    await expect(stepPanel.locator('step-panel .step-body')).toHaveCount(1);
    await expect(stepPanel.locator('step-panel button')).toHaveCount(1);

    // Subscriptions must have unwatched cleanly on teardown so active watches did not grow.
    await expect.poll(() => activeWatches.size, { timeout: RUN_TIMEOUT }).toBe(watchesBeforeReload);
    expect(watchCloses.length).toBeGreaterThanOrEqual(2);
    expect(watchCreates.length).toBeGreaterThanOrEqual(watchesBeforeReload + 2);

    // Clicking the reloaded panel's write button must trigger exactly ONE POST /api/write
    // and the live subscription must still fire once per value update (no leaked listeners).
    writeRequests.length = 0;
    const writeDone = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/write',
      { timeout: RUN_TIMEOUT },
    );
    await stepPanel.getByTestId('step-panel-write').click();
    const res = await writeDone;
    expect(res.status()).toBe(200);
    await expect(stepPanel.getByTestId('step-panel-value')).toHaveText('75', {
      timeout: RUN_TIMEOUT,
    });
    expect(writeRequests).toHaveLength(1);
    const subscribeCalls = await page.evaluate(
      () => (globalThis as { __stepPanelSubscribeCalls?: number }).__stepPanelSubscribeCalls ?? 0,
    );
    expect(subscribeCalls).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

function extractPublishedRecipe5Module(readmeFile: 'README.md' | 'README.ja.md'): string {
  const readmePath = join(REPOSITORY, 'gui', 'client', readmeFile);
  const text = readFileSync(readmePath, 'utf8');
  const heading = /^### 5\./m.exec(text);
  if (!heading) {
    throw new Error(`gui/client/${readmeFile} has no "### 5." Recipe 5 section`);
  }
  const match = /```ts\n([\s\S]*?)```/.exec(text.slice(heading.index));
  if (!match) {
    throw new Error(`gui/client/${readmeFile} Recipe 5 has no \`\`\`ts block`);
  }
  const transpiled = ts.transpileModule(match[1], {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  // Only adapt the module path (for `--web` /vsil/ serving) and the fake launcher's variable name
  // (`engine.throttle` -> `engine.demand`, matching `starter.spec.ts`); execute Recipe 5's exact logic verbatim.
  return transpiled.outputText
    .replaceAll('@vehicle-sil/gui-client/elements', '/vsil/vehicle-sil-gui-elements.mjs')
    .replaceAll('@vehicle-sil/gui-client/panel', '/vsil/vehicle-sil-gui-panel.mjs')
    .replaceAll('@vehicle-sil/gui-client/ui', '/vsil/vehicle-sil-gui-ui.mjs')
    .replaceAll('@vehicle-sil/gui-client/can', '/vsil/vehicle-sil-gui-can.mjs')
    .replaceAll('@vehicle-sil/gui-client/low', '/vsil/vehicle-sil-gui-low.mjs')
    .replaceAll('@vehicle-sil/gui-client/protocol', '/vsil/vehicle-sil-gui-protocol.mjs')
    .replaceAll("'@vehicle-sil/gui-client'", "'/vsil/vehicle-sil-gui-client.mjs'")
    .replaceAll('"@vehicle-sil/gui-client"', '"/vsil/vehicle-sil-gui-client.mjs"')
    .replaceAll("'Engine.engine.throttle'", "'Engine.engine.demand'")
    .replaceAll('"Engine.engine.throttle"', '"Engine.engine.demand"');
}

function recipe5Html(title: string, scriptSrc: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    <link rel="stylesheet" href="/vsil/vehicle-sil-elements.css" />
    <script type="module" src="${scriptSrc}"></script>
  </head>
  <body>
    <vsil-session>
      <vsil-status></vsil-status>
      <vsil-run-controls></vsil-run-controls>
      <vsil-time-controls speeds="1 max"></vsil-time-controls>
    </vsil-session>
  </body>
</html>
`;
}

interface VariablesPacket {
  type: 'variables';
  run_id: string;
  variables: {
    peers: { name: string; connected: boolean; connection_id?: number; [key: string]: unknown }[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface LocaleSpec {
  locale: 'en' | 'ja';
  readmeFile: 'README.md' | 'README.ja.md';
  pagePath: string;
  scriptName: string;
  noRun: RegExp;
  waiting: RegExp;
  nextRunPrefix: string;
  live: RegExp;
  live42: (runId: string) => RegExp;
  stalePeer42: (runId: string) => RegExp;
  liveWord: RegExp;
  paused: (runId: string) => RegExp;
  endedFinal: (runId: string) => RegExp;
  endedFinalWord: string;
  nextRunStarting: RegExp;
  liveNextRun: RegExp;
  endedNoSample: RegExp;
}

const LOCALE_SPECS: readonly LocaleSpec[] = [
  {
    locale: 'en',
    readmeFile: 'README.md',
    pagePath: '',
    scriptName: 'recipe5-en.js',
    noRun: /^\[no-run\] no run: —$/,
    waiting: /^\[[^\]]+\] waiting for first sample: —$/,
    nextRunPrefix: 'next run',
    live: /^\[([^\]]+)\] live at \d+ ms: \d+ rpm \(throttle=.*\)$/,
    live42: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] live at \\d+ ms: 42 rpm \\(throttle=10\\)$`),
    stalePeer42: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] stale \\(peer\\) at \\d+ ms: 42 rpm$`),
    liveWord: /\blive\b/,
    paused: (runId) => new RegExp(`^\\[${escapeRegExp(runId)}\\] paused at \\d+ ms: \\d+ rpm$`),
    endedFinal: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] final value of ended run: \\d+ rpm$`),
    endedFinalWord: 'final value of ended run',
    nextRunStarting: /^\[no-run\] next run: waiting for first sample: —$/,
    liveNextRun: /^\[([^\]]+)\] live \(next run\) at \d+ ms: \d+ rpm \(throttle=.*\)$/,
    endedNoSample: /^\[([^\]]+)\] ended \(no sample\): —$/,
  },
  {
    locale: 'ja',
    readmeFile: 'README.ja.md',
    pagePath: 'ja.html',
    scriptName: 'recipe5-ja.js',
    noRun: /^\[no-run\] 未実行: —$/,
    waiting: /^\[[^\]]+\] 初回サンプル待ち: —$/,
    nextRunPrefix: '次の Run',
    live: /^\[([^\]]+)\] 実行中 \(\d+ ms\): \d+ rpm \(throttle=.*\)$/,
    live42: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] 実行中 \\(\\d+ ms\\): 42 rpm \\(throttle=10\\)$`),
    stalePeer42: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] 古い値 \\(peer\\) \\(\\d+ ms\\): 42 rpm$`),
    liveWord: /実行中/,
    paused: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] 一時停止中 \\(\\d+ ms\\): \\d+ rpm$`),
    endedFinal: (runId) =>
      new RegExp(`^\\[${escapeRegExp(runId)}\\] 終了済み Run の最終値: \\d+ rpm$`),
    endedFinalWord: '終了済み Run の最終値',
    nextRunStarting: /^\[no-run\] 次の Run: 初回サンプル待ち: —$/,
    liveNextRun: /^\[([^\]]+)\] 実行中（次の Run） \(\d+ ms\): \d+ rpm \(throttle=.*\)$/,
    endedNoSample: /^\[([^\]]+)\] 終了（サンプルなし）: —$/,
  },
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test.describe('published Recipe 5 (gui/client/README.md + README.ja.md) under --web', () => {
  let screenDir: string;

  test.beforeAll(() => {
    test.skip(test.info().project.name !== 'static', 'runs against static server build');
    ensureClientBundlesBuilt();
    screenDir = mkdtempSync(join(tmpdir(), 'vehicle-sil-watch-vars-'));
    for (const spec of LOCALE_SPECS) {
      writeFileSync(
        join(screenDir, spec.scriptName),
        extractPublishedRecipe5Module(spec.readmeFile),
      );
      const htmlFile = spec.pagePath || 'index.html';
      writeFileSync(
        join(screenDir, htmlFile),
        recipe5Html(`Recipe 5 (${spec.locale})`, spec.scriptName),
      );
    }
  });

  test.afterAll(() => {
    if (screenDir) rmSync(screenDir, { recursive: true, force: true });
  });

  for (const spec of LOCALE_SPECS) {
    test(`executes published Recipe 5 (${spec.readmeFile}): stale on ECU disconnect, next-run starting reset, ended states, full Run IDs, and /timeline/`, async ({
      page,
    }) => {
      test.setTimeout(scaled(120_000));
      const server = await launchGuiServer({
        launcher: REPLAY_LAUNCHER,
        root: CONFIGS,
        config: join(CONFIGS, 'forever.yaml'),
        env: {
          REPLAY_TICK_MS: '20',
          REPLAY_FEATURES: CONTROL_FEATURES,
          REPLAY_VARIABLES: 'more',
        },
        port: 0,
        web: screenDir,
      });
      const target: Target = { base: new URL('/', server.url).href, token: server.token };

      try {
        const errors: string[] = [];
        const logs: string[] = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(msg.text());
          else if (msg.type() === 'log') logs.push(msg.text());
        });

        let clientSocket: WebSocketRoute | undefined;
        let lastStreamSeq = 0;
        let seqOffset = 0;
        let maxSimMs = 0;
        let suppressUpstream = false;
        let latestVariables: VariablesPacket | undefined;
        const speedWatchIds = new Set<number>();

        const sendSyntheticSequenced = (packet: Record<string, unknown>) => {
          seqOffset += 1;
          lastStreamSeq += 1;
          clientSocket!.send(JSON.stringify({ ...packet, stream_seq: lastStreamSeq }));
        };

        await page.routeWebSocket(/\/ws$/, (client) => {
          clientSocket = client;
          lastStreamSeq = 0;
          seqOffset = 0;
          speedWatchIds.clear();
          const upstream = client.connectToServer();

          client.onMessage((message) => {
            if (typeof message === 'string') {
              try {
                const msg = JSON.parse(message) as {
                  type?: string;
                  id?: number;
                  variables?: unknown;
                };
                if (msg.type === 'watch' && typeof msg.id === 'number') {
                  if (
                    msg.variables === 'all' ||
                    (Array.isArray(msg.variables) &&
                      msg.variables.some(
                        (v: unknown) =>
                          typeof v === 'object' &&
                          v !== null &&
                          (v as { peer?: string; name?: string }).peer === 'Engine' &&
                          (v as { peer?: string; name?: string }).name === 'engine.speed',
                      ))
                  ) {
                    speedWatchIds.add(msg.id);
                  }
                } else if (msg.type === 'unwatch' && typeof msg.id === 'number') {
                  speedWatchIds.delete(msg.id);
                }
              } catch {
                // ignore non-JSON frames
              }
            }
            upstream.send(message);
          });

          upstream.onMessage((message) => {
            if (typeof message === 'string') {
              const packet = JSON.parse(message) as Record<string, unknown>;
              if (
                packet['type'] === 'variables' &&
                Array.isArray((packet['variables'] as { peers?: unknown[] } | undefined)?.peers) &&
                (packet['variables'] as { peers: { name: string }[] }).peers.some(
                  (p) => p.name === 'Engine',
                )
              ) {
                latestVariables = packet as unknown as VariablesPacket;
              }
              if (packet['type'] === 'values' && typeof packet['sim_ms'] === 'number') {
                maxSimMs = Math.max(maxSimMs, packet['sim_ms']);
              }
              if (
                suppressUpstream &&
                (packet['type'] === 'variables' || packet['type'] === 'values')
              ) {
                return;
              }
              if (typeof packet['stream_seq'] === 'number') {
                if (packet['type'] === 'hello') {
                  seqOffset = 0;
                  lastStreamSeq = packet['stream_seq'];
                } else if (seqOffset > 0) {
                  const mappedSeq = packet['stream_seq'] + seqOffset;
                  lastStreamSeq = Math.max(lastStreamSeq, mappedSeq);
                  client.send(JSON.stringify({ ...packet, stream_seq: mappedSeq }));
                  return;
                } else {
                  lastStreamSeq = Math.max(lastStreamSeq, packet['stream_seq']);
                }
              }
            }
            client.send(message);
          });
        });

        const openUrl = new URL(spec.pagePath || '/', server.url);
        openUrl.hash = new URL(server.url).hash;
        await page.goto(openUrl.href);
        await expect(page.locator('vsil-status')).toHaveAttribute('data-link', 'online');
        await expect.poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT }).toMatch(spec.noRun);

        const btn = (name: string) => page.getByRole('button', { name, exact: true });

        // 1. Run 1: Start -> observes waiting for first sample -> live (never "next run")
        await btn('Start').click();
        await expect.poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT }).toMatch(spec.live);
        expect(logs.some((line) => spec.waiting.test(line))).toBe(true);
        expect(logs.some((line) => line.includes(spec.nextRunPrefix))).toBe(false);

        const liveMatch = spec.live.exec(logs.at(-1) ?? '');
        const run1Id = liveMatch?.[1] ?? '';
        expect(run1Id.length).toBeGreaterThan(0);
        expect(run1Id).not.toBe('no-run');

        // Confirm Recipe 5 logged the exact full opaque Run ID from the server (no truncation).
        const sessionResp = await page.request.get(new URL('api/session', target.base).href, {
          headers: { authorization: `Bearer ${target.token}` },
        });
        expect(sessionResp.status()).toBe(200);
        const sessionJson = (await sessionResp.json()) as { session?: { id?: string } };
        expect(run1Id).toBe(sessionJson.session?.id);

        // 2. ECU disconnect: pin deterministic cached 42 rpm, then disconnect Engine peer.
        // Published Recipe 5 must report the cached 42 rpm as stale (peer), NOT live!
        await expect
          .poll(
            () =>
              Boolean(clientSocket && latestVariables?.run_id === run1Id && speedWatchIds.size > 0),
            { timeout: RUN_TIMEOUT },
          )
          .toBe(true);
        suppressUpstream = true;
        try {
          const sampleMs = Math.max(maxSimMs + 20, 1000);
          maxSimMs = sampleMs;
          const enginePeer = latestVariables!.variables.peers.find((p) => p.name === 'Engine');
          const engineConnId =
            typeof enginePeer?.connection_id === 'number' && enginePeer.connection_id > 0
              ? enginePeer.connection_id
              : 1;
          for (const watchId of speedWatchIds) {
            clientSocket!.send(
              JSON.stringify({
                type: 'values',
                watch_id: watchId,
                run_id: run1Id,
                sim_ms: sampleMs,
                paused: false,
                peers: {
                  Engine: {
                    sample_ms: sampleMs,
                    sample_connection_id: engineConnId,
                    values: { 'engine.speed': 42, 'engine.demand': 10 },
                  },
                },
              }),
            );
          }
          await expect
            .poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT })
            .toMatch(spec.live42(run1Id));

          const logsBeforeDisconnect = logs.length;
          sendSyntheticSequenced({
            type: 'variables',
            run_id: run1Id,
            variables: {
              ...latestVariables!.variables,
              peers: latestVariables!.variables.peers.map((p) =>
                p.name === 'Engine' ? { ...p, connected: false } : p,
              ),
            },
          });
          await expect
            .poll(() => logs.length, { timeout: RUN_TIMEOUT })
            .toBeGreaterThan(logsBeforeDisconnect);
          const disconnectLine = logs.at(-1) ?? '';
          expect(disconnectLine).toMatch(spec.stalePeer42(run1Id));
          expect(disconnectLine).not.toMatch(spec.liveWord);

          // Reconnect Engine peer and resume normal live updates.
          sendSyntheticSequenced({
            type: 'variables',
            run_id: run1Id,
            variables: {
              ...latestVariables!.variables,
              peers: latestVariables!.variables.peers.map((p) =>
                p.name === 'Engine' ? { ...p, connected: true } : p,
              ),
            },
          });
        } finally {
          suppressUpstream = false;
        }
        await expect.poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT }).toMatch(spec.live);

        // 3. Pause -> distinct paused state
        await btn('Pause').click();
        await expect
          .poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT })
          .toMatch(spec.paused(run1Id));

        // 4. Stop -> final value of ended run preserved with full Run 1 ID (still never "next run")
        await btn('Stop').click();
        await expect
          .poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT })
          .toMatch(spec.endedFinal(run1Id));
        expect(logs.some((line) => line.includes(spec.nextRunPrefix))).toBe(false);

        // 5. Run 2 (next run): hold POST /api/run in flight so status transitions ended -> starting
        // while the variable snapshot is STILL unchanged. Published Recipe 5 must fire immediately
        // via client.status.subscribe and clear Run 1's final value ('—') instead of keeping it!
        let releaseRun2: (() => void) | null = null;
        const run2Gate = new Promise<void>((resolve) => {
          releaseRun2 = resolve;
        });
        const run2Hit = new Promise<void>((resolve) => {
          void page.route(
            '**/api/run',
            async (route) => {
              if (route.request().method() !== 'POST') {
                await route.continue();
                return;
              }
              resolve();
              await run2Gate;
              await route.continue();
            },
            { times: 1 },
          );
        });

        const logsBeforeRun2 = logs.length;
        await btn('Start').click();
        await run2Hit;
        await expect
          .poll(() => logs.length, { timeout: RUN_TIMEOUT })
          .toBeGreaterThan(logsBeforeRun2);
        const startingLine = logs.at(-1) ?? '';
        expect(startingLine).toMatch(spec.nextRunStarting);
        expect(startingLine).not.toMatch(/\d+ rpm/);
        expect(startingLine).not.toContain(spec.endedFinalWord);

        const run2Response = page.waitForResponse(
          (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/run',
          { timeout: RUN_TIMEOUT },
        );
        releaseRun2!();
        expect((await run2Response).status()).toBe(200);

        await expect
          .poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT })
          .toMatch(spec.liveNextRun);
        const run2Match = spec.liveNextRun.exec(logs.at(-1) ?? '');
        const run2Id = run2Match?.[1] ?? '';
        expect(run2Id.length).toBeGreaterThan(0);
        expect(run2Id).not.toBe('no-run');
        expect(run2Id).not.toBe(run1Id);

        const session2Resp = await page.request.get(new URL('api/session', target.base).href, {
          headers: { authorization: `Bearer ${target.token}` },
        });
        expect(session2Resp.status()).toBe(200);
        const session2Json = (await session2Resp.json()) as { session?: { id?: string } };
        expect(run2Id).toBe(session2Json.session?.id);

        // Stop Run 2 before starting Run 3 paused.
        await btn('Stop').click();
        await expect
          .poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT })
          .toMatch(spec.endedFinal(run2Id));

        // 6. Ended with no sample: start paused (holding before step 0) so no samples arrive, then Stop.
        const logsBeforeRun3 = logs.length;
        await startRun(page, target, 'forever.yaml', true);
        await expect
          .poll(() => logs.slice(logsBeforeRun3).at(-1) ?? '', { timeout: RUN_TIMEOUT })
          .toContain(spec.nextRunPrefix);
        await btn('Stop').click();
        await expect
          .poll(() => logs.at(-1) ?? '', { timeout: RUN_TIMEOUT })
          .toMatch(spec.endedNoSample);
        expect(logs.at(-1) ?? '').not.toMatch(/\d+ rpm/);

        // 7. Verify /timeline/ built-in route remains reachable under --web without a token.
        if (spec.locale === 'en') {
          const timelineResp = await page.request.get(new URL('timeline/', target.base).href);
          expect(timelineResp.status()).toBe(200);
          expect(await timelineResp.text()).toContain('vehicle-sil-timeline.js');
        }

        expect(errors).toEqual([]);
      } finally {
        await stopRun(page, target).catch(() => undefined);
        await server.stop();
      }
    });
  }
});
