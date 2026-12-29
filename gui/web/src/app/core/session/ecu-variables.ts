import { DestroyRef, Injectable, Signal, computed, inject, signal } from '@angular/core';
import type {
  CheckResult,
  OperationView,
  VariableInfo,
  VariablePeer,
  VariableReading,
  VariableRef,
  WriteTargetRef,
  WriteValue,
} from '@vehicle-sil/gui-client';
import {
  missingVariables,
  pendingVariablePeers,
  type HistoryPoint,
  type WatchOptions,
} from '@vehicle-sil/gui-client/ui';
import {
  isRunActive,
  type VariableWatch,
  type WatchValues,
  type WriteOptions,
} from '@vehicle-sil/gui-client/low';
import { GUI_CLIENT, readableSignal } from './gui-client';
import { RunCommands } from './run-commands';
import { ServerConnection } from './server-connection';

/** Converts `CheckResult.participants[].variables` into `VariablePeer[]` for pre-run inspection/staging. */
export function peersFromCheck(check: CheckResult | null | undefined): readonly VariablePeer[] {
  if (!check) return [];
  const peers: VariablePeer[] = [];
  for (const participant of check.participants) {
    if (
      !participant.name ||
      participant.enabled === false ||
      !participant.variables ||
      participant.variables.length === 0
    ) {
      continue;
    }
    const variables: VariableInfo[] = participant.variables.map((v) => ({
      name: v.name,
      type: v.type,
      role: v.causality,
      writable: v.causality === 'input' || v.causality === 'parameter',
      builtin: v.builtin,
      availability: 'active',
      unit: v.unit,
      min: v.min,
      max: v.max,
      step: v.step ?? null,
      description: v.description ?? '',
      enum: v.items ? v.items.map((item) => ({ name: item.name, value: item.value })) : null,
    }));
    peers.push({
      name: participant.name,
      connected: false,
      step0_eligible: participant.role !== 'optional' && participant.control !== null,
      variables,
    });
  }
  return peers;
}

/** 部品が持つ変数の watch: 値は signal。部品（注入の文脈）が壊れると、自分でやめる。 */
export interface WatchedVariables {
  /** watch している変数の最後の値（`values()[peer]?.[name]`）。 */
  readonly values: Signal<WatchValues>;
  /** 変数の最後の値（まだなければ undefined）。signal を読むので、template と computed の中で使える。 */
  value(ref: VariableRef): VariableReading | undefined;
  /** 変数の履歴（古い順）。値が届くたびに変わるので、template と computed の中で使える。 */
  history(ref: VariableRef): HistoryPoint[];
  /** 早めにやめる（部品が壊れる前に）。 */
  close(): void;
}

/**
 * ECU の変数の、Angular の包み: 一覧と状態、最近の書き込みの結果を signal で出し、値の watch と書き込みを
 * クライアントのライブラリ（`@vehicle-sil/gui-client` の `client.variables`）へ渡す。アプリ全体で 1 つ。
 *
 * 中身はライブラリにある（同じ変数の watch をまとめる、つなぎ直しで購読し直す、履歴、書き込みの結果を待つ）。
 * ここは signal にするだけ。画面の部品は、ここの signal と watch() だけを使う。
 */
@Injectable({ providedIn: 'root' })
export class EcuVariables {
  private readonly client = inject(GUI_CLIENT).variables;
  // 接続を始めさせる（変数の状態は WebSocket で届く）
  private readonly server = inject(ServerConnection);
  private readonly runCommands = inject(RunCommands);
  private readonly current = readableSignal(this.client.state);

