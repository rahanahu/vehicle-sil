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
import type {
  FrontStatus,
  Link,
  Reason,
  RunState,
  VariableRef,
  WriteStatus,
  WriteTargetRef,
} from '@vehicle-sil/gui-client';
import {
  BUS_GATE_MODES,
  busGateWritesForMode,
  computeBusGateState,
  ECU_CONNECTED_VARIABLE,
  type BusGateMode,
  type BusGateNetwork,
  type BusGateState,
  type BusGateTargetMode,
} from '@vehicle-sil/gui-client/ui';
import {
  isWriteError,
  launcherAnswer,
  WriteError,
  type QueuedOperation,
  type SessionView,
  type VariablesStatus,
  type VariableWatch,
  type WatchValues,
} from '@vehicle-sil/gui-client/low';
import { EcuVariables } from '../core/session/ecu-variables';
import { GUI_CLIENT, GUI_FRONT, readableSignal } from '../core/session/gui-client';
import { RunAction } from '../core/session/run-action';
import { ServerConnection } from '../core/session/server-connection';
import { CONNECTING_TEXT, REJECTED_TEXT } from './control-labels';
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

type BusGateStatusKind = 'ecu-disconnected' | BusGateMode;

interface PendingWrite {
  readonly token: number;
  readonly mode: BusGateTargetMode;
}

interface WriteOwner {
  readonly instance: string;
  readonly runId: string;
  readonly target: WriteTargetRef;
}

interface RowWriteState {
  readonly owner: WriteOwner;
  readonly sending: PendingWrite | null;
  readonly queued: readonly PendingWrite[];
  readonly shownToken: number;
  readonly status: WriteStatus;
}

