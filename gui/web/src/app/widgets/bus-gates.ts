import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import {
  BUS_GATE_MODES,
  BusGateMode,
  BusGateNetwork,
  BusGateState,
  BusGateTargetMode,
  ECU_CONNECTED_VARIABLE,
  Reason,
  VariableRef,
  VariableWatch,
  VariablesStatus,
  WatchValues,
  WriteBlock,
  WriteError,
  WriteStatus,
  busGateWritesForMode,
  computeBusGateState,
  isWriteError,
  launcherAnswer,
} from '@vehicle-sil/gui-client';
import { EcuVariables } from '../core/session/ecu-variables';
import { GUI_CLIENT } from '../core/session/gui-client';
import { ServerConnection } from '../core/session/server-connection';
import { ReasonLine, blockText, writeText } from './labels';
import { Visibility } from './visibility';

type BusGateStatusKind = 'ecu-disconnected' | BusGateMode;

interface RowWriteState {
  readonly sendingToken: number;
  readonly shownToken: number;
  readonly pendingMode: BusGateTargetMode | null;
  readonly status: WriteStatus;
}

interface BusGateRowView {
  readonly key: string;
  readonly id: string;
  readonly gate: BusGateNetwork;
  readonly state: BusGateState;
  readonly statusKind: BusGateStatusKind;
  readonly statusMark: string;
  readonly statusLabel: string;
  readonly pressedMode: BusGateMode;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly blockLine: ReasonLine;
  readonly writeLine: { mark: string; text: string; english: string | null };
  readonly isWriteError: boolean;
  readonly describedBy: string;
  readonly groupLabel: string;
  readonly effectiveTxText: string;
  readonly effectiveRxText: string;
  readonly effectiveTxData: string;
  readonly effectiveRxData: string;
}

const MODE_LABELS: Readonly<Record<BusGateTargetMode, string>> = {
  connected: $localize`:@@busGateModeConnected:接続`,
  'rx-cut': $localize`:@@busGateModeRxCut:RXのみ遮断`,
  'tx-cut': $localize`:@@busGateModeTxCut:TXのみ遮断`,
  disconnected: $localize`:@@busGateModeDisconnected:両方遮断`,
};

const INACTIVE_VAR_STATUSES = new Set<VariablesStatus>(['unknown', 'off', 'failed', 'ended']);

let nextBusGateRowId = 0;

function rowKeyOf(peer: string, network: string): string {
  return `${peer}\u0000${network}`;
}

function readBoolValue(
  values: WatchValues | null,
  peer: string,
  name: string | null,
): boolean | null {
  if (!values || name === null) return null;
  const peerValues = Object.hasOwn(values, peer) ? values[peer] : undefined;
  const raw = peerValues && Object.hasOwn(peerValues, name) ? peerValues[name]?.value : undefined;
  return typeof raw === 'boolean' ? raw : null;
}

function effectiveDataOf(value: boolean | null): string {
  return value === null ? 'unknown' : String(value);
}

function effectiveTextOf(axis: 'TX' | 'RX', value: boolean | null): string {
  if (value === true) {
    return axis === 'TX'
      ? $localize`:@@busGateEffectiveTxOn:TX: 接続`
      : $localize`:@@busGateEffectiveRxOn:RX: 接続`;
  }
  if (value === false) {
    return axis === 'TX'
      ? $localize`:@@busGateEffectiveTxOff:TX: 遮断`
      : $localize`:@@busGateEffectiveRxOff:RX: 遮断`;
  }
  return axis === 'TX'
    ? $localize`:@@busGateEffectiveTxUnknown:TX: —`
    : $localize`:@@busGateEffectiveRxUnknown:RX: —`;
}

function statusDisplayOf(state: BusGateState): {
  kind: BusGateStatusKind;
  mark: string;
  label: string;
} {
  if (state.overriddenByEcu) {
    return {
      kind: 'ecu-disconnected',
      mark: '⚠',
      label: $localize`:@@busGateStatusEcuDisconnected:ECU全体断中`,
    };
  }
  switch (state.mode) {
    case 'connected':
      return {
        kind: 'connected',
        mark: '●',
        label: $localize`:@@busGateStatusConnected:接続中`,
      };
    case 'rx-cut':
      return {
        kind: 'rx-cut',
        mark: '⚠',
        label: $localize`:@@busGateStatusRxCut:RX遮断 (TX維持)`,
      };
    case 'tx-cut':
      return {
        kind: 'tx-cut',
        mark: '⚠',
        label: $localize`:@@busGateStatusTxCut:TX遮断`,
      };
    case 'disconnected':
      return {
        kind: 'disconnected',
        mark: '✕',
        label: $localize`:@@busGateStatusDisconnected:送受信遮断`,
      };
    case 'unknown':
      return {
        kind: 'unknown',
        mark: '—',
        label: $localize`:@@busGateStatusUnknown:状態未取得`,
      };
  }
}

