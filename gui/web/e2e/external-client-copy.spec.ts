import { expect, test } from '@playwright/test';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { REPOSITORY } from './support/gui-server';

const CLIENT_BUILD_DIR = join(REPOSITORY, 'build', 'gui-client');
const PUBLIC_CLIENT_FILES = [
  'vehicle-sil-gui-client.mjs',
  'vehicle-sil-gui-ui.mjs',
  'vehicle-sil-gui-can.mjs',
  'vehicle-sil-gui-low.mjs',
  'vehicle-sil-gui-protocol.mjs',
  'vehicle-sil-gui-elements.mjs',
  'vehicle-sil-gui-panel.mjs',
  'vehicle-sil-elements.css',
  'panel.d.ts',
] as const;
const CHUNK_REL_RE = /^chunks\/chunk-[A-Za-z0-9_-]{8,16}\.mjs$/;
const EXPECTED_TAGS = [
  'vsil-session',
  'vsil-config-select',
  'vsil-status',
  'vsil-run-controls',
  'vsil-time-controls',
  'vsil-value',
  'vsil-meter',
  'vsil-slider',
  'vsil-number',
  'vsil-select',
  'vsil-switch',
  'vsil-momentary',
  'vsil-write',
  'vsil-scenario-select',
  'vsil-variant-select',
  'vsil-case-select',
  'vsil-scenario-result',
  'vsil-timeline',
  'vsil-connect',
  'vsil-outside',
  'vsil-bus-gates',
] as const;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
};

function readManifestChunks(buildDir: string): string[] {
  const manifestPath = join(buildDir, 'vsil-manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`${manifestPath} is missing: run npm run build:client in gui/web first`);
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { chunks?: unknown };
  if (!Array.isArray(parsed.chunks) || parsed.chunks.length === 0) {
    throw new Error(`Invalid chunks list in ${manifestPath}`);
  }
  const chunks: string[] = [];
  for (const item of parsed.chunks) {
    if (typeof item !== 'string' || !CHUNK_REL_RE.test(item)) {
      throw new Error(`Unexpected chunk entry ${JSON.stringify(item)} in ${manifestPath}`);
    }
    chunks.push(item);
  }
  return chunks;
}

function startStaticServer(rootDir: string): Promise<{ server: Server; url: string }> {
  const resolvedRoot = resolve(rootDir);
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const target = resolve(resolvedRoot, relPath);
    if (
      target !== resolvedRoot &&
      !target.startsWith(`${resolvedRoot}/`) &&
      !target.startsWith(`${resolvedRoot}\\`)
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    if (!existsSync(target)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const contentType = MIME_BY_EXT[extname(target)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(readFileSync(target));
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolvePromise({ server, url: `http://127.0.0.1:${address.port}/index.html` });
    });
  });
}