interface BusGateRowView {
  readonly owner: WriteOwner | null;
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

const RUN_STOP_STATES = new Set<RunState>(['none', 'starting', 'ended', 'crashed']);
const OFFLINE_LINKS = new Set<Link>(['offline', 'rejected', 'incompatible']);
const ACTIVE_VAR_STATUSES = new Set<VariablesStatus>(['connecting', 'ready']);
const EMPTY_REASON_LINE: ReasonLine = { text: '', english: false };

function pendingModeOf(write: RowWriteState | undefined): BusGateTargetMode | null {
  if (!write) return null;
  return write.sending?.mode ?? write.queued[write.queued.length - 1]?.mode ?? null;
}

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
    if (error.kind === 'failed') {
      return { kind: error.kind, message: error.message, code: error.code, phase: error.phase };
    }
    return { kind: error.kind, message: error.message, code: error.code };
  }
  return {
    kind: 'failed',
    message: error instanceof Error ? error.message : String(error),
    code: null,
    phase: 'unknown',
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
  private readonly client = inject(GUI_CLIENT);
  private readonly variables = inject(EcuVariables);
  private readonly server = inject(ServerConnection);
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

  // The check records executable ("from") → simulation ("name") mappings per participant.
  // A live-only peer has no such metadata. Never infer its bus from another peer or bus kind.
  private readonly mappedNetworks = computed(() => {
    const names = new Map<string, string>();
    for (const participant of this.variables.selectedCheck()?.participants ?? []) {
      const entries = participant.raw?.['network_map'];
      if (!participant.name || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry?.from === 'string' && typeof entry.name === 'string' && entry.name) {
          names.set(rowKeyOf(participant.name, entry.from), entry.name);
        }
      }
    }
    return names;
  });

  protected readonly modes = BUS_GATE_MODES;

  private readonly frontStatus = readableSignal(this.front.status);
  private readonly visible = signal(false);
  private readonly latestValues = signal<WatchValues | null>(null);
  private readonly rowWrites = signal<ReadonlyMap<string, RowWriteState>>(new Map());
  private readonly rowIds = new Map<string, string>();

  private currentGates: readonly BusGateNetwork[] = [];
  private activeWatch: VariableWatch | null = null;
  private stopWatchSub: (() => void) | null = null;
  private activeWatchKey = '';
  private watchNeedsSeed = false;
  private staleWatchValues: WatchValues | null = null;
  private boundaryGen = 0;
  private nextToken = 0;
  private lastBoundaryKey: string | null = null;
  private alive = true;

  // Object identity lasts only for an uninterrupted binding, including between renders.
  private readonly owners = new Map<string, WriteOwner>();

  private writeOwner(peer: string): WriteOwner | null {
    const run = this.client.session.currentTarget();
    const target = this.variables.peerTarget(peer);
    if (!run || !target) return null;
    const owner = this.owners.get(peer);
    if (
      owner?.instance === run.instance &&
      owner.runId === run.run_id &&
      owner.target.incarnation === target.incarnation &&
      owner.target.connection_id === target.connection_id
    ) {
      return owner;
    }
    const next = { instance: run.instance, runId: run.run_id, target };
    this.owners.set(peer, next);
    return next;
  }

  /** Live values may be displayed only while synced online and the variable API is ready. */
  private readonly isDisplayLive = computed(() =>
    this.isLiveNow(this.frontStatus(), this.variables.status(), this.server.session()),
  );

  protected readonly rows = computed<readonly BusGateRowView[]>(() => {
    const live = this.isDisplayLive();
    const values = live ? this.latestValues() : null;
    const writes = this.rowWrites();
    const status = this.frontStatus();
    const varsStatus = this.variables.status();
    const session = this.server.session();
    const launcher = launcherAnswer(session?.launcherState ?? null, 'write');
    const networkKinds = this.resolvedNetworkKinds();

    return this.gates().map((gate): BusGateRowView => {
      const key = rowKeyOf(gate.peer, gate.network);
      const id = this.idFor(key);
      const network = this.mappedNetworks().get(key) ?? gate.network;
      const networkLabel = network === gate.network ? network : `${network} (${gate.network})`;
      const busKind = busKindBadgeOf(networkKinds.get(network));
      const ecuConnected = gate.hasEcuConnected
        ? readBoolValue(values, gate.peer, ECU_CONNECTED_VARIABLE)
        : true;
      const busConnected = readBoolValue(values, gate.peer, gate.connected);
      const busTx = readBoolValue(values, gate.peer, gate.tx);
      const busRx = readBoolValue(values, gate.peer, gate.rx);
      const state = computeBusGateState(ecuConnected, busConnected, busTx, busRx);

      const owner = this.writeOwner(gate.peer);
      const previous = writes.get(key);
      const writeState = previous?.owner === owner ? previous : undefined;
      const busy = writeState?.sending != null;
      const block = this.blockLineFor(gate, status, varsStatus, session, launcher.reason);
      const blockLine = block ?? EMPTY_REASON_LINE;
      const writeStatus: WriteStatus = writeState?.status ?? { kind: 'idle' };
      const writeLine = writeText(writeStatus);
      const writeErr = isWriteError(writeStatus);
      const statusDisplay = statusDisplayOf(state);
      const pressedMode: BusGateMode = pendingModeOf(writeState) ?? state.mode;

      const describedIds: string[] = [];
      if (state.overriddenByEcu) describedIds.push(`${id}-override`);
      if (blockLine.text) describedIds.push(`${id}-block`);
      if (writeLine.text) describedIds.push(`${id}-write`);

      return {
        key,
        id,
        gate,
        owner,
        // A press on a stale render must never match, even after this button redraws.
        actionContext: () => (owner && owner === this.writeOwner(gate.peer) ? owner : {}),
        networkLabel,
        busKind,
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
        groupLabel: $localize`:@@busGateGroupLabel:${gate.peer}:peer: ${networkLabel}:network: のバスゲート`,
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
      this.visibility.observe(this.host.nativeElement, (shown) => {
        this.visible.set(shown);
        this.syncLiveState();
      }),
    );

    // Keep boundary resets and watch lifecycle synchronous with link / run / variable transitions.
    this.destroyRef.onDestroy(this.front.status.subscribe(() => this.syncLiveState()));
    this.destroyRef.onDestroy(
      this.client.variables.state.subscribe(() => {
        // Observe A → B → A even if Angular coalesces both updates into a single render.
        for (const peer of this.owners.keys()) {
          if (!this.writeOwner(peer)) this.owners.delete(peer);
        }
        this.syncLiveState();
      }),
    );
    this.destroyRef.onDestroy(this.client.session.session.subscribe(() => this.syncLiveState()));

    // Reevaluate off-screen watches when a peer joins or leaves the catalog.
    effect(() => {
      this.currentGates = this.gates();
      this.eager();
      untracked(() => this.syncLiveState());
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
    if (!this.alive) return;
    this.syncLiveState();
    const gate = this.gates().find((g) => rowKeyOf(g.peer, g.network) === row.key);
    const { owner } = row;
    if (!gate || !owner || row.actionContext() !== owner) return;

    const status = this.front.status.get();
    const varsState = this.client.variables.state.get();
    const session = this.client.session.session.get();
    const launcher = launcherAnswer(session?.launcherState ?? null, 'write');
    if (this.blockLineFor(gate, status, varsState.status, session, launcher.reason) !== null) {
      return;
    }

    const previous = this.rowWrites().get(row.key);
    const currentWrite = previous?.owner === owner ? previous : undefined;
    if (currentWrite?.sending) return;

    const writes = busGateWritesForMode(gate.network, targetMode);
    const pendingMode = pendingModeOf(currentWrite);
    if (pendingMode !== null) {
      if (pendingMode === targetMode) return;
    } else {
      const values = this.isLiveNow(status, varsState.status, session) ? this.latestValues() : null;
      const curConnected = readBoolValue(values, gate.peer, gate.connected);
      const curTx = readBoolValue(values, gate.peer, gate.tx);
      const curRx = readBoolValue(values, gate.peer, gate.rx);
      if (
        gate.connected !== null &&
        gate.tx !== null &&
        gate.rx !== null &&
        curConnected === writes[gate.connected] &&
        curTx === writes[gate.tx] &&
        curRx === writes[gate.rx]
      ) {
        return;
      }
    }

    const token = ++this.nextToken;
    const gen = this.boundaryGen;
    this.mutateRowWrite(row.key, owner, (existing) => ({
      owner,
      sending: { token, mode: targetMode },
      queued: existing?.queued ?? [],
      shownToken: token,
      status: { kind: 'sending', value: targetMode },
    }));
    if (!this.alive || gen !== this.boundaryGen) return;

    void this.dispatchBatchWrite(row.key, owner, gate.peer, writes, targetMode, token, gen);
  }

  private async dispatchBatchWrite(
    key: string,
    owner: WriteOwner,
    peer: string,
    writes: Record<string, boolean>,
    targetMode: BusGateTargetMode,
    token: number,
    gen: number,
  ): Promise<void> {
    let queuedOp: QueuedOperation;
    try {
      queuedOp = await this.client.variables.enqueue(
        { [peer]: writes },
        { instance: owner.instance, targets: { [peer]: owner.target } },
      );
    } catch (error: unknown) {
      if (!this.alive || gen !== this.boundaryGen) return;
      this.mutateRowWrite(key, owner, (existing) =>
        existing
          ? {
              ...existing,
              sending: existing.sending?.token === token ? null : existing.sending,
              status: existing.shownToken === token ? writeStatusFromError(error) : existing.status,
            }
          : existing,
      );
      return;
    }
    if (!this.alive || gen !== this.boundaryGen) return;
    this.mutateRowWrite(key, owner, (existing) =>
      existing
        ? {
            ...existing,
            sending: existing.sending?.token === token ? null : existing.sending,
            queued: [...existing.queued, { token, mode: targetMode }],
            status:
              existing.shownToken === token
                ? { kind: 'queued', seq: queuedOp.seq, value: targetMode }
                : existing.status,
          }
        : existing,
    );

    let finalStatus: WriteStatus;
    try {
      const operation = await queuedOp.applied();
      const peerResult = Object.hasOwn(operation.peers, peer) ? operation.peers[peer] : undefined;
      finalStatus = { kind: 'applied', at_ms: peerResult?.applied_at_ms ?? null };
    } catch (error: unknown) {
      finalStatus = writeStatusFromError(error);
    }
    if (!this.alive || gen !== this.boundaryGen) return;
    this.mutateRowWrite(key, owner, (existing) =>
      existing
        ? {
            ...existing,
            queued: existing.queued.filter((item) => item.token !== token),
            status: existing.shownToken === token ? finalStatus : existing.status,
          }
        : existing,
    );
  }

  private isLiveNow(
    status: FrontStatus,
    varsStatus: VariablesStatus,
    session: SessionView | null,
  ): boolean {
    if (status.link !== 'online') return false;
    if (RUN_STOP_STATES.has(status.run)) return false;
    if (session?.state === 'ended' || session?.state === 'crashed') return false;
    return varsStatus === 'ready';
  }

  private blockLineFor(
    gate: BusGateNetwork,
    status: FrontStatus,
    varsStatus: VariablesStatus,
    session: SessionView | null,
    launcherReason: Reason | null,
  ): ReasonLine | null {
    if (status.link === 'rejected') {
      return { text: REJECTED_TEXT, english: false };
    }
    if (status.link === 'incompatible') {
      return status.problem
        ? { text: status.problem.message, english: true }
        : blockText('disconnected', null);
    }
    if (status.link === 'offline') return blockText('disconnected', null);
    if (status.link === 'connecting') return { text: CONNECTING_TEXT, english: false };
    if (
      varsStatus === 'ended' ||
      status.run === 'ended' ||
      status.run === 'crashed' ||
      session?.state === 'ended' ||
      session?.state === 'crashed'
    ) {
      return blockText('ended', null);
    }
    if (varsStatus !== 'ready' || status.run === 'none' || status.run === 'starting') {
      return blockText('not-ready', null);
    }
    if (!gate.writable) return blockText('read-only', null);
    if (!gate.peerConnected || !this.variables.peerConnected(gate.peer)) {
      return blockText('peer-disconnected', null);
    }
    if (launcherReason !== null) return blockText('launcher', launcherReason);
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

  private mutateRowWrite(
    key: string,
    owner: WriteOwner,
    update: (existing: RowWriteState | undefined) => RowWriteState | undefined,
  ): void {
    this.rowWrites.update((current) => {
      const previous = current.get(key);
      const existing = previous?.owner === owner ? previous : undefined;
      const next = update(existing);
      if (next === existing || next === undefined) return current;
      const map = new Map(current);
      map.set(key, next);
      return map;
    });
  }

  private syncLiveState(): void {
    if (!this.alive) return;
    const status = this.front.status.get();
    const varsState = this.client.variables.state.get();
    const session = this.client.session.session.get();
    const live = this.isLiveNow(status, varsState.status, session);
    const instance = this.client.session.currentTarget()?.instance ?? '';
    const sessionId = varsState.run_id ?? session?.id ?? '';
    const activeBucket =
      OFFLINE_LINKS.has(status.link) ||
      RUN_STOP_STATES.has(status.run) ||
      !ACTIVE_VAR_STATUSES.has(varsState.status) ||
      session?.state === 'ended' ||
      session?.state === 'crashed'
        ? 'inactive'
        : 'active';
    const nextKey = `${instance}\u0000${sessionId}\u0000${activeBucket}`;
    if (this.lastBoundaryKey === null) {
      this.lastBoundaryKey = nextKey;
    } else if (nextKey !== this.lastBoundaryKey) {
      this.lastBoundaryKey = nextKey;
      this.resetState(live);
    }
    const shouldWatch = (this.eager() || this.visible()) && live && this.currentGates.length > 0;
    this.syncWatch(this.currentGates, shouldWatch);
  }

  private resetState(live: boolean): void {
    const prevValues = this.latestValues();
    if (prevValues !== null) this.staleWatchValues = prevValues;
    this.boundaryGen += 1;
    this.owners.clear();
    this.rowWrites.set(new Map());
    this.latestValues.set(null);
    this.watchNeedsSeed = live;
  }

  private syncWatch(gates: readonly BusGateNetwork[], shouldWatch: boolean): void {
    if (!shouldWatch || gates.length === 0) {
      this.closeWatch();
      return;
    }
    const refs = watchRefsFor(gates);
    const nextKey = watchKeyOf(refs);
    if (nextKey === this.activeWatchKey && this.activeWatch !== null) {
      if (this.watchNeedsSeed) {
        this.watchNeedsSeed = false;
        const current = this.activeWatch.values.get();
        if (current !== this.staleWatchValues) {
          this.staleWatchValues = null;
          this.latestValues.set(current);
        }
      }
      return;
    }
    this.closeWatch();
    this.activeWatchKey = nextKey;
    const watch = this.client.variables.watch(refs);
    this.activeWatch = watch;
    this.latestValues.set(watch.values.get());
    this.stopWatchSub = watch.values.subscribe((vals) => {
      if (!this.alive) return;
      this.watchNeedsSeed = false;
      this.staleWatchValues = null;
      this.latestValues.set(vals);
    });
  }

  private closeWatch(): void {
    this.stopWatchSub?.();
    this.stopWatchSub = null;
    this.activeWatch?.close();
    this.activeWatch = null;
    this.activeWatchKey = '';
    this.watchNeedsSeed = false;
    this.staleWatchValues = null;
    this.latestValues.set(null);
  }
}
