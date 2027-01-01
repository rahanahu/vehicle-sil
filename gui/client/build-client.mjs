// Common-chunk ESM builder shared by `npm run build:client` (/vsil/ + tools/client/) and `npm run pack:client` (npm dist/).
// Runs a single esbuild ESM-splitting build across all 8 JS entrypoints so every entrypoint shares one module graph
// (same ActionError class, same Front -> GuiClient registry, same page-wide connect() cache) with zero duplicate bundles.
//
//   node gui/client/build-client.mjs <out-dir>
//
// Exit codes: 0 built, 1 validation/build failed, 2 usage error.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PANEL_DTS } from './build-elements.mjs';

const CLIENT = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(CLIENT, '../..');
const fromWeb = createRequire(join(CLIENT, '..', 'web', 'package.json'));

/** The 7 browser-facing ESM entrypoints served under `/vsil/` and `<tools>/client/`. */
export const BROWSER_ENTRIES = Object.freeze({
  'vehicle-sil-gui-client': 'src/index.ts',
  'vehicle-sil-gui-ui': 'src/ui.ts',
  'vehicle-sil-gui-can': 'src/can-public.ts',
  'vehicle-sil-gui-low': 'src/low.ts',
  'vehicle-sil-gui-protocol': 'src/protocol-public.ts',
  'vehicle-sil-gui-elements': 'src/elements/index.ts',
  'vehicle-sil-gui-panel': 'src/panel.ts',
});

/** All 8 JS entrypoints built in one ESM-splitting graph (browser 7 + Vite helper). */
export const ALL_ENTRIES = Object.freeze({
  ...BROWSER_ENTRIES,
  vite: 'src/vite.ts',
});

export const BROWSER_ENTRY_FILES = Object.freeze(
  Object.keys(BROWSER_ENTRIES).map((name) => `${name}.mjs`),
);

export const ALL_ENTRY_FILES = Object.freeze(Object.keys(ALL_ENTRIES).map((name) => `${name}.mjs`));

export const CHUNK_PATH_RE = /^chunks\/chunk-[A-Za-z0-9_-]{8,16}\.mjs$/;
export const MANIFEST_FILENAME = 'vsil-manifest.json';
export const ELEMENTS_CSS_FILENAME = 'vehicle-sil-elements.css';
export const PANEL_DTS_FILENAME = 'panel.d.ts';

/** Source files that MUST NOT be transitively reachable from root `vehicle-sil-gui-client.mjs`. */
const FORBIDDEN_ROOT_INPUT_SUFFIXES = [
  'src/waveforms.ts',
  'src/waveform-segments.ts',
  'src/control-button-bind.ts',
  'src/can-query.ts',
  'src/can-query-engine.ts',
  'src/can-decode-cache.ts',
  'src/panel.ts',
];
const FORBIDDEN_ROOT_INPUT_PREFIX = 'src/elements/';

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function normalizeMetaPath(rawPath, baseDir) {
  const abs = resolve(CLIENT, rawPath);
  return toPosix(relative(baseDir, abs));
}

/**
 * Walks esbuild metafile output imports transitively starting from `startFiles`.
 * Fails on missing output files, unresolved external imports, or escaping paths.
 */
function walkMetafileReachable(outputsByRel, startFiles, label) {
  const visited = new Set();
  const inputs = new Set();
  const queue = [...startFiles];

  while (queue.length > 0) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    const meta = outputsByRel.get(rel);
    if (!meta) {
      throw new Error(`build-client (${label}): missing expected output '${rel}'`);
    }
    visited.add(rel);
    for (const inputPath of Object.keys(meta.inputs ?? {})) {
      inputs.add(toPosix(inputPath));
    }
    for (const imp of meta.imports ?? []) {
      if (imp.external) {
        throw new Error(
          `build-client (${label}): unresolved external import '${imp.path}' from '${rel}'`,
        );
      }
      const targetRel = normalizeMetaPath(imp.path, meta._stageDir);
      if (targetRel.startsWith('..') || !outputsByRel.has(targetRel)) {
        throw new Error(
          `build-client (${label}): import '${imp.path}' from '${rel}' resolved outside build outputs ('${targetRel}')`,
        );
      }
      if (!visited.has(targetRel)) queue.push(targetRel);
    }
  }
  return { outputs: visited, inputs };
}

/**
 * Removes ONLY files owned by this builder inside `outDir` (never deleting `.tgz` tarballs or unrelated files).
 */
