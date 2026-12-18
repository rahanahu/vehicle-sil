import { signal } from '@angular/core';
import type {
  CanFrame,
  CanJ1939MessageItem,
  CanLatestEntry,
  CanRowDecodeSummary,
} from '@vehicle-sil/gui-client';
import {
  createCanRowDecodeCache,
  MAX_DECODE_BATCH_ITEMS,
  type CanCodecsListResponse,
  type CanDecodeBatchCandidate,
  type CanQueryController,
  type CanRowDecodeBatchClient,
  type CanRowDecodeCache,
} from '@vehicle-sil/gui-client/can';
import { CanTraceMode } from './can-search';

export const MAX_VISIBLE_BATCH_SLICE = 120;

/**
 * Owns the revision-fenced `CanRowDecodeCache` and coordinates REST `?decode=summary` toggling +
 * viewport-bounded `decode-batch` calls outside `CanPage`.
 */
export class CanRowDecodeController {
  readonly cache: CanRowDecodeCache = createCanRowDecodeCache();
  readonly version = signal(0);
  readonly hasCodecs = signal(false);

  private readonly unsubCache: () => void;
  private queryController: CanQueryController | null = null;

  constructor(private readonly client: CanRowDecodeBatchClient) {
    this.unsubCache = this.cache.subscribe(() => {
      this.version.update((v) => v + 1);
    });
  }

  attachQueryController(controller: CanQueryController): void {
    this.queryController = controller;
    controller.setInlineDecode(this.hasCodecs());
  }

  syncCodecsList(resp: CanCodecsListResponse): void {
    if (resp.codec_revision !== undefined && resp.codec_revision < this.cache.state().revision) {
      return;
    }
    this.cache.syncCodecs(resp);
    const active = resp.available && resp.items.length > 0;
    this.hasCodecs.set(active);
    this.queryController?.setInlineDecode(active);
  }

  /**
   * Advances the cache's monotonic `codec_revision` fence (e.g. after register/unregister
   * mutations), clearing stale cached entries immediately.
   */
  syncRevision(rev?: number): boolean {
    if (rev === undefined) return false;
    return this.cache.observeRevision(rev);
  }

  summaryForFrame(frame: CanFrame, mode: CanTraceMode): CanRowDecodeSummary | null {
    this.version();
    if (!this.hasCodecs()) return null;
    const cand = this.candidateForFrame(frame, mode);
    if (cand.kind === 'j1939') {
      return this.cache.getJ1939Message(cand.message) ?? null;
    }
    return this.cache.getFrame(cand.frame) ?? null;
  }

  /**
   * Always reads reconstructed J1939 summaries through `this.cache.getJ1939Message(msg)`
   * so advancing `codec_revision` on unregister/replace never serves a stale wire `msg.decode`.
   */
  summaryForJ1939(msg: CanJ1939MessageItem): CanRowDecodeSummary | null {
    this.version();
    if (!this.hasCodecs()) return null;
    return this.cache.getJ1939Message(msg) ?? null;
  }

  private visibleBounds(
    length: number,
    range?: { readonly start: number; readonly end: number },
  ): [number, number] {
    const start =
      range !== undefined ? Math.max(0, Math.min(length, range.start)) : Math.max(0, length - 80);
    const end =
      range !== undefined
        ? Math.max(start, Math.min(length, Math.min(range.end, start + MAX_VISIBLE_BATCH_SLICE)))
        : length;
    return [start, end];
  }

  ensureVisibleFrames(
    frames: readonly CanFrame[],
    mode: CanTraceMode,
    range?: { readonly start: number; readonly end: number },
  ): void {
    if (!this.hasCodecs() || frames.length === 0) return;
    const [start, end] = this.visibleBounds(frames.length, range);
    if (end <= start) return;
    const candidates: CanDecodeBatchCandidate[] = [];
    for (let i = start; i < end; i++) {
      candidates.push(this.candidateForFrame(frames[i], mode));
    }
    void this.cache.ensureBatch(candidates, this.client);
  }

  ensureVisibleJ1939(
    messages: readonly CanJ1939MessageItem[],
    range?: { readonly start: number; readonly end: number },
  ): void {
    if (!this.hasCodecs() || messages.length === 0) return;
    const [start, end] = this.visibleBounds(messages.length, range);
    if (end <= start) return;
    const candidates: CanDecodeBatchCandidate[] = [];
    for (let i = start; i < end; i++) {
      candidates.push({ kind: 'j1939', message: messages[i] });
    }
    void this.cache.ensureBatch(candidates, this.client);
  }

  ensureVisibleLatest(entries: readonly CanLatestEntry[], mode: CanTraceMode): void {
    if (!this.hasCodecs() || entries.length === 0) return;
    const end = Math.min(entries.length, MAX_DECODE_BATCH_ITEMS);
    const candidates: CanDecodeBatchCandidate[] = [];
    for (let i = 0; i < end; i++) {
      candidates.push(this.candidateForFrame(entries[i].latestFrame, mode));
    }
    void this.cache.ensureBatch(candidates, this.client);
  }

  dispose(): void {
    this.unsubCache();
    this.cache.dispose();
  }

  private candidateForFrame(frame: CanFrame, mode: CanTraceMode): CanDecodeBatchCandidate {
    const j = frame.j1939;
    if (
      mode === 'j1939' &&
      j !== null &&
      !frame.rtr &&
      !frame.fd &&
      j.pgn !== 0xec00 &&
      j.pgn !== 0xeb00
    ) {
      return {
        kind: 'j1939',
        message: {
          network: frame.network,
          pgn: j.pgn,
          sa: j.sa,
          da: j.da,
          status: 'complete',
          data: frame.dataHex,
        },
      };
    }
    return { kind: 'raw', frame };
  }
}
