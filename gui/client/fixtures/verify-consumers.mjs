// Verifies the real packed @vehicle-sil/gui-client .tgz across 5 environments:
//   1. Vanilla TS (nodenext + bundler, skipLibCheck: false, zero framework packages installed)
//   2. Angular (ngc + strictTemplates: true, positive + negative)
//   3. React 18 & React 19 (tsc --noEmit --skipLibCheck false, positive + @ts-expect-error negative)
//   4. Vue 3 (vue-tsc --noEmit, positive + negative)
//   5. Svelte 5 (svelte-check, positive + negative)
// Plus real Playwright Chromium runtime mount smoke tests for Vanilla, React 19, Vue 3, and Svelte 5
// exercising live property binding (false, 0, boolean toggle, numeric stepMs, array variables, compact="false") and
// genuine custom event reception (vsil-write-queued / vsil-write-result on <vsil-write>, <vsil-slider>, <vsil-switch>,
// <vsil-select>, and <vsil-number>, plus load and mouse-driven cursorchange on <vehicle-sil-timeline>).
//
// Usage: node gui/client/fixtures/verify-consumers.mjs [--tgz <path>] [--no-install]
import { execFile, execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  attributeDiagnostics,
  collectReadmeExamples,
  stageVanillaReadmeBlocks,
  summarizeInventory,
  verifyHtmlElementBlocks,
  verifyJsonAndFragmentBlocks,
  verifyNegativeMigrationBlocks,
  verifyZeroBuildJsBlocks,
} from '../readme-examples.mjs';

const FIXTURES = dirname(fileURLToPath(import.meta.url));
const CLIENT = resolve(FIXTURES, '..');
const REPO = resolve(CLIENT, '../..');
const WEB = join(REPO, 'gui', 'web');
const PKG_NAME = '@vehicle-sil/gui-client';
const fromWeb = createRequire(join(WEB, 'package.json'));

class ConsumerFailure extends Error {}

function fail(message) {
  console.error(`verify-consumers: FAILED: ${message}`);
  process.exit(1);
}

function checkCmdResult(ok, output, label, { expectFail = false, expectErrors = [] } = {}) {
  if (ok) {
    if (expectFail) {
      throw new ConsumerFailure(`${label}: expected type-check failure, but exited 0\n${output}`);
    }
    return output;
  }
  if (expectFail) {
    if (!output) throw new ConsumerFailure(`${label}: exited non-zero without diagnostic output`);
    for (const pattern of expectErrors) {
      if (!pattern.test(output)) {
        throw new ConsumerFailure(
          `${label}: expected diagnostic matching ${pattern}, got:\n${output}`,
        );
      }
    }
    return output;
  }
  throw new ConsumerFailure(`${label}:\n${output}`);
}

function runCmdAsync(cmd, args, cwd, label, opts = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
      },
      (error, stdout, stderr) => {
        const output = `${stdout ?? ''}${stderr ?? ''}`.trim();
        try {
          resolvePromise(checkCmdResult(!error, output, label, opts));
        } catch (checkError) {
          rejectPromise(checkError);
        }
      },
    );
  });
}

function runNodeAsync(script, args, cwd, label, opts = {}) {
  return runCmdAsync(process.execPath, [script, ...args], cwd, label, opts);
}

async function runBoundedPool(tasks, concurrency) {
  const limit = Math.max(1, Math.min(concurrency, tasks.length));
  const results = new Array(tasks.length);
  let nextIdx = 0;
  let aborted = false;

  async function worker() {
    while (!aborted) {
      const idx = nextIdx++;
      if (idx >= tasks.length) return;
      try {
        results[idx] = { status: 'fulfilled', value: await tasks[idx]() };
      } catch (reason) {
        aborted = true;
        results[idx] = { status: 'rejected', reason };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

function parseArgs(argv) {
  const opts = { tgz: null, install: true, skipRuntime: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tgz') {
      opts.tgz = argv[++i] ? resolve(argv[i]) : fail('--tgz needs a path');
    } else if (arg === '--no-install') {
      opts.install = false;
    } else if (arg === '--skip-runtime') {
      opts.skipRuntime = true;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function stageFrameworkReadmeBlocks(blocks, stageDir, relSubdir, ext, prefix) {
  const targetDir = join(stageDir, relSubdir);
  mkdirSync(targetDir, { recursive: true });
  const files = [];
  const fileMap = new Map();
  blocks.forEach((block, idx) => {
    const baseName = `${prefix}${String(idx).padStart(2, '0')}${ext}`;
    const relName = `${relSubdir.replaceAll('\\', '/')}/${baseName}`;
    writeFileSync(join(targetDir, baseName), `${block.code}\n`);
    files.push(relName);
    fileMap.set(relName, {
      file: block.file,
      fenceLine: block.fenceLine,
      codeStartLine: block.codeStartLine,
      lineOffset: 0,
      heading: block.heading,
    });
  });
  return { files, fileMap };
}

async function runAttributedNodeAsync(script, args, cwd, label, fileMap) {
  try {
    return await runNodeAsync(script, args, cwd, label);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new ConsumerFailure(attributeDiagnostics(raw, fileMap));
  }
}

function findTarball(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) fail(`tarball not found: ${explicit}`);
    return explicit;
  }
  const distDir = join(REPO, 'build', 'gui-client');
  if (!existsSync(distDir)) {
    fail('build/gui-client does not exist; run `npm --prefix gui/web run pack:client` first');
  }
  const matches = readdirSync(distDir)
    .filter((f) => /^vehicle-sil-gui-client-.*\.tgz$/.test(f))
    .sort();
  if (matches.length === 0) {
    fail('no vehicle-sil-gui-client-*.tgz in build/gui-client; run `npm run pack:client` first');
  }
  return join(distDir, matches.at(-1));
}

function runCmd(cmd, args, cwd, label, opts = {}) {
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
    });
    return checkCmdResult(true, out, label, opts);
  } catch (error) {
    if (error instanceof ConsumerFailure) throw error;
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    return checkCmdResult(false, output, label, opts);
  }
}

function runNode(script, args, cwd, label, opts = {}) {
  return runCmd(process.execPath, [script, ...args], cwd, label, opts);
}

function runNpm(args, cwd, label) {
  const npmExec = process.env['npm_execpath'];
  if (npmExec && npmExec.endsWith('.js')) {
    return runNode(npmExec, args, cwd, label);
  }
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return runCmd(npmBin, args, cwd, label);
}

function ensureFixtureInstalled(fixtureDir, name, allowInstall) {
  const nm = join(fixtureDir, 'node_modules');
  if (existsSync(nm)) return;
  if (!allowInstall) {
    fail(`${relative(REPO, nm)} is missing (run npm ci in ${relative(REPO, fixtureDir)})`);
  }
  console.log(`verify-consumers: installing fixture deps for ${name}...`);
  runNpm(['ci', '--no-audit', '--no-fund'], fixtureDir, `npm ci (${name})`);
}

function linkNodeModules(sourceNm, targetNm, allowlist = null) {
  mkdirSync(targetNm, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const entry of readdirSync(sourceNm, { withFileTypes: true })) {
    if (entry.name === '@vehicle-sil' || entry.name === '.package-lock.json') continue;
    if (allowlist && !allowlist.has(entry.name)) continue;
    const src = join(sourceNm, entry.name);
    const dst = join(targetNm, entry.name);
    if (entry.name.startsWith('@') && allowlist) {
      mkdirSync(dst, { recursive: true });
      for (const sub of readdirSync(src, { withFileTypes: true })) {
        if (!allowlist.has(`${entry.name}/${sub.name}`)) continue;
        symlinkSync(join(src, sub.name), join(dst, sub.name), linkType);
      }
    } else if (!existsSync(dst)) {
      symlinkSync(src, dst, linkType);
    }
  }
}

function copyFixtureSources(srcDir, stageDir, runtimeHelpersSubdir = 'src') {
  mkdirSync(stageDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'package-lock.json') continue;
    cpSync(join(srcDir, entry.name), join(stageDir, entry.name), { recursive: true });
  }
  if (runtimeHelpersSubdir) {
    const destDir = join(stageDir, runtimeHelpersSubdir);
    mkdirSync(destDir, { recursive: true });
    cpSync(join(FIXTURES, 'runtime-helpers.ts'), join(destDir, 'runtime-helpers.ts'));
  }
}