function cleanOwnedOutputs(outDir) {
  if (!existsSync(outDir)) return;
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (
      /^vehicle-sil-gui-.*\.mjs$/.test(name) ||
      name === 'vite.mjs' ||
      name === ELEMENTS_CSS_FILENAME ||
      name === PANEL_DTS_FILENAME ||
      name === MANIFEST_FILENAME
    ) {
      rmSync(join(outDir, name), { force: true });
    }
  }
  const chunksDir = join(outDir, 'chunks');
  if (existsSync(chunksDir)) {
    for (const entry of readdirSync(chunksDir, { withFileTypes: true })) {
      if (entry.isFile() && /^chunk-.*\.mjs$/.test(entry.name)) {
        rmSync(join(chunksDir, entry.name), { force: true });
      }
    }
    if (readdirSync(chunksDir).length === 0) {
      rmSync(chunksDir, { recursive: true, force: true });
    }
  }
}

function validateEmittedRelativeImports(stageDir, emittedSet) {
  const specifierRe =
    /(?:\bimport\s*(?:[^'"]*?\s+from\s*)?|\bexport\s+[^'"]*?\s+from\s*|\bimport\s*\(\s*)(['"])([^'"]+)\1/g;
  for (const rel of emittedSet) {
    if (!rel.endsWith('.mjs')) continue;
    const text = readFileSync(join(stageDir, rel), 'utf8');
    let match;
    while ((match = specifierRe.exec(text)) !== null) {
      const spec = match[2];
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        throw new Error(`build-client: non-relative ESM import '${spec}' found in '${rel}'`);
      }
      const target = posix.normalize(posix.join(posix.dirname(rel), spec));
      if (!emittedSet.has(target)) {
        throw new Error(
          `build-client: relative ESM import '${spec}' in '${rel}' points to missing output '${target}'`,
        );
      }
    }
  }
}

/**
 * Runs one shared esbuild ESM-splitting build over all 8 entrypoints, validates the metafile graph,
 * and emits either `/vsil/` outputs (`includeVite: false, emitManifest: true`) or npm `dist/` outputs
 * (`includeVite: true, emitManifest: false`) into `outDir`.
 */
export async function buildClient({
  outDir,
  includeVite = false,
  emitManifest = !includeVite,
} = {}) {
  if (!outDir) {
    throw new Error('build-client: outDir is required');
  }
  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });

  const stageDir = mkdtempSync(join(absOutDir, '.build-client-stage-'));
  try {
    const esbuild = fromWeb('esbuild');
    const entryPoints = Object.fromEntries(
      Object.entries(ALL_ENTRIES).map(([name, relSrc]) => [name, join(CLIENT, relSrc)]),
    );

    const result = await esbuild.build({
      absWorkingDir: CLIENT,
      entryPoints,
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      outdir: stageDir,
      entryNames: '[name]',
      chunkNames: 'chunks/chunk-[hash]',
      outExtension: { '.js': '.mjs' },
      metafile: true,
      logLevel: 'error',
    });

    if (!result.metafile || !result.metafile.outputs) {
      throw new Error('build-client: esbuild did not return a metafile');
    }

    const outputsByRel = new Map();
    for (const [rawOut, meta] of Object.entries(result.metafile.outputs)) {
      const rel = normalizeMetaPath(rawOut, stageDir);
      if (rel.startsWith('..')) {
        throw new Error(`build-client: unexpected output outside stage dir: '${rel}'`);
      }
      if (outputsByRel.has(rel)) {
        throw new Error(`build-client: duplicate output path '${rel}'`);
      }
      outputsByRel.set(rel, { ...meta, _stageDir: stageDir });
    }

    // Verify all 8 expected entrypoints exist and have no filename collisions with static assets.
    const reservedStatic = new Set([ELEMENTS_CSS_FILENAME, PANEL_DTS_FILENAME, MANIFEST_FILENAME]);
    for (const entryFile of ALL_ENTRY_FILES) {
      if (reservedStatic.has(entryFile)) {
        throw new Error(`build-client: entrypoint collides with static asset '${entryFile}'`);
      }
      if (!outputsByRel.has(entryFile)) {
        throw new Error(`build-client: missing expected entrypoint '${entryFile}'`);
      }
    }

    // 1. Walk transitive imports from the 7 browser entrypoints.
    const browserWalk = walkMetafileReachable(outputsByRel, BROWSER_ENTRY_FILES, 'browser-7');
    if (browserWalk.outputs.has('vite.mjs')) {
      throw new Error('build-client: browser entrypoints must not import vite.mjs');
    }

    const browserEntrySet = new Set(BROWSER_ENTRY_FILES);
    const browserChunks = [...browserWalk.outputs]
      .filter((rel) => !browserEntrySet.has(rel))
      .sort();
    for (const chunk of browserChunks) {
      if (!CHUNK_PATH_RE.test(chunk)) {
        throw new Error(
          `build-client: browser chunk '${chunk}' does not match allowed pattern ${CHUNK_PATH_RE}`,
        );
      }
    }

    // 2. Verify root `vehicle-sil-gui-client.mjs` does NOT pull in waveforms, CAN query/cache, elements, or panel.
    const rootWalk = walkMetafileReachable(
      outputsByRel,
      ['vehicle-sil-gui-client.mjs'],
      'root-isolation',
    );
    const forbiddenRootHits = [...rootWalk.inputs]
      .filter(
        (input) =>
          input.startsWith(FORBIDDEN_ROOT_INPUT_PREFIX) ||
          FORBIDDEN_ROOT_INPUT_SUFFIXES.some(
            (suffix) => input === suffix || input.endsWith(`/${suffix}`),
          ),
      )
      .sort();
    if (forbiddenRootHits.length > 0) {
      throw new Error(
        `build-client: root vehicle-sil-gui-client.mjs unexpectedly pulled in non-root modules: ${forbiddenRootHits.join(', ')}`,
      );
    }

    // 3. Validate Vite entrypoint imports as well.
    const allWalk = walkMetafileReachable(outputsByRel, ALL_ENTRY_FILES, 'all-8');
    const allEntrySet = new Set(ALL_ENTRY_FILES);
    const allChunks = [...allWalk.outputs].filter((rel) => !allEntrySet.has(rel)).sort();
    for (const chunk of allChunks) {
      if (!CHUNK_PATH_RE.test(chunk)) {
        throw new Error(
          `build-client: chunk '${chunk}' does not match allowed pattern ${CHUNK_PATH_RE}`,
        );
      }
    }

    const selectedEntries = includeVite ? [...ALL_ENTRY_FILES] : [...BROWSER_ENTRY_FILES];
    const selectedChunks = includeVite ? allChunks : browserChunks;
    const emittedJsSet = new Set([...selectedEntries, ...selectedChunks]);

    // 4. Verify every emitted .mjs file exists on disk and all its relative imports stay inside emittedJsSet.
    for (const rel of emittedJsSet) {
      if (!existsSync(join(stageDir, rel))) {
        throw new Error(`build-client: metafile output '${rel}' is missing on disk`);
      }
    }
    validateEmittedRelativeImports(stageDir, emittedJsSet);

    // 5. Clean ONLY owned files in outDir (preserving .tgz and unrelated files), then copy validated outputs.
    cleanOwnedOutputs(absOutDir);
    if (selectedChunks.length > 0) {
      mkdirSync(join(absOutDir, 'chunks'), { recursive: true });
    }
    const sizes = {};
    for (const rel of [...selectedEntries, ...selectedChunks]) {
      const src = join(stageDir, rel);
      const dst = join(absOutDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      sizes[rel] = statSync(dst).size;
    }

    // 6. Emit baseline CSS, standalone panel.d.ts, and (for /vsil/) internal vsil-manifest.json.
    copyFileSync(
      join(CLIENT, 'src', 'elements', 'elements.css'),
      join(absOutDir, ELEMENTS_CSS_FILENAME),
    );
    writeFileSync(join(absOutDir, PANEL_DTS_FILENAME), PANEL_DTS);
    if (emitManifest) {
      const manifest = { chunks: [...new Set(browserChunks)].sort() };
      writeFileSync(join(absOutDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
    }

    return {
      outDir: absOutDir,
      entryFiles: selectedEntries,
      chunks: selectedChunks,
      browserChunks,
      allChunks,
      sizes,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function formatSize(bytes) {
  return `${(bytes / 1024).toFixed(1)}kb`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let outDir = join(REPOSITORY, 'build', 'gui-client');
  let includeVite = false;
  let emitManifest = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: node gui/client/build-client.mjs [<out-dir>] [--include-vite] [--no-manifest]',
      );
      process.exit(0);
    } else if (arg === '--include-vite') {
      includeVite = true;
    } else if (arg === '--no-manifest') {
      emitManifest = false;
    } else if (!arg.startsWith('-')) {
      outDir = resolve(arg);
    } else {
      console.error(`build-client: unknown argument ${arg}`);
      process.exit(2);
    }
  }

  try {
    const built = await buildClient({ outDir, includeVite, emitManifest });
    const clientRel = toPosix(
      relative(process.cwd(), join(built.outDir, 'vehicle-sil-gui-client.mjs')),
    );
    const clientSize = formatSize(built.sizes['vehicle-sil-gui-client.mjs'] ?? 0);
    console.log(
      `${clientRel}  ${clientSize} (${built.entryFiles.length} entries, ${built.chunks.length} chunks` +
        `${emitManifest ? `, ${MANIFEST_FILENAME}` : ''})`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
