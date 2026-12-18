import { DestroyRef, Injectable, computed, inject, linkedSignal, signal } from '@angular/core';
import type {
  CanFrame,
  CanLatestEntry,
  CanMonitorMeta,
  CanMonitorResponse,
  CanMonitorStartRequest,
  CanSnapshot,
  CanWatchOptions,
} from '@vehicle-sil/gui-client';
import { GUI_CLIENT, GUI_FRONT, readableSignal } from './gui-client';
import { ServerConnection } from './server-connection';

/**
 * ライブ CAN トレースの Angular サービス（`@vehicle-sil/gui-client` の `front.can` / `front.canMonitor` の包み）。
 *
 * - 接続とサマリー（`hello`、`session`、`can_status`）はアプリ全体で受け取り、どの画面からでも参照できる。
 * - フレームの配信（`watch_can` / `unwatch_can`）は `watch()` を呼んだ画面が表示されている間だけ有効になる。
 * - 「追従を一時停止」（`pausedFollow`）は UI 表示の更新・自動スクロールだけを止める。シミュレーション実行や
 *   サーバー・クライアント側の記録は一切止めない。
 */
@Injectable({ providedIn: 'root' })
export class CanMonitor {
  private readonly front = inject(GUI_FRONT);
  private readonly guiClient = inject(GUI_CLIENT);
  // WebSocket 接続を始めさせる（CAN 状態とフレームは WebSocket で届く）
  private readonly server = inject(ServerConnection);
  private readonly destroyRef = inject(DestroyRef);
  private readonly client = this.front.can;
  private readonly appInfo = readableSignal(this.guiClient.app);

  private readonly liveSnapshot = signal<CanSnapshot>(this.client.state());
  private readonly pausedAtSeq = signal(0);

  /** クライアントが保持している最新のライブ CAN スナップショット。 */
  readonly snapshot = this.liveSnapshot.asReadonly();
  /** いまの（または最後の）実行または外部モニターの識別子。 */
  readonly runId = computed(() => this.liveSnapshot().runId);
  /** 接続状態とサーバー要約から導出した表示状態。 */
  readonly visibility = computed(() => this.liveSnapshot().visibility);
  /** サーバーの CAN トレース要約（実行がなければ null）。 */
  readonly summary = computed(() => this.liveSnapshot().summary);
  /** スタンドアロン外部 SIL Kit CAN モニターのメタデータ（通常実行時は null）。 */
  readonly monitor = computed<CanMonitorMeta | null>(() => this.liveSnapshot().monitor);
  /** サーバー情報（GET api/app）が取得済みか。 */
  readonly appLoaded = computed(() => this.appInfo() !== null);
  /** 接続中のランチャーがスタンドアロン外部 CAN モニター（`can-monitor`）に対応しているか。 */
  readonly supportsExternalMonitor = computed(
    () => this.appInfo()?.launcher.features.includes('can-monitor') ?? false,
  );
  /** `watch()` が有効か。 */
  readonly watching = computed(() => this.liveSnapshot().watching);

  /** 一時停止中に固定表示するフレーム列。実行が切り替わったら即座に解放（null）する。 */
  private readonly frozenFrames = linkedSignal<string | null, readonly CanFrame[] | null>({
    source: this.runId,
    computation: () => null,
  });

  /** 一時停止中に固定表示する ID 別最新値列。実行が切り替わったら即座に解放（null）する。 */
  private readonly frozenLatest = linkedSignal<string | null, readonly CanLatestEntry[] | null>({
    source: this.runId,
    computation: () => null,
  });

  /** 一時停止時点の最大仮想時刻スナップショット。 */
  private readonly frozenMaxAtMs = linkedSignal<string | null, number | null>({
    source: this.runId,
    computation: () => null,
  });

  /** UI 追従を一時停止した瞬間の simMs（停滞判定の基準を固定する）。 */
  private readonly frozenSimMs = linkedSignal<string | null, number | null>({
    source: this.runId,
    computation: () => null,
  });

  /** UI 表示の追従を一時停止しているか。実行が切り替わったら追従（false）に戻る。 */
  private readonly pausedState = linkedSignal<string | null, boolean>({
    source: this.runId,
    computation: () => false,
  });
  readonly pausedFollow = this.pausedState.asReadonly();

