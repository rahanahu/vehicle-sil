import { Signal, computed, effect, signal } from '@angular/core';
import type {
  CanFrame,
  CanJ1939MessageItem,
  CanMonitorMeta,
  CanVisibilityState,
  Front,
} from '@vehicle-sil/gui-client';
import {
  exportCan,
  extractCanCodecConflictDetail,
  extractCanCodecInvalidDetail,
  isCanCodecUnavailableError,
  type CanCodecConflictDetail,
  type CanCodecDecodeJ1939Request,
  type CanCodecDecodeRawRequest,
  type CanCodecDecodeRequest,
  type CanCodecDecodeResponse,
  type CanCodecInfo,
  type CanCodecInvalidDetail,
  type CanCodecRegisterRequest,
  type CanCodecSyncWarning,
  type CanCodecUnregisterRequest,
  type CanExportCreateRequest,
  type CanExportCreateResponse,
  type CanQueryState,
} from '@vehicle-sil/gui-client/can';
import { errorMessage, type GuiClient } from '@vehicle-sil/gui-client/low';
import { AuthToken } from '../core/auth/auth-token';
import { CanMonitor } from '../core/session/can-monitor';
import { ServerConnection } from '../core/session/server-connection';
import { CanLatestRow } from './can-latest-table';
import {
  ActiveDecodeTarget,
  CanSelection,
  CanViewKind,
  isAbortError,
  sameDecodeTarget,
} from './can-page-helpers';
import { CancellableSlot } from './can-page-slots';
import { CanReplayModel, normalizeTimelineApiPath } from './can-replay';
import { CanRowDecodeController } from './can-row-decode';
import { CanTraceMode } from './can-search';

export interface CanPageCodecExportDeps {
  readonly front: Front;
  readonly guiClient: GuiClient;
  readonly auth: AuthToken;
  readonly server: ServerConnection;
  readonly monitor: CanMonitor;
  readonly rowDecode: CanRowDecodeController;
  readonly isReplay: Signal<boolean>;
  readonly serverReplayRunId: Signal<string | null>;
  readonly replayModel: Signal<CanReplayModel | null>;
  readonly externalMonitor: Signal<CanMonitorMeta | null>;
  readonly visibility: Signal<CanVisibilityState>;
  readonly isLiveRunning: Signal<boolean>;
  readonly queryState: Signal<CanQueryState>;
  readonly viewKind: Signal<CanViewKind>;
  readonly mode: Signal<CanTraceMode>;
  readonly useReconstructedJ1939: Signal<boolean>;
  readonly activeSourceKey: Signal<string>;
  readonly selection: Signal<CanSelection>;
  readonly selectedFrame: Signal<CanFrame | null>;
  readonly activeJ1939Message: Signal<CanJ1939MessageItem | null>;
  readonly renderedFrames: Signal<readonly CanFrame[]>;
  readonly renderedJ1939Messages: Signal<readonly CanJ1939MessageItem[]>;
  readonly traceRenderedRange: Signal<{ start: number; end: number } | undefined>;
  readonly latestRows: Signal<readonly CanLatestRow[]>;
}

/**
 * `CanPage` 局所コントローラ: CAN/J1939 シグナル定義（Codec）一覧同期・登録/削除・選択行デコード・
 * 可視行バッチデコード連携、および保存済み `.canlog` からの Vector ASC エクスポートを調停する。
 */
export class CanPageCodecExportController {
  private readonly codecListSlot = new CancellableSlot();
  private readonly codecActionSlot = new CancellableSlot();
  private readonly decodeSlot = new CancellableSlot();
  private readonly exportSlot = new CancellableSlot();
  private lastExportRunId: string | null = null;
  private codecInitRequested = false;
  private codecWasOpen = false;
  private codecHadDisconnect = false;
  private codecsLoaded = false;

  /** CAN / J1939 シグナル定義（サーバー単位・ネットワーク単位）と選択行デコード状態。 */
  readonly codecPanelOpen = signal(false);
  readonly codecsAvailable = signal(true);
  readonly codecsUnavailableReason = signal<string | null>(null);
  readonly codecs = signal<readonly CanCodecInfo[]>([]);
  readonly codecSyncWarnings = signal<readonly CanCodecSyncWarning[]>([]);
  readonly codecsLoading = signal(false);
  readonly codecsBusy = signal(false);
  readonly codecError = signal<string | null>(null);
  readonly codecConflictDetail = signal<CanCodecConflictDetail | null>(null);
  readonly codecInvalidDetail = signal<CanCodecInvalidDetail | null>(null);
  private readonly codecRevision = signal(0);

