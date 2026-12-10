// Worker-scoped GUI server fixture for Playwright static and dev modes.
// Reuses a clean worker server across read-only tests, and retires a dirty server (asynchronously
// with a pre-warmed standby in static mode on ephemeral ports, or synchronously on the fixed proxy
// port GUI_PORT in dev mode) while refreshing the worker's isolated config root if modified.
import { rmSync } from 'node:fs';
import { test as base, expect } from '@playwright/test';
import {
  GUI_PORT,
  GuiServer,
  REPLAY_LAUNCHER,
  copyConfigsRoot,
  launchGuiServer,
} from './gui-server';
import {
  ServerBaseline,
  captureServerBaseline,
  checkServerDirty,
  snapshotConfigsDir,
} from './server-dirty';

interface WorkerServerHandle {
  ensureStarted: () => Promise<string>;
  resetIfDirty: () => Promise<void>;
}

interface WorkerFixtures {
  workerServer: WorkerServerHandle | null;
}

interface LaunchedServer {
  server: GuiServer;
  baseline: ServerBaseline | null;
  root: string;
}

type StandbyResult = ({ ok: true } & LaunchedServer) | { ok: false; error: unknown; root: string };

export const test = base.extend<Record<never, never>, WorkerFixtures>({
  workerServer: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, workerInfo) => {
      const isDev = workerInfo.project.name === 'dev';
      if (workerInfo.project.name !== 'static' && !isDev) {
        await use(null);
        return;
      }
      const devOrigin = isDev
        ? (workerInfo.config.metadata['devOrigin'] as string | undefined)
        : undefined;
      let current: GuiServer | null = null;
      let workerRoot: string | null = null;
      let workerRootDigest: string | null = null;
      let baseline: ServerBaseline | null = null;
      let standby: Promise<StandbyResult> | null = null;
      const pendingStops = new Set<Promise<void>>();
      const stopErrors: Error[] = [];

      const allocateRoot = () => {
        const root = copyConfigsRoot('vehicle-sil-gui-worker-');
        workerRoot = root;
        workerRootDigest = snapshotConfigsDir(root);
        return { root, rootDigest: workerRootDigest };
      };

      const ensureRoot = () => {
        if (workerRoot && workerRootDigest) {
          return { root: workerRoot, rootDigest: workerRootDigest };
        }
        return allocateRoot();
      };

      const launchCleanServer = async (
        root: string,
        rootDigest: string,
      ): Promise<LaunchedServer> => {
        const server = await launchGuiServer({
          launcher: REPLAY_LAUNCHER,
          root,
          devOrigin,
          env: { REPLAY_TICK_MS: isDev ? '20' : '10' },
          port: isDev ? GUI_PORT : 0,
        });
        try {
          const baseUrl = new URL('/', server.url).href;
          const captured = await captureServerBaseline(baseUrl, server.token, root, rootDigest);
          return { server, baseline: captured, root };
        } catch (error) {
          await server.stop().catch(() => undefined);
          throw error;
        }
      };

      const startStandby = () => {
        if (isDev || standby) return;
        const { root, rootDigest } = ensureRoot();
        standby = launchCleanServer(root, rootDigest).then(
          (launched): StandbyResult => ({ ok: true, ...launched }),
          (error: unknown): StandbyResult => ({ ok: false, error, root }),
        );
      };

      const trackStop = (work: () => Promise<void>): Promise<void> => {
        const p = (async () => {
          try {
            await work();
          } catch (error) {
            stopErrors.push(error instanceof Error ? error : new Error(String(error)));
          } finally {
            pendingStops.delete(p);
          }
        })();
        pendingStops.add(p);
        return p;
      };

      const consumeStandby = async (expectedRoot: string): Promise<LaunchedServer | null> => {
        const pending = standby;
        if (!pending) return null;
        standby = null;
        const result = await pending;
        if (!result.ok) {
          if (result.root === expectedRoot) throw result.error;
          return null;
        }
        if (result.root !== expectedRoot) {
          trackStop(() => result.server.stop());
          return null;
        }
        return { server: result.server, baseline: result.baseline, root: result.root };
      };

      const handle: WorkerServerHandle = {
        ensureStarted: async () => {
          if (stopErrors.length > 0) throw stopErrors.shift()!;
          const { root, rootDigest } = ensureRoot();
          if (!current) {
            const promoted = await consumeStandby(root);
            if (promoted) {
              current = promoted.server;
              baseline = promoted.baseline;
              // This worker has run dirty tests: pre-warm the next server while the test executes.
              startStandby();
            } else {
              const launched = await launchCleanServer(root, rootDigest);
              current = launched.server;
              baseline = launched.baseline;
            }
          }
          process.env['VEHICLE_SIL_GUI_E2E_TOKEN'] = current.token;
          return new URL('/', current.url).href;
        },
        resetIfDirty: async () => {
          if (!current) return;
          const baseUrl = new URL('/', current.url).href;
          const { dirty, rootChanged } = await checkServerDirty(
            baseUrl,
            current.token,
            baseline,
            workerRoot,
          );
          if (!dirty) return;

          const stale = current;
          current = null;
          baseline = null;
          delete process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];

          if (isDev) {
            let staleRoot: string | null = null;
            if (rootChanged && workerRoot) {
              staleRoot = workerRoot;
              workerRoot = null;
              workerRootDigest = null;
            }
            try {
              await stale.stop();
            } finally {
              if (staleRoot) {
                rmSync(staleRoot, { recursive: true, force: true });
              }
            }
            if (rootChanged) {
              allocateRoot();
            }
            return;
          }

          const retireJobs: Promise<void>[] = [stale.stop()];
          let staleRoot: string | null = null;
          if (rootChanged && workerRoot) {
            staleRoot = workerRoot;
            workerRoot = null;
            workerRootDigest = null;
            if (standby) {
              const discarded = standby;
              standby = null;
              retireJobs.push(discarded.then((res) => (res.ok ? res.server.stop() : undefined)));
            }
            allocateRoot();
          }

          trackStop(async () => {
            try {
              const results = await Promise.allSettled(retireJobs);
              for (const r of results) {
                if (r.status === 'rejected') {
                  stopErrors.push(
                    r.reason instanceof Error ? r.reason : new Error(String(r.reason)),
                  );
                }
              }
            } finally {
              if (staleRoot) {
                rmSync(staleRoot, { recursive: true, force: true });
              }
            }
          });

          if (pendingStops.size >= 3) {
            const oldest = pendingStops.values().next().value;
            if (oldest) await oldest;
          }
          startStandby();
        },
      };
      try {
        await use(handle);
      } finally {
        if (standby) {
          const pending = standby;
          standby = null;
          const res = await pending;
          if (res.ok) {
            trackStop(() => res.server.stop());
          }
        }
        if (current) {
          const remaining = current;
          current = null;
          baseline = null;
          delete process.env['VEHICLE_SIL_GUI_E2E_TOKEN'];
          trackStop(() => remaining.stop());
        }
        await Promise.allSettled([...pendingStops]);
        if (workerRoot) {
          const remainingRoot = workerRoot;
          workerRoot = null;
          workerRootDigest = null;
          rmSync(remainingRoot, { recursive: true, force: true });
        }
      }
      if (stopErrors.length > 0) {
        throw stopErrors[0];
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
      await use(baseURL ?? url);
    } finally {
      await workerServer.resetIfDirty();
    }
  },
});

export { expect };
export type { Locator, Page, WebSocketRoute } from '@playwright/test';
