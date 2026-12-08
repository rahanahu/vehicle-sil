// Worker-scoped GUI server fixture for Playwright static mode (workers > 1).
// Reuses a clean worker server across read-only tests, and stops a dirty server (plus refreshes
// the worker's isolated config root if modified) after a test that changed runs, runtime, CAN
// monitor, CAN codecs/revision, recordings, or files so state never leaks into the next test.
import { rmSync } from 'node:fs';
import { test as base, expect } from '@playwright/test';
import { GuiServer, REPLAY_LAUNCHER, copyConfigsRoot, launchGuiServer } from './gui-server';
import {
  ServerBaseline,
  captureServerBaseline,
  isServerDirty,
  snapshotConfigsDir,
} from './server-dirty';

interface WorkerServerHandle {
  ensureStarted: () => Promise<string>;
  resetIfDirty: () => Promise<void>;
}

interface WorkerFixtures {
  workerServer: WorkerServerHandle | null;
}

export const test = base.extend<Record<never, never>, WorkerFixtures>({
  workerServer: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, workerInfo) => {
      if (workerInfo.project.name !== 'static') {
        await use(null);
        return;
      }
      let current: GuiServer | null = null;
      let workerRoot: string | null = null;
      let baseline: ServerBaseline | null = null;

      const dropWorkerRoot = () => {
        if (workerRoot) {
          const staleRoot = workerRoot;
          workerRoot = null;
          rmSync(staleRoot, { recursive: true, force: true });
        }
      };

      const handle: WorkerServerHandle = {
        ensureStarted: async () => {
          if (!workerRoot) {
            workerRoot = copyConfigsRoot('vehicle-sil-gui-worker-');
          }
          if (!current) {
            current = await launchGuiServer({
              launcher: REPLAY_LAUNCHER,
              root: workerRoot,
              env: { REPLAY_TICK_MS: '20' },
              port: 0,
            });
            const baseUrl = new URL('/', current.url).href;
            baseline = await captureServerBaseline(baseUrl, current.token, workerRoot);
          }
          process.env['VEHICLE_SIL_GUI_E2E_TOKEN'] = current.token;
          return new URL('/', current.url).href;
        },
        resetIfDirty: async () => {
          if (!current) return;
          const baseUrl = new URL('/', current.url).href;
          if (!(await isServerDirty(baseUrl, current.token, baseline, workerRoot))) return;
          const stale = current;
          const staleBaseline = baseline;
          current = null;
          baseline = null;
          delete process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];
          await stale.stop();
          if (workerRoot) {
            let rootChanged = !staleBaseline;
            if (!rootChanged) {
              try {
                rootChanged = snapshotConfigsDir(workerRoot) !== staleBaseline!.rootDigest;
              } catch {
                rootChanged = true;
              }
            }
            if (rootChanged) dropWorkerRoot();
          }
        },
      };
      try {
        await use(handle);
      } finally {
        if (current) {
          const remaining = current;
          current = null;
          baseline = null;
          delete process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];
          await remaining.stop();
        }
        dropWorkerRoot();
      }
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ workerServer, baseURL }, use) => {
    if (!workerServer) {
      await use(baseURL);
      return;
    }
    const url = await workerServer.ensureStarted();
    try {
      await use(url);
    } finally {
      await workerServer.resetIfDirty();
    }
  },
});

export { expect };
export type { Locator, Page, WebSocketRoute } from '@playwright/test';
