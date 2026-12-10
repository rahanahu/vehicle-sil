// Pure Node helpers for workerServer dirty detection and workspace config tree snapshotting.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface ServerBaseline {
  runtimeJson: string;
  allowedJson: string;
  codecRevision: number;
  rootDigest: string;
}

/** Deterministic SHA-256 digest of all directory entries and file contents under `root`. */
export function snapshotConfigsDir(root: string): string {
  const hash = createHash('sha256');
  const entries: string[] = [];

  function walk(dir: string): void {
    const names = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of names) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full);
      } else if (entry.isSymbolicLink()) {
        entries.push(`L:${rel}`);
      } else {
        const content = readFileSync(full);
        hash.update(`F:${rel}:${content.length}:`);
        hash.update(content);
      }
    }
  }

  walk(root);
  for (const line of entries) {
    hash.update(`${line}\0`);
  }
  return hash.digest('hex');
}

/** Capture clean server baseline immediately after starting a fresh worker GuiServer. */
export async function captureServerBaseline(
  baseUrl: string,
  token: string,
  workerRoot: string,
  knownRootDigest?: string,
): Promise<ServerBaseline | null> {
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const [sessionRes, monitorRes, codecsRes, recordingRes] = await Promise.all([
      fetch(new URL('/api/session', baseUrl), { headers }),
      fetch(new URL('/api/can-monitor', baseUrl), { headers }),
      fetch(new URL('/api/can-codecs', baseUrl), { headers }),
      fetch(new URL('/api/recording', baseUrl), { headers }),
    ]);
    if (!sessionRes.ok || !monitorRes.ok || !codecsRes.ok || !recordingRes.ok) return null;
    const sessionBody = (await sessionRes.json()) as {
      session: unknown;
      runtime?: unknown;
      allowed?: unknown;
    };
    const monitorBody = (await monitorRes.json()) as { monitor: unknown };
    const codecsBody = (await codecsRes.json()) as {
      codec_revision?: number;
      items?: unknown[];
      sync_warnings?: unknown[];
      networks?: Record<string, unknown>;
    };
    const recordingBody = (await recordingRes.json()) as { recording: unknown };
    if (
      sessionBody.session !== null ||
      monitorBody.monitor !== null ||
      recordingBody.recording !== null ||
      (Array.isArray(codecsBody.items) && codecsBody.items.length > 0) ||
      (Array.isArray(codecsBody.sync_warnings) && codecsBody.sync_warnings.length > 0)
    ) {
      return null;
    }
    return {
      runtimeJson: JSON.stringify(sessionBody.runtime ?? null),
      allowedJson: JSON.stringify(sessionBody.allowed ?? null),
      codecRevision: typeof codecsBody.codec_revision === 'number' ? codecsBody.codec_revision : 0,
      rootDigest: knownRootDigest ?? snapshotConfigsDir(workerRoot),
    };
  } catch {
    return null;
  }
}

export interface ServerDirtyResult {
  dirty: boolean;
  rootChanged: boolean;
}

/**
 * Checks whether the worker server or its config root has mutated relative to its clean baseline.
 * Computes `snapshotConfigsDir(workerRoot)` at most once and avoids HTTP checks when the tree already changed.
 */
export async function checkServerDirty(
  baseUrl: string,
  token: string,
  baseline: ServerBaseline | null,
  workerRoot: string | null,
): Promise<ServerDirtyResult> {
  if (!baseline || !workerRoot) return { dirty: true, rootChanged: true };
  try {
    if (snapshotConfigsDir(workerRoot) !== baseline.rootDigest) {
      return { dirty: true, rootChanged: true };
    }
  } catch {
    return { dirty: true, rootChanged: true };
  }

  const headers = { Authorization: `Bearer ${token}` };
  try {
    const [sessionRes, monitorRes, codecsRes, recordingRes] = await Promise.all([
      fetch(new URL('/api/session', baseUrl), { headers }),
      fetch(new URL('/api/can-monitor', baseUrl), { headers }),
      fetch(new URL('/api/can-codecs', baseUrl), { headers }),
      fetch(new URL('/api/recording', baseUrl), { headers }),
    ]);
    if (!sessionRes.ok || !monitorRes.ok || !codecsRes.ok || !recordingRes.ok) {
      return { dirty: true, rootChanged: false };
    }

    const sessionBody = (await sessionRes.json()) as {
      session: unknown;
      runtime?: unknown;
      allowed?: unknown;
    };
    const monitorBody = (await monitorRes.json()) as { monitor: unknown };
    const codecsBody = (await codecsRes.json()) as {
      codec_revision?: number;
      items?: unknown[];
      sync_warnings?: unknown[];
      networks?: Record<string, unknown>;
    };
    const recordingBody = (await recordingRes.json()) as { recording: unknown };

    const codecRevision =
      typeof codecsBody.codec_revision === 'number' ? codecsBody.codec_revision : 0;
    const hasNetworkCodecs =
      codecsBody.networks !== undefined &&
      codecsBody.networks !== null &&
      Object.keys(codecsBody.networks).length > 0;

    const dirty =
      sessionBody.session !== null ||
      JSON.stringify(sessionBody.runtime ?? null) !== baseline.runtimeJson ||
      JSON.stringify(sessionBody.allowed ?? null) !== baseline.allowedJson ||
      monitorBody.monitor !== null ||
      recordingBody.recording !== null ||
      codecRevision !== baseline.codecRevision ||
      codecRevision > 0 ||
      (Array.isArray(codecsBody.items) && codecsBody.items.length > 0) ||
      (Array.isArray(codecsBody.sync_warnings) && codecsBody.sync_warnings.length > 0) ||
      hasNetworkCodecs;
    return { dirty, rootChanged: false };
  } catch {
    return { dirty: true, rootChanged: false };
  }
}

/**
 * Returns true if the worker server has accumulated any run, runtime, CAN monitor, CAN codec
 * (including codec_revision increments after unregister/dismissal or sync_warnings), recording,
 * or filesystem config/scenario mutation relative to its clean baseline.
 */
export async function isServerDirty(
  baseUrl: string,
  token: string,
  baseline: ServerBaseline | null,
  workerRoot: string | null,
): Promise<boolean> {
  return (await checkServerDirty(baseUrl, token, baseline, workerRoot)).dirty;
}
