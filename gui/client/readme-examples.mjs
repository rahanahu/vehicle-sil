// Shared exhaustive README code-example extractor, classifier, diagnostic attributor,
// and isolated-tarball verifiers used by both `gui/client/pack.mjs` and
// `gui/client/fixtures/verify-consumers.mjs`.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const PKG_NAME = '@vehicle-sil/gui-client';

/** Tracked READMEs whose code blocks are exhaustively extracted, classified, and verified. */
export const CHECKED_READMES = [
  'gui/client/README.md',
  'gui/client/README.ja.md',
  'examples/gui_starter/README.md',
  'examples/gui_starter/README.ja.md',
  'gui/web/README.md',
  'gui/web/README.ja.md',
];

/** READMEs that must each contain at least one compiled GUI code block. */
const MUST_HAVE_COMPILED_BLOCKS = new Set([
  'gui/client/README.md',
  'gui/client/README.ja.md',
  'examples/gui_starter/README.md',
  'examples/gui_starter/README.ja.md',
]);

/** Patterns identifying GUI client / custom-element / /vsil/ code snippets anywhere in the repo. */
export const GUI_CODE_RE =
  /@vehicle-sil\/gui-client|\/vsil\/|\/vehicle-sil-gui-[a-z-]+\.mjs|<vsil-[a-z0-9-]+|<vehicle-sil-timeline/;

const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', 'build', 'external', 'dist']);

/** Browser entrypoint filenames mapped to their package.json `exports` subpath key. */
const BROWSER_ENTRY_TO_EXPORT = {
  'vehicle-sil-gui-client.mjs': '.',
  'vehicle-sil-gui-ui.mjs': './ui',
  'vehicle-sil-gui-can.mjs': './can',
  'vehicle-sil-gui-low.mjs': './low',
  'vehicle-sil-gui-protocol.mjs': './protocol',
  'vehicle-sil-gui-elements.mjs': './elements',
  'vehicle-sil-gui-panel.mjs': './panel',
};

const GLOBAL_HTML_ATTRS = new Set([
  'id',
  'class',
  'style',
  'title',
  'hidden',
  'slot',
  'part',
  'role',
  'tabindex',
  'lang',
  'dir',
  'draggable',
  'inert',
  'popover',
]);

function walkReadmes(root, dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_WALK_DIRS.has(entry.name)) continue;
      walkReadmes(root, join(dir, entry.name), out);
    } else if (/^README(\.[^/]+)?\.md$/i.test(entry.name)) {
      out.push(relative(root, join(dir, entry.name)).replaceAll('\\', '/'));
    }
  }
}

/** Discovers all tracked `README*.md` files across the repository (git ls-files with fs fallback). */
export function discoverTrackedReadmes(repoRoot) {
  try {
    const stdout = execFileSync('git', ['ls-files', '--', 'README*.md', '**/README*.md'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const list = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
    if (list.length > 0) return list;
  } catch {
    // Fall back to filesystem scan when running outside a git worktree (e.g., source archive).
  }
  const out = [];
  walkReadmes(repoRoot, repoRoot, out);
  return out.sort();
}

/** Extracts every fenced code block from a Markdown file with exact 1-based line numbers. */
export function extractFencedBlocks(relPath, text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let lang = '';
  let fenceLine = 0;
  let blockHeading = '(top)';
  let blockPrevLine = '';
  let heading = '(top)';
  let prevNonEmpty = '';
  let buf = [];

  for (let i = 0; i < lines.length; i++) {
    const lineno = i + 1;
    const line = lines[i];
    if (!inFence) {
      const open = /^\s*(`{3,}|~{3,})([^\s`~]*)(.*)$/.exec(line);
      if (open) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        lang = open[2].toLowerCase();
        fenceLine = lineno;
        blockHeading = heading;
        blockPrevLine = prevNonEmpty;
        buf = [];
        continue;
      }
      if (/^#{1,6}\s+/.test(line)) {
        heading = line.trim();
      }
      if (line.trim() !== '') {
        prevNonEmpty = line.trim();
      }
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        blocks.push({
          file: relPath,
          index: blocks.length + 1,
          fenceLine,
          codeStartLine: fenceLine + 1,
          endLine: lineno,
          lang,
          heading: blockHeading,
          prevLine: blockPrevLine,
          code: buf.join('\n'),
        });
      } else {
        buf.push(line);
      }
    }
  }
  if (inFence) {
    throw new Error(`${relPath}:${fenceLine}: unclosed fenced code block (\`\`\`${lang})`);
  }
  return blocks;
}

function isBeforeMigrationBlock(block) {
  return /^(?:Before|移行前)\s*[(\uff08]v0\.12\.0[)\uff09]\s*[:\uff1a]?\s*$/i.test(block.prevLine);
}