function installTarballIntoStage(stageDir, unpackedPkgDir) {
  const pkgDst = join(stageDir, 'node_modules', ...PKG_NAME.split('/'));
  mkdirSync(dirname(pkgDst), { recursive: true });
  cpSync(unpackedPkgDir, pkgDst, { recursive: true });
}

function assertIsolatedPkgPlugin(stageDir) {
  const expectedPrefix = resolve(stageDir, 'node_modules', ...PKG_NAME.split('/'));
  return {
    name: 'assert-isolated-tarball-pkg',
    setup(build) {
      build.onResolve({ filter: /^@vehicle-sil\/gui-client(\/.*)?$/ }, async (args) => {
        if (args.pluginData?.checked) return null;
        const result = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { checked: true },
        });
        if (result.errors.length > 0) return result;
        const resolved = resolve(result.path);
        if (resolved !== expectedPrefix && !resolved.startsWith(expectedPrefix + sep)) {
          return {
            errors: [
              {
                text: `${args.path} resolved outside isolated tarball dir: ${resolved} (expected under ${expectedPrefix})`,
              },
            ],
          };
        }
        return result;
      });
    },
  };
}

function vueSfcPlugin(vueFixtureDir) {
  const requireVue = createRequire(join(vueFixtureDir, 'package.json'));
  const compiler = requireVue('@vue/compiler-sfc');
  const isCustomElement = (tag) => tag.startsWith('vsil-') || tag === 'vehicle-sil-timeline';
  return {
    name: 'vue-sfc',
    setup(build) {
      build.onLoad({ filter: /\.vue$/ }, (args) => {
        const source = readFileSync(args.path, 'utf8');
        const id = 'vsil-vue-smoke';
        const { descriptor, errors } = compiler.parse(source, { filename: args.path });
        if (errors.length > 0) {
          return { errors: errors.map((e) => ({ text: String(e) })) };
        }
        const compiledScript = compiler.compileScript(descriptor, {
          id,
          inlineTemplate: true,
          templateOptions: {
            compilerOptions: { isCustomElement },
          },
        });
        return { contents: compiledScript.content, loader: 'ts' };
      });
    },
  };
}

