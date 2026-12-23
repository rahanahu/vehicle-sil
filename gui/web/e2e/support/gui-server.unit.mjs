import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SUPPORT_DIR = dirname(fileURLToPath(import.meta.url));
const GUI_SERVER_URL = pathToFileURL(resolve(SUPPORT_DIR, 'gui-server.ts')).href;
const TIMEOUTS_URL = pathToFileURL(resolve(SUPPORT_DIR, 'timeouts.ts')).href;

// gui-server.ts uses extensionless TS imports and CJS __dirname for Playwright's loader;
// hook resolution and inject __dirname so Node's built-in test runner executes the real module.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === GUI_SERVER_URL && specifier === './timeouts') {
      return { url: TIMEOUTS_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === GUI_SERVER_URL) {
      const source = readFileSync(fileURLToPath(url), 'utf8');
      return {
        format: 'module-typescript',
        source: `const __dirname = ${JSON.stringify(SUPPORT_DIR)};\n${source}`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

process.env['VEHICLE_SIL_GUI_E2E_PORT'] ??= '1';
const { sanitizedUvEnv, sanitizedVenvEnv } = await import(GUI_SERVER_URL);

test('sanitizedUvEnv strips Python/uv conflict vars case-insensitively on win32 without mutating base', () => {
  const base = {
    PATH: 'C:\\Windows\\System32',
    PythonHome: 'C:\\py313',
    __pyvenv_launcher__: 'C:\\py313\\python.exe',
    Virtual_Env: 'C:\\other-venv',
    uv_python: '3.12',
    Uv_Python_Preference: 'only-system',
    UV_NO_MANAGED_PYTHON: '1',
    PYTHONPATH: 'C:\\tools\\python',
    PYTHONUTF8: '1',
    UV_CACHE_DIR: 'C:\\uv-cache',
  };
  const snapshot = { ...base };
  const result = sanitizedUvEnv({ EXTRA_FLAG: 'yes' }, base, 'win32');

  assert.deepEqual(base, snapshot);
  assert.equal('PythonHome' in result, false);
  assert.equal('__pyvenv_launcher__' in result, false);
  assert.equal('Virtual_Env' in result, false);
  assert.equal('uv_python' in result, false);
  assert.equal('Uv_Python_Preference' in result, false);
  assert.equal('UV_NO_MANAGED_PYTHON' in result, false);
  assert.equal(result.PATH, 'C:\\Windows\\System32');
  assert.equal(result.PYTHONPATH, 'C:\\tools\\python');
  assert.equal(result.PYTHONUTF8, '1');
  assert.equal(result.UV_CACHE_DIR, 'C:\\uv-cache');
  assert.equal(result.EXTRA_FLAG, 'yes');
});

test('sanitizedUvEnv uses exact case on POSIX and preserves unrelated vars', () => {
  const base = {
    PATH: '/usr/bin',
    PYTHONHOME: '/opt/py313',
    __PYVENV_LAUNCHER__: '/opt/py313/bin/python',
    VIRTUAL_ENV: '/opt/venv',
    UV_PYTHON: '3.12',
    UV_PYTHON_PREFERENCE: 'only-system',
    UV_NO_MANAGED_PYTHON: '1',
    pythonhome: 'lower-case-posix',
    PYTHONPATH: '/tools/python',
    PYTHONUTF8: '1',
  };
  const result = sanitizedUvEnv(undefined, base, 'linux');

  assert.equal('PYTHONHOME' in result, false);
  assert.equal('__PYVENV_LAUNCHER__' in result, false);
  assert.equal('VIRTUAL_ENV' in result, false);
  assert.equal('UV_PYTHON' in result, false);
  assert.equal('UV_PYTHON_PREFERENCE' in result, false);
  assert.equal('UV_NO_MANAGED_PYTHON' in result, false);
  assert.equal(result.pythonhome, 'lower-case-posix');
  assert.equal(result.PYTHONPATH, '/tools/python');
  assert.equal(result.PYTHONUTF8, '1');
});

test('sanitizedVenvEnv strips only PYTHONHOME and __PYVENV_LAUNCHER__', () => {
  const base = {
    PythonHome: 'C:\\py313',
    __PYVENV_LAUNCHER__: 'C:\\py313\\python.exe',
    VIRTUAL_ENV: 'C:\\project\\.venv',
    UV_PYTHON: '3.14',
    PYTHONPATH: 'C:\\tools\\python',
    PYTHONUTF8: '1',
  };
  const result = sanitizedVenvEnv(undefined, base, 'win32');

  assert.equal('PythonHome' in result, false);
  assert.equal('__PYVENV_LAUNCHER__' in result, false);
  assert.equal(result.VIRTUAL_ENV, 'C:\\project\\.venv');
  assert.equal(result.UV_PYTHON, '3.14');
  assert.equal(result.PYTHONPATH, 'C:\\tools\\python');
  assert.equal(result.PYTHONUTF8, '1');
});

test('real-server.ts and gui-server.ts pass sanitized env to uv spawns', () => {
  const guiSrc = readFileSync(resolve(SUPPORT_DIR, 'gui-server.ts'), 'utf8');
  const realSrc = readFileSync(resolve(SUPPORT_DIR, 'real-server.ts'), 'utf8');
  assert.match(guiSrc, /env:\s*sanitizedUvEnv\(\)/);
  assert.match(guiSrc, /useDirectPython \? sanitizedVenvEnv\(\) : sanitizedUvEnv\(\)/);
  assert.match(realSrc, /env:\s*sanitizedUvEnv\(\)/);
});