function isGuiWebCodingRuleFragment(block) {
  if (block.file !== 'gui/web/README.md' && block.file !== 'gui/web/README.ja.md') return false;
  if (block.lang !== 'ts') return false;
  const inRuleHeading = /^###\s+(?:Signals and RxJS|Effects|signal と RxJS|effect)\s*$/.test(
    block.heading,
  );
  if (!inRuleHeading) return false;
  // Escalate immediately if a coding-rule block starts importing or referencing GUI client / Angular decorators.
  if (
    GUI_CODE_RE.test(block.code) ||
    /\b(?:import|export)\b/.test(block.code) ||
    /@(?:Component|Injectable|Directive|NgModule)\b/.test(block.code)
  ) {
    return false;
  }
  return true;
}

function deriveNegativeMigrationSpec(block) {
  const code = block.code;
  const specs = [];

  // 1. Named imports from '@vehicle-sil/gui-client' or a subpath (must fail with TS2305).
  const importRe = /import\s*\{([^}]+)\}\s*from\s*['"](@vehicle-sil\/gui-client(?:\/[^'"]+)?)['"]/g;
  for (const m of code.matchAll(importRe)) {
    const names = m[1]
      .split(',')
      .map((s) =>
        s
          .trim()
          .split(/\s+as\s+/)[0]
          .trim(),
      )
      .filter(Boolean);
    const mod = m[2];
    for (const name of names) {
      // Only removed exports should trigger TS2305; valid root exports like createFront stay valid on the import line.
      if (
        mod === PKG_NAME &&
        ['ActionError', 'connect', 'createFront', 'until', 'watch'].includes(name)
      ) {
        continue;
      }
      specs.push({
        kind: 'ts-import-removed',
        specifier: mod,
        symbol: name,
        pattern: new RegExp(`TS2305.*['"]${name}['"]`),
        description: `TS2305 rejecting removed export '${name}' from '${mod}'`,
      });
    }
  }

  // 2. Removed `front.low` access (must fail with TS2339 on property 'low').
  if (/\bfront\.low\b/.test(code)) {
    specs.push({
      kind: 'ts-prop-removed',
      pattern: /TS2339.*Property 'low' does not exist/,
      description: "TS2339 rejecting removed property 'front.low'",
    });
  }

  // 3. Zero-build `/vsil/vehicle-sil-gui-*.mjs` removed import (must fail both checkJs TS2305 and runtime ESM export check).
  const vsilImportRe =
    /import\s*\{([^}]+)\}\s*from\s*['"](\/vsil\/vehicle-sil-gui-[a-z-]+\.mjs)['"]/g;
  for (const m of code.matchAll(vsilImportRe)) {
    const names = m[1]
      .split(',')
      .map((s) =>
        s
          .trim()
          .split(/\s+as\s+/)[0]
          .trim(),
      )
      .filter(Boolean);
    for (const name of names) {
      specs.push({
        kind: 'vsil-import-removed',
        specifier: m[2],
        symbol: name,
        pattern: new RegExp(`TS2305.*['"]${name}['"]`),
        description: `TS2305 + runtime rejection of '${name}' on '${m[2]}'`,
      });
    }
  }

  return specs;
}

