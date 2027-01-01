import {
  DestroyRef,
  ElementRef,
  Signal,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import {
  ActionError,
  type Reason,
  type ValueCondition,
  type VariableAvailability,
  type VariableInfo,
  type VariableReading,
  type VariableRef,
  type VariableValue,
  type WriteBlock,
  type WriteStatus,
  type WriteValue,
} from '@vehicle-sil/gui-client';
import { hasRange, sameEditableSchema, type HistoryPoint } from '@vehicle-sil/gui-client/ui';
import {
  isRunActive,
  type BoundVariable,
  type VariableBinding as ClientBinding,
} from '@vehicle-sil/gui-client/low';
import { EcuVariables } from '../core/session/ecu-variables';
import { GUI_CLIENT } from '../core/session/gui-client';
import { ManualInputScreen } from '../core/session/manual-input-screen';
import { ServerConnection } from '../core/session/server-connection';
import { VALUE_WORDS } from './labels';
import { formatValue } from './variable-state';
import { EAGER_VARIABLE_WATCH, Visibility } from './visibility';

export type { WriteValue } from '@vehicle-sil/gui-client';

/** bindVariable の設定。 */
export interface BindOptions {
  /** 値を受け取る間隔（ミリ秒。既定はライブラリの既定 100）。 */
  periodMs?: number;
  /** 覚えておく履歴の点の数（グラフ。既定 0）。関数なら、変わったときに watch を作り直す。 */
  history?: number | (() => number);
  /** 範囲（min と max）がない変数には書かせない（スライダー）。 */
  needsRange?: boolean;
  /** 値（読んだ値か送った値）がない間は書かせない（値から動かす部品: スライダー）。 */
  needsValue?: boolean;
  /** Explicit bus and other immediate operations keep their existing write semantics. */
  immediate?: boolean;
}

/**
 * 部品 1 つと変数 1 つのつながり。部品はこれだけを読めば、値、状態、書き込みを出せる（自分で作る部品も同じ）。
 * 変数が多いときは、部品が見えている間だけ値を watch する。書き込みの様子は変数ごとに 1 つで、同じ変数の部品は同じ様子を見る。
 *
 * 中身はクライアントのライブラリ（`@vehicle-sil/gui-client` の `client.variables.bind`）。ここは、その様子を signal に
 * し、部品が見えているかを伝え、値を画面の言葉にするだけ。
 */
export interface VariableBinding {
  /** 変数の名指し。 */
  readonly ref: Signal<VariableRef>;
  /** 変数の定義（いまの実行になければ undefined）。 */
  readonly info: Signal<VariableInfo | undefined>;
  /** ECU がその変数をいま使っているか（表示だけの情報。書けるかどうかは変わらない。いまの実行になければ unknown）。 */
  readonly availability: Signal<VariableAvailability>;
  /** 最後の値（まだない、見えていないときは undefined）。 */
  readonly reading: Signal<VariableReading | undefined>;
  /** 履歴（古い順。BindOptions.history を頼んだときだけ）。 */
  readonly history: Signal<HistoryPoint[]>;
  /** 値の状態（古い、まだない、止まっている時刻の値、など）。 */
  readonly condition: Signal<ValueCondition>;
  /** 値を待つ前の、画面外で購読を保留している状態。 */
  readonly deferred: Signal<boolean>;
  /** 部品が現在見えているか（`EAGER_VARIABLE_WATCH` または viewport 内）。 */
  readonly visible: Signal<boolean>;
  /** 部品が実際に viewport 内に入っているか（`EAGER_VARIABLE_WATCH` を含まない生の可視状態）。 */
  readonly inView: Signal<boolean>;
  /** いま書けない理由（書けるなら null）。 */
  readonly block: Signal<WriteBlock | null>;
  /** Stable identity for the editable variable and, when staging, its configuration. */
  readonly editContext: Signal<EditContext>;
  /** block が launcher のとき、ランチャーの理由（`state.allowed.write` の code と英語の文）。ほかは null。 */
  readonly launcherReason: Signal<Reason | null>;
  /** この変数への最後の書き込みの様子（いまの実行の）。 */
  readonly writeStatus: Signal<WriteStatus>;
  /** この画面で編集し、まだ送っていない値。 */
  readonly manualPending: Signal<WriteValue | null>;
  /**
   * 送っていて結果がまだの値（なければ null）。部品は、これがあれば読んだ値の代わりに出す（押したスイッチが、
   * 結果を待つ間に元へ戻って見えないように）。実行が替わると消える。
   */
  readonly pending: Signal<WriteValue | null>;
  /** True when idle/ended and this writable `role: parameter` variable edits Stage-0 staged values. */
  readonly stagingMode: Signal<boolean>;
  /** Currently staged Step-0 value for this parameter variable, if any. */
  readonly staged: Signal<WriteValue | undefined>;
  /** 部品ごとに違う、要素の id の頭（aria の結びつけに使う）。 */
  readonly id: string;
  /**
   * 値を文字にする（単位なし。bool はオン・オフ、列挙は項目の名前）。undefined（値がない）は「—」、null（有限で
   * ない実数）は「数でない値」。
   */
  text(value: WriteValue | VariableValue | undefined): string;
  /**
   * 書く。書けないとき（block）は何もしない。前の書き込みをサーバーがまだ受け取っていなければ、送らずに覚えて
   * おき、受け取ったら最後の値だけを送る（スライダーやキーの連打で、書き込みが積み重ならない）。結果が来なかった
   * 書き込みを、自分で送り直すことはしない。
   */
  write(value: WriteValue): void;
  /** 送る前に部品が見つけた誤り（範囲の外など）を、書き込みの様子として出す。 */
  reject(message: string): void;
  /** 送る前の誤り（`invalid`）だけを消す。送信中やサーバーからの誤りはそのまま残す。 */
  clearInvalid(): void;
  /** Clears the staged Step-0 value for this variable, if any. */
  unstage(): void;
}

interface EditContext {
  readonly ref: VariableRef;
  readonly info: VariableInfo | undefined;
  readonly blocked: boolean;
  readonly staging: boolean;
  readonly file: string | null;
  readonly incarnation: string | null;
  readonly connectionId: number | null;
}

function sameEditContext(a: EditContext, b: EditContext): boolean {
  if (
    a.ref !== b.ref ||
    a.blocked !== b.blocked ||
    a.staging !== b.staging ||
    a.file !== b.file ||
    a.incarnation !== b.incarnation ||
    a.connectionId !== b.connectionId ||
    !sameEditableSchema(a.info, b.info)
  )
    return false;
  const left = a.info?.enum;
  const right = b.info?.enum;
  if (left === right) return true;
  return (
    !!left &&
    !!right &&
    left.length === right.length &&
    left.every(
      (item, index) => item.name === right[index].name && item.value === right[index].value,
    )
  );
}

let nextId = 0;

const sameRef = (a: VariableRef, b: VariableRef) => a.peer === b.peer && a.name === b.name;

/**
 * 部品と変数をつなぐ。部品のコンポーネントの field の初期化で呼ぶ（注入の文脈が要る。部品が壊れるとつながりを
 * 閉じる）。`ref` は部品の input（signal）。1 つの部品で何度呼んでもよい（2 つの変数を描く部品など）。
 *
 * ```ts
 * readonly ref = input.required<VariableRef>();
 * protected readonly variable = bindVariable(this.ref);
 * ```
 */
export function bindVariable(ref: () => VariableRef, options: BindOptions = {}): VariableBinding {
  const variables = inject(GUI_CLIENT).variables;
  const manual = options.immediate ? null : inject(ManualInputScreen);
  const ecuVariables = inject(EcuVariables);
  // 接続を始めさせる（変数の状態は WebSocket で届く）
  const server = inject(ServerConnection);
  const host = inject(ElementRef<HTMLElement>);
  const visibility = inject(Visibility);

  // 同じ変数を指す新しいオブジェクトでは、つながりを作り直さない
  const current = computed(ref, { equal: sameRef });
  const eager = inject(EAGER_VARIABLE_WATCH);
  const inView = signal(false);
  const visible = computed(() => eager() || inView());
  inject(DestroyRef).onDestroy(
    visibility.observe(host.nativeElement, (shown) => inView.set(shown)),
  );
  const historyAsked = computed(() => {
    const asked = options.history;
    return typeof asked === 'function' ? asked() : (asked ?? 0);
  });

  // ライブラリのつながりは外の世界（購読）なので、effect で作り、閉じる。変数か履歴の数が変わったら作り直す
  // （書き込みの様子はライブラリが変数ごとに持つので、作り直しても消えない）。部品の effect は template より先に
  // 走るので、template が最初の effect の前の様子（下の UNKNOWN、IDLE、block は not-ready）を見ることはない
  const bound = signal<ClientBinding | null>(null);
  const state = signal<BoundVariable | null>(null);
  const visibilityRevision = signal(0);
  effect((onCleanup) => {
    const target = current();
    const history = historyAsked();
    const opened = untracked(() =>
      variables.bind(target, {
        periodMs: options.periodMs,
        history,
        needsRange: options.needsRange,
        needsValue: options.needsValue,
        visible: visible(),
      }),
    );
    const stop = opened.state.subscribe((next) => state.set(next));
    bound.set(opened);
    state.set(opened.state.get());
    onCleanup(() => {
      stop();
      opened.close();
    });
  });
  // 大きな一覧では見えている間だけ watch する
  effect(() => {
    const opened = bound();
    const shown = visible();
    if (!opened) return;
    untracked(() => {
      opened.setVisible(shown);
      visibilityRevision.update((v) => v + 1);
    });
  });

  const showingOtherConfig = computed(() => ecuVariables.isShowingOtherConfig());
  const info = computed(() =>
    showingOtherConfig()
      ? ecuVariables.find(current())
      : (state()?.info ?? ecuVariables.find(current())),
  );
  const stagingMode = computed(() => {
    const meta = info();
    return ecuVariables.canStageParameters() && meta?.role === 'parameter' && meta.writable;
  });
  const staged = computed(() => ecuVariables.stagedValue(current()));
  const stagingInvalid = linkedSignal({
    source: () => `${current().peer}\u0000${current().name}\u0000${stagingMode()}`,
    computation: () => null as string | null,
  });

  const block = computed(() => {
    if (stagingMode()) {
      const meta = info();
      if (options.needsRange && (!meta || !hasRange(meta))) return 'no-range';
      return null;
    }
    if (showingOtherConfig()) return 'not-ready';
    const now = state();
    if (!now) return 'not-ready';
    if (now.block !== null) return now.block;
    return manual?.busy() ? 'step-in-progress' : null;
  });
  const manualPending = computed(() => {
    if (!manual || showingOtherConfig() || stagingMode()) return null;
    manual.changes();
    return manual.inputs.pending(current());
  });
  const editContext = computed<EditContext>(
    () => {
      const staging = stagingMode() === true;
      const peerRef = current();
      const peerTarget =
        staging || showingOtherConfig() ? null : ecuVariables.peerTarget(peerRef.peer);
      return {
        ref: peerRef,
        info: info(),
        blocked: block() !== null,
        staging,
        file: staging ? ecuVariables.activeConfigFile() : null,
        incarnation: peerTarget?.incarnation ?? null,
        connectionId: peerTarget?.connection_id ?? null,
      };
    },
    { equal: sameEditContext },
  );

  const condition = computed(() =>
    showingOtherConfig() ? UNKNOWN : (state()?.condition ?? UNKNOWN),
  );
  // A missing reading also yields 'waiting' after disconnects and at run end.
  // Only promise a value on scroll if the viewport is the reason we aren't reading.
  const deferred = computed(
    () =>
      !visible() &&
      condition().kind === 'waiting' &&
      server.connectionState() === 'open' &&
      server.ready() &&
      isRunActive(server.session()) &&
      ecuVariables.ready() &&
      ecuVariables.reason() === null &&
      ecuVariables.peerConnected(current().peer),
  );
  return {
    ref: current,
    info,
    availability: computed(() =>
      showingOtherConfig() ? 'unknown' : (state()?.availability ?? 'unknown'),
    ),
    reading: computed(() => (showingOtherConfig() ? undefined : state()?.reading)),
    history: computed(() => {
      if (showingOtherConfig()) return [];
      state(); // 値が届くたびに読み直させる
      visibilityRevision(); // setVisible 切り替え直後も保持済みの履歴を読み直させる
      return historyAsked() ? (bound()?.history() ?? []) : [];
    }),
    condition,
    deferred,
    visible,
    inView: inView.asReadonly(),
    block,
    editContext,
    launcherReason: computed(() =>
      stagingMode() || showingOtherConfig() ? null : (state()?.launcherReason ?? null),
    ),
    writeStatus: computed(() => {
      if (stagingMode()) {
        const invalid = stagingInvalid();
        return invalid !== null ? { kind: 'invalid', message: invalid } : IDLE;
      }
      return showingOtherConfig() ? IDLE : (state()?.writeStatus ?? IDLE);
    }),
    manualPending,
    pending: computed(() => {
      if (stagingMode()) {
        const value = staged();
        return value !== undefined ? value : null;
      }
      return showingOtherConfig() ? null : (manualPending() ?? state()?.pending ?? null);
    }),
    stagingMode,
    staged,
    id: `variable-${nextId++}`,
    text: (value) => {
      if (value === undefined) return '—';
      if (typeof value === 'string') return value;
      return formatValue(info(), value, VALUE_WORDS);
    },
    write: (value) => {
      if (untracked(stagingMode)) {
        stagingInvalid.set(null);
        try {
          ecuVariables.stageParameter(untracked(current), value);
        } catch (error: unknown) {
          stagingInvalid.set(error instanceof ActionError ? error.message : String(error));
        }
        return;
      }
      const opened = untracked(bound);
      const ref = untracked(current);
      if (!opened || !sameRef(opened.ref, ref) || untracked(block) !== null) return;
      const result = manual?.inputs.stage(ref, value) ?? 'running';
      if (result === 'running') opened.write(value);
      if (result === 'staged') opened.clearInvalid();
    },
    reject: (message) => {
      if (untracked(stagingMode)) {
        stagingInvalid.set(message);
        return;
      }
      untracked(bound)?.reject(message);
    },
    clearInvalid: () => {
      stagingInvalid.set(null);
      untracked(bound)?.clearInvalid();
    },
    unstage: () => {
      stagingInvalid.set(null);
      const target = untracked(current);
      ecuVariables.clearStagedParameters([`${target.peer}.${target.name}`]);
    },
  };
}

// 最初の effect の前（つながりがまだない）の様子
const UNKNOWN: ValueCondition = { kind: 'unavailable', status: 'unknown' };
const IDLE: WriteStatus = { kind: 'idle' };