function writeStatusFromError(error: unknown): WriteStatus {
  if (error instanceof WriteError) {
    return { kind: error.kind, message: error.message, code: error.code };
  }
  return {
    kind: 'failed',
    message: error instanceof Error ? error.message : String(error),
    code: null,
  };
}

function watchRefsFor(gates: readonly BusGateNetwork[]): VariableRef[] {
  const refs: VariableRef[] = [];
  const seen = new Set<string>();
  const add = (peer: string, name: string | null) => {
    if (name === null) return;
    const key = `${peer}\u0000${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ peer, name });
  };
  for (const gate of gates) {
    if (gate.hasEcuConnected) add(gate.peer, ECU_CONNECTED_VARIABLE);
    add(gate.peer, gate.connected);
    add(gate.peer, gate.tx);
    add(gate.peer, gate.rx);
  }
  return refs;
}

function watchKeyOf(refs: readonly VariableRef[]): string {
  return refs.map((r) => `${r.peer}\u0000${r.name}`).join('\u0001');
}

/**
 * バスごとの送受信ゲート（`ecu.bus.<net>.{connected,tx,rx}`）を 1 回の原子的なバッチ書き込みで切り替える部品。
 * 親スイッチ `ecu.connected === false` が全バスを上書きしている間は「ECU全体断中」と警告を明示する。
 */
@Component({
  selector: 'app-bus-gates',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    'data-testid': 'bus-gates',
    '[attr.data-compact]': 'compact() ? "true" : null',
  },
  template: `
    <div class="panel">
      <div class="head">
        <span class="heading" i18n="@@busGatesHeading">バスごとの送受信ゲート</span>
        <span class="hint" data-testid="bus-gates-rx-hint" i18n="@@busGatesRxSafeHint">
          受信タイムアウト試験では「RXのみ遮断」を使うと、送信側の TxConfirmation
          メールボックス詰まりを防げます。
        </span>
      </div>

      <ul class="list" data-testid="bus-gates-list">
        @for (row of rows(); track row.key) {
          <li
            class="row"
            data-testid="bus-gate-row"
            [attr.data-peer]="row.gate.peer"
            [attr.data-network]="row.gate.network"
            [attr.data-mode]="row.state.mode"
            [attr.data-status]="row.statusKind"
            [attr.data-effective-tx]="row.effectiveTxData"
            [attr.data-effective-rx]="row.effectiveRxData"
            [attr.data-ecu-disconnected]="row.state.overriddenByEcu ? 'true' : 'false'"
          >
            <div class="row-main">
              <div class="identity">
                <code class="network pw-mono" lang="en" data-testid="bus-gate-network">{{
                  row.gate.network
                }}</code>
                <span
                  class="status-badge"
                  data-testid="bus-gate-status"
                  [attr.data-status]="row.statusKind"
                >
                  <span class="mark" aria-hidden="true">{{ row.statusMark }}</span>
                  <span>{{ row.statusLabel }}</span>
                </span>
                <span class="effective-pair pw-mono">
                  <span
                    class="effective-pill"
                    data-testid="bus-gate-effective-tx"
                    [attr.data-effective]="row.effectiveTxData"
                  >
                    {{ row.effectiveTxText }}
                  </span>
                  <span
                    class="effective-pill"
                    data-testid="bus-gate-effective-rx"
                    [attr.data-effective]="row.effectiveRxData"
                  >
                    {{ row.effectiveRxText }}
                  </span>
                </span>
              </div>

              <div
                class="mode-group"
                role="group"
                data-testid="bus-gate-modes"
                [attr.aria-label]="row.groupLabel"
              >
                @for (mode of modes; track mode) {
                  <button
                    type="button"
                    class="mode-btn"
                    [attr.data-testid]="'bus-gate-mode-' + mode"
                    [attr.data-mode]="mode"
                    [attr.aria-pressed]="row.pressedMode === mode"
                    [attr.aria-disabled]="row.disabled ? 'true' : null"
                    [attr.aria-label]="modeButtonLabel(mode, row.gate)"
                    [attr.aria-describedby]="row.describedBy || null"
                    (click)="selectMode(row, mode)"
                  >
                    {{ modeLabel(mode) }}
                  </button>
                }
              </div>
            </div>

            @if (row.state.overriddenByEcu) {
              <p
                class="note override-note"
                [id]="row.id + '-override'"
                role="status"
                data-testid="bus-gate-ecu-override"
              >
                <span class="mark" aria-hidden="true">⚠</span>
                <ng-container i18n="@@busGateEcuOverrideNote"
                  >ECU 全体がバスから外れているため（<code>ecu.connected = false</code
                  >）、このバスの送受信はすべて遮断されています。</ng-container
                >
              </p>
            }

            @if (row.blockLine.text) {
              <p class="note block-note" [id]="row.id + '-block'" data-testid="bus-gate-block">
                <span [attr.lang]="row.blockLine.english ? 'en' : null">{{
                  row.blockLine.text
                }}</span>
              </p>
            }

            @if (row.writeLine.text) {
              <p
                class="note write-note"
                [class.error]="row.isWriteError"
                [attr.role]="row.isWriteError ? 'alert' : 'status'"
                [id]="row.id + '-write'"
                data-testid="bus-gate-write"
              >
                @if (row.writeLine.mark) {
                  <span class="mark" aria-hidden="true">{{ row.writeLine.mark }}</span>
                }
                {{ row.writeLine.text }}
                @if (row.writeLine.english) {
                  <span lang="en">{{ row.writeLine.english }}</span>
                }
              </p>
            }
          </li>
        }
      </ul>
    </div>
  `,
  styles: `
    :host {
      display: block;
      margin-block-end: var(--app-space-3);
      min-inline-size: 0;
    }
    :host([data-compact='true']) {
      margin-block-end: var(--app-space-1);
    }
    .panel {
      display: grid;
      gap: var(--app-space-2);
      padding: 8px 12px;
      border: 1px solid var(--pw-border);
      border-radius: var(--mat-sys-corner-medium);
      background: var(--pw-surface-2);
      min-inline-size: 0;
    }
    :host([data-compact='true']) .panel {
      padding: 6px 10px;
      gap: 6px;
    }
    .head,
    .row-main,
    .identity,
    .effective-pair {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      min-inline-size: 0;
    }
    .head {
      align-items: baseline;
      gap: 4px 10px;
    }
    .heading {
      font: var(--mat-sys-label-large);
      font-weight: 700;
      color: var(--pw-text);
      white-space: nowrap;
    }
    .hint,
    .note {
      font: var(--mat-sys-body-small);
      color: var(--pw-text-muted);
      overflow-wrap: anywhere;
    }
    .list {
      display: grid;
      gap: 6px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .row {
      display: grid;
      gap: 4px;
      padding: 6px 10px;
      border: 1px solid var(--pw-border-subtle);
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-surface);
      min-inline-size: 0;
    }
    .row[data-status='ecu-disconnected'],
    .row[data-status='disconnected'] {
      border-inline-start: 3px solid var(--pw-error);
    }
    .row[data-status='rx-cut'],
    .row[data-status='tx-cut'] {
      border-inline-start: 3px solid var(--pw-warn);
    }
    .row-main {
      justify-content: space-between;
      gap: 6px 12px;
    }
    .identity {
      gap: 6px 8px;
    }
    .network {
      font-size: 0.8125rem;
      font-weight: 700;
      color: var(--pw-text);
      overflow-wrap: anywhere;
    }
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border: 1px solid var(--pw-border);
      border-radius: 999px;
      font: var(--mat-sys-label-medium);
      font-weight: 600;
      white-space: nowrap;
      background: var(--pw-surface-muted);
      color: var(--pw-text-muted);
    }
    .status-badge[data-status='connected'] {
      border-color: var(--pw-ok-border);
      background: var(--pw-ok-soft);
      color: var(--pw-ok-ink);
    }
    .status-badge[data-status='rx-cut'],
    .status-badge[data-status='tx-cut'] {
      border-color: var(--pw-warn-border);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
    }
    .status-badge[data-status='disconnected'],
    .status-badge[data-status='ecu-disconnected'] {
      border-color: var(--pw-error-border);
      background: var(--pw-error-soft);
      color: var(--pw-error-ink);
    }
    .effective-pair {
      gap: 4px;
    }
    .effective-pill {
      padding: 1px 6px;
      border: 1px solid var(--pw-border-subtle);
      border-radius: 4px;
      font-size: 0.72rem;
      font-weight: 600;
      background: var(--pw-surface-2);
      color: var(--pw-text-muted);
    }
    .effective-pill[data-effective='true'] {
      border-color: var(--pw-ok-border);
      color: var(--pw-ok-ink);
    }
    .effective-pill[data-effective='false'] {
      border-color: var(--pw-error-border);
      color: var(--pw-error-ink);
    }
    .mode-group {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border: 1px solid var(--pw-border);
      border-radius: 6px;
      background: var(--pw-surface-2);
      max-inline-size: 100%;
    }
    .mode-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-inline-size: 24px;
      min-block-size: 26px;
      padding: 3px 9px;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--pw-text-muted);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    @media (hover: hover) {
      .mode-btn:hover:not([aria-disabled='true']):not([aria-pressed='true']) {
        background: var(--pw-surface-muted);
        color: var(--pw-text);
      }
    }
    .mode-btn[aria-pressed='true'] {
      border-color: var(--pw-accent);
      background: var(--pw-accent);
      color: var(--pw-on-accent);
    }
    .mode-btn[data-mode='rx-cut'][aria-pressed='true'],
    .mode-btn[data-mode='tx-cut'][aria-pressed='true'] {
      border-color: var(--pw-warn);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
    }
    .mode-btn[data-mode='disconnected'][aria-pressed='true'] {
      border-color: var(--pw-error);
      background: var(--pw-error);
      color: var(--pw-on-error);
    }
    .mode-btn[aria-disabled='true'] {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .mode-btn:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 2px;
    }
    .note {
      margin: 0;
    }
    .override-note,
    .error {
      color: var(--pw-error);
      font-weight: 500;
    }
    .mark {
      margin-inline-end: 2px;
    }
    @media (pointer: coarse) {
      .mode-btn {
        min-block-size: 36px;
        padding-inline: 11px;
      }
    }
    @media (forced-colors: active) {
      .panel,
      .row,
      .status-badge,
      .effective-pill,
      .mode-group {
        border-color: CanvasText;
      }
      .mode-btn[aria-pressed='true'] {
        border-color: Highlight;
        background: Highlight;
        color: HighlightText;
      }
      .mode-btn[aria-disabled='true'] {
        color: GrayText;
      }
    }
  `,
})
export class BusGates {
  private readonly client = inject(GUI_CLIENT);
  private readonly variables = inject(EcuVariables);
  private readonly server = inject(ServerConnection);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly visibility = inject(Visibility);
  private readonly destroyRef = inject(DestroyRef);

  readonly gates = input.required<readonly BusGateNetwork[]>();
  readonly compact = input(false);

  protected readonly modes = BUS_GATE_MODES;

  private readonly visible = signal(false);
  private readonly latestValues = signal<WatchValues | null>(null);
  private readonly rowWrites = signal<ReadonlyMap<string, RowWriteState>>(new Map());
  private readonly rowIds = new Map<string, string>();

  private activeWatch: VariableWatch | null = null;
  private stopWatchSub: (() => void) | null = null;
  private activeWatchKey = '';
  private boundaryGen = 0;
  private nextToken = 0;
  private lastBoundaryKey: string | null = null;
  private alive = true;

  /** Live values may be displayed only while connected and the variable API is ready. */
  private readonly isDisplayLive = computed(() => {
    const conn = this.server.connectionState();
    const status = this.variables.status();
    const session = this.server.session();
    if (conn === 'closed') return false;
    if (INACTIVE_VAR_STATUSES.has(status) || status !== 'ready') return false;
    if (session && (session.state === 'ended' || session.state === 'crashed')) return false;
    return true;
  });

  /** Composite key identifying run / connection / active-state boundaries for clean resets. */
  private readonly boundaryKey = computed(() => {
    const instance = this.server.currentTarget()?.instance ?? '';
    const sessionId = this.variables.session() ?? '';
    const conn = this.server.connectionState();
    const varsStatus = this.variables.status();
    const runState = this.server.session()?.state ?? 'none';
    const activeBucket =
      conn === 'closed' ||
      INACTIVE_VAR_STATUSES.has(varsStatus) ||
      runState === 'ended' ||
      runState === 'crashed'
        ? 'inactive'
        : 'active';
    return `${instance}\u0000${sessionId}\u0000${activeBucket}`;
  });

  protected readonly rows = computed<readonly BusGateRowView[]>(() => {
    const live = this.isDisplayLive();
    const values = live ? this.latestValues() : null;
    const writes = this.rowWrites();
    const connOpen = this.server.connectionState() === 'open';
    const varsStatus = this.variables.status();
    const session = this.server.session();
    const launcher = launcherAnswer(session?.launcherState ?? null, 'write');

    return this.gates().map((gate): BusGateRowView => {
      const key = rowKeyOf(gate.peer, gate.network);
      const id = this.idFor(key);
      const ecuConnected = gate.hasEcuConnected
        ? readBoolValue(values, gate.peer, ECU_CONNECTED_VARIABLE)
        : null;
      const busConnected = readBoolValue(values, gate.peer, gate.connected);
      const busTx = readBoolValue(values, gate.peer, gate.tx);
      const busRx = readBoolValue(values, gate.peer, gate.rx);
      const state = computeBusGateState(ecuConnected, busConnected, busTx, busRx);

      const writeState = writes.get(key);
      const busy = (writeState?.sendingToken ?? 0) !== 0;
      const block = this.blockFor(gate, connOpen, varsStatus, launcher.reason);
      const blockLine = blockText(block, block === 'launcher' ? launcher.reason : null);
      const writeStatus: WriteStatus = writeState?.status ?? { kind: 'idle' };
      const writeLine = writeText(writeStatus);
      const writeErr = isWriteError(writeStatus);
      const statusDisplay = statusDisplayOf(state);
      const pressedMode: BusGateMode = writeState?.pendingMode ?? state.mode;

      const describedIds: string[] = [];
      if (state.overriddenByEcu) describedIds.push(`${id}-override`);
      if (blockLine.text) describedIds.push(`${id}-block`);
      if (writeLine.text) describedIds.push(`${id}-write`);

      return {
        key,
        id,
        gate,
        state,
        statusKind: statusDisplay.kind,
        statusMark: statusDisplay.mark,
        statusLabel: statusDisplay.label,
        pressedMode,
        disabled: block !== null || busy,
        busy,
        blockLine,
        writeLine,
        isWriteError: writeErr,
        describedBy: describedIds.join(' '),
        groupLabel: $localize`:@@busGateGroupLabel:${gate.peer}:peer: ${gate.network}:network: のバスゲート`,
        effectiveTxText: effectiveTextOf('TX', state.effectiveTx),
        effectiveRxText: effectiveTextOf('RX', state.effectiveRx),
        effectiveTxData: effectiveDataOf(state.effectiveTx),
        effectiveRxData: effectiveDataOf(state.effectiveRx),
      };
    });
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.alive = false;
      this.closeWatch();
    });

    this.destroyRef.onDestroy(
      this.visibility.observe(this.host.nativeElement, (shown) => this.visible.set(shown)),
    );

    // Reset pending/displayed state cleanly on run stop, run_id change, or disconnect.
    effect(() => {
      const nextKey = this.boundaryKey();
      if (this.lastBoundaryKey === null) {
        this.lastBoundaryKey = nextKey;
        return;
      }
      if (nextKey !== this.lastBoundaryKey) {
        this.lastBoundaryKey = nextKey;
        untracked(() => this.resetState());
      }
    });

    // Watch `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}` while visible (gui-client re-subscribes on reconnect/run start).
    effect(() => {
      const gates = this.gates();
      const shouldWatch = this.visible() && gates.length > 0;
      untracked(() => this.syncWatch(gates, shouldWatch));
    });
  }

  protected modeLabel(mode: BusGateTargetMode): string {
    return MODE_LABELS[mode];
  }

  protected modeButtonLabel(mode: BusGateTargetMode, gate: BusGateNetwork): string {
    const label = MODE_LABELS[mode];
    return $localize`:@@busGateModeButtonAria:${label}:mode:（${gate.peer}:peer: ${gate.network}:network:）`;
  }

  protected selectMode(row: BusGateRowView, targetMode: BusGateTargetMode): void {
    if (row.disabled || !this.alive) return;

    const writes = busGateWritesForMode(row.gate.network, targetMode);
    const values = this.isDisplayLive() ? this.latestValues() : null;
    const curConnected = readBoolValue(values, row.gate.peer, row.gate.connected);
    const curTx = readBoolValue(values, row.gate.peer, row.gate.tx);
    const curRx = readBoolValue(values, row.gate.peer, row.gate.rx);
    const currentWrite = this.rowWrites().get(row.key);
    if (
      (currentWrite?.sendingToken ?? 0) === 0 &&
      (currentWrite?.pendingMode ?? null) === null &&
      row.gate.connected !== null &&
      row.gate.tx !== null &&
      row.gate.rx !== null &&
      curConnected === writes[row.gate.connected] &&
      curTx === writes[row.gate.tx] &&
      curRx === writes[row.gate.rx]
    ) {
      return;
    }

    const token = ++this.nextToken;
    const gen = this.boundaryGen;
    this.updateRowWrite(row.key, {
      sendingToken: token,
      shownToken: token,
      pendingMode: targetMode,
      status: { kind: 'sending' },
    });

    void this.dispatchBatchWrite(row.key, row.gate.peer, writes, targetMode, token, gen);
  }

  private async dispatchBatchWrite(
    key: string,
    peer: string,
    writes: Record<string, boolean>,
    targetMode: BusGateTargetMode,
    token: number,
    gen: number,
  ): Promise<void> {
    try {
      const queued = await this.client.variables.enqueue({ [peer]: writes });
      if (!this.alive || gen !== this.boundaryGen) return;
      this.patchRowWrite(key, token, {
        sendingToken: 0,
        pendingMode: targetMode,
        status: { kind: 'queued', seq: queued.seq },
      });

      const operation = await queued.applied();
      if (!this.alive || gen !== this.boundaryGen) return;
      const peerResult = operation.peers[peer];
      this.patchRowWrite(key, token, {
        sendingToken: 0,
        pendingMode: null,
        status: { kind: 'applied', atMs: peerResult?.appliedAtMs ?? null },
      });
    } catch (error: unknown) {
      if (!this.alive || gen !== this.boundaryGen) return;
      this.patchRowWrite(key, token, {
        sendingToken: 0,
        pendingMode: null,
        status: writeStatusFromError(error),
      });
    }
  }

  private blockFor(
    gate: BusGateNetwork,
    connOpen: boolean,
    varsStatus: VariablesStatus,
    launcherReason: Reason | null,
  ): WriteBlock | null {
    if (!gate.writable) return 'read-only';
    if (!connOpen) return 'disconnected';
    if (varsStatus === 'ended') return 'ended';
    if (varsStatus !== 'ready') return 'not-ready';
    if (!this.variables.peerConnected(gate.peer)) return 'peer-disconnected';
    if (launcherReason !== null) return 'launcher';
    return null;
  }

  private idFor(key: string): string {
    let existing = this.rowIds.get(key);
    if (!existing) {
      existing = `bus-gate-${nextBusGateRowId++}`;
      this.rowIds.set(key, existing);
    }
    return existing;
  }

  private updateRowWrite(key: string, next: RowWriteState): void {
    this.rowWrites.update((current) => {
      const map = new Map(current);
      map.set(key, next);
      return map;
    });
  }

  private patchRowWrite(
    key: string,
    token: number,
    patch: Partial<Omit<RowWriteState, 'shownToken'>>,
  ): void {
    this.rowWrites.update((current) => {
      const existing = current.get(key);
      if (!existing || existing.shownToken !== token) return current;
      const map = new Map(current);
      map.set(key, { ...existing, ...patch });
      return map;
    });
  }

  private resetState(): void {
    this.boundaryGen += 1;
    this.latestValues.set(this.isDisplayLive() ? (this.activeWatch?.values.get() ?? null) : null);
    this.rowWrites.set(new Map());
  }

  private syncWatch(gates: readonly BusGateNetwork[], shouldWatch: boolean): void {
    if (!shouldWatch || gates.length === 0) {
      this.closeWatch();
      return;
    }
    const refs = watchRefsFor(gates);
    const nextKey = watchKeyOf(refs);
    if (nextKey === this.activeWatchKey && this.activeWatch !== null) return;
    this.closeWatch();
    this.activeWatchKey = nextKey;
    const watch = this.client.variables.watch(refs);
    this.activeWatch = watch;
    this.latestValues.set(watch.values.get());
    this.stopWatchSub = watch.values.subscribe((vals) => {
      if (!this.alive) return;
      this.latestValues.set(vals);
    });
  }

  private closeWatch(): void {
    this.stopWatchSub?.();
    this.stopWatchSub = null;
    this.activeWatch?.close();
    this.activeWatch = null;
    this.activeWatchKey = '';
  }
}
