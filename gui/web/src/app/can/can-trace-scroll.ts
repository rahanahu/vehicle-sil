import { CdkVirtualScrollViewport } from '@angular/cdk/scrolling';
import {
  Signal,
  WritableSignal,
  afterRenderEffect,
  effect,
  signal,
  untracked,
} from '@angular/core';
import type { CanFrame, CanJ1939MessageItem, CanMonitorMeta } from '@vehicle-sil/gui-client';
import type { CanQueryState } from '@vehicle-sil/gui-client/can';
import { CanMonitor } from '../core/session/can-monitor';
import { SimulationTime } from '../core/session/simulation-time';
import { CAN_TRACE_ROW_PX } from './can-format';
import {
  CAN_TRACE_HEADER_PX,
  CanSelection,
  CanViewKind,
  FOCUS_SCROLL_RETRY_MS,
  MAX_FOCUS_SCROLL_RETRIES,
  TraceScrollIntent,
} from './can-page-helpers';

export interface CanTraceScrollDeps {
  readonly monitor: CanMonitor;
  readonly simTime: SimulationTime;
  readonly traceViewport: Signal<CdkVirtualScrollViewport | undefined>;
  readonly viewKind: Signal<CanViewKind>;
  readonly useReconstructedJ1939: Signal<boolean>;
  readonly renderedFrames: Signal<readonly CanFrame[]>;
  readonly renderedJ1939Messages: Signal<readonly CanJ1939MessageItem[]>;
  readonly filteredFrames: Signal<readonly CanFrame[]>;
  readonly queryState: Signal<CanQueryState>;
  readonly isReplay: Signal<boolean>;
  readonly isServerReplay: Signal<boolean>;
  readonly isQueryBacked: Signal<boolean>;
  readonly isLiveRunning: Signal<boolean>;
  readonly pausedFollow: Signal<boolean>;
  readonly externalMonitor: Signal<CanMonitorMeta | null>;
  readonly isScrollback: Signal<boolean>;
  readonly isJ1939Scrollback: Signal<boolean>;
  readonly hiddenEarlierCount: Signal<number>;
  readonly hasServerOlder: Signal<boolean>;
  readonly isTraceQueryLoading: Signal<boolean>;
  readonly focusMatch: Signal<{ readonly primaryIndex: number } | null>;
  readonly focusJ1939Match: Signal<{ readonly primaryIndex: number } | null>;
  readonly focusRequestSeq: Signal<number>;
  readonly selection: WritableSignal<CanSelection>;
  readonly loadEarlier: () => void;
  readonly triggerServerLoadOlder: () => void;
}

/**
 * `CanPage` 局所コントローラ: 仮想スクロールのヘッダー位置同期・可視範囲追跡・
 * ライブ追従 / リプレイ時刻フォーカス / J1939→Raw 構成フレームジャンプの単一スクロール調停を担う。
 */
export class CanTraceScrollController {
  lastScrollTop = 0;
  readonly traceHeaderOffsetPx = signal(0);
  readonly traceRenderedRange = signal<{ start: number; end: number } | undefined>(undefined);

  private scrollIntent: TraceScrollIntent = { kind: 'none' };
  private scrollRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly traceRangeTick = signal(0);
  private readonly scrollIntentTick = signal(0);
  private readonly pendingRawJump = signal(false);

  constructor(private readonly deps: CanTraceScrollDeps) {}

  /**
   * `CanPage.constructor()` のインジェクションコンテキストから呼び出し、
   * 仮想スクロール監視 `effect()` と調停 `afterRenderEffect()` を元の順序で登録する。
   */
  registerEffects(): void {
    // 仮想スクロールの描画範囲更新（初回アタッチ含む）に合わせてヘッダー位置とスクロール追従を同期する
    effect((onCleanup) => {
      const viewport = this.deps.traceViewport();
      if (!viewport) return;
      const sub = viewport.renderedRangeStream.subscribe(() => {
        this.syncTraceHeaderOffset();
        this.traceRangeTick.update((v) => v + 1);
      });
      onCleanup(() => sub.unsubscribe());
    });

    // ライブ追従・リプレイ時刻フォーカス・J1939→Raw 構成フレームジャンプのスクロールを単一の調停パスで実行する
    afterRenderEffect(() => {
      if (this.deps.viewKind() === 'latest') {
        return;
      }

      const isJ1939 = this.deps.useReconstructedJ1939();
      const rowCount = isJ1939
        ? this.deps.renderedJ1939Messages().length
        : this.deps.renderedFrames().length;
      const viewport = this.deps.traceViewport();
      this.scrollIntentTick();
      this.traceRangeTick();
      const qs = this.deps.queryState();
      const replay = this.deps.isReplay();
      const replayMatch = replay
        ? isJ1939
          ? this.deps.focusJ1939Match()
          : this.deps.focusMatch()
        : null;
      if (replay) {
        this.deps.focusRequestSeq();
      }
      if (this.scrollIntent.kind === 'raw-seq' && (isJ1939 || (!qs.loading && rowCount === 0))) {
        this.clearScrollIntent();
      } else if (
        this.scrollIntent.kind === 'j1939-seq' &&
        (!isJ1939 || (!qs.j1939Loading && rowCount === 0))
      ) {
        this.clearScrollIntent();
      } else if (this.scrollIntent.kind === 'focus-time' && !replay) {
        this.clearScrollIntent();
      }
      if (!viewport || rowCount === 0) return;

      viewport.checkViewportSize();
      const vpSize = viewport.getViewportSize();
      this.applyTraceScrollIntent(viewport, vpSize, isJ1939, rowCount, qs, replay, replayMatch);
    });
  }