function classifyBlock(block) {
  const { file, fenceLine, lang, code, heading } = block;

  if (lang === 'sh' || lang === 'bash') {
    return { ...block, category: 'non-code', reason: 'shell command' };
  }

  if (lang === 'json') {
    return { ...block, category: 'json-data', reason: 'JSON example' };
  }

  if (lang === 'tsx') {
    return { ...block, category: 'react-tsx', reason: 'React TSX example' };
  }

  if (lang === 'vue') {
    return { ...block, category: 'vue-sfc', reason: 'Vue 3 SFC example' };
  }

  if (lang === 'svelte') {
    return { ...block, category: 'svelte-sfc', reason: 'Svelte 5 example' };
  }

  if (lang === 'html') {
    if (GUI_CODE_RE.test(code)) {
      return { ...block, category: 'html-elements', reason: 'HTML custom-elements example' };
    }
    throw new Error(
      `${file}:${fenceLine}: unclassified \`\`\`html block under "${heading}" (does not match GUI element/asset rules)`,
    );
  }

  if (lang === 'js' || lang === 'mjs') {
    if (/from\s+['"](?:\.\/client\/|\/vsil\/)vehicle-sil-gui-[a-z-]+\.mjs['"]/.test(code)) {
      return { ...block, category: 'zero-build-js', reason: 'zero-build ESM import example' };
    }
    throw new Error(
      `${file}:${fenceLine}: unclassified \`\`\`${lang} block under "${heading}" (expected ./client/ or /vsil/ zero-build import)`,
    );
  }

  if (lang === 'ts') {
    if (isGuiWebCodingRuleFragment(block)) {
      return {
        ...block,
        category: 'ts-style-fragment',
        reason: 'gui/web internal coding-rule syntax fragment',
      };
    }
    if (/from\s+['"]@angular\//.test(code) || /@(?:Component|Injectable)\s*\(/.test(code)) {
      return { ...block, category: 'angular-ts', reason: 'Angular TypeScript/template example' };
    }
    return { ...block, category: 'vanilla-ts', reason: 'Vanilla TypeScript example' };
  }

  if (lang === 'text') {
    if (isBeforeMigrationBlock(block)) {
      const negativeSpecs = deriveNegativeMigrationSpec(block);
      if (negativeSpecs.length > 0) {
        return {
          ...block,
          category: 'negative-migration',
          reason: 'v0.12.0 removed-API negative diagnostic example',
          negativeSpecs,
        };
      }
      // Behavioral v0.12.0 anti-patterns (wrong ownership, stale read after step, blind retry on catch)
      // must not silently hide unverified @vehicle-sil/gui-client or /vsil/ imports.
      if (/\bimport\b/.test(code) && GUI_CODE_RE.test(code)) {
        throw new Error(
          `${file}:${fenceLine}: unclassified v0.12.0 migration \`\`\`text block with GUI import under "${heading}"`,
        );
      }
      return {
        ...block,
        category: 'non-code',
        reason: 'v0.12.0 behavioral anti-pattern comparison',
      };
    }
    // Non-migration ```text blocks must be pure shell/command text with zero GUI imports or element tags.
    const nonCommentLines = code
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    const looksLikeShellCopy =
      nonCommentLines.length > 0 &&
      nonCommentLines.every((l) => /^cp\s+/.test(l)) &&
      !GUI_CODE_RE.test(code);
    if (looksLikeShellCopy) {
      return { ...block, category: 'non-code', reason: 'shell copy command' };
    }
    throw new Error(`${file}:${fenceLine}: unclassified \`\`\`text block under "${heading}"`);
  }

  throw new Error(
    `${file}:${fenceLine}: unclassified \`\`\`${lang || '(none)'} block under "${heading}"`,
  );
}

/**
 * Exhaustively discovers, extracts, and classifies every code block across all checked READMEs,
 * and fails loudly on missing READMEs, overlooked GUI code blocks in other READMEs,
 * unclassified blocks, or empty required categories.
 */
export function collectReadmeExamples(repoRoot) {
  const checkedSet = new Set(CHECKED_READMES);
  for (const rel of CHECKED_READMES) {
    if (!existsSync(join(repoRoot, rel))) {
      throw new Error(`${rel}:1: required README is missing`);
    }
  }

  // Guard against overlooked GUI code blocks in any other tracked README*.md in the repository.
  const allReadmes = discoverTrackedReadmes(repoRoot);
  for (const rel of allReadmes) {
    if (checkedSet.has(rel)) continue;
    const full = join(repoRoot, rel);
    if (!existsSync(full)) continue;
    const blocks = extractFencedBlocks(rel, readFileSync(full, 'utf8'));
    for (const block of blocks) {
      if (GUI_CODE_RE.test(block.code)) {
        throw new Error(
          `${rel}:${block.fenceLine}: overlooked GUI code block (\`\`\`${block.lang || 'text'}) in unchecked README; add '${rel}' to CHECKED_READMES in gui/client/readme-examples.mjs and pack_reads in .github/workflows/ci.yml`,
        );
      }
    }
  }

  const all = [];
  const byCategory = {
    'vanilla-ts': [],
    'angular-ts': [],
    'react-tsx': [],
    'vue-sfc': [],
    'svelte-sfc': [],
    'zero-build-js': [],
    'html-elements': [],
    'negative-migration': [],
    'json-data': [],
    'ts-style-fragment': [],
    'non-code': [],
  };

  for (const rel of CHECKED_READMES) {
    const blocks = extractFencedBlocks(rel, readFileSync(join(repoRoot, rel), 'utf8'));
    let compiledInFile = 0;
    for (const block of blocks) {
      const classified = classifyBlock(block);
      all.push(classified);
      byCategory[classified.category].push(classified);
      if (
        classified.category !== 'non-code' &&
        classified.category !== 'json-data' &&
        classified.category !== 'ts-style-fragment'
      ) {
        compiledInFile++;
      }
    }
    if (MUST_HAVE_COMPILED_BLOCKS.has(rel) && compiledInFile === 0) {
      throw new Error(`${rel}:1: extracted 0 verifiable GUI code blocks`);
    }
  }

  const requiredNonEmpty = [
    'vanilla-ts',
    'angular-ts',
    'react-tsx',
    'vue-sfc',
    'svelte-sfc',
    'zero-build-js',
    'html-elements',
    'negative-migration',
  ];
  for (const category of requiredNonEmpty) {
    if (byCategory[category].length === 0) {
      throw new Error(
        `gui/client/readme-examples.mjs: extracted 0 README blocks for required category '${category}'`,
      );
    }
  }

  return {
    all,
    byCategory,
    checkedReadmes: [...CHECKED_READMES],
    scannedOtherReadmes: allReadmes.filter((r) => !checkedSet.has(r)).length,
  };
}

/** Formats a compact single-line inventory summary for logs. */
export function summarizeInventory(inventory) {
  const counts = Object.entries(inventory.byCategory)
    .filter(([, list]) => list.length > 0)
    .map(([k, list]) => `${k}=${list.length}`)
    .join(', ');
  return `${inventory.all.length} blocks across ${inventory.checkedReadmes.length} READMEs (${counts}; +${inventory.scannedOtherReadmes} other READMEs clean)`;
}

/**
 * Rewrites compiler diagnostic file paths and line numbers back to exact `document:line:col`
 * locations in the source README.
 *
 * `fileMap` maps normalized staged filenames (e.g. `readme-vanilla-00.ts` or `src/readme/Readme00.svelte`)
 * to `{ file, fenceLine, codeStartLine, lineOffset, heading, lineLookup? }`.
 */
export function attributeDiagnostics(rawOutput, fileMap) {
  if (!rawOutput || fileMap.size === 0) return rawOutput;

  // Strip ANSI color codes (emitted by ngc / svelte-check even on non-TTY pipes) before path matching.
  const cleanOutput = rawOutput.replace(/\x1b\[[0-9;]*m/g, '');

  // Build lookup by both exact normalized key and basename for resilience across relative/absolute compiler paths.
  const entries = [];
  for (const [key, meta] of fileMap.entries()) {
    const norm = key.replaceAll('\\', '/');
    const base = norm.split('/').at(-1);
    entries.push({ norm, base, meta });
  }
  entries.sort((a, b) => b.norm.length - a.norm.length);

  const findMeta = (rawPath) => {
    const norm = rawPath.replaceAll('\\', '/');
    for (const entry of entries) {
      if (
        norm === entry.norm ||
        norm.endsWith(`/${entry.norm}`) ||
        norm === entry.base ||
        norm.endsWith(`/${entry.base}`)
      ) {
        return entry.meta;
      }
    }
    return null;
  };

  const mapLocation = (meta, lineStr, colStr) => {
    const localLine = Number.parseInt(lineStr, 10);
    const readmeLine = meta.lineLookup
      ? (meta.lineLookup.get(localLine) ?? meta.fenceLine)
      : Math.max(meta.fenceLine, meta.codeStartLine + localLine - 1 - (meta.lineOffset ?? 0));
    return colStr ? `${meta.file}:${readmeLine}:${colStr}` : `${meta.file}:${readmeLine}`;
  };

  // 1. tsc / vue-tsc format: `path/to/file.ts(line,col): error TS...`
  let out = cleanOutput.replace(
    /([^\s():]+\.(?:ts|tsx|js|mjs|vue|svelte))\((\d+),(\d+)\)/g,
    (match, rawPath, lineStr, colStr) => {
      const meta = findMeta(rawPath);
      if (!meta) return match;
      return `${mapLocation(meta, lineStr, colStr)} [${meta.heading}]`;
    },
  );

  // 2. ngc / svelte-check / colon format: `path/to/file.ts:line:col`
  out = out.replace(
    /([^\s():]+\.(?:ts|tsx|js|mjs|vue|svelte)):(\d+):(\d+)/g,
    (match, rawPath, lineStr, colStr) => {
      const meta = findMeta(rawPath);
      if (!meta) return match;
      return `${mapLocation(meta, lineStr, colStr)} [${meta.heading}]`;
    },
  );

  return out;
}

/** Returns true if a TS/JS block already contains top-level module syntax (`import` / `export`). */
function hasModuleSyntax(code) {
  return /^\s*(?:import|export)\b/m.test(code);
}

/**
 * Stages `vanilla-ts` README blocks verbatim into `stageDir/relSubdir` with zero extra lines
 * whenever the block already has `import`/`export` syntax.
 */
export function stageVanillaReadmeBlocks(blocks, stageDir, relSubdir = '') {
  const targetDir = relSubdir ? join(stageDir, relSubdir) : stageDir;
  mkdirSync(targetDir, { recursive: true });
  const files = [];
  const fileMap = new Map();
  blocks.forEach((block, idx) => {
    const baseName = `readme-vanilla-${String(idx).padStart(2, '0')}.ts`;
    const relName = relSubdir ? `${relSubdir.replaceAll('\\', '/')}/${baseName}` : baseName;
    const needsMarker = !hasModuleSyntax(block.code);
    const content = needsMarker ? `export {};\n${block.code}\n` : `${block.code}\n`;
    writeFileSync(join(targetDir, baseName), content);
    files.push(relName);
    fileMap.set(relName, {
      file: block.file,
      fenceLine: block.fenceLine,
      codeStartLine: block.codeStartLine,
      lineOffset: needsMarker ? 1 : 0,
      heading: block.heading,
    });
  });
  return { files, fileMap };
}

/** Builds real `paths` entries from the installed package's `package.json` `exports` (no fake types). */
function buildZeroBuildPaths(installedPkgDir, pkgRelFromTsconfig) {
  const manifest = JSON.parse(readFileSync(join(installedPkgDir, 'package.json'), 'utf8'));
  const paths = {
    '/vsil/panel.d.ts': [`${pkgRelFromTsconfig}/dist/panel.d.ts`],
    './client/panel.d.ts': [`${pkgRelFromTsconfig}/dist/panel.d.ts`],
  };
  for (const [entryFile, exportKey] of Object.entries(BROWSER_ENTRY_TO_EXPORT)) {
    const typesTarget = manifest.exports?.[exportKey]?.types;
    if (typeof typesTarget !== 'string') {
      throw new Error(`installed package.json missing types export for '${exportKey}'`);
    }
    const cleanTarget = typesTarget.replace(/^\.\//, '');
    paths[`/vsil/${entryFile}`] = [`${pkgRelFromTsconfig}/${cleanTarget}`];
    paths[`./client/${entryFile}`] = [`${pkgRelFromTsconfig}/${cleanTarget}`];
  }
  return paths;
}

/** Extracts named imports from zero-build `./client/...mjs` or `/vsil/...mjs` import statements. */
function parseZeroBuildImports(code) {
  const results = [];
  const re =
    /import\s*\{([^}]+)\}\s*from\s*['"](\.\/client\/vehicle-sil-gui-[a-z-]+\.mjs|\/vsil\/vehicle-sil-gui-[a-z-]+\.mjs)['"]/g;
  for (const m of code.matchAll(re)) {
    const names = m[1]
      .split(',')
      .map((s) =>
        s
          .trim()
          .split(/\s+as\s+/)[0]
          .trim(),
      )
      .filter(Boolean);
    results.push({ specifier: m[2], names });
  }
  return results;
}

/**
 * Verifies zero-build `js` README blocks (`./client/vehicle-sil-gui-*.mjs`, `/vsil/vehicle-sil-gui-*.mjs`)
 * against the installed `.tgz`'s real `types/*.d.ts` (via `tsc --checkJs`) AND real `dist/*.mjs` runtime exports.
 */
export function verifyZeroBuildJsBlocks(blocks, { installedPkgDir, checkDir, tsc, runNode }) {
  if (blocks.length === 0) return;
  const zbDir = join(checkDir, 'readme-zero-build');
  const tcDir = join(zbDir, 'typecheck');
  const tcClientDir = join(tcDir, 'client');
  const rtDir = join(zbDir, 'runtime');
  const rtClientDir = join(rtDir, 'client');
  const rtVsilDir = join(rtDir, 'vsil');
  mkdirSync(tcClientDir, { recursive: true });
  mkdirSync(rtClientDir, { recursive: true });
  mkdirSync(rtVsilDir, { recursive: true });

  // Runtime check uses the exact dist/ bundles + chunks/ from the installed .tgz.
  cpSync(join(installedPkgDir, 'dist'), rtClientDir, { recursive: true });
  cpSync(join(installedPkgDir, 'dist'), rtVsilDir, { recursive: true });

  // Type check maps ./client/vehicle-sil-gui-*.mjs via companion .d.mts re-exporting the exact installed
  // @vehicle-sil/gui-client subpath types (zero fake types), and /vsil/* via tsconfig paths.
  const manifest = JSON.parse(readFileSync(join(installedPkgDir, 'package.json'), 'utf8'));
  const pkgRel = relative(tcDir, installedPkgDir).replaceAll('\\', '/');
  const paths = {
    '/vsil/panel.d.ts': [`${pkgRel}/dist/panel.d.ts`],
  };
  for (const [entryFile, exportKey] of Object.entries(BROWSER_ENTRY_TO_EXPORT)) {
    const typesTarget = manifest.exports?.[exportKey]?.types;
    if (typeof typesTarget !== 'string') {
      throw new Error(`installed package.json missing types export for '${exportKey}'`);
    }
    const cleanTarget = typesTarget.replace(/^\.\//, '');
    paths[`/vsil/${entryFile}`] = [`${pkgRel}/${cleanTarget}`];
    const subpathSpec = exportKey === '.' ? PKG_NAME : `${PKG_NAME}/${exportKey.slice(2)}`;
    const dMtsName = entryFile.replace(/\.mjs$/, '.d.mts');
    writeFileSync(join(tcClientDir, dMtsName), `export * from '${subpathSpec}';\n`);
  }

  const files = [];
  const fileMap = new Map();
  blocks.forEach((block, idx) => {
    const name = `readme-zb-${String(idx).padStart(2, '0')}.mjs`;
    writeFileSync(join(tcDir, name), `${block.code}\n`);
    files.push(name);
    fileMap.set(name, {
      file: block.file,
      fenceLine: block.fenceLine,
      codeStartLine: block.codeStartLine,
      lineOffset: 0,
      heading: block.heading,
    });
  });

  const tsconfigPath = join(tcDir, 'tsconfig.json');
  writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          allowJs: true,
          checkJs: true,
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          target: 'ES2023',
          lib: ['ES2023', 'DOM'],
          module: 'preserve',
          moduleResolution: 'bundler',
          types: [],
          paths,
        },
        files,
      },
      null,
      2,
    ),
  );

  try {
    runNode(tsc, ['-p', tsconfigPath], tcDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`README zero-build JS check failed:\n${attributeDiagnostics(msg, fileMap)}`);
  }

  // Runtime ESM verification against the real copied `.mjs` bundles (including `chunks/`).
  const runtimeChecks = [];
  for (const block of blocks) {
    const imports = parseZeroBuildImports(block.code);
    if (imports.length === 0) {
      throw new Error(
        `${block.file}:${block.fenceLine}: zero-build JS block has no parseable named import`,
      );
    }
    for (const { specifier, names } of imports) {
      const localPath = specifier.startsWith('/vsil/')
        ? `./vsil/${specifier.slice('/vsil/'.length)}`
        : specifier;
      runtimeChecks.push({ block, specifier, localPath, names });
    }
  }
  const probeScript = `
const checks = ${JSON.stringify(
    runtimeChecks.map(({ block, specifier, localPath, names }) => ({
      loc: `${block.file}:${block.fenceLine}`,
      specifier,
      localPath,
      names,
    })),
  )};
for (const c of checks) {
  const mod = await import(c.localPath);
  for (const name of c.names) {
    if (!(name in mod)) {
      throw new Error(c.loc + ': ' + c.specifier + ' does not export ' + name + ' at runtime');
    }
  }
}
`;
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: rtDir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    const out = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || err.message;
    throw new Error(`README zero-build JS runtime export check failed:\n${out}`);
  }
}