  /**
   * 画面に並べるフレーム列: 追従中は最新のフレーム列、一時停止中は停止した時点のスナップショットを保持する。
   */
  readonly displayFrames = computed<readonly CanFrame[]>(() =>
    this.pausedState()
      ? (this.frozenFrames() ?? this.liveSnapshot().frames)
      : this.liveSnapshot().frames,
  );

  /**
   * 画面に表示する ID 別最新値列（トレースリング押し出しと独立した累積状態を保持する）。
   */
  readonly displayLatest = computed<readonly CanLatestEntry[]>(() =>
    this.pausedState()
      ? (this.frozenLatest() ?? this.liveSnapshot().latest)
      : this.liveSnapshot().latest,
  );

  /** 表示中スナップショットの最大仮想時刻（リング押し出しの影響を受けない）。 */
  readonly displayMaxAtMs = computed<number | null>(() =>
    this.pausedState() ? this.frozenMaxAtMs() : this.liveSnapshot().maxAtMs,
  );

  /** 追従一時停止中に固定された基準 simMs（追従中は null）。 */
  readonly pausedSimMs = this.frozenSimMs.asReadonly();

  /** 追従を一時停止している間に新しく届いたフレーム数（追従中は 0）。 */
  readonly newWhilePaused = computed(() => {
    if (!this.pausedState()) return 0;
    return Math.max(0, this.liveSnapshot().latestSeq - this.pausedAtSeq());
  });

  constructor() {
    const stop = this.client.subscribe((next) => this.liveSnapshot.set(next));
    this.destroyRef.onDestroy(stop);
  }

  /**
   * ライブ CAN フレームの配信を受け取り始める。注入の文脈（コンポーネントの constructor 等）で呼ぶと、
   * コンポーネント破棄時に自動で `unwatch_can` を送る。
   */
  watch(options?: CanWatchOptions): () => void {
    const destroyed = inject(DestroyRef);
    const release = this.watchManual(options);
    destroyed.onDestroy(release);
    return release;
  }

  /**
   * `watch()` と同じだが、注入の文脈（`DestroyRef`）を要求せず自動解除もしない。
   * 呼び出し側（例: `effect((onCleanup) => ...)`）が必ず戻り値の停止関数を呼ぶこと。
   */
  watchManual(options?: CanWatchOptions): () => void {
    const stop = this.client.watch(options);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      stop();
    };
  }

  /** UI の追従のみを一時停止する（シミュレーションや記録は止めない）。 */
  pauseFollow(refSimMs: number | null = null): void {
    if (this.pausedState()) return;
    const snap = this.liveSnapshot();
    this.frozenFrames.set(snap.frames);
    this.frozenLatest.set(snap.latest);
    this.frozenMaxAtMs.set(snap.maxAtMs);
    this.frozenSimMs.set(refSimMs !== null && Number.isFinite(refSimMs) ? refSimMs : null);
    this.pausedAtSeq.set(snap.latestSeq);
    this.pausedState.set(true);
  }

  /** UI の追従を再開し、最新フレームを反映する。 */
  resumeFollow(): void {
    if (!this.pausedState()) return;
    this.pausedState.set(false);
    this.frozenFrames.set(null);
    this.frozenLatest.set(null);
    this.frozenMaxAtMs.set(null);
    this.frozenSimMs.set(null);
  }

  /** UI の追従一時停止を切り替える。 */
  togglePauseFollow(): void {
    if (this.pausedState()) {
      this.resumeFollow();
    } else {
      this.pauseFollow();
    }
  }

  /** クライアント側のフレームバッファを空にする（記録や購読は止めない）。 */
  clear(): void {
    this.client.clear();
    if (this.pausedState()) {
      this.frozenFrames.set([]);
      this.frozenLatest.set([]);
      this.frozenMaxAtMs.set(null);
      this.frozenSimMs.set(null);
      this.pausedAtSeq.set(this.liveSnapshot().latestSeq);
    }
  }

  /** ローカル外部 SIL Kit レジストリへスタンドアロン CAN モニターを接続する（`POST api/can-monitor`）。 */
  startExternalMonitor(request: CanMonitorStartRequest): Promise<CanMonitorResponse> {
    return this.front.canMonitor.start(request);
  }

  /** スタンドアロン外部 CAN モニターを切断する（`POST api/can-monitor/stop`）。 */
  stopExternalMonitor(): Promise<CanMonitorResponse> {
    return this.front.canMonitor.stop();
  }
}