  readonly decodeResult = signal<CanCodecDecodeResponse | null>(null);
  readonly decodeLoading = signal(false);
  readonly decodeError = signal<string | null>(null);

  /** 保存済み `.canlog` からの Vector ASC エクスポートパネルの状態。 */
  readonly exportPanelOpen = signal(false);
  readonly exportBusy = signal(false);
  readonly exportResult = signal<CanExportCreateResponse | null>(null);
  readonly exportError = signal<string | null>(null);

  /**
   * ASC エクスポート可能なサーバー側保存済み `.canlog` の実行 ID（不可時は null）。
   * サーバー `.canlog` リプレイ、または終了済みで保存済みタイムライン＋`/can/summary` で確認された `.canlog` を持つ実行のみ許可する。
   */
  readonly exportableRunId: Signal<string | null>;

  /** ASC エクスポートボタンが無効な理由（有効時は null）。 */
  readonly exportDisabledReason: Signal<string | null>;

  /** エクスポートパネルに表示する記録タイトル。 */
  readonly exportRecordingTitle: Signal<string | null>;

  /** シグナル定義同期バナーおよびツールチップに表示する構成ファイル名。 */
  readonly activeConfigFile: Signal<string | null>;

  private readonly codecCountsByNetwork: Signal<Map<string, number>>;

  readonly selectedBusCodecCount: Signal<number>;

  private readonly j1939CodecCountsByNetwork: Signal<Map<string, number>>;

  /** 選択中行のバスに登録されている J1939 メッセージ定義の総件数。 */
  readonly selectedBusJ1939CodecCount: Signal<number>;

  /**
   * 選択中行（Raw フレームまたは完了済み J1939 メッセージ）に対するシグナルデコード要求の単一導出。
   * 値同値性により、内容不変な `j1939Messages` サイレント更新で再 POST しない。
   */
  private readonly activeDecodeTarget: Signal<ActiveDecodeTarget>;