/**
 * Verifies HTML blocks containing `<vsil-*>`, `<vehicle-sil-timeline>`, `/vsil/*`, or `/timeline/*`
 * against the installed `.tgz`'s real `dist/` & `timeline/` assets and real `VsilElementContracts` +
 * `VehicleSilTimelineContract` TypeScript types.
 */
export function verifyHtmlElementBlocks(blocks, { installedPkgDir, checkDir, tsc, runNode }) {
  if (blocks.length === 0) return;
  if (blocks.length > 1) {
    blocks.forEach((block, idx) => {
      verifySingleHtmlElementBlock(block, idx, { installedPkgDir, checkDir, tsc, runNode });
    });
    return;
  }
  verifySingleHtmlElementBlock(blocks[0], 0, { installedPkgDir, checkDir, tsc, runNode });
}

function verifySingleHtmlElementBlock(block, idx, { installedPkgDir, checkDir, tsc, runNode }) {
  const lines = [
    "import type { VsilElementContracts } from '@vehicle-sil/gui-client/elements';",
    "import type { VehicleSilTimelineContract } from '@vehicle-sil/gui-client/timeline';",
    'type Contracts = VsilElementContracts & VehicleSilTimelineContract;',
    'function checkElement<T extends keyof Contracts>(',
    '  _tag: T,',
    "  _attrs: Partial<Contracts[T]['attrs']>,",
    '): void {}',
    'function checkGlobalOrContractAttr<T extends keyof Contracts, K extends string>(',
    '  _tag: T,',
    '  _key: K,',
    "  _val: K extends keyof Contracts[T]['attrs'] ? Contracts[T]['attrs'][K] : string,",
    '): void {}',
  ];
  const lineLookup = new Map();

  const codeLines = block.code.split('\n');
  // 1. Check /vsil/* and /timeline/* asset URLs in <script src> and <link href>.
  const assetRe = /\b(?:src|href)\s*=\s*["'](\/(?:vsil|timeline)\/[^"']+)["']/g;
  codeLines.forEach((lineText, lineIdx) => {
    const readmeLine = block.codeStartLine + lineIdx;
    for (const m of lineText.matchAll(assetRe)) {
      const url = m[1];
      const expectedFile = url.startsWith('/vsil/')
        ? join(installedPkgDir, 'dist', url.slice('/vsil/'.length))
        : join(installedPkgDir, 'timeline', url.slice('/timeline/'.length));
      if (!existsSync(expectedFile)) {
        throw new Error(
          `${block.file}:${readmeLine}: referenced asset '${url}' does not exist in packed .tgz (${relative(installedPkgDir, expectedFile)})`,
        );
      }
    }
  });

  // 2. Parse every opening `<vsil-* ...>` and `<vehicle-sil-timeline ...>` tag with exact README line numbers.
  const tagRe = /<(vsil-[a-z0-9-]+|vehicle-sil-timeline)(\s[\s\S]*?)?\/?>/g;
  let foundTag = false;
  for (const m of block.code.matchAll(tagRe)) {
    foundTag = true;
    const tag = m[1];
    const attrChunk = m[2] ?? '';
    const beforeTag = block.code.slice(0, m.index);
    const tagLine = block.codeStartLine + beforeTag.split('\n').length - 1;

    const attrEntries = [];
    const globalAttrChecks = [];
    const attrRe = /([a-zA-Z][a-zA-Z0-9:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    for (const am of attrChunk.matchAll(attrRe)) {
      const attrName = am[1].toLowerCase();
      const attrVal = am[2] ?? am[3] ?? am[4] ?? '';
      if (attrName.startsWith('data-') || attrName.startsWith('aria-')) {
        continue;
      }
      if (GLOBAL_HTML_ATTRS.has(attrName)) {
        globalAttrChecks.push(
          `checkGlobalOrContractAttr(${JSON.stringify(tag)}, ${JSON.stringify(attrName)}, ${JSON.stringify(attrVal)});`,
        );
        continue;
      }
      attrEntries.push(`${JSON.stringify(attrName)}: ${JSON.stringify(attrVal)}`);
    }
    const stmt = `checkElement(${JSON.stringify(tag)}, { ${attrEntries.join(', ')} });`;
    lines.push(stmt);
    lineLookup.set(lines.length, tagLine);
    for (const checkStmt of globalAttrChecks) {
      lines.push(checkStmt);
      lineLookup.set(lines.length, tagLine);
    }
  }

  if (!foundTag) {
    throw new Error(
      `${block.file}:${block.fenceLine}: HTML block classified as html-elements has no <vsil-*> or <vehicle-sil-timeline> tag`,
    );
  }

  const htmlCheckFile = `readme-html-elements-${String(idx).padStart(2, '0')}.ts`;
  const htmlTsconfig = join(checkDir, `tsconfig.readme-html-${String(idx).padStart(2, '0')}.json`);
  writeFileSync(join(checkDir, htmlCheckFile), `${lines.join('\n')}\n`);
  writeFileSync(
    htmlTsconfig,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        target: 'ES2023',
        lib: ['ES2023', 'DOM'],
        module: 'preserve',
        moduleResolution: 'bundler',
        types: [],
      },
      files: [htmlCheckFile],
    }),
  );

  const fileMap = new Map([
    [
      htmlCheckFile,
      {
        file: block.file,
        fenceLine: block.fenceLine,
        codeStartLine: block.codeStartLine,
        lineOffset: 0,
        heading: block.heading,
        lineLookup,
      },
    ],
  ]);

  try {
    runNode(tsc, ['-p', htmlTsconfig], checkDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `README HTML custom-element contract check failed:\n${attributeDiagnostics(msg, fileMap)}`,
    );
  }
}

