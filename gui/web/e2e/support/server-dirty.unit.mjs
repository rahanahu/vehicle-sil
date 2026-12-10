import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  captureServerBaseline,
  checkServerDirty,
  isServerDirty,
  snapshotConfigsDir,
} from './server-dirty.ts';

async function withMockServer(handler, fn) {
  const state = {
    session: { session: null, runtime: { mode: 'cold', state: 'idle' }, allowed: { start: true } },
    monitor: { monitor: null },
    codecs: { codec_revision: 0, items: [], sync_warnings: [], networks: {} },
    recording: { recording: null },
  };
  const server = createServer((req, res) => {
    const payload = handler(req.url ?? '/', state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/`;
  try {
    await fn(baseUrl, state);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('isServerDirty detects codec_revision changes even when items is empty, plus session/runtime/monitor/recording/files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vehicle-sil-dirty-unit-'));
  writeFileSync(join(root, 'simulation.yaml'), 'vehicle_sil_simulation: 3\n', 'utf8');
  try {
    await withMockServer(
      (path, state) => {
        if (path === '/api/session') return state.session;
        if (path === '/api/can-monitor') return state.monitor;
        if (path === '/api/can-codecs') return state.codecs;
        if (path === '/api/recording') return state.recording;
        return {};
      },
      async (baseUrl, state) => {
        const knownDigest = snapshotConfigsDir(root);
        const baseline = await captureServerBaseline(baseUrl, 'tok', root, knownDigest);
        assert.ok(baseline !== null);
        assert.equal(baseline.rootDigest, knownDigest);
        assert.deepEqual(await checkServerDirty(baseUrl, 'tok', baseline, root), {
          dirty: false,
          rootChanged: false,
        });
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), false);

        // Registering and then unregistering all codecs leaves items: [] but increments codec_revision
        state.codecs = { codec_revision: 2, items: [], sync_warnings: [], networks: {} };
        assert.deepEqual(await checkServerDirty(baseUrl, 'tok', baseline, root), {
          dirty: true,
          rootChanged: false,
        });
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), true);

        // Sync warning alone (e.g. broken config codec declaration) marks server dirty
        state.codecs = {
          codec_revision: 0,
          items: [],
          sync_warnings: [{ network: 'CAN1', file: 'missing.dbc', code: 'file-not-found' }],
          networks: {},
        };
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), true);

        // Reset codecs; test runtime change from POST /api/prepare
        state.codecs = { codec_revision: 0, items: [], sync_warnings: [], networks: {} };
        state.session = {
          session: null,
          runtime: { mode: 'serve', state: 'ready' },
          allowed: { start: true },
        };
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), true);

        // Reset runtime; test recording change
        state.session = {
          session: null,
          runtime: { mode: 'cold', state: 'idle' },
          allowed: { start: true },
        };
        state.recording = { recording: { end_ms: 100, yaml: '' } };
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), true);

        // Reset recording; test config file mutation in worker root
        state.recording = { recording: null };
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), false);
        const beforeDigest = snapshotConfigsDir(root);
        writeFileSync(join(root, 'simulation.yaml'), 'vehicle_sil_simulation: 3\n# edited\n');
        assert.notEqual(snapshotConfigsDir(root), beforeDigest);
        assert.deepEqual(await checkServerDirty(baseUrl, 'tok', baseline, root), {
          dirty: true,
          rootChanged: true,
        });
        assert.equal(await isServerDirty(baseUrl, 'tok', baseline, root), true);
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