  onTableScroll(): void {
    this.syncTraceHeaderOffset();
    if (this.deps.viewKind() !== 'trace') return;
    const el = this.deps.traceViewport()?.elementRef.nativeElement;
    if (!el) return;
    const top = el.scrollTop;
    const nearBottom = el.scrollHeight - el.clientHeight - top < 24;
    const scrolledUp = top < this.lastScrollTop - 4;
    if (this.deps.isLiveRunning() && !nearBottom && scrolledUp && !this.deps.pausedFollow()) {
      this.deps.monitor.pauseFollow(
        this.deps.externalMonitor() !== null ? null : this.deps.simTime.simMs(),
      );
    }
    if (
      this.deps.isQueryBacked() &&
      top <= 8 &&
      scrolledUp &&
      (this.deps.useReconstructedJ1939() || this.deps.hiddenEarlierCount() === 0) &&
      this.deps.hasServerOlder() &&
      !this.deps.isTraceQueryLoading()
    ) {
      if (this.deps.useReconstructedJ1939()) {
        this.deps.loadEarlier();
      } else {
        this.deps.triggerServerLoadOlder();
      }
    }
    this.lastScrollTop = top;
  }

  syncTraceHeaderOffset(): void {
    const vp = this.deps.traceViewport();
    const offset = vp?.getOffsetToRenderedContentStart() ?? 0;
    if (offset !== untracked(() => this.traceHeaderOffsetPx())) {
      this.traceHeaderOffsetPx.set(offset);
    }
    if (vp) {
      const range = vp.getRenderedRange();
      const prev = untracked(() => this.traceRenderedRange());
      if (!prev || prev.start !== range.start || prev.end !== range.end) {
        this.traceRenderedRange.set({ start: range.start, end: range.end });
      }
    }
  }

  hasPendingRawJump(): boolean {
    return this.pendingRawJump();
  }

  requestFocusTimeScroll(): void {
    this.clearScrollRetryTimer();
    this.setScrollIntent({ kind: 'focus-time', retries: 0 });
    untracked(() => this.scrollIntentTick.update((v) => v + 1));
  }

  requestRawSeqScroll(seq: number): void {
    this.clearScrollRetryTimer();
    this.setScrollIntent({ kind: 'raw-seq', seq, retries: 0 });
    untracked(() => this.scrollIntentTick.update((v) => v + 1));
  }

  requestJ1939SeqScroll(seq: number): void {
    this.clearScrollRetryTimer();
    this.setScrollIntent({ kind: 'j1939-seq', seq, retries: 0 });
    untracked(() => this.scrollIntentTick.update((v) => v + 1));
  }

  clearScrollIntent(): void {
    this.clearScrollRetryTimer();
    this.setScrollIntent({ kind: 'none' });
  }

  private setScrollIntent(next: TraceScrollIntent): void {
    this.scrollIntent = next;
    this.pendingRawJump.set(next.kind === 'raw-seq');
  }

  dispose(): void {
    this.clearScrollIntent();
  }

  private clearScrollRetryTimer(): void {
    if (this.scrollRetryTimer !== null) {
      clearTimeout(this.scrollRetryTimer);
      this.scrollRetryTimer = null;
    }
  }

  private scheduleScrollRetry(): void {
    if (this.scrollRetryTimer !== null || this.scrollIntent.kind === 'none') {
      return;
    }
    if (this.scrollIntent.retries >= MAX_FOCUS_SCROLL_RETRIES) {
      this.clearScrollIntent();
      return;
    }
    this.scrollIntent.retries += 1;
    this.scrollRetryTimer = setTimeout(() => {
      this.scrollRetryTimer = null;
      if (this.scrollIntent.kind !== 'none') {
        this.traceRangeTick.update((v) => v + 1);
      }
    }, FOCUS_SCROLL_RETRY_MS);
  }