  constructor(private readonly deps: CanPageCodecExportDeps) {
    this.exportableRunId = computed<string | null>(() => {
      if (this.deps.isReplay()) {
        return this.deps.serverReplayRunId();
      }
      if (this.deps.externalMonitor() !== null) {
        return null;
      }
      if (this.deps.visibility() !== 'ended') {
        return null;
      }
      const runId = this.deps.monitor.runId();
      const tlUrl = normalizeTimelineApiPath(this.deps.server.session()?.timelineUrl ?? null);
      if (!runId || tlUrl !== `api/timeline/${runId}`) {
        return null;
      }
      const qs = this.deps.queryState();
      if (
        qs.runId === runId &&
        qs.summaryFormat !== null &&
        qs.retention?.available === true &&
        qs.retention.recording === false
      ) {
        return runId;
      }
      return null;
    });

    this.exportDisabledReason = computed<string | null>(() => {
      if (this.exportableRunId() !== null) return null;
      if (this.deps.externalMonitor() !== null) {
        return $localize`:@@canExportDisabledExternal:外部 CAN モニター接続には .canlog 記録がないためエクスポートできません。`;
      }
      if (this.deps.isReplay()) {
        return $localize`:@@canExportDisabledInline:インラインまたはローカルのタイムラインには .canlog サイドカーがないためエクスポートできません。`;
      }
      if (this.deps.isLiveRunning()) {
        return $localize`:@@canExportDisabledLive:実行を停止すると保存済み .canlog から ASC エクスポートできます。`;
      }
      return $localize`:@@canExportDisabledNoCanLog:保存済み .canlog 記録がある終了済み実行またはサーバーリプレイでのみエクスポートできます。`;
    });

    this.exportRecordingTitle = computed<string | null>(() =>
      this.deps.isReplay()
        ? (this.deps.replayModel()?.title ?? null)
        : (this.deps.server.session()?.file ?? null),
    );

    this.activeConfigFile = computed<string | null>(
      () => this.deps.server.session()?.file ?? this.deps.server.runtime()?.config ?? null,
    );

    this.codecCountsByNetwork = computed(() => {
      const counts = new Map<string, number>();
      for (const item of this.codecs()) {
        counts.set(item.network, (counts.get(item.network) ?? 0) + 1);
      }
      return counts;
    });

    this.selectedBusCodecCount = computed(() => {
      const net =
        this.deps.selectedFrame()?.network ?? this.deps.activeJ1939Message()?.network ?? null;
      if (!net) return 0;
      return this.codecCountsByNetwork().get(net) ?? 0;
    });

    this.j1939CodecCountsByNetwork = computed(() => {
      const counts = new Map<string, number>();
      for (const item of this.codecs()) {
        if (item.j1939_count > 0) {
          counts.set(item.network, (counts.get(item.network) ?? 0) + item.j1939_count);
        }
      }
      return counts;
    });

    this.selectedBusJ1939CodecCount = computed(() => {
      const net =
        this.deps.selectedFrame()?.network ?? this.deps.activeJ1939Message()?.network ?? null;
      if (!net) return 0;
      return this.j1939CodecCountsByNetwork().get(net) ?? 0;
    });

    this.activeDecodeTarget = computed<ActiveDecodeTarget>(
      () => {
        const sel = this.deps.selection();
        if (sel === null) return { kind: 'none' };
        const sourceKey = this.deps.activeSourceKey();
        const rev = this.codecRevision();
        const available = this.codecsAvailable();
        const busCodecCount = this.selectedBusCodecCount();

        if (sel.kind === 'j1939-message') {
          const j1939 = this.deps.activeJ1939Message();
          if (j1939 === null || j1939.status !== 'complete') {
            // Q3 ガード: 未完了転送は物理値デコードを行わず、インスペクター側で転送状態のみ表示する
            return { kind: 'none' };
          }
          if (busCodecCount === 0) return { kind: 'none' };
          if (!available) return { kind: 'unavailable', reason: this.codecsUnavailableReason() };
          const dataHex = (j1939.data ?? '').replace(/\s+/g, '');
          const request: CanCodecDecodeJ1939Request = {
            kind: 'j1939',
            network: j1939.network,
            pgn: j1939.pgn,
            sa: j1939.sa,
            da: j1939.da,
            transport: j1939.transport,
            status: j1939.status,
            expected_length: j1939.expected_length,
            data: dataHex,
          };
          const key = `${sourceKey}|${rev}|j1939|${j1939.seq}|${j1939.network}|${j1939.pgn ?? ''}|${j1939.sa}|${j1939.da ?? ''}|${j1939.transport}|${j1939.status}|${j1939.expected_length}|${dataHex}`;
          return { kind: 'decode', key, request };
        }

        const frame = sel.frame;
        if (busCodecCount === 0) return { kind: 'none' };
        if (!available) return { kind: 'unavailable', reason: this.codecsUnavailableReason() };
        const j = frame.j1939;
        const decodeAsSingleJ1939 =
          this.deps.mode() === 'j1939' &&
          j !== null &&
          !frame.rtr &&
          !frame.fd &&
          j.pgn !== 0xec00 &&
          j.pgn !== 0xeb00;
        const dataHex = frame.dataHex.replace(/\s+/g, '');
        if (decodeAsSingleJ1939) {
          const expectedLength = Math.floor(dataHex.length / 2);
          const request: CanCodecDecodeJ1939Request = {
            kind: 'j1939',
            network: frame.network,
            pgn: j.pgn,
            sa: j.sa,
            da: j.da,
            transport: 'single',
            status: 'complete',
            expected_length: expectedLength,
            data: dataHex,
          };
          const key = `${sourceKey}|${rev}|j1939-frame|${frame.seq}|${frame.network}|${j.pgn}|${j.sa}|${j.da ?? ''}|single|complete|${expectedLength}|${dataHex}`;
          return { kind: 'decode', key, request };
        }
        const request: CanCodecDecodeRawRequest = {
          kind: 'raw',
          network: frame.network,
          can_id: frame.id,
          extended: frame.extended,
          rtr: frame.rtr,
          data: dataHex,
        };
        const key = `${sourceKey}|${rev}|raw|${frame.seq}|${frame.network}|${frame.id}|${frame.extended ? 1 : 0}|${frame.rtr ? 1 : 0}|${dataHex}`;
        return { kind: 'decode', key, request };
      },
      { equal: sameDecodeTarget },
    );
  }

