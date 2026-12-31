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
import type { Reason, WriteBlock } from '@vehicle-sil/gui-client';
import {
  BUS_GATE_MODES,
  createBusGates,
  type BusGateMode,
  type BusGateNetwork,
  type BusGateState,
  type BusGateTargetMode,
  type BusGateTargetPin,
} from '@vehicle-sil/gui-client/ui';
import { isWriteError } from '@vehicle-sil/gui-client/low';
import { EcuVariables } from '../core/session/ecu-variables';
import { GUI_FRONT, readableSignal } from '../core/session/gui-client';
import { RunAction } from '../core/session/run-action';
import { CONNECTING_TEXT, REJECTED_TEXT } from './control-labels';
import { busGateKey, mappedBusNetworks } from './dashboard-spec';
import { ReasonLine, blockText, writeText } from './labels';
import { EAGER_VARIABLE_WATCH, Visibility } from './visibility';

export type BusKindBadge = 'CAN' | 'LIN' | 'ETH';

export function busKindBadgeOf(kind: string | null | undefined): BusKindBadge | null {
  switch (kind?.toLowerCase()) {
    case 'can':
      return 'CAN';
    case 'lin':
      return 'LIN';
    case 'ethernet':
    case 'eth':
      return 'ETH';
    default:
      return null;
  }
}

type BusGateStatusKind = 'peer-disconnected' | 'ecu-disconnected' | BusGateMode;