async function svelte5Plugin(svelteFixtureDir, esbuild) {
  const requireSvelte = createRequire(join(svelteFixtureDir, 'package.json'));
  const compilerMod = await import(pathToFileURL(requireSvelte.resolve('svelte/compiler')).href);
  const compile = compilerMod.compile ?? compilerMod.default?.compile;
  if (typeof compile !== 'function') {
    throw new ConsumerFailure('could not load svelte/compiler compile()');
  }
  return {
    name: 'svelte5',
    setup(build) {
      build.onLoad({ filter: /\.svelte$/ }, (args) => {
        const raw = readFileSync(args.path, 'utf8');
        // Strip TypeScript syntax inside <script lang="ts"> before handing to svelte/compiler.
        const stripped = raw.replace(
          /<script\b([^>]*)\blang=["']ts["']([^>]*)>([\s\S]*?)<\/script>/,
          (_match, before, after, body) => {
            const { code } = esbuild.transformSync(body, {
              loader: 'ts',
              target: 'es2022',
              tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
            });
            return `<script${before}${after}>\n${code}\n</script>`;
          },
        );
        const { js } = compile(stripped, {
          filename: args.path,
          generate: 'client',
          dev: false,
        });
        return { contents: js.code, loader: 'js' };
      });
    },
  };
}

async function runChromiumSmokePage(browser, { name, bundlePath }) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  try {
    await page.setContent(
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>',
    );
    await page.addScriptTag({ path: bundlePath, type: 'module' });
    await page.waitForFunction(
      () =>
        Boolean(window.__vsilSmoke?.ready) &&
        (window.__vsilSmoke?.loads?.length ?? 0) >= 1 &&
        Boolean(document.querySelector('#w-false button')) &&
        Boolean(document.querySelector('#w-zero button')) &&
        Boolean(document.querySelector('#w-fail button')) &&
        Boolean(document.querySelector('#sl input')) &&
        Boolean(document.querySelector('#sw button')) &&
        Boolean(document.querySelector('#sel select')) &&
        Boolean(document.querySelector('#num input')) &&
        Boolean(document.querySelector('#num button')) &&
        Boolean(document.querySelector('#val output')) &&
        Boolean(document.querySelector('#rc button')) &&
        Boolean(document.querySelector('#tc input')) &&
        Boolean(document.querySelector('#bg button[data-mode="rx-cut"]')),
      undefined,
      { timeout: 10_000 },
    );

    // Verify live DOM properties & falsy/boolean/numeric/array bindings.
    const initial = await page.evaluate(() => {
      const wFalse = document.querySelector('#w-false');
      const wZero = document.querySelector('#w-zero');
      const val = document.querySelector('#val');
      const valKebab = document.querySelector('#val-kebab');
      const rc = document.querySelector('#rc');
      const tc = document.querySelector('#tc');
      const tl = document.querySelector('#tl');
      const sw = document.querySelector('#sw');
      const sel = document.querySelector('#sel');
      const num = document.querySelector('#num');
      const bg = document.querySelector('#bg');
      const bgRow = bg.querySelector('li.vsil-bus-row');
      return {
        wFalseAttr: wFalse.getAttribute('value'),
        wFalseProp: wFalse.value,
        wZeroAttr: wZero.getAttribute('value'),
        wZeroProp: wZero.value,
        valHasNoUnit: val.hasAttribute('no-unit'),
        valNoUnitProp: val.noUnit,
        valOutput: val.querySelector('output').textContent,
        valKebab: valKebab
          ? {
              noUnit: valKebab.noUnit,
              output: valKebab.querySelector('output')?.textContent ?? null,
            }
          : null,
        swText: sw.querySelector('button').textContent,
        swChecked: sw.querySelector('button').getAttribute('aria-checked'),
        selValue: sel.querySelector('select').value,
        selOptionCount: sel.querySelector('select').options.length,
        numValue: num.querySelector('input').value,
        numMin: num.querySelector('input').min,
        numMax: num.querySelector('input').max,
        numStep: num.querySelector('input').step,
        rcHasClient: rc.client !== null && rc.client !== undefined,
        rcIntentSpeed: rc.intent?.speed ?? null,
        tcStepAttr: tc.getAttribute('step-ms'),
        tcInputVal: tc.querySelector('input').value,
        tlCompact: tl.compact,
        tlCompactAttr: tl.hasAttribute('compact'),
        tlVariables: tl.variables,
        bgRow: {
          peer: bgRow?.dataset['peer'] ?? null,
          network: bgRow?.dataset['network'] ?? null,
          mode: bgRow?.dataset['mode'] ?? null,
          effectiveTx: bgRow?.dataset['effectiveTx'] ?? null,
          effectiveRx: bgRow?.dataset['effectiveRx'] ?? null,
          ecuDisconnected: bgRow?.dataset['ecuDisconnected'] ?? null,
          connectedPressed:
            bg.querySelector('button[data-mode="connected"]')?.getAttribute('aria-pressed') ?? null,
        },
        loads: window.__vsilSmoke.loads,
      };
    });

    const assertEq = (actual, expected, what) => {
      const a = JSON.stringify(actual);
      const e = JSON.stringify(expected);
      if (a !== e) throw new ConsumerFailure(`[runtime:${name}] ${what}: expected ${e}, got ${a}`);
    };

    assertEq(initial.wFalseAttr, 'false', 'vsil-write value={false} attribute');
    assertEq(initial.wFalseProp, false, 'vsil-write value={false} property');
    assertEq(initial.wZeroAttr, '0', 'vsil-write value={0} attribute');
    assertEq(initial.wZeroProp, 0, 'vsil-write value={0} property');
    assertEq(initial.valHasNoUnit, true, 'vsil-value noUnit=true attribute');
    assertEq(initial.valNoUnitProp, true, 'vsil-value noUnit=true property');
    assertEq(initial.valOutput, '42', 'vsil-value hides unit when noUnit=true');
    assertEq(initial.swText, 'OFF', 'vsil-switch initial off label');
    assertEq(initial.swChecked, 'false', 'vsil-switch initial aria-checked');
    assertEq(initial.selValue, '0', 'vsil-select initial enum value');
    assertEq(initial.selOptionCount, 3, 'vsil-select enum option count');
    assertEq(initial.numValue, '1000', 'vsil-number initial input value');
    assertEq(initial.numMin, '0', 'vsil-number min attribute');
    assertEq(initial.numMax, '8000', 'vsil-number max attribute');
    assertEq(initial.numStep, '50', 'vsil-number step attribute');
    if (name === 'vue') {
      assertEq(initial.valKebab, { noUnit: true, output: '42' }, 'vue :no-unit="true" initial');
    }
    assertEq(initial.rcHasClient, true, 'vsil-run-controls initial client');
    assertEq(initial.rcIntentSpeed, 'max', 'vsil-run-controls initial intent');
    assertEq(initial.tcStepAttr, '25', 'vsil-time-controls stepMs=25 attribute');
    assertEq(initial.tcInputVal, '25', 'vsil-time-controls stepMs=25 input value');
    assertEq(initial.tlCompact, true, 'vehicle-sil-timeline compact=true property');
    assertEq(initial.tlCompactAttr, true, 'vehicle-sil-timeline compact=true attribute');
    assertEq(initial.tlVariables, ['Body.level'], 'vehicle-sil-timeline variables array prop');
    assertEq(
      initial.bgRow,
      {
        peer: 'E',
        network: 'CAN1',
        mode: 'connected',
        effectiveTx: 'true',
        effectiveRx: 'true',
        ecuDisconnected: 'false',
        connectedPressed: 'true',
      },
      'vsil-bus-gates initial row state',
    );
    assertEq(initial.loads[0].status, 'passed', 'vehicle-sil-timeline load event status');
    if (typeof initial.loads[0].end !== 'number' || initial.loads[0].end < 8020) {
      throw new ConsumerFailure(
        `[runtime:${name}] vehicle-sil-timeline load event end expected >= 8020, got ${JSON.stringify(initial.loads[0].end)}`,
      );
    }

    // Click vsil-write buttons (success falsy false, 0, and pre-queue ActionError failure).
    await page.locator('#w-false button').click();
    await page.locator('#w-zero button').click();
    await page.locator('#w-fail button').click();
    await page.waitForFunction(
      () => (window.__vsilSmoke?.resultEvents?.length ?? 0) >= 3,
      undefined,
      { timeout: 5_000 },
    );

    // Exercise <vsil-slider> rapid coalescing while enqueue() is in flight: dropped intermediates must never emit vsil-write-queued.
    const heldQueuedCount = await page.evaluate(() => {
      window.__vsilSmoke.holdSliderEnqueue();
      const input = document.querySelector('#sl input');
      for (const v of ['20', '40', '60', '80']) {
        input.value = v;
        input.dispatchEvent(new Event('change'));
      }
      return window.__vsilSmoke.queuedEvents.filter((e) => e.source === 'sl').length;
    });
    assertEq(heldQueuedCount, 0, 'vsil-slider emits no vsil-write-queued while enqueue is held');
    await page.evaluate(() => window.__vsilSmoke.releaseSliderEnqueue());
    await page.waitForFunction(
      () => (window.__vsilSmoke?.resultEvents?.filter((e) => e.source === 'sl').length ?? 0) >= 2,
      undefined,
      { timeout: 5_000 },
    );

    // Click framework toggle button to flip noUnit from true -> false reactively.
    await page.locator('#toggle-unit').click();
    await page.waitForFunction(
      () =>
        document.querySelector('#val output')?.textContent === '42 km/h' &&
        (!document.querySelector('#val-kebab') ||
          document.querySelector('#val-kebab output')?.textContent === '42 km/h'),
      undefined,
      { timeout: 5_000 },
    );
    // Transition client & intent to undefined via reactive state and verify normalization to null.
    await page.locator('#clear-client').click();
    await page.waitForFunction(() => document.querySelector('#rc')?.client === null, undefined, {
      timeout: 5_000,
    });

    const afterToggle = await page.evaluate(() => {
      const val = document.querySelector('#val');
      const valKebab = document.querySelector('#val-kebab');
      const rc = document.querySelector('#rc');
      return {
        writes: window.__vsilSmoke.writes,
        queuedEvents: window.__vsilSmoke.queuedEvents,
        resultEvents: window.__vsilSmoke.resultEvents,
        eventLog: window.__vsilSmoke.eventLog,
        valHasNoUnit: val.hasAttribute('no-unit'),
        valNoUnitProp: val.noUnit,
        valKebab: valKebab
          ? {
              noUnit: valKebab.noUnit,
              output: valKebab.querySelector('output')?.textContent ?? null,
            }
          : null,
        rcClientIsNull: rc.client === null,
        rcIntentIsNull: rc.intent === null,
      };
    });
    assertEq(
      afterToggle.writes,
      [
        { ref: 'E.e.flag', value: false },
        { ref: 'E.e.throttle', value: 0 },
        { ref: 'E.e.fault', value: true },
        { ref: 'E.e.throttle', value: 20 },
        { ref: 'E.e.throttle', value: 80 },
      ],
      'vsil-write falsy + fault + coalesced slider writes (40 and 60 never sent)',
    );
    assertEq(
      afterToggle.queuedEvents,
      [
        { source: 'w-false', session: 's1', seq: 1, peer: 'E', name: 'e.flag', value: false },
        { source: 'w-zero', session: 's1', seq: 2, peer: 'E', name: 'e.throttle', value: 0 },
        { source: 'sl', session: 's1', seq: 3, peer: 'E', name: 'e.throttle', value: 20 },
        { source: 'sl', session: 's1', seq: 4, peer: 'E', name: 'e.throttle', value: 80 },
      ],
      'vsil-write-queued emitted strictly for ECU-queued writes (never for pre-queue failure or coalesced 40/60)',
    );
    assertEq(
      afterToggle.resultEvents,
      [
        {
          source: 'w-false',
          ok: true,
          peer: 'E',
          name: 'e.flag',
          value: false,
          seq: 1,
          appliedAtMs: 110,
          late: false,
        },
        {
          source: 'w-zero',
          ok: true,
          peer: 'E',
          name: 'e.throttle',
          value: 0,
          seq: 2,
          appliedAtMs: 120,
          late: false,
        },
        {
          source: 'w-fail',
          ok: false,
          phase: 'not-applied',
          peer: 'E',
          name: 'e.fault',
          value: true,
          errorCode: 'write-busy',
          errorOutcome: 'refused',
          isActionError: true,
        },
        {
          source: 'sl',
          ok: true,
          peer: 'E',
          name: 'e.throttle',
          value: 20,
          seq: 3,
          appliedAtMs: 130,
          late: false,
        },
        {
          source: 'sl',
          ok: true,
          peer: 'E',
          name: 'e.throttle',
          value: 80,
          seq: 4,
          appliedAtMs: 140,
          late: false,
        },
      ],
      'vsil-write-result payloads include appliedAtMs on success and concrete ActionError on failure',
    );
    for (const seq of [1, 2, 3, 4]) {
      const qIdx = afterToggle.eventLog.indexOf(`queued:${seq}`);
      const rIdx = afterToggle.eventLog.indexOf(`result:${seq}`);
      if (qIdx < 0 || rIdx < 0 || qIdx >= rIdx) {
        throw new ConsumerFailure(
          `[runtime:${name}] expected queued:${seq} before result:${seq}, got ${JSON.stringify(afterToggle.eventLog)}`,
        );
      }
    }
    assertEq(afterToggle.valHasNoUnit, false, 'vsil-value noUnit=false removes attribute');
    assertEq(afterToggle.valNoUnitProp, false, 'vsil-value noUnit=false property');
    if (name === 'vue') {
      assertEq(
        afterToggle.valKebab,
        { noUnit: false, output: '42 km/h' },
        'vue :no-unit="false" dynamic toggle shows unit',
      );
    }
    assertEq(afterToggle.rcClientIsNull, true, 'Part.client normalizes undefined to null');
    assertEq(
      afterToggle.rcIntentIsNull,
      true,
      'VsilRunControlsElement.intent normalizes undefined to null',
    );

    // Exercise live write interactions on <vsil-switch>, <vsil-select>, and <vsil-number>.
    await page.locator('#sw button').click();
    await page.locator('#sel select').selectOption('2');
    await page.locator('#num input').fill('2500');
    await page.locator('#num button[type="submit"]').click();
    await page.waitForFunction(
      () => (window.__vsilSmoke?.resultEvents?.length ?? 0) >= 8,
      undefined,
      { timeout: 5_000 },
    );
    const afterTypedInputs = await page.evaluate(() => ({
      writes: window.__vsilSmoke.writes.slice(5),
      queuedEvents: window.__vsilSmoke.queuedEvents.slice(4),
      resultEvents: window.__vsilSmoke.resultEvents.slice(5),
      eventLog: window.__vsilSmoke.eventLog,
    }));
    assertEq(
      afterTypedInputs.writes,
      [
        { ref: 'E.e.enabled', value: true },
        { ref: 'E.e.mode', value: 2 },
        { ref: 'E.e.rpm', value: 2500 },
      ],
      'vsil-switch, vsil-select, and vsil-number enqueue typed values',
    );
    assertEq(
      afterTypedInputs.queuedEvents,
      [
        { source: 'sw', session: 's1', seq: 5, peer: 'E', name: 'e.enabled', value: true },
        { source: 'sel', session: 's1', seq: 6, peer: 'E', name: 'e.mode', value: 2 },
        { source: 'num', session: 's1', seq: 7, peer: 'E', name: 'e.rpm', value: 2500 },
      ],
      'vsil-switch, vsil-select, and vsil-number emit vsil-write-queued',
    );
    assertEq(
      afterTypedInputs.resultEvents,
      [
        {
          source: 'sw',
          ok: true,
          peer: 'E',
          name: 'e.enabled',
          value: true,
          seq: 5,
          appliedAtMs: 150,
          late: false,
        },
        {
          source: 'sel',
          ok: true,
          peer: 'E',
          name: 'e.mode',
          value: 2,
          seq: 6,
          appliedAtMs: 160,
          late: false,
        },
        {
          source: 'num',
          ok: true,
          peer: 'E',
          name: 'e.rpm',
          value: 2500,
          seq: 7,
          appliedAtMs: 170,
          late: false,
        },
      ],
      'vsil-switch, vsil-select, and vsil-number emit vsil-write-result',
    );
    for (const seq of [5, 6, 7]) {
      const qIdx = afterTypedInputs.eventLog.indexOf(`queued:${seq}`);
      const rIdx = afterTypedInputs.eventLog.indexOf(`result:${seq}`);
      if (qIdx < 0 || rIdx < 0 || qIdx >= rIdx) {
        throw new ConsumerFailure(
          `[runtime:${name}] expected queued:${seq} before result:${seq}, got ${JSON.stringify(afterTypedInputs.eventLog)}`,
        );
      }
    }

    // Exercise atomic multi-variable bus gate switch on <vsil-bus-gates>.
    await page.locator('#bg button[data-mode="rx-cut"]').click();
    await page.waitForFunction(
      () => (window.__vsilSmoke?.resultEvents?.filter((e) => e.source === 'bg').length ?? 0) >= 1,
      undefined,
      { timeout: 5_000 },
    );
    const afterBusGate = await page.evaluate(() => {
      const bg = document.querySelector('#bg');
      const row = bg.querySelector('li.vsil-bus-row');
      return {
        busWrites: window.__vsilSmoke.busWrites,
        queuedEvents: window.__vsilSmoke.queuedEvents.filter((e) => e.source === 'bg'),
        resultEvents: window.__vsilSmoke.resultEvents.filter((e) => e.source === 'bg'),
        eventLog: window.__vsilSmoke.eventLog,
        row: {
          mode: row?.dataset['mode'] ?? null,
          effectiveTx: row?.dataset['effectiveTx'] ?? null,
          effectiveRx: row?.dataset['effectiveRx'] ?? null,
          rxCutPressed:
            bg.querySelector('button[data-mode="rx-cut"]')?.getAttribute('aria-pressed') ?? null,
        },
      };
    });
    assertEq(
      afterBusGate.busWrites,
      [
        {
          peer: 'E',
          writes: {
            'ecu.bus.CAN1.connected': true,
            'ecu.bus.CAN1.tx': true,
            'ecu.bus.CAN1.rx': false,
          },
        },
      ],
      'vsil-bus-gates sends one atomic multi-variable write batch',
    );
    assertEq(
      afterBusGate.queuedEvents,
      [{ source: 'bg', session: 's1', seq: 8, peer: 'E', name: 'ecu.bus.CAN1', value: 'rx-cut' }],
      'vsil-bus-gates emits vsil-write-queued',
    );
    assertEq(
      afterBusGate.resultEvents,
      [
        {
          source: 'bg',
          ok: true,
          peer: 'E',
          name: 'ecu.bus.CAN1',
          value: 'rx-cut',
          seq: 8,
          appliedAtMs: 180,
          late: false,
        },
      ],
      'vsil-bus-gates emits vsil-write-result',
    );
    assertEq(
      afterBusGate.row,
      {
        mode: 'rx-cut',
        effectiveTx: 'true',
        effectiveRx: 'false',
        rxCutPressed: 'true',
      },
      'vsil-bus-gates updates row state and aria-pressed after applied write',
    );
    {
      const qIdx = afterBusGate.eventLog.indexOf('queued:8');
      const rIdx = afterBusGate.eventLog.indexOf('result:8');
      if (qIdx < 0 || rIdx < 0 || qIdx >= rIdx) {
        throw new ConsumerFailure(
          `[runtime:${name}] expected queued:8 before result:8, got ${JSON.stringify(afterBusGate.eventLog)}`,
        );
      }
    }

    // Trigger a real pointermove inside <vehicle-sil-timeline>'s shadow DOM plot to emit cursorchange.
    const svgBox = await page.evaluate(() => {
      const tl = document.querySelector('#tl');
      const svgs = [...(tl.shadowRoot?.querySelectorAll('.lane-plot svg') ?? [])];
      const svg = svgs.at(-1);
      if (!svg) return null;
      svg.scrollIntoView({ block: 'center' });
      const r = svg.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!svgBox || svgBox.width <= 0 || svgBox.height <= 0) {
      throw new ConsumerFailure(
        `[runtime:${name}] vehicle-sil-timeline rendered no visible plot SVG`,
      );
    }
    await page.mouse.move(svgBox.x + svgBox.width * 0.35, svgBox.y + svgBox.height * 0.5);
    await page.mouse.move(svgBox.x + svgBox.width * 0.65, svgBox.y + svgBox.height * 0.5);
    await page.waitForFunction(() => (window.__vsilSmoke?.cursors?.length ?? 0) >= 1, undefined, {
      timeout: 5_000,
    });
    const cursors = await page.evaluate(() => window.__vsilSmoke.cursors);
    if (typeof cursors.at(-1) !== 'number') {
      throw new ConsumerFailure(
        `[runtime:${name}] cursorchange detail.cursor expected number, got ${JSON.stringify(cursors)}`,
      );
    }

    // Verify compact="false" disables compact mode and removes the compact attribute (both parsed HTML and setAttribute).
    const compactFalse = await page.evaluate(() => {
      const host = document.createElement('div');
      host.innerHTML = '<vehicle-sil-timeline compact="false"></vehicle-sil-timeline>';
      document.body.append(host);
      const parsedEl = host.querySelector('vehicle-sil-timeline');
      const parsedResult = {
        compact: parsedEl.compact,
        hasAttr: parsedEl.hasAttribute('compact'),
      };
      host.remove();
      const tl = document.querySelector('#tl');
      tl.setAttribute('compact', 'false');
      const dynamicResult = {
        compact: tl.compact,
        hasAttr: tl.hasAttribute('compact'),
      };
      return { parsedResult, dynamicResult };
    });
    assertEq(
      compactFalse.parsedResult,
      { compact: false, hasAttr: false },
      'vehicle-sil-timeline compact="false" in HTML disables compact and removes attribute',
    );
    assertEq(
      compactFalse.dynamicResult,
      { compact: false, hasAttr: false },
      'vehicle-sil-timeline setAttribute("compact", "false") disables compact and removes attribute',
    );

    // Verify PR 5a/5b additions (<vsil-meter>, <vsil-config-select>, <vsil-momentary>) mounted cleanly.
    const extraElements = await page.evaluate(() => ({
      meterOutput: document.querySelector('#mtr output')?.textContent ?? null,
      meterValue: document.querySelector('#mtr meter')?.getAttribute('value') ?? null,
      cfgOptions: document.querySelectorAll('#cfg select option').length,
      momButton: document.querySelector('#mom button')?.textContent ?? null,
    }));
    assertEq(extraElements.meterOutput, '42 km/h', 'vsil-meter renders value and unit');
    assertEq(extraElements.meterValue, '42', 'vsil-meter reflects value on <meter>');
    if (extraElements.cfgOptions < 2) {
      throw new ConsumerFailure(
        `[runtime:${name}] vsil-config-select expected >=2 options, got ${extraElements.cfgOptions}`,
      );
    }
    assertEq(extraElements.momButton, 'Horn', 'vsil-momentary renders label');

    if (pageErrors.length > 0) {
      throw new ConsumerFailure(
        `[runtime:${name}] uncaught page errors:\n${pageErrors.join('\n')}`,
      );
    }
    if (consoleErrors.length > 0) {
      throw new ConsumerFailure(`[runtime:${name}] console errors:\n${consoleErrors.join('\n')}`);
    }
  } finally {
    await page.close();
  }
}

async function runChromiumSmoke(bundles) {
  const { chromium } = fromWeb('playwright-core');
  const browser = await chromium.launch({ headless: true });
  try {
    const results = await Promise.allSettled(
      bundles.map((bundle) => runChromiumSmokePage(browser, bundle)),
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    for (const { name } of bundles) {
      console.log(`verify-consumers: runtime smoke ok (${name})`);
    }
  } finally {
    await browser.close();
  }
}

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const tgz = findTarball(opts.tgz);
    const tsc = fromWeb.resolve('typescript/bin/tsc');
    const ngcPkgPath = fromWeb.resolve('@angular/compiler-cli/package.json');
    const ngcPkg = JSON.parse(readFileSync(ngcPkgPath, 'utf8'));
    const ngc = resolve(dirname(ngcPkgPath), ngcPkg.bin.ngc);
    const esbuild = fromWeb('esbuild');

    // Ensure isolated framework fixture toolsets are installed (never touching gui/web/node_modules).
    for (const [name, relDir] of [
      ['react18', join('react', 'v18')],
      ['react19', join('react', 'v19')],
      ['vue', 'vue'],
      ['svelte', 'svelte'],
    ]) {
      ensureFixtureInstalled(join(FIXTURES, relDir), name, opts.install);
    }

    const stageRoot = mkdtempSync(join(tmpdir(), 'vsil-consumers-'));
    const phaseTimings = [];
    try {
      // 1. Vanilla TS stage: install the real .tgz via npm with zero framework packages anywhere in its parent tree.
      const tInstall = performance.now();
      const vanillaStage = join(stageRoot, 'vanilla');
      copyFixtureSources(join(FIXTURES, 'vanilla'), vanillaStage);
      runNpm(
        ['install', '--offline', '--no-audit', '--no-fund', '--no-package-lock', tgz],
        vanillaStage,
        'npm install real .tgz (vanilla)',
      );
      const unpackedPkg = join(vanillaStage, 'node_modules', ...PKG_NAME.split('/'));
      if (!existsSync(join(unpackedPkg, 'package.json'))) {
        throw new ConsumerFailure(
          'tarball installation did not populate node_modules/@vehicle-sil/gui-client',
        );
      }
      // Verify exact 13 exports, exact 5 root runtime keys, front.low / http / socket rejections,
      // cross-entrypoint identity across reversed import orders, and DOM-free bare Node import.
      for (const order of ['root-first', 'low-first']) {
        const imports =
          order === 'low-first'
            ? `import * as low from '@vehicle-sil/gui-client/low';\nimport * as pkg from '@vehicle-sil/gui-client';`
            : `import * as pkg from '@vehicle-sil/gui-client';\nimport * as low from '@vehicle-sil/gui-client/low';`;
        runCmd(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `${imports}
import { readFileSync } from 'node:fs';
if (typeof globalThis.window !== 'undefined' || typeof globalThis.document !== 'undefined' || typeof globalThis.HTMLElement !== 'undefined') {
  throw new Error('DOM globals unexpectedly defined in bare Node');
}
const manifest = JSON.parse(readFileSync('node_modules/@vehicle-sil/gui-client/package.json', 'utf8'));
const expectedExports = ['.', './ui', './can', './low', './protocol', './elements', './elements.css', './panel', './timeline', './vite', './react', './vue', './svelte'];
if (JSON.stringify(Object.keys(manifest.exports)) !== JSON.stringify(expectedExports)) {
  throw new Error('unexpected exports: ' + JSON.stringify(Object.keys(manifest.exports)));
}
const rootKeys = Object.keys(pkg).sort();
if (JSON.stringify(rootKeys) !== JSON.stringify(['ActionError', 'connect', 'createFront', 'until', 'watch'])) {
  throw new Error('unexpected root keys: ' + JSON.stringify(rootKeys));
}
if (pkg.ActionError !== low.ActionError) {
  throw new Error('ActionError class mismatch between . and ./low');
}
const f = pkg.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false });
try {
  if ('low' in f || f.low !== undefined) throw new Error('front.low must not exist');
  if (typeof low.getLowClient(f).connect !== 'function') throw new Error('getLowClient failed');
} finally {
  f.close();
}
let threw = false;
try { pkg.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false, http: async () => { throw new Error('boom'); } }); }
catch (err) { threw = err instanceof pkg.ActionError && err.outcome === 'refused'; }
if (!threw) throw new Error('createFront({ http }) did not throw refused ActionError');`,
          ],
          vanillaStage,
          `bare Node DOM-free & identity check (${order})`,
        );
      }

      // Write DOM-free strict NodeNext + bundler check for '.', './low', './protocol' into vanillaStage.
      writeFileSync(
        join(vanillaStage, 'src', 'dom-free.ts'),
        `import { ActionError, connect, createFront, until, watch } from '@vehicle-sil/gui-client';
import type { Front } from '@vehicle-sil/gui-client';
import { createClient, createFrontWithTransport, getLowClient } from '@vehicle-sil/gui-client/low';
import type { GuiClient, HttpTransport, SocketFactory } from '@vehicle-sil/gui-client/low';
import { PROTOCOL_VERSION, ProtocolError, readAppInfo } from '@vehicle-sil/gui-client/protocol';
export function checkDomFree(front: Front, http: HttpTransport, socket: SocketFactory): GuiClient {
  // @ts-expect-error Front.low removed
  void front.low;
  // @ts-expect-error http rejected on root createFront
  void createFront({ baseUrl: 'http://127.0.0.1:1/', http });
  // @ts-expect-error socket rejected on root connect
  void connect({ baseUrl: 'http://127.0.0.1:1/', socket });
  void [ActionError, until, watch, createClient, createFrontWithTransport, PROTOCOL_VERSION, ProtocolError, readAppInfo];
  return getLowClient(front);
}
`,
      );
      for (const [mode, settings] of [
        ['nodenext', { module: 'nodenext', moduleResolution: 'nodenext' }],
        ['bundler', { module: 'preserve', moduleResolution: 'bundler' }],
      ]) {
        writeFileSync(
          join(vanillaStage, `tsconfig.dom-free.${mode}.json`),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              noUncheckedIndexedAccess: true,
              exactOptionalPropertyTypes: true,
              noEmit: true,
              skipLibCheck: false,
              target: 'ES2023',
              lib: ['ES2023'],
              types: [],
              ...settings,
            },
            files: ['src/dom-free.ts'],
          }),
        );
      }
      // Exhaustive README extraction & classification across all tracked READMEs.
      const readmeInventory = collectReadmeExamples(REPO);
      const ts = fromWeb('typescript');
      verifyJsonAndFragmentBlocks(
        readmeInventory.byCategory['json-data'],
        readmeInventory.byCategory['ts-style-fragment'],
        ts,
      );

      // Stage README vanilla-ts blocks into vanillaStage (nodenext + bundler) and verify zero-build/HTML/negative blocks.
      const vanillaReadme = stageVanillaReadmeBlocks(
        readmeInventory.byCategory['vanilla-ts'],
        vanillaStage,
        'src/readme',
      );
      for (const [mode, settings] of [
        ['nodenext', { module: 'nodenext', moduleResolution: 'nodenext' }],
        ['bundler', { module: 'preserve', moduleResolution: 'bundler' }],
      ]) {
        writeFileSync(
          join(vanillaStage, `tsconfig.readme.${mode}.json`),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              noEmit: true,
              skipLibCheck: false,
              target: 'ES2023',
              lib: ['ES2023', 'DOM'],
              types: [],
              ...settings,
            },
            files: vanillaReadme.files,
          }),
        );
      }
      const runNodeRaw = (script, args, cwd) => runNode(script, args, cwd, 'readme-aux');
      verifyZeroBuildJsBlocks(readmeInventory.byCategory['zero-build-js'], {
        installedPkgDir: unpackedPkg,
        checkDir: vanillaStage,
        tsc,
        runNode: runNodeRaw,
      });
      verifyHtmlElementBlocks(readmeInventory.byCategory['html-elements'], {
        installedPkgDir: unpackedPkg,
        checkDir: vanillaStage,
        tsc,
        runNode: runNodeRaw,
      });
      verifyNegativeMigrationBlocks(readmeInventory.byCategory['negative-migration'], {
        installedPkgDir: unpackedPkg,
        checkDir: vanillaStage,
        tsc,
        runNode: runNodeRaw,
      });
      const installMs = performance.now() - tInstall;

      // 2. Angular stage (ngc + strictTemplates: true): isolated stage with only Angular core packages + real .tgz.
      const angularStage = join(stageRoot, 'angular');
      copyFixtureSources(join(FIXTURES, 'angular'), angularStage, null);
      linkNodeModules(
        join(WEB, 'node_modules'),
        join(angularStage, 'node_modules'),
        new Set([
          '@angular',
          '@angular/core',
          '@angular/common',
          '@angular/compiler',
          '@angular/compiler-cli',
          '@angular/platform-browser',
          'rxjs',
          'tslib',
          'typescript',
        ]),
      );
      installTarballIntoStage(angularStage, unpackedPkg);
      const angularReadme = stageFrameworkReadmeBlocks(
        readmeInventory.byCategory['angular-ts'],
        angularStage,
        'src/readme',
        '.ts',
        'readme-angular-',
      );
      const angularBaseTsconfig = JSON.parse(
        readFileSync(join(angularStage, 'tsconfig.json'), 'utf8'),
      );
      writeFileSync(
        join(angularStage, 'tsconfig.readme.json'),
        JSON.stringify({
          ...angularBaseTsconfig,
          files: angularReadme.files,
        }),
      );

      // 3. React 18 & React 19 stages.
      const react18Stage = join(stageRoot, 'react18');
      copyFixtureSources(join(FIXTURES, 'react', 'v18'), react18Stage, null);
      linkNodeModules(
        join(FIXTURES, 'react', 'v18', 'node_modules'),
        join(react18Stage, 'node_modules'),
      );
      installTarballIntoStage(react18Stage, unpackedPkg);
      const react18Readme = stageFrameworkReadmeBlocks(
        readmeInventory.byCategory['react-tsx'],
        react18Stage,
        'src/readme',
        '.tsx',
        'readme-react18-',
      );
      const react18BaseTsconfig = JSON.parse(
        readFileSync(join(react18Stage, 'tsconfig.json'), 'utf8'),
      );
      writeFileSync(
        join(react18Stage, 'tsconfig.readme.json'),
        JSON.stringify({
          compilerOptions: react18BaseTsconfig.compilerOptions,
          files: react18Readme.files,
        }),
      );

      const react19Stage = join(stageRoot, 'react19');
      copyFixtureSources(join(FIXTURES, 'react', 'v19'), react19Stage);
      linkNodeModules(
        join(FIXTURES, 'react', 'v19', 'node_modules'),
        join(react19Stage, 'node_modules'),
      );
      installTarballIntoStage(react19Stage, unpackedPkg);
      const react19Readme = stageFrameworkReadmeBlocks(
        readmeInventory.byCategory['react-tsx'],
        react19Stage,
        'src/readme',
        '.tsx',
        'readme-react19-',
      );
      const react19BaseTsconfig = JSON.parse(
        readFileSync(join(react19Stage, 'tsconfig.json'), 'utf8'),
      );
      writeFileSync(
        join(react19Stage, 'tsconfig.readme.json'),
        JSON.stringify({
          compilerOptions: react19BaseTsconfig.compilerOptions,
          files: react19Readme.files,
        }),
      );

      // 4. Vue 3 stage.
      const vueStage = join(stageRoot, 'vue');
      const vueFixtureDir = join(FIXTURES, 'vue');
      copyFixtureSources(vueFixtureDir, vueStage);
      linkNodeModules(join(vueFixtureDir, 'node_modules'), join(vueStage, 'node_modules'));
      installTarballIntoStage(vueStage, unpackedPkg);
      const vueTsc = join(vueFixtureDir, 'node_modules', 'vue-tsc', 'bin', 'vue-tsc.js');
      const vueReadme = stageFrameworkReadmeBlocks(
        readmeInventory.byCategory['vue-sfc'],
        vueStage,
        'src/readme',
        '.vue',
        'ReadmeVue',
      );
      const vueBaseTsconfig = JSON.parse(readFileSync(join(vueStage, 'tsconfig.json'), 'utf8'));
      writeFileSync(
        join(vueStage, 'tsconfig.readme.json'),
        JSON.stringify({
          compilerOptions: vueBaseTsconfig.compilerOptions,
          include: ['src/readme/*.vue'],
        }),
      );

      // 5. Svelte 5 stage.
      const svelteStage = join(stageRoot, 'svelte');
      const svelteFixtureDir = join(FIXTURES, 'svelte');
      copyFixtureSources(svelteFixtureDir, svelteStage, join('src', 'runtime'));
      linkNodeModules(join(svelteFixtureDir, 'node_modules'), join(svelteStage, 'node_modules'));
      installTarballIntoStage(svelteStage, unpackedPkg);
      const svelteCheck = join(
        svelteFixtureDir,
        'node_modules',
        'svelte-check',
        'bin',
        'svelte-check',
      );
      const svelteReadme = stageFrameworkReadmeBlocks(
        readmeInventory.byCategory['svelte-sfc'],
        svelteStage,
        'src/readme',
        '.svelte',
        'ReadmeSvelte',
      );
      const svelteBaseTsconfig = JSON.parse(
        readFileSync(join(svelteStage, 'tsconfig.json'), 'utf8'),
      );
      writeFileSync(
        join(svelteStage, 'tsconfig.readme.json'),
        JSON.stringify({
          compilerOptions: svelteBaseTsconfig.compilerOptions,
          include: ['src/readme/**/*.svelte'],
        }),
      );

      // Run all 10 isolated consumer type-checks in a bounded pool (longest-first to minimize tail latency).
      const groupTimings = new Map([
        ['vanilla', { totalMs: installMs }],
        ['angular', { totalMs: 0 }],
        ['react', { totalMs: 0 }],
        ['vue', { totalMs: 0 }],
        ['svelte', { totalMs: 0 }],
      ]);
      const checkSpecs = [
        {
          group: 'vue',
          run: () =>
            runNodeAsync(
              vueTsc,
              ['-p', join(vueStage, 'tsconfig.json'), '--noEmit'],
              vueStage,
              'vue 3 (positive)',
            ),
        },
        {
          group: 'vue',
          run: () =>
            runNodeAsync(
              vueTsc,
              ['-p', join(vueStage, 'tsconfig.negative.json'), '--noEmit'],
              vueStage,
              'vue 3 (negative)',
              {
                expectFail: true,
                expectErrors: [
                  /Type 'number' is not assignable to type 'boolean/,
                  /Type '(?:true|boolean)' is not assignable to type 'string \| number/,
                  /Type 'number' is not assignable to type '.*?"en"/,
                  /Argument of type 'number' is not assignable to parameter of type 'string'/,
                  /Argument of type 'string' is not assignable to parameter of type 'boolean'/,
                  /Type '"neon"' is not assignable to type/,
                  /Argument of type 'string' is not assignable to parameter of type 'number'/,
                ],
              },
            ),
        },
        {
          group: 'angular',
          run: () =>
            runNodeAsync(
              ngc,
              ['-p', join(angularStage, 'tsconfig.json')],
              angularStage,
              'angular (positive)',
            ),
        },
        {
          group: 'angular',
          run: () =>
            runNodeAsync(
              ngc,
              ['-p', join(angularStage, 'tsconfig.negative.json')],
              angularStage,
              'angular (negative)',
              {
                expectFail: true,
                expectErrors: [
                  /Argument of type 'string' is not assignable to parameter of type 'Event'/,
                  /Argument of type 'number' is not assignable to parameter of type 'Event'/,
                ],
              },
            ),
        },
        {
          group: 'svelte',
          run: () =>
            runNodeAsync(
              svelteCheck,
              [
                '--workspace',
                join(svelteStage, 'src', 'positive'),
                '--tsconfig',
                '../../tsconfig.json',
              ],
              svelteStage,
              'svelte 5 (positive)',
            ),
        },
        {
          group: 'svelte',
          run: () =>
            runNodeAsync(
              svelteCheck,
              [
                '--workspace',
                join(svelteStage, 'src', 'negative'),
                '--tsconfig',
                '../../tsconfig.negative.json',
              ],
              svelteStage,
              'svelte 5 (negative)',
              {
                expectFail: true,
                expectErrors: [
                  /Type 'number' is not assignable to type 'boolean/,
                  /Type 'false' is not assignable to type/,
                  /Type '(?:true|boolean)' is not assignable to type 'string \| number/,
                  /Type 'number' is not assignable to type '.*?"en"/,
                  /Argument of type 'number' is not assignable to parameter of type 'string'/,
                  /Argument of type 'string' is not assignable to parameter of type 'boolean'/,
                  /Type '"neon"' is not assignable to type/,
                  /Argument of type 'string' is not assignable to parameter of type 'number'/,
                ],
              },
            ),
        },
        {
          group: 'react',
          run: () =>
            runNodeAsync(
              tsc,
              ['-p', join(react18Stage, 'tsconfig.json')],
              react18Stage,
              'react 18',
            ),
        },
        {
          group: 'react',
          run: () =>
            runNodeAsync(
              tsc,
              ['-p', join(react19Stage, 'tsconfig.json')],
              react19Stage,
              'react 19',
            ),
        },
        {
          group: 'vanilla',
          run: () =>
            runNodeAsync(
              tsc,
              ['-p', join(vanillaStage, 'tsconfig.nodenext.json')],
              vanillaStage,
              'vanilla (nodenext)',
            ),
        },
        {
          group: 'vanilla',
          run: () =>
            runNodeAsync(
              tsc,
              ['-p', join(vanillaStage, 'tsconfig.bundler.json')],
              vanillaStage,
              'vanilla (bundler)',
            ),
        },
        {
          group: 'vanilla',
          run: () =>
            runNodeAsync(
              tsc,
              ['-p', join(vanillaStage, 'tsconfig.dom-free.nodenext.json')],
              vanillaStage,
              'vanilla DOM-free (nodenext)',
            ),
        },
        {
          group: 'vanilla',
          run: () =>
            runNodeAsync(
              tsc,
              ['-p', join(vanillaStage, 'tsconfig.dom-free.bundler.json')],
              vanillaStage,
              'vanilla DOM-free (bundler)',
            ),
        },
        {
          group: 'vanilla',
          run: () =>
            runAttributedNodeAsync(
              tsc,
              ['-p', join(vanillaStage, 'tsconfig.readme.nodenext.json')],
              vanillaStage,
              'README vanilla (nodenext)',
              vanillaReadme.fileMap,
            ),
        },
        {
          group: 'vanilla',
          run: () =>
            runAttributedNodeAsync(
              tsc,
              ['-p', join(vanillaStage, 'tsconfig.readme.bundler.json')],
              vanillaStage,
              'README vanilla (bundler)',
              vanillaReadme.fileMap,
            ),
        },
        {
          group: 'angular',
          run: () =>
            runAttributedNodeAsync(
              ngc,
              ['-p', join(angularStage, 'tsconfig.readme.json')],
              angularStage,
              'README angular (ngc strictTemplates)',
              angularReadme.fileMap,
            ),
        },
        {
          group: 'react',
          run: () =>
            runAttributedNodeAsync(
              tsc,
              ['-p', join(react18Stage, 'tsconfig.readme.json')],
              react18Stage,
              'README react 18',
              react18Readme.fileMap,
            ),
        },
        {
          group: 'react',
          run: () =>
            runAttributedNodeAsync(
              tsc,
              ['-p', join(react19Stage, 'tsconfig.readme.json')],
              react19Stage,
              'README react 19',
              react19Readme.fileMap,
            ),
        },
        {
          group: 'vue',
          run: () =>
            runAttributedNodeAsync(
              vueTsc,
              ['-p', join(vueStage, 'tsconfig.readme.json'), '--noEmit'],
              vueStage,
              'README vue 3 (vue-tsc)',
              vueReadme.fileMap,
            ),
        },
        {
          group: 'svelte',
          run: () =>
            runAttributedNodeAsync(
              svelteCheck,
              [
                '--workspace',
                join(svelteStage, 'src', 'readme'),
                '--tsconfig',
                '../../tsconfig.readme.json',
              ],
              svelteStage,
              'README svelte 5 (svelte-check)',
              svelteReadme.fileMap,
            ),
        },
      ];
      const concurrency = Math.max(1, Math.min(availableParallelism(), 4));
      const checkResults = await runBoundedPool(
        checkSpecs.map((spec) => async () => {
          const started = performance.now();
          await spec.run();
          const elapsed = performance.now() - started;
          groupTimings.get(spec.group).totalMs += elapsed;
        }),
        concurrency,
      );
      const firstFailure = checkResults.find((res) => res?.status === 'rejected');
      if (firstFailure) throw firstFailure.reason;

      for (const [group, detail] of [
        ['vanilla', 'vanilla: nodenext + bundler, skipLibCheck=false'],
        ['angular', 'angular: ngc strictTemplates positive + negative'],
        ['react', 'react 18 + react 19, skipLibCheck=false'],
        ['vue', 'vue 3: vue-tsc positive + negative'],
        ['svelte', 'svelte 5: svelte-check positive + negative'],
      ]) {
        const ms = groupTimings.get(group).totalMs;
        phaseTimings.push(`${group} ${fmtSec(ms)}`);
        console.log(`verify-consumers: type-check ok (${detail}; ${fmtSec(ms)})`);
      }

      console.log(`verify-consumers: README examples ok (${summarizeInventory(readmeInventory)})`);

      if (opts.skipRuntime) {
        console.log(
          `verify-consumers: 5 environments type-checked (fixtures + READMEs, runtime skipped; ${relative(REPO, tgz)}; ${phaseTimings.join(', ')})`,
        );
        return;
      }

      // 6. Real Playwright Chromium runtime mount smoke tests from the real packed .tgz.
      const tRuntime = performance.now();
      const runtimeOutDir = join(stageRoot, 'runtime');
      mkdirSync(runtimeOutDir, { recursive: true });
      const sveltePlugin = await svelte5Plugin(svelteFixtureDir, esbuild);
      const runtimeSpecs = [
        {
          name: 'vanilla',
          stageDir: vanillaStage,
          entry: join(vanillaStage, 'src', 'runtime.ts'),
          plugins: [],
        },
        {
          name: 'react19',
          stageDir: react19Stage,
          entry: join(react19Stage, 'src', 'runtime.tsx'),
          plugins: [],
          extra: { jsx: 'automatic' },
        },
        {
          name: 'vue',
          stageDir: vueStage,
          entry: join(vueStage, 'src', 'runtime.ts'),
          plugins: [vueSfcPlugin(vueFixtureDir)],
          extra: {
            define: {
              __VUE_OPTIONS_API__: 'false',
              __VUE_PROD_DEVTOOLS__: 'false',
              __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
            },
          },
        },
        {
          name: 'svelte',
          stageDir: svelteStage,
          entry: join(svelteStage, 'src', 'runtime', 'runtime.ts'),
          plugins: [sveltePlugin],
          extra: { conditions: ['browser'] },
        },
      ];
      const bundleResults = await Promise.allSettled(
        runtimeSpecs.map(async (spec) => {
          const outfile = join(runtimeOutDir, `${spec.name}.bundle.js`);
          await esbuild.build({
            absWorkingDir: spec.stageDir,
            entryPoints: [spec.entry],
            bundle: true,
            format: 'esm',
            platform: 'browser',
            target: 'es2022',
            nodePaths: [join(spec.stageDir, 'node_modules')],
            outfile,
            plugins: [assertIsolatedPkgPlugin(spec.stageDir), ...spec.plugins],
            logLevel: 'error',
            ...(spec.extra ?? {}),
          });
          return { name: spec.name, bundlePath: outfile };
        }),
      );
      const failedBundle = bundleResults.find((res) => res.status === 'rejected');
      if (failedBundle) throw failedBundle.reason;
      const bundles = bundleResults.map((res) => res.value);

      await runChromiumSmoke(bundles);
      const runtimeMs = performance.now() - tRuntime;
      phaseTimings.push(`runtime ${fmtSec(runtimeMs)}`);

      console.log(
        `verify-consumers: 5 environments type-checked + ${bundles.length} Chromium runtime mounts passed (${relative(REPO, tgz)}; ${phaseTimings.join(', ')})`,
      );
    } finally {
      rmSync(stageRoot, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(
      `verify-consumers: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

await main();