  /** どの実行のものか（実行がなければ null）。 */
  readonly session = computed(() => this.current().run_id);
  /** 変数の機能の状態: unknown、connecting、ready、failed、ended。 */
  readonly status = computed(() => this.current().status);
  /** 起動時の初期カタログ状態（pending、ready、failed）。開始後の通常表示は無効化しない。 */
  readonly initial = computed(() => this.current().initial);
  /** 使えない、つながらない理由（サーバーの英語の文。なければ null）。 */
  readonly reason = computed(() => this.current().reason);
  /** 変数を持つ participant と、その変数（宣言の順）。 */
  readonly peers = computed(() => this.current().peers);
  /**
   * Pre-run or active `check()` result matching the currently targeted configuration file.
   * When idle/ended after switching to a different config, prefers the newly selected config's check.
   */
  readonly selectedCheck = computed<CheckResult | null>(() => {
    const session = this.server.session();
    if (isRunActive(session)) return session?.check ?? null;
    const snap = this.runCommands.draftSnapshot();
    if (!snap.file) return session?.check ?? null;
    const check = snap.check.result ?? (session?.file === snap.file ? session.check : null);
    if ((check?.variant ?? null) !== snap.selection.variant) return null;
    return check?.file && check.file !== snap.file ? null : check;
  });
  /** Currently targeted configuration file (active session file, or newly selected idle/checked config). */
  readonly activeConfigFile = computed<string | null>(() => {
    const session = this.server.session();
    if (isRunActive(session)) return session?.file ?? null;
    const draftFile = this.runCommands.draftSnapshot().file;
    if (draftFile) return draftFile;
    const checkFile = this.selectedCheck()?.file ?? null;
    if (checkFile) return checkFile;
    return session?.file ?? null;
  });
  /**
   * True when the last run has ended and the user has selected or checked a different configuration
   * file, so stale ended-run variables from the previous config must not shadow the new config's catalog.
   */
  readonly isShowingOtherConfig = computed<boolean>(() => {
    const session = this.server.session();
    if (!session || isRunActive(session)) return false;
    const targetFile = this.runCommands.draftSnapshot().file;
    return targetFile !== null && targetFile !== session.file;
  });
  /**
   * 画面表示と実行前パラメーターステージング用の peer 一覧:
   * 実行中・同一ファイルの終了後は変数が届いていればそれを優先し、未実行時や別構成ファイルへ切り替えた後は
   * 選択中ファイルの照合結果（`check()`）から構築する。
   */
  readonly catalogPeers = computed<readonly VariablePeer[]>(() => {
    if (this.isShowingOtherConfig()) {
      return peersFromCheck(this.selectedCheck());
    }
    const live = this.peers();
    if (live.length > 0) return live;
    return peersFromCheck(this.selectedCheck());
  });
  /** 読み書きできるか（状態が ready）。 */
  readonly ready = computed(() => this.current().status === 'ready');
  /** 上限を超えたのでサーバーが覚えていない変数の数。 */
  readonly omitted = computed(() => this.current().variables_omitted);
  /** サーバーが watch を断ったこと（ふつうは null）。 */
  readonly watchProblem = readableSignal(this.client.watchProblem);
  /** 最近の書き込みの結果（古い順）。 */
  readonly operations: Signal<readonly OperationView[]> = readableSignal(this.client.operations);

  readonly stagedParameters = this.runCommands.stagedParameters;
  /** True when pre-run Step-0 `role: parameter` staging is allowed (idle or ended, not actively running). */
  readonly canStageParameters = computed(() => {
    if (this.runCommands.starting()) return false;
    if (isRunActive(this.server.session())) return false;
    const status = this.status();
    return status !== 'ready' && status !== 'connecting';
  });

  /** participant の名前と変数の名前から、定義と participant がつながっているか（多くの部品が引くので、表にしておく）。 */
  private readonly table = computed(() => {
    const table = new Map<string, Map<string, VariableInfo>>();
    for (const peer of this.catalogPeers()) {
      table.set(peer.name, new Map(peer.variables.map((variable) => [variable.name, variable])));
    }
    return table;
  });
  private readonly connectedPeers = computed(
    () =>
      new Set(
        this.peers()
          .filter((peer) => peer.connected)
          .map((peer) => peer.name),
      ),
  );
  private readonly peerTargets = computed(() => {
    const targets = new Map<string, WriteTargetRef>();
    for (const peer of this.peers()) {
      if (
        peer.connected &&
        typeof peer.incarnation === 'string' &&
        peer.incarnation.length > 0 &&
        typeof peer.connection_id === 'number' &&
        Number.isSafeInteger(peer.connection_id) &&
        peer.connection_id >= 1
      ) {
        targets.set(peer.name, {
          incarnation: peer.incarnation,
          connection_id: peer.connection_id,
        });
      }
    }
    return targets;
  });

