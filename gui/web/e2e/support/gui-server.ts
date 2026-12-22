// e2e の試験の前に GUI サーバー（gui/server）を流し直すランチャーと一緒に起動し、終わったら止める（Playwright の globalSetup）。
// サーバーは起動のたびにトークンを作るので、Playwright の webServer ではなく、ここで起動して 1 行の JSON からトークンを読む。
// 本物のランチャーで動かす e2e（e2e/real/）も、ここの startGuiServer でサーバーを起動する（support/real-server.ts）。
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { scaled } from './timeouts';

/**
 * 127.0.0.1 でいま空いているポート（OS が選ぶ）。同じ PC で別の作業ツリーの e2e や手元の GUI サーバーが動いていても
 * ぶつからない。設定ファイルを読む時点で要るので、同期で node の子プロセスに聞く。
 */
export function freePort(): number {
  const script =
    "const s = require('node:net').createServer(); " +
    "s.listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port)); s.close(); });";
  return Number(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
}

/**
 * GUI サーバーのポート（開発サーバーの転送先にもなる）。実行ごとに空いているポートを選ぶ。
 * 設定ファイルは試験を動かすプロセスでも読み直されるので、環境変数で同じ値を渡す。
 */
process.env['VEHICLE_SIL_GUI_E2E_PORT'] ??= String(freePort());
export const GUI_PORT = Number(process.env['VEHICLE_SIL_GUI_E2E_PORT']);

/** 構成ファイルを選べる範囲: 流し直すランチャーの録りがある構成ファイル。 */
export const REPOSITORY = resolve(__dirname, '../../../..');
export const CONFIGS = resolve(REPOSITORY, 'gui/server/tests/configs');

/** Create an isolated temporary copy of `CONFIGS` so parallel workers or servers never mutate shared files. */
export function copyConfigsRoot(prefix = 'vehicle-sil-gui-configs-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cpSync(CONFIGS, dir, { recursive: true });
  return dir;
}
const STUB_LAUNCHER = resolve(REPOSITORY, 'gui/server/tests/stub_launcher.py');
const LEGACY_REPLAY_LAUNCHER = resolve(REPOSITORY, 'gui/server/tests/replay_launcher.py');
export const REPLAY_LAUNCHER = existsSync(STUB_LAUNCHER) ? STUB_LAUNCHER : LEGACY_REPLAY_LAUNCHER;

/** 試験が読むトークン（process.env に置くと、試験を動かすプロセスに渡る）。 */
export function guiToken(): string {
  const token = process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];
  if (!token) throw new Error('the GUI server was not started (e2e/support/gui-server.ts)');
  return token;
}

/** プロセスグループにまだ誰かいるか。 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * サーバーを止め、子（流し直すランチャーと participant）まで終わるのを待つ（次の試験が同じポートを使えるように）。
 * POSIX: サーバーは SIGTERM で、動いているランチャーを止めてから終わる。uv と python をまとめて（プロセスグループ）送り、
 * 15 秒で終わらなければ SIGKILL。
 */
async function stop(server: ChildProcess): Promise<void> {
  const pid = server.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    if (server.exitCode === null) {
      await once(spawn('taskkill', ['/T', '/F', '/PID', String(pid)]), 'exit');
    }
    return;
  }
  if (!groupAlive(pid)) return;
  const deadline = Date.now() + scaled(15_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(0, deadline - Date.now()));
  timer.unref();
  const exited =
    server.exitCode === null && server.signalCode === null
      ? once(server, 'exit', { signal: ac.signal }).catch(() => undefined)
      : Promise.resolve();
  try {
    process.kill(-pid, 'SIGTERM');
    await exited;
  } finally {
    ac.abort();
    clearTimeout(timer);
  }
  while (groupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (groupAlive(pid)) process.kill(-pid, 'SIGKILL');
}

/** GUI サーバーの起動の指定。 */
export interface GuiServerOptions {
  launcher: string;
  root: string;
  devOrigin?: string;
  env?: Record<string, string>;
  /** 待つポート（既定は GUI_PORT。0: GUI サーバーが空いているポートを選ぶ。試験ごとに別のサーバーを起動するときに使う）。 */
  port?: number;
  /** 配る画面のディレクトリ（`--web`。既定はサンプルの画面）。 */
  web?: string;
  /** 最初に出す構成ファイル（root の下にあるファイルのパス。画面が `start()` に file を渡さないときの既定になる）。 */
  config?: string;
  /** GUI サーバーに渡す追加のコマンドライン引数。 */
  args?: string[];
}

