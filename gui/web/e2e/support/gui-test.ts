// Worker-scoped GUI server fixture for Playwright static mode (workers > 1).
// Reuses a clean worker server across read-only tests, and stops a dirty server after a test
// that created a session, CAN monitor, or CAN codec so state never leaks into the next test.
import { test as base, expect } from '@playwright/test';
import { CONFIGS, GuiServer, REPLAY_LAUNCHER, launchGuiServer } from './gui-server';

interface WorkerServerHandle {
  ensureStarted: () => Promise<string>;
  resetIfDirty: () => Promise<void>;
}

interface WorkerFixtures {
  workerServer: WorkerServerHandle | null;
}

async function isServerDirty(baseUrl: string, token: string): Promise<boolean> {
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const [sessionRes, monitorRes, codecsRes] = await Promise.all([
      fetch(new URL('/api/session', baseUrl), { headers }),
      fetch(new URL('/api/can-monitor', baseUrl), { headers }),
      fetch(new URL('/api/can-codecs', baseUrl), { headers }),
    ]);
    if (!sessionRes.ok || !monitorRes.ok || !codecsRes.ok) return true;
    const sessionBody = (await sessionRes.json()) as { session: unknown };
    const monitorBody = (await monitorRes.json()) as { monitor: unknown };
    const codecsBody = (await codecsRes.json()) as { items?: unknown[] };
    return (
      sessionBody.session !== null ||
      monitorBody.monitor !== null ||
      (Array.isArray(codecsBody.items) && codecsBody.items.length > 0)
    );
  } catch {
    return true;
  }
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
      const handle: WorkerServerHandle = {
        ensureStarted: async () => {
          if (!current) {
            current = await launchGuiServer({
              launcher: REPLAY_LAUNCHER,
              root: CONFIGS,
              env: { REPLAY_TICK_MS: '20' },
              port: 0,
            });
          }
          process.env['VEHICLE_SIL_GUI_E2E_TOKEN'] = current.token;
          return new URL('/', current.url).href;
        },
        resetIfDirty: async () => {
          if (!current) return;
          const baseUrl = new URL('/', current.url).href;
          if (!(await isServerDirty(baseUrl, current.token))) return;
          const stale = current;
          current = null;
          delete process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];
          await stale.stop();
        },
      };
      try {
        await use(handle);
      } finally {
        if (current) {
          const remaining = current;
          current = null;
          delete process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];
          await remaining.stop();
        }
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