  /**
   * `CanPage.constructor()` のインジェクションコンテキストから呼び出し、
   * Codec/Decode/Export 関連の 4 つの `effect()` を元の登録順序どおりに開始する。
   */
  registerEffects(): void {
    // ASC エクスポート対象 Run が切り替わった・無効になった際に進行中リクエストと結果・パネル開閉をリセットする
    effect(() => {
      const targetRunId = this.exportableRunId();
      if (targetRunId !== this.lastExportRunId) {
        this.lastExportRunId = targetRunId;
        this.exportSlot.abort();
        this.exportResult.set(null);
        this.exportError.set(null);
        this.exportBusy.set(false);
        if (targetRunId === null) {
          this.exportPanelOpen.set(false);
        }
      }
    });

    // 初回表示時および WebSocket 再接続時に登録済み CAN/J1939 シグナル定義一覧を同期する
    effect(() => {
      const authBlocked = this.deps.auth.rejected() && !this.deps.auth.token();
      const connState = this.deps.server.connectionState();
      if (authBlocked) return;
      if (!this.codecInitRequested) {
        this.codecInitRequested = true;
        this.codecWasOpen = connState === 'open';
        void this.refreshCodecs({ silent: true });
        return;
      }
      if (connState === 'open' && !this.codecWasOpen) {
        this.codecWasOpen = true;
        if (this.codecHadDisconnect || !this.codecsLoaded) {
          this.codecHadDisconnect = false;
          void this.refreshCodecs({ silent: true });
        }
        return;
      }
      if (connState !== 'open') {
        if (this.codecWasOpen) {
          this.codecHadDisconnect = true;
        }
        this.codecWasOpen = false;
      }
    });

    // 選択行（Raw フレームまたは完了済み J1939 メッセージ）のシグナルデコード。
    // `activeDecodeTarget` の値変化時のみ発火し、選択切替・閉鎖・Run 切替・定義更新・破棄時に進行中を中断する。
    effect((onCleanup) => {
      const target = this.activeDecodeTarget();
      onCleanup(() => {
        this.decodeSlot.abort();
      });

      if (target.kind === 'none') {
        this.decodeResult.set(null);
        this.decodeLoading.set(false);
        this.decodeError.set(null);
        return;
      }
      if (target.kind === 'unavailable') {
        this.decodeResult.set(null);
        this.decodeLoading.set(false);
        this.decodeError.set(target.reason);
        return;
      }
      this.runRowDecode(target.request);
    });

    // 一覧（Raw / 再構成・縮退 J1939 Trace / Latest）の可視未デコード行を decode-batch で補完する
    effect(() => {
      this.deps.rowDecode.version();
      this.codecRevision();
      if (!this.deps.rowDecode.hasCodecs()) return;
      const view = this.deps.viewKind();
      const m = this.deps.mode();
      if (view === 'trace') {
        if (this.deps.useReconstructedJ1939()) {
          this.deps.rowDecode.ensureVisibleJ1939(
            this.deps.renderedJ1939Messages(),
            this.deps.traceRenderedRange(),
          );
        } else {
          this.deps.rowDecode.ensureVisibleFrames(
            this.deps.renderedFrames(),
            m,
            this.deps.traceRenderedRange(),
          );
        }
      } else if (view === 'latest') {
        this.deps.rowDecode.ensureVisibleLatest(
          this.deps.latestRows().map((row) => row.entry),
          m,
        );
      }
    });
  }

  toggleCodecPanel(): void {
    const nextOpen = !this.codecPanelOpen();
    this.codecPanelOpen.set(nextOpen);
    if (nextOpen && !this.codecsLoaded && !this.codecsLoading()) {
      void this.refreshCodecs();
    }
  }

  toggleExportPanel(): void {
    if (this.exportableRunId() === null) {
      this.exportPanelOpen.set(false);
      return;
    }
    this.exportPanelOpen.update((open) => !open);
  }

  closeExportPanel(): void {
    this.exportPanelOpen.set(false);
  }