  private applyTraceScrollIntent(
    viewport: CdkVirtualScrollViewport,
    vpSize: number,
    isJ1939: boolean,
    rowCount: number,
    qs: CanQueryState,
    replay: boolean,
    replayMatch: { readonly primaryIndex: number } | null,
  ): void {
    const intent = this.scrollIntent;
    switch (intent.kind) {
      case 'raw-seq': {
        if (isJ1939) {
          this.clearScrollIntent();
          this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
          return;
        }
        if (qs.loading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const rows = this.deps.renderedFrames();
        const targetIdx = rows.findIndex((f) => f.seq === intent.seq);
        if (targetIdx < 0) {
          this.clearScrollIntent();
          this.syncTraceHeaderOffset();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rows.length, targetIdx);
        if (settled) {
          const matched = rows[targetIdx];
          if (matched) this.deps.selection.set({ kind: 'trace-frame', frame: matched });
          this.clearScrollIntent();
        }
        return;
      }

      case 'j1939-seq': {
        if (!isJ1939) {
          this.clearScrollIntent();
          this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
          return;
        }
        if (qs.j1939Loading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const rows = this.deps.renderedJ1939Messages();
        const targetIdx = rows.findIndex((m) => m.seq === intent.seq);
        if (targetIdx < 0) {
          this.clearScrollIntent();
          this.syncTraceHeaderOffset();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rows.length, targetIdx);
        if (settled) {
          this.clearScrollIntent();
        }
        return;
      }

      case 'focus-time': {
        if (!replay) {
          this.clearScrollIntent();
          this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
          return;
        }
        const serverLoading =
          this.deps.isServerReplay() && (isJ1939 ? qs.j1939Loading : qs.loading);
        if (!replayMatch || serverLoading) {
          this.syncTraceHeaderOffset();
          return;
        }
        const renderedIdx = isJ1939
          ? replayMatch.primaryIndex
          : replayMatch.primaryIndex - (this.deps.filteredFrames().length - rowCount);
        if (renderedIdx < 0 || renderedIdx >= rowCount) {
          this.scheduleScrollRetry();
          return;
        }
        const settled = this.scrollViewportToRowIndex(viewport, vpSize, rowCount, renderedIdx);
        if (settled) {
          this.clearScrollIntent();
        }
        return;
      }

      case 'none': {
        this.applyLiveTailScroll(viewport, isJ1939, rowCount, replay);
        return;
      }
    }
  }

  private applyLiveTailScroll(
    viewport: CdkVirtualScrollViewport,
    isJ1939: boolean,
    rowCount: number,
    replay: boolean,
  ): void {
    if (replay) {
      this.syncTraceHeaderOffset();
      return;
    }
    const scrollbackActive = isJ1939 ? this.deps.isJ1939Scrollback() : this.deps.isScrollback();
    if (!this.deps.isLiveRunning() || this.deps.pausedFollow() || scrollbackActive) {
      this.syncTraceHeaderOffset();
      return;
    }
    const el = viewport.elementRef.nativeElement;
    const targetBottom = Math.max(
      0,
      el.scrollHeight - el.clientHeight,
      rowCount * CAN_TRACE_ROW_PX + CAN_TRACE_HEADER_PX - el.clientHeight,
    );
    if (targetBottom > 0) {
      viewport.scrollToOffset(targetBottom);
    }
    this.lastScrollTop = el.scrollTop;
    this.syncTraceHeaderOffset();
  }

  private scrollViewportToRowIndex(
    viewport: CdkVirtualScrollViewport,
    vpSize: number,
    rowCount: number,
    renderedIdx: number,
  ): boolean {
    const el = viewport.elementRef.nativeElement;
    const range = viewport.getRenderedRange();
    if (vpSize <= 0 || viewport.getDataLength() !== rowCount || range.end <= range.start) {
      this.scheduleScrollRetry();
      return false;
    }
    const headerHeight =
      el.querySelector('thead')?.getBoundingClientRect().height || CAN_TRACE_HEADER_PX;
    const visibleBodyHeight = Math.max(CAN_TRACE_ROW_PX, vpSize - headerHeight);
    const rawTarget = Math.max(
      0,
      renderedIdx * CAN_TRACE_ROW_PX - Math.max(0, (visibleBodyHeight - CAN_TRACE_ROW_PX) / 2),
    );
    const spacerMaxScroll = Math.max(0, rowCount * CAN_TRACE_ROW_PX - vpSize);
    const requiredSpacerScroll = Math.min(rawTarget, spacerMaxScroll);
    const actualMaxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (requiredSpacerScroll > 0 && actualMaxScroll + CAN_TRACE_ROW_PX < requiredSpacerScroll) {
      this.scheduleScrollRetry();
      return false;
    }
    const expectedMaxScroll = Math.max(0, rowCount * CAN_TRACE_ROW_PX + headerHeight - vpSize);
    const clampedTarget = Math.min(rawTarget, Math.max(expectedMaxScroll, actualMaxScroll));
    this.lastScrollTop = Math.min(clampedTarget, actualMaxScroll);
    viewport.scrollToOffset(clampedTarget);
    this.lastScrollTop = el.scrollTop;
    this.syncTraceHeaderOffset();
    const settled = clampedTarget <= 1 || Math.abs(el.scrollTop - clampedTarget) <= 4;
    const retries =
      this.scrollIntent.kind === 'none' ? MAX_FOCUS_SCROLL_RETRIES : this.scrollIntent.retries;
    if (settled || retries >= MAX_FOCUS_SCROLL_RETRIES) {
      return true;
    }
    this.scheduleScrollRetry();
    return false;
  }
}