/** 起動した GUI サーバー。 */
export interface GuiServer {
  /** 画面を開く URL（`#token=` つき）。 */
  url: string;
  token: string;
  stop: () => Promise<void>;
}

const VENV_CONFLICT_ENV_KEYS = new Set(['PYTHONHOME', '__PYVENV_LAUNCHER__']);
const UV_CONFLICT_ENV_KEYS = new Set([
  'PYTHONHOME',
  '__PYVENV_LAUNCHER__',
  'VIRTUAL_ENV',
  'UV_PYTHON',
  'UV_PYTHON_PREFERENCE',
  'UV_NO_MANAGED_PYTHON',
]);

function stripEnvKeys(
  base: NodeJS.ProcessEnv,
  blocked: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const caseInsensitive = platform === 'win32';
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const normalized = caseInsensitive ? key.toUpperCase() : key;
    if (blocked.has(normalized)) continue;
    out[key] = value;
  }
  return out;
}

/** Return a child env for the project venv Python without mutating process.env. */
export function sanitizedVenvEnv(
  extra?: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return { ...stripEnvKeys(base, VENV_CONFLICT_ENV_KEYS, platform), ...extra };
}

/** Return a child env for `uv run --project` without mutating process.env. */
export function sanitizedUvEnv(
  extra?: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return { ...stripEnvKeys(base, UV_CONFLICT_ENV_KEYS, platform), ...extra };
}

/** Resolve and cache the uv-managed Python executable once so repeated server spawns bypass `uv run`. */
function resolveGuiPython(): string | undefined {
  const existing = process.env['VEHICLE_SIL_GUI_E2E_PYTHON'];
  if (existing && existsSync(existing)) return undefined;
  try {
    const exe = execFileSync(
      'uv',
      [
        'run',
        ...uvNoSyncArgs(),
        '--project',
        REPOSITORY,
        'python',
        '-c',
        'import sys; print(sys.executable)',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: sanitizedUvEnv() },
    ).trim();
    if (exe && existsSync(exe)) {
      process.env['VEHICLE_SIL_GUI_E2E_PYTHON'] = exe;
      return exe;
    }
  } catch {
    // Fall back to `uv run` in launchGuiServer.
  }
  return undefined;
}

export function prepareControlStubs(): () => void {
  const resolvedPython = resolveGuiPython();
  const madeStubs = makeControlStubs();
  return () => {
    if (resolvedPython) {
      delete process.env['VEHICLE_SIL_GUI_E2E_PYTHON'];
    }
    if (madeStubs) {
      delete process.env['VEHICLE_SIL_CONTROL_STUBS'];
      rmSync(madeStubs, { recursive: true, force: true });
    }
  };
}

export default async function startFakeGuiServer(): Promise<() => Promise<void>> {
  const cleanupStubs = prepareControlStubs();
  return async () => cleanupStubs();
}

/** verify-gui.py が事前に uv sync 済み（または --no-sync 指定）のときだけ uv run の再同期を省く。 */
export function uvNoSyncArgs(): string[] {
  return process.env['VEHICLE_SIL_GUI_UV_NO_SYNC'] === '1' ? ['--no-sync'] : [];
}

/** Control API の gRPC スタブを 1 度だけ生成し、各 GUI サーバーと fake_control の再生成を省く。 */
function makeControlStubs(): string | undefined {
  if (process.env['VEHICLE_SIL_CONTROL_STUBS']) return undefined;
  const out = mkdtempSync(join(tmpdir(), 'vehicle-sil-e2e-stubs-'));
  try {
    execFileSync(
      'uv',
      [
        'run',
        ...uvNoSyncArgs(),
        '--project',
        REPOSITORY,
        'python',
        resolve(REPOSITORY, 'python/vehicle_sil_control/generate.py'),
        '--proto-root',
        resolve(REPOSITORY, 'proto'),
        '--out',
        out,
      ],
      { stdio: 'ignore', env: sanitizedUvEnv() },
    );
    process.env['VEHICLE_SIL_CONTROL_STUBS'] = out;
    return out;
  } catch {
    rmSync(out, { recursive: true, force: true });
    return undefined;
  }
}