  async runCanExport(request: CanExportCreateRequest): Promise<void> {
    const runId = this.exportableRunId();
    if (!runId || this.exportBusy()) return;
    const token = this.exportSlot.begin();
    this.exportBusy.set(true);
    this.exportError.set(null);
    this.exportResult.set(null);
    try {
      const resp = await exportCan(this.deps.front, runId, request, {
        signal: token.signal,
      });
      if (!token.isCurrent() || this.exportableRunId() !== runId) return;
      this.exportResult.set(resp);
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      this.exportError.set(errorMessage(err));
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.exportBusy.set(false);
      }
    }
  }

  registerCodec(request: CanCodecRegisterRequest): Promise<void> {
    return this.runCodecMutation((signal) =>
      this.deps.guiClient.registerCanCodec(request, { signal }),
    );
  }

  unregisterCodec(request: CanCodecUnregisterRequest): Promise<void> {
    return this.runCodecMutation((signal) =>
      this.deps.guiClient.unregisterCanCodec(request, { signal }),
    );
  }

  dispose(): void {
    this.codecListSlot.abort();
    this.codecActionSlot.abort();
    this.decodeSlot.abort();
    this.exportSlot.abort();
  }

  private async runCodecMutation(
    action: (signal: AbortSignal) => Promise<{ readonly codec_revision?: number }>,
  ): Promise<void> {
    if (this.codecsBusy()) return;
    const token = this.codecActionSlot.begin();
    this.codecsBusy.set(true);
    this.clearCodecErrors();
    try {
      const resp = await action(token.signal);
      if (!token.isCurrent()) return;
      this.deps.rowDecode.syncRevision(resp.codec_revision);
      await this.refreshCodecs();
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      this.applyCodecActionError(err);
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.codecsBusy.set(false);
      }
    }
  }

  private async refreshCodecs(options: { silent?: boolean } = {}): Promise<void> {
    const token = this.codecListSlot.begin();
    this.codecsLoading.set(true);
    try {
      const resp = await this.deps.guiClient.listCanCodecs(undefined, { signal: token.signal });
      if (!token.isCurrent()) return;
      this.codecsLoaded = true;
      this.codecsAvailable.set(resp.available);
      this.codecsUnavailableReason.set(resp.reason);
      this.codecs.set(resp.items);
      this.codecSyncWarnings.set(resp.sync_warnings ?? []);
      this.deps.rowDecode.syncCodecsList(resp);
      this.codecRevision.update((v) => v + 1);
    } catch (err: unknown) {
      if (!token.isCurrent() || isAbortError(err)) return;
      if (isCanCodecUnavailableError(err)) {
        this.codecsLoaded = true;
        this.codecsAvailable.set(false);
        this.codecsUnavailableReason.set(errorMessage(err));
      } else if (!options.silent) {
        this.codecError.set(errorMessage(err));
      }
    } finally {
      token.release();
      if (token.isCurrent()) {
        this.codecsLoading.set(false);
      }
    }
  }

  private runRowDecode(request: CanCodecDecodeRequest): void {
    const token = this.decodeSlot.begin();
    this.decodeLoading.set(true);
    this.decodeError.set(null);
    this.decodeResult.set(null);
    void this.deps.guiClient
      .decodeCanRow(request, { signal: token.signal })
      .then((res) => {
        if (!token.isCurrent()) return;
        this.decodeResult.set(res);
        this.decodeLoading.set(false);
      })
      .catch((err: unknown) => {
        if (!token.isCurrent() || isAbortError(err)) return;
        this.decodeLoading.set(false);
        if (isCanCodecUnavailableError(err)) {
          this.codecsAvailable.set(false);
          this.codecsUnavailableReason.set(errorMessage(err));
        }
        this.decodeError.set(errorMessage(err));
      })
      .finally(() => {
        token.release();
      });
  }

  private clearCodecErrors(): void {
    this.codecError.set(null);
    this.codecConflictDetail.set(null);
    this.codecInvalidDetail.set(null);
  }

  private applyCodecActionError(err: unknown): void {
    if (isCanCodecUnavailableError(err)) {
      this.codecsAvailable.set(false);
      this.codecsUnavailableReason.set(errorMessage(err));
      return;
    }
    const conflict = extractCanCodecConflictDetail(err);
    if (conflict && conflict.conflicts.length > 0) {
      this.codecConflictDetail.set(conflict);
      this.codecError.set(errorMessage(err));
      return;
    }
    const invalid = extractCanCodecInvalidDetail(err);
    if (invalid) {
      this.codecInvalidDetail.set(invalid);
      this.codecError.set(errorMessage(err));
      return;
    }
    this.codecError.set(errorMessage(err));
  }
}