interface BusGateRowView {
  readonly target: BusGateTargetPin | null;
  readonly actionContext: () => object;
  readonly key: string;
  readonly id: string;
  readonly gate: BusGateNetwork;
  readonly networkLabel: string;
  readonly busKind: BusKindBadge | null;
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

const EMPTY_REASON_LINE: ReasonLine = { text: '', english: false };

let nextBusGateRowId = 0;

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

function statusDisplayOf(
  state: BusGateState,
  block: WriteBlock | null,
): {
  kind: BusGateStatusKind;
  mark: string;
  label: string;
} {
  if (block === 'peer-disconnected') {
    return {
      kind: 'peer-disconnected',
      mark: '○',
      label: $localize`:@@busGateStatusPeerDisconnected:ECU未接続`,
    };
  }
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

function blockLineFor(block: WriteBlock | null, reason: Reason | null): ReasonLine {
  if (block === null) return EMPTY_REASON_LINE;
  if (reason?.code === 'rejected') return { text: REJECTED_TEXT, english: false };
  if (reason?.code === 'incompatible') {
    return reason.message
      ? { text: reason.message, english: true }
      : blockText('disconnected', null);
  }
  if (reason?.code === 'connecting') return { text: CONNECTING_TEXT, english: false };
  return blockText(block, block === 'launcher' ? reason : null);
}

/**
 * バスごとの送受信ゲート（`ecu.bus.<net>.{connected,tx,rx}`）を 1 回の原子的なバッチ書き込みで切り替える部品。
 * 親スイッチ `ecu.connected === false` が全バスを上書きしている間は「ECU全体断中」と警告を明示する。
 */
@Component({
  selector: 'app-bus-gates',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RunAction],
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
            [attr.data-bus-kind]="row.busKind ? row.busKind.toLowerCase() : null"
            [attr.data-mode]="row.state.mode"
            [attr.data-status]="row.statusKind"
            [attr.data-effective-tx]="row.effectiveTxData"
            [attr.data-effective-rx]="row.effectiveRxData"
            [attr.data-ecu-disconnected]="row.state.overriddenByEcu ? 'true' : 'false'"
          >
            <div class="row-main">
              <div class="identity">
                @if (showPeerBadge()) {
                  <span class="peer pw-mono" data-testid="bus-gate-peer">{{ row.gate.peer }}</span>
                }
                @if (row.busKind; as busKind) {
                  <span
                    class="kind-badge pw-mono"
                    lang="en"
                    data-testid="bus-gate-kind"
                    [attr.data-kind]="busKind.toLowerCase()"
                    >{{ busKind }}</span
                  >
                }
                <code class="network pw-mono" lang="en" data-testid="bus-gate-network">{{
                  row.networkLabel
                }}</code>
                <span
                  class="badge"
                  data-testid="bus-gate-status"
                  [attr.data-status]="row.statusKind"
                >
                  <span class="mark" aria-hidden="true">{{ row.statusMark }}</span>
                  <span>{{ row.statusLabel }}</span>
                </span>
                <span class="effs pw-mono">
                  <span
                    class="eff"
                    data-testid="bus-gate-effective-tx"
                    [attr.data-effective]="row.effectiveTxData"
                  >
                    {{ row.effectiveTxText }}
                  </span>
                  <span
                    class="eff"
                    data-testid="bus-gate-effective-rx"
                    [attr.data-effective]="row.effectiveRxData"
                  >
                    {{ row.effectiveRxText }}
                  </span>
                </span>
              </div>

              <div
                class="modes"
                role="group"
                data-testid="bus-gate-modes"
                [attr.aria-label]="row.groupLabel"
              >
                @for (mode of modes; track mode) {
                  <button
                    type="button"
                    class="mbtn"
                    [attr.data-testid]="'bus-gate-mode-' + mode"
                    [attr.data-mode]="mode"
                    [attr.aria-pressed]="row.pressedMode === mode"
                    [attr.aria-disabled]="row.disabled ? 'true' : null"
                    [attr.aria-label]="modeButtonLabel(mode, row)"
                    [attr.aria-describedby]="row.describedBy || null"
                    appRunAction
                    [appRunActionContext]="row.actionContext"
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
    .panel,
    .list,
    .row {
      display: grid;
      min-inline-size: 0;
    }
    .panel {
      gap: var(--app-space-2);
      padding: 8px 12px;
      border: 1px solid var(--pw-border);
      border-radius: var(--mat-sys-corner-medium);
      background: var(--pw-surface-2);
    }
    :host([data-compact='true']) .panel {
      padding: 6px 10px;
      gap: 6px;
    }
    .head,
    .row-main,
    .identity,
    .effs {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      min-inline-size: 0;
    }
    .head {
      align-items: baseline;
      gap: 4px 10px;
    }
    .heading,
    .network {
      font-weight: 700;
      color: var(--pw-text);
    }
    .heading {
      font: var(--mat-sys-label-large);
      white-space: nowrap;
    }
    .hint,
    .note {
      font: var(--mat-sys-body-small);
      color: var(--pw-text-muted);
      overflow-wrap: anywhere;
    }
    .list {
      gap: 6px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .row {
      gap: 4px;
      padding: 6px 10px;
      border: 1px solid var(--pw-border-subtle);
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-surface);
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
    .peer {
      padding: 1px 6px;
      border: 1px solid var(--pw-border);
      border-radius: 4px;
      font-size: 0.75rem;
      font-weight: 600;
      background: var(--pw-surface-2);
      color: var(--pw-text-muted);
      overflow-wrap: anywhere;
    }
    .kind-badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border: 1px solid var(--pw-border);
      border-radius: 4px;
      font-size: 0.7rem;
      font-weight: 700;
      letter-spacing: 0.03em;
      line-height: 1.4;
      background: var(--pw-surface-muted);
      color: var(--pw-text);
      white-space: nowrap;
    }
    .kind-badge[data-kind='can'] {
      border-color: var(--pw-accent, var(--mat-sys-primary));
      color: var(--pw-accent, var(--mat-sys-primary));
    }
    .kind-badge[data-kind='lin'] {
      border-color: var(--pw-warn-border, var(--mat-sys-tertiary));
      background: var(--pw-warn-soft, var(--pw-surface-2));
      color: var(--pw-warn-ink, var(--mat-sys-tertiary));
    }
    .kind-badge[data-kind='eth'] {
      border-color: var(--pw-ok-border, var(--mat-sys-secondary));
      background: var(--pw-ok-soft, var(--pw-surface-2));
      color: var(--pw-ok-ink, var(--mat-sys-secondary));
    }
    .network {
      font-size: 0.8125rem;
      overflow-wrap: anywhere;
    }
    .badge,
    .eff,
    .mbtn {
      font-weight: 600;
      white-space: nowrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border: 1px solid var(--pw-border);
      border-radius: 999px;
      font: var(--mat-sys-label-medium);
      background: var(--pw-surface-muted);
      color: var(--pw-text-muted);
    }
    .badge[data-status='peer-disconnected'] {
      border-style: dashed;
    }
    .badge[data-status='connected'] {
      border-color: var(--pw-ok-border);
      background: var(--pw-ok-soft);
      color: var(--pw-ok-ink);
    }
    .badge[data-status='rx-cut'],
    .badge[data-status='tx-cut'] {
      border-color: var(--pw-warn-border);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
    }
    .badge[data-status='disconnected'],
    .badge[data-status='ecu-disconnected'] {
      border-color: var(--pw-error-border);
      background: var(--pw-error-soft);
      color: var(--pw-error-ink);
    }
    .effs {
      gap: 4px;
    }
    .eff {
      padding: 1px 6px;
      border: 1px solid var(--pw-border-subtle);
      border-radius: 4px;
      font-size: 0.72rem;
      background: var(--pw-surface-2);
      color: var(--pw-text-muted);
    }
    .eff[data-effective='true'] {
      border-color: var(--pw-ok-border);
      color: var(--pw-ok-ink);
    }
    .eff[data-effective='false'] {
      border-color: var(--pw-error-border);
      color: var(--pw-error-ink);
    }
    .modes {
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
    .mbtn {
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
      cursor: pointer;
    }
    @media (hover: hover) {
      .mbtn:hover:not([aria-disabled='true']):not([aria-pressed='true']) {
        background: var(--pw-surface-muted);
        color: var(--pw-text);
      }
    }
    .mbtn[aria-pressed='true'] {
      border-color: var(--pw-accent);
      background: var(--pw-accent);
      color: var(--pw-on-accent);
    }
    .mbtn[data-mode='rx-cut'][aria-pressed='true'],
    .mbtn[data-mode='tx-cut'][aria-pressed='true'] {
      border-color: var(--pw-warn);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
    }
    .mbtn[data-mode='disconnected'][aria-pressed='true'] {
      border-color: var(--pw-error);
      background: var(--pw-error);
      color: var(--pw-on-error);
    }
    .mbtn[aria-disabled='true'] {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .mbtn:focus-visible {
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
      .mbtn {
        min-block-size: 36px;
        padding-inline: 11px;
      }
    }
    @media (forced-colors: active) {
      .panel,
      .row,
      .peer,
      .kind-badge,
      .badge,
      .eff,
      .modes {
        border-color: CanvasText;
      }
      .mbtn[aria-pressed='true'] {
        border-color: Highlight;
        background: Highlight;
        color: HighlightText;
      }
      .mbtn[aria-disabled='true'] {
        color: GrayText;
      }
    }
  `,
})
export class BusGates {
  private readonly front = inject(GUI_FRONT);
  private readonly variables = inject(EcuVariables);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly visibility = inject(Visibility);
  private readonly destroyRef = inject(DestroyRef);
  private readonly eager = inject(EAGER_VARIABLE_WATCH);

  readonly gates = input.required<readonly BusGateNetwork[]>();
  readonly compact = input(false);
  readonly showPeer = input(false);
  /** Optional explicit `<network> -> <kind>` map; defaults to active check's `networks[]`. */
  readonly networkKinds = input<
    ReadonlyMap<string, string> | Readonly<Record<string, string>> | null
  >(null);

  protected readonly showPeerBadge = computed(
    () => this.showPeer() || new Set(this.gates().map((g) => g.peer)).size > 1,
  );

  private readonly resolvedNetworkKinds = computed<ReadonlyMap<string, string>>(() => {
    const provided = this.networkKinds();
    if (provided instanceof Map) return provided;
    const map = new Map<string, string>();
    if (provided) {
      for (const [name, kind] of Object.entries(provided)) {
        if (kind) map.set(name, kind);
      }
      return map;
    }
    for (const net of this.variables.selectedCheck()?.networks ?? []) {
      if (net.name && net.kind) map.set(net.name, net.kind);
    }
    return map;
  });

  private readonly mappedNetworks = computed(() =>
    mappedBusNetworks(this.variables.selectedCheck()),
  );

  protected readonly modes = BUS_GATE_MODES;

  private readonly visible = signal(false);
  private readonly rowIds = new Map<string, string>();
  private readonly controller = createBusGates(this.front, { gates: [], visible: false });
  private readonly snapshot = readableSignal(this.controller.state);

  protected readonly rows = computed<readonly BusGateRowView[]>(() => {
    const snap = this.snapshot();
    const networkKinds = this.resolvedNetworkKinds();
    const mapped = this.mappedNetworks();

    return snap.rows.map((row): BusGateRowView => {
      const key = busGateKey(row.gate.peer, row.gate.network);
      const id = this.idFor(key);
      const network = mapped.get(key) ?? row.gate.network;
      const networkLabel =
        network === row.gate.network ? network : `${network} (${row.gate.network})`;
      const busKind = busKindBadgeOf(networkKinds.get(network));
      const blockLine = blockLineFor(row.block, row.blockReason);
      const writeLine = writeText(row.writeStatus);
      const writeErr = isWriteError(row.writeStatus);
      const statusDisplay = statusDisplayOf(row.state, row.block);

      const describedIds: string[] = [];
      if (row.state.overriddenByEcu) describedIds.push(`${id}-override`);
      if (blockLine.text) describedIds.push(`${id}-block`);
      if (writeLine.text) describedIds.push(`${id}-write`);

      return {
        key,
        id,
        gate: row.gate,
        target: row.target,
        // A press on a stale render must never match, even after this button redraws.
        actionContext: () =>
          row.target && this.controller.isTargetCurrent(row.target) ? row.target : {},
        networkLabel,
        busKind,
        state: row.state,
        statusKind: statusDisplay.kind,
        statusMark: statusDisplay.mark,
        statusLabel: statusDisplay.label,
        pressedMode: row.pressedMode,
        disabled: row.disabled,
        busy: row.busy,
        blockLine,
        writeLine,
        isWriteError: writeErr,
        describedBy: describedIds.join(' '),
        groupLabel: $localize`:@@busGateGroupLabel:${row.gate.peer}:peer: ${networkLabel}:network: のバスゲート`,
        effectiveTxText: effectiveTextOf('TX', row.state.effectiveTx),
        effectiveRxText: effectiveTextOf('RX', row.state.effectiveRx),
        effectiveTxData: effectiveDataOf(row.state.effectiveTx),
        effectiveRxData: effectiveDataOf(row.state.effectiveRx),
      };
    });
  });

  constructor() {
    this.destroyRef.onDestroy(() => this.controller.close());

    this.destroyRef.onDestroy(
      this.visibility.observe(this.host.nativeElement, (shown) => {
        this.visible.set(shown);
        this.controller.setVisible(this.eager() || shown);
      }),
    );

    effect(() => {
      const gates = this.gates();
      const shown = this.eager() || this.visible();
      untracked(() => {
        this.controller.setGates(gates);
        this.controller.setVisible(shown);
      });
    });
  }

  protected modeLabel(mode: BusGateTargetMode): string {
    return MODE_LABELS[mode];
  }

  protected modeButtonLabel(mode: BusGateTargetMode, row: BusGateRowView): string {
    const label = MODE_LABELS[mode];
    return $localize`:@@busGateModeButtonAria:${label}:mode:（${row.gate.peer}:peer: ${row.networkLabel}:network:）`;
  }

  protected selectMode(row: BusGateRowView, targetMode: BusGateTargetMode): void {
    this.controller.selectMode(row.gate.peer, row.gate.network, targetMode, { pin: row.target });
  }

  private idFor(key: string): string {
    let existing = this.rowIds.get(key);
    if (!existing) {
      existing = `bus-gate-${nextBusGateRowId++}`;
      this.rowIds.set(key, existing);
    }
    return existing;
  }
}