async function stopStaticServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((err) => {
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

test('external zero-build client folder copy loads ESM subpaths, elements, and CSS in Chromium', async ({
  page,
}) => {
  const chunks = readManifestChunks(CLIENT_BUILD_DIR);
  for (const name of PUBLIC_CLIENT_FILES) {
    if (!existsSync(join(CLIENT_BUILD_DIR, name))) {
      throw new Error(
        `${join(CLIENT_BUILD_DIR, name)} is missing: run npm run build:client in gui/web first`,
      );
    }
  }
  for (const chunkRel of chunks) {
    if (!existsSync(join(CLIENT_BUILD_DIR, chunkRel))) {
      throw new Error(
        `${join(CLIENT_BUILD_DIR, chunkRel)} is missing: run npm run build:client in gui/web first`,
      );
    }
  }

  const extRoot = mkdtempSync(join(tmpdir(), 'vsil-ext-zero-build-'));
  let server: Server | undefined;
  try {
    const extClient = join(extRoot, 'client');
    mkdirSync(join(extClient, 'chunks'), { recursive: true });

    // Copy ONLY the public client/ assets (excluding vsil-manifest.json and any .tgz).
    for (const name of PUBLIC_CLIENT_FILES) {
      copyFileSync(join(CLIENT_BUILD_DIR, name), join(extClient, name));
    }
    for (const chunkRel of chunks) {
      copyFileSync(join(CLIENT_BUILD_DIR, chunkRel), join(extClient, chunkRel));
    }
    cpSync(extClient, join(extRoot, 'elements-client'), { recursive: true });

    writeFileSync(
      join(extRoot, 'index.html'),
      `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="./client/vehicle-sil-elements.css">
</head>
<body>
  <vsil-session id="css-probe-session"></vsil-session>
  <div id="css-probe-hidden" hidden>Hidden</div>
  <div class="vsil"><button id="css-probe-btn" type="button">Probe</button></div>
  <script type="module">
    import * as root from './client/vehicle-sil-gui-client.mjs';
    import { connect, createFront, ActionError } from './client/vehicle-sil-gui-client.mjs';
    import * as ui from './client/vehicle-sil-gui-ui.mjs';
    import * as can from './client/vehicle-sil-gui-can.mjs';
    import * as low from './client/vehicle-sil-gui-low.mjs';
    import * as proto from './client/vehicle-sil-gui-protocol.mjs';
    import * as panel from './client/vehicle-sil-gui-panel.mjs';

    const styleSheets = Array.from(document.styleSheets);
    const elementsSheet = styleSheets.find((s) => s.href?.endsWith('/client/vehicle-sil-elements.css'));
    const sessionEl = document.getElementById('css-probe-session');
    const sessionDisplay = sessionEl ? getComputedStyle(sessionEl).display : '';
    // Remove <vsil-session> before registering elements so it does not auto-connect to /api or /ws on the static server.
    sessionEl?.remove();

    const beforeElements = customElements.get('vsil-status') === undefined;
    const { ActionError: ElementsBuildActionError } = await import('./elements-client/vehicle-sil-gui-low.mjs');
    await import('./elements-client/vehicle-sil-gui-elements.mjs');

    const tags = ${JSON.stringify(EXPECTED_TAGS)};
    const registeredTags = tags.filter((t) => customElements.get(t) !== undefined);

    const f = createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false });
    const hasLowProp = 'low' in f || f.low !== undefined;
    const lowClient = low.getLowClient(f);
    const part = document.createElement('vsil-value');
    part.variable = 'Engine.rpm';
    part.client = f;
    document.body.append(part);
    let groupedView;
    const stop = f.variables({ rpm: 'Engine.rpm' }).subscribe((snapshot) => {
      groupedView = snapshot.views.rpm;
    }, { immediate: true });
    await new Promise(requestAnimationFrame);
    const output = part.querySelector('output')?.textContent;
    part.remove();
    stop();
    f.close();

    const hiddenEl = document.getElementById('css-probe-hidden');
    const btnEl = document.getElementById('css-probe-btn');

    window.__vsilExt = {
      rootKeys: Object.keys(root).sort(),
      sameActionError: ActionError === low.ActionError,
      hasLowProp,
      gotLowClient: typeof lowClient?.connect === 'function',
      separateElementsGraph: ElementsBuildActionError !== ActionError,
      groupedValue: groupedView?.value,
      output,
      beforeElements,
      registeredTags,
      subpathsOk:
        typeof connect === 'function' &&
        typeof ui.createWaveforms === 'function' &&
        typeof can.createCanQueryController === 'function' &&
        typeof can.exportCan === 'function' &&
        typeof proto.readAppInfo === 'function' &&
        typeof panel.definePanel === 'function',
      cssLoaded: Boolean(elementsSheet && elementsSheet.cssRules.length > 0),
      sessionDisplay,
      hiddenDisplay: hiddenEl ? getComputedStyle(hiddenEl).display : '',
      buttonCursor: btnEl ? getComputedStyle(btnEl).cursor : '',
      buttonBorderRadius: btnEl ? getComputedStyle(btnEl).borderRadius : '',
    };
  </script>
</body>
</html>
`,
      'utf8',
    );

    const started = await startStaticServer(extRoot);
    server = started.server;

    const pageErrors: string[] = [];
    const failedRequests: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(msg.text());
    });
    page.on('requestfailed', (req) => {
      failedRequests.push(`${req.url()} (${req.failure()?.errorText ?? 'failed'})`);
    });
    page.on('response', (res) => {
      if (!res.ok()) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(started.url);
    await page.waitForFunction(() =>
      Boolean((window as unknown as { __vsilExt?: unknown }).__vsilExt),
    );

    const result = await page.evaluate(
      () =>
        (
          window as unknown as {
            __vsilExt: {
              rootKeys: string[];
              sameActionError: boolean;
              hasLowProp: boolean;
              gotLowClient: boolean;
              separateElementsGraph: boolean;
              groupedValue: number | null;
              output: string;
              beforeElements: boolean;
              registeredTags: string[];
              subpathsOk: boolean;
              cssLoaded: boolean;
              sessionDisplay: string;
              hiddenDisplay: string;
              buttonCursor: string;
              buttonBorderRadius: string;
            };
          }
        ).__vsilExt,
    );

    expect(pageErrors).toEqual([]);
    expect(failedRequests).toEqual([]);
    expect(result.beforeElements).toBe(true);
    expect(result.registeredTags).toEqual([...EXPECTED_TAGS]);
    expect(result.registeredTags).toHaveLength(21);
    expect(result.rootKeys).toEqual(['ActionError', 'connect', 'createFront', 'until', 'watch']);
    expect(result.sameActionError).toBe(true);
    expect(result.hasLowProp).toBe(false);
    expect(result.gotLowClient).toBe(true);
    expect(result.separateElementsGraph).toBe(true);
    expect(result.groupedValue).toBeNull();
    expect(result.output).toBe('-');
    expect(result.subpathsOk).toBe(true);
    expect(result.cssLoaded).toBe(true);
    expect(result.sessionDisplay).toBe('contents');
    expect(result.hiddenDisplay).toBe('none');
    expect(result.buttonCursor).toBe('pointer');
    expect(result.buttonBorderRadius).not.toBe('0px');
  } finally {
    if (server) {
      await stopStaticServer(server);
    }
    rmSync(extRoot, { recursive: true, force: true });
  }
});