/** GUI サーバーを起動してトークンを環境変数に置き、止める関数を返す。 */
export async function startGuiServer(options: GuiServerOptions): Promise<() => Promise<void>> {
  const madeStubs = makeControlStubs();
  let server: GuiServer;
  try {
    server = await launchGuiServer(options);
  } catch (error) {
    if (madeStubs) {
      delete process.env['VEHICLE_SIL_CONTROL_STUBS'];
      rmSync(madeStubs, { recursive: true, force: true });
    }
    throw error;
  }
  process.env['VEHICLE_SIL_GUI_E2E_TOKEN'] = server.token;
  return async () => {
    await server.stop();
    if (madeStubs) {
      delete process.env['VEHICLE_SIL_CONTROL_STUBS'];
      rmSync(madeStubs, { recursive: true, force: true });
    }
  };
}

let launches = 0;

/** GUI サーバーを起動する（環境変数は変えない。試験ごとに新しいサーバーが要る試験も使う）。 */
export async function launchGuiServer(options: GuiServerOptions): Promise<GuiServer> {
  const { launcher, devOrigin, web, port = GUI_PORT } = options;
  const isolatedRoot = resolve(options.root) === CONFIGS ? copyConfigsRoot() : null;
  const root = isolatedRoot ?? options.root;
  let config = options.config;
  if (isolatedRoot && config) {
    const rel = relative(CONFIGS, resolve(config));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      config = join(isolatedRoot, rel);
    }
  }
  // 流し直すランチャーが、試験の誤り（録りのない命令など）で終わったときに 1 行を足すファイル。止めるときに空を確かめる
  const report = join(
    tmpdir(),
    `vehicle-sil-replay-report-${process.pid}-${port}-${Date.now()}-${++launches}.txt`,
  );
  const defaultEnv: Record<string, string> =
    launcher === REPLAY_LAUNCHER ? { REPLAY_NO_SLEEPERS: '1' } : {};
  const guiArgs = [
    '--no-browser',
    '--json',
    '--port',
    String(port),
    '--launcher',
    launcher,
    '--root',
    root,
    ...(devOrigin ? ['--dev-origin', devOrigin] : []),
    ...(web ? ['--web', web] : []),
    ...(options.args ?? []),
    ...(config ? [config] : []),
  ];
  const pythonExe = process.env['VEHICLE_SIL_GUI_E2E_PYTHON']?.trim();
  const useDirectPython = Boolean(pythonExe && existsSync(pythonExe));
  const command = useDirectPython ? pythonExe! : 'uv';
  const commandArgs = useDirectPython
    ? ['-m', 'vehicle_sil_gui', ...guiArgs]
    : ['run', ...uvNoSyncArgs(), '--project', REPOSITORY, 'vehicle-sil-gui', ...guiArgs];
  const baseEnv = useDirectPython ? sanitizedVenvEnv() : sanitizedUvEnv();
  const server = spawn(command, commandArgs, {
    cwd: REPOSITORY,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...baseEnv, ...defaultEnv, REPLAY_REPORT: report, ...options.env },
  });
  const lines = createInterface({ input: server.stdout! });
  const startTimeout = scaled(120_000);
  const first = await Promise.race([
    once(lines, 'line').then(([line]) => line as string),
    once(server, 'exit').then(([code]) => {
      throw new Error(`the GUI server ended (exit code ${code}) before printing its URL`);
    }),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`the GUI server did not start in ${startTimeout / 1000} s`)),
        startTimeout,
      ).unref(),
    ),
  ]).catch(async (error: unknown) => {
    await stop(server);
    if (isolatedRoot) rmSync(isolatedRoot, { recursive: true, force: true });
    throw error;
  });
  const url = (JSON.parse(first) as { url: string }).url;
  const token = new URLSearchParams(new URL(url).hash.slice(1)).get('token') ?? '';
  return { url, token, stop: () => stopAndCheck(server, report, isolatedRoot) };
}

/** サーバーを止め、流し直すランチャーが試験の誤りで終わっていないことを確かめる（終わっていれば、その文で落とす）。 */
async function stopAndCheck(
  server: ChildProcess,
  report: string,
  isolatedRoot: string | null,
): Promise<void> {
  try {
    await stop(server);
    let text: string;
    try {
      text = readFileSync(report, 'utf8');
    } catch {
      return; // 何も書かれなかった
    } finally {
      rmSync(report, { force: true });
    }
    if (text.trim())
      throw new Error(`the replaying launcher ended on a mistake of a test:\n${text}`);
  } finally {
    if (isolatedRoot) rmSync(isolatedRoot, { recursive: true, force: true });
  }
}