/**
 * Verifies every v0.12.0 removed-API "Before" block genuinely fails against the v0.13.0 `.tgz`
 * with the expected compiler diagnostics (and runtime ESM export rejection for `/vsil/*` imports).
 */
export function verifyNegativeMigrationBlocks(blocks, { installedPkgDir, checkDir, tsc, runNode }) {
  if (blocks.length === 0) return;

  const negDir = join(checkDir, 'readme-negative-migration');
  const vsilDir = join(negDir, 'vsil');
  mkdirSync(vsilDir, { recursive: true });
  cpSync(join(installedPkgDir, 'dist'), vsilDir, { recursive: true });
  const pkgRel = relative(negDir, installedPkgDir).replaceAll('\\', '/');
  const paths = buildZeroBuildPaths(installedPkgDir, pkgRel);

  blocks.forEach((block, idx) => {
    const tsSpecs = block.negativeSpecs.filter((s) => s.kind !== 'vsil-import-removed');
    const vsilSpecs = block.negativeSpecs.filter((s) => s.kind === 'vsil-import-removed');

    if (tsSpecs.length > 0) {
      const fileName = `neg-${String(idx).padStart(2, '0')}.ts`;
      const cfgPath = join(negDir, `tsconfig.neg-${String(idx).padStart(2, '0')}.json`);
      writeFileSync(join(negDir, fileName), `${block.code}\n`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            target: 'ES2023',
            lib: ['ES2023', 'DOM'],
            module: 'preserve',
            moduleResolution: 'bundler',
            types: [],
          },
          files: [fileName],
        }),
      );
      let output = '';
      let failedAsExpected = false;
      try {
        runNode(tsc, ['-p', cfgPath], negDir);
      } catch (err) {
        failedAsExpected = true;
        output = err instanceof Error ? err.message : String(err);
      }
      if (!failedAsExpected) {
        throw new Error(
          `${block.file}:${block.fenceLine}: negative v0.12.0 migration block unexpectedly compiled with zero errors`,
        );
      }
      for (const spec of tsSpecs) {
        if (!spec.pattern.test(output)) {
          throw new Error(
            `${block.file}:${block.fenceLine}: negative v0.12.0 migration block did not produce expected diagnostic (${spec.description}); got:\n${output}`,
          );
        }
        if (spec.kind === 'ts-import-removed' && spec.specifier === PKG_NAME) {
          const probe = `const mod = await import(${JSON.stringify(spec.specifier)}); if (${JSON.stringify(spec.symbol)} in mod) throw new Error('unexpectedly exported');`;
          try {
            execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
              cwd: checkDir,
              encoding: 'utf8',
              stdio: 'pipe',
            });
          } catch (err) {
            const out = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || err.message;
            throw new Error(
              `${block.file}:${block.fenceLine}: runtime check failed for removed root export '${spec.symbol}' on '${spec.specifier}': ${out}`,
            );
          }
        }
      }
    }

    if (vsilSpecs.length > 0) {
      const importLines = block.code
        .split('\n')
        .filter((l) => /^\s*import\b/.test(l) && /\/vsil\//.test(l));
      if (importLines.length === 0) {
        throw new Error(
          `${block.file}:${block.fenceLine}: expected /vsil/ import line in negative migration block`,
        );
      }
      const fileName = `neg-vsil-${String(idx).padStart(2, '0')}.mjs`;
      const cfgPath = join(negDir, `tsconfig.neg-vsil-${String(idx).padStart(2, '0')}.json`);
      writeFileSync(join(negDir, fileName), `${importLines.join('\n')}\n`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          compilerOptions: {
            allowJs: true,
            checkJs: true,
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            target: 'ES2023',
            lib: ['ES2023', 'DOM'],
            module: 'preserve',
            moduleResolution: 'bundler',
            types: [],
            paths,
          },
          files: [fileName],
        }),
      );
      let output = '';
      let failedAsExpected = false;
      try {
        runNode(tsc, ['-p', cfgPath], negDir);
      } catch (err) {
        failedAsExpected = true;
        output = err instanceof Error ? err.message : String(err);
      }
      if (!failedAsExpected) {
        throw new Error(
          `${block.file}:${block.fenceLine}: negative /vsil/ migration block unexpectedly compiled cleanly`,
        );
      }
      for (const spec of vsilSpecs) {
        if (!spec.pattern.test(output)) {
          throw new Error(
            `${block.file}:${block.fenceLine}: negative /vsil/ migration block did not produce expected diagnostic (${spec.description}); got:\n${output}`,
          );
        }
        // Also verify at runtime against the real dist bundle that the removed symbol is absent.
        const localPath = `./vsil/${spec.specifier.slice('/vsil/'.length)}`;
        const probe = `const mod = await import(${JSON.stringify(localPath)}); if (${JSON.stringify(spec.symbol)} in mod) throw new Error('unexpectedly exported');`;
        try {
          execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
            cwd: negDir,
            encoding: 'utf8',
            stdio: 'pipe',
          });
        } catch (err) {
          const out = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || err.message;
          throw new Error(
            `${block.file}:${block.fenceLine}: runtime check failed for removed export '${spec.symbol}' on '${spec.specifier}': ${out}`,
          );
        }
      }
    }
  });
}