  /** 変数の定義（いまの実行または照合になければ undefined）。signal を読むので、template と computed の中で使える。 */
  find(ref: VariableRef): VariableInfo | undefined {
    return this.table().get(ref.peer)?.get(ref.name);
  }

  /** その participant が、いま Control Server とつながっているか。 */
  peerConnected(peer: string): boolean {
    return this.connectedPeers().has(peer);
  }

  /** 接続中 participant の現在の起動世代と接続番号（未接続・未取得なら null）。 */
  peerTarget(peer: string): WriteTargetRef | null {
    return this.peerTargets().get(peer) ?? null;
  }

  /**
   * 現在の実行の確定済み変数一覧に存在しない変数参照（`Peer.name` 形式・重複除去）を返す。
   * 接続待ち・実行切替中・別構成ファイル表示中・一覧省略時は空配列を返し、誤警告を防ぐ。
   */
  missingRunVariables(refs: readonly VariableRef[]): readonly string[] {
    if (refs.length === 0) return [];
    if (this.isShowingOtherConfig() || this.runCommands.starting()) return [];
    const state = this.current();
    const session = this.server.session();
    if (session && state.run_id !== null && session.id !== state.run_id) return [];
    const pendingPeers =
      session && state.run_id === session.id ? pendingVariablePeers(session) : undefined;
    return missingVariables(refs, state, pendingPeers ? { pendingPeers } : undefined);
  }

  /** Returns the staged Step-0 value for `ref`, if staged. */
  stagedValue(ref: VariableRef): WriteValue | undefined {
    return this.stagedParameters().get(`${ref.peer}.${ref.name}`);
  }

  /** Stages a single `role: parameter` value for Step 0 of the next run. */
  stageParameter(ref: VariableRef, value: WriteValue): void {
    this.runCommands.draft.stageParameters([{ peer: ref.peer, name: ref.name, value }]);
  }

  /** Clears all staged Step-0 parameters, or only the named `"Peer.variable"` keys. */
  clearStagedParameters(keys?: readonly string[]): void {
    this.runCommands.clearStagedParameters(keys);
  }

  /**
   * 変数の値を受け取り始める。注入の文脈（部品の field の初期化、constructor）で呼ぶ: その部品が壊れると、
   * watch もやめる。
   */
  watch(variables: readonly VariableRef[] | 'all', options?: WatchOptions): WatchedVariables {
    // 先に注入の文脈を確かめる: 文脈の外で呼ばれたら、watch を作る前に投げる（作った watch が残らない）
    const destroyed = inject(DestroyRef);
    const watch = this.open(variables, options);
    destroyed.onDestroy(() => watch.close());
    return watch;
  }

  /**
   * watch() と同じだが、注入の文脈が要らず、部品が壊れても自分ではやめない。必ず close() する。後から作り直す
   * ときに使う（変数 1 つを描く部品は、これでなく `widgets/variable-binding.ts` の bindVariable を使う）。
   */
  open(variables: readonly VariableRef[] | 'all', options?: WatchOptions): WatchedVariables {
    const watch: VariableWatch = this.client.watch(variables, options);
    const values = signal(watch.values.get());
    const stop = watch.values.subscribe((next) => values.set(next));
    return {
      values: values.asReadonly(),
      // 名前は利用者が書いたもの（ダッシュボードのファイル）: 原型のキー（constructor など）に当てない
      value: (ref) => {
        const all = values();
        const peer = Object.hasOwn(all, ref.peer) ? all[ref.peer] : undefined;
        return peer && Object.hasOwn(peer, ref.name) ? peer[ref.name] : undefined;
      },
      history: (ref) => {
        values(); // 値が届くたびに読み直させる
        return watch.history(ref);
      },
      close: () => {
        stop();
        watch.close();
      },
    };
  }

  /**
   * 変数を書く。反映されたらその操作で解け、ほかは WriteError で断る（kind: refused、failed、no-answer、closed）。
   */
  write(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<OperationView> {
    return this.client.write(writes, options);
  }
}