/** Verifies JSON data blocks (via JSON.parse) and TS style fragments (via real TypeScript parser). */
export function verifyJsonAndFragmentBlocks(jsonBlocks, fragmentBlocks, ts) {
  for (const block of jsonBlocks) {
    try {
      JSON.parse(block.code);
    } catch (err) {
      throw new Error(
        `${block.file}:${block.fenceLine}: invalid JSON block: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  for (const block of fragmentBlocks) {
    const trimmed = block.code
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('//'));
    const isClassMembers = Boolean(
      trimmed && /^(?:readonly|public|private|protected)\b/.test(trimmed),
    );
    const wrapped = isClassMembers ? `class _Fragment {\n${block.code}\n}\n` : `${block.code}\n`;
    const sf = ts.createSourceFile(
      'fragment.ts',
      wrapped,
      ts.ScriptTarget.ES2023,
      true,
      ts.ScriptKind.TS,
    );
    const diags = sf.parseDiagnostics ?? [];
    if (diags.length > 0) {
      const first = diags[0];
      const pos =
        first.start !== undefined
          ? sf.getLineAndCharacterOfPosition(first.start)
          : { line: 0, character: 0 };
      const readmeLine = block.codeStartLine + pos.line - (isClassMembers ? 1 : 0);
      const msg = ts.flattenDiagnosticMessageText(first.messageText, '\n');
      throw new Error(
        `${block.file}:${readmeLine}: TypeScript syntax error in coding-rule fragment: ${msg}`,
      );
    }
  }
}
