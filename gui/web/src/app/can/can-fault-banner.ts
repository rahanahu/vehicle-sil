import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { CanReplayFault } from './can-replay';

function formatTimeMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}

/**
 * `/can` リプレイ時の通信障害クイックジャンプチップおよび有効障害・タップ非対称性警告バナー。
 */
@Component({
  selector: 'app-can-fault-banner',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (faults().length > 0) {
      <div
        class="fault-chips"
        role="group"
        aria-label="注入された通信障害へ移動"
        i18n-aria-label="@@canFaultChipsAria"
        data-testid="can-replay-fault-chips"
      >
        <span class="fault-chips-label" i18n="@@canFaultChipsLabel">通信障害:</span>
        @for (fault of faults(); track $index) {
          <button
            type="button"
            class="fault-chip"
            data-testid="can-fault-chip"
            [attr.data-fault-index]="fault.index"
            [attr.data-applied]="fault.applied ? 'true' : 'false'"
            [attr.aria-pressed]="activeFaultSet().has(fault)"
            (click)="jumpToFault.emit(fault)"
          >
            <span class="pw-mono">#{{ fault.index + 1 }}</span>
            @if (networkKindBadge(fault.networkKind); as kindBadge) {
              <span
                class="pill kind-pill"
                lang="en"
                data-testid="can-fault-network-kind"
                [attr.data-network-kind]="fault.networkKind"
                >{{ kindBadge }}</span
              >
            }
            <span lang="en">{{ fault.network }}</span>
            <span lang="en">{{ targetText(fault) }}</span>
            <span class="pill dir-pill" [attr.data-direction]="fault.direction">{{
              fault.direction
            }}</span>
            <span class="pw-mono chip-window">{{ chipWindow(fault) }}</span>
          </button>
        }
      </div>
    }

    @if (activeFaults().length > 0) {
      <section
        class="fault-banner"
        [class.has-asymmetry]="effectiveTapAsymmetry()"
        role="status"
        data-testid="can-fault-banner"
        [attr.data-tap-asymmetry]="effectiveTapAsymmetry() ? 'true' : 'false'"
      >
        <div class="head">
          <span class="mark" aria-hidden="true">⚠</span>
          <strong i18n="@@canActiveFaultsHeading"
            >時刻 {{ formatTime(cursorAtMs()) }} ms で通信障害が有効です（{{
              activeFaults().length
            }}
            件）</strong
          >
        </div>
        @if (effectiveTapAsymmetry()) {
          <p
            class="asymmetry-note"
            data-testid="can-tap-asymmetry-warning"
            i18n="@@canTapAsymmetryWarning"
          >
            <strong>観測点の非対称性（Bus Observer View）:</strong>
            <code>can_frames[]</code> は仮想バス上のタップ点で記録された観測ビューです。RX 遮断や
            ECU
            ゲート遮断が有効な区間では、他ノードが送信したフレームがここに表示されていても、遮断対象の
            ECU には到達していない場合があります。
          </p>
        }
        <ul class="detail-list" data-testid="can-active-fault-list">
          @for (fault of activeFaults(); track $index) {
            <li
              class="detail-item"
              data-testid="can-active-fault-item"
              [attr.data-fault-index]="fault.index"
              [attr.data-placement]="fault.placement"
              [attr.data-direction]="fault.direction"
              [attr.data-network-kind]="fault.networkKind"
            >
              <span class="pill meta-pill">{{ placementLabel(fault.placement) }}</span>
              @if (networkKindBadge(fault.networkKind); as kindBadge) {
                <span
                  class="pill kind-pill"
                  lang="en"
                  data-testid="can-fault-network-kind"
                  [attr.data-network-kind]="fault.networkKind"
                  >{{ kindBadge }}</span
                >
              }
              <span class="pw-mono" lang="en" data-testid="can-fault-network">{{
                fault.network
              }}</span>
              <span class="pw-mono" lang="en" data-testid="can-fault-target">{{
                targetText(fault)
              }}</span>
              <span class="pill dir-pill" [attr.data-direction]="fault.direction">{{
                directionLabel(fault.direction)
              }}</span>
              <span class="pw-mono" data-testid="can-fault-window">{{ windowText(fault) }}</span>
              <span class="pw-mono drops" data-testid="can-fault-drops" i18n="@@canFaultDropCounts"
                >TX キャンセル: {{ dropCountText(fault.dropCounts.txCanceled) }} / RX 抑止:
                {{ dropCountText(fault.dropCounts.rxSuppressed) }}</span
              >
            </li>
          }
        </ul>
      </section>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--app-space-2);
      margin-block-end: var(--app-space-2);
    }

    :host:empty {
      display: none;
    }

    .fault-chips {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border: 1px solid var(--pw-border);
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-surface-2);
    }

    .fault-chips-label {
      font: var(--mat-sys-body-small);
      font-weight: 600;
      color: var(--pw-text-muted);
      white-space: nowrap;
    }

    .fault-chip {
      appearance: none;
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      min-inline-size: 24px;
      min-block-size: 26px;
      padding: 2px 8px;
      border: 1px solid var(--pw-border);
      border-radius: 5px;
      background: var(--pw-surface);
      color: var(--pw-text);
      font: inherit;
      font-size: 0.75rem;
      font-weight: 500;
      cursor: pointer;
    }

    .fault-chip[data-applied='false'] {
      border-style: dashed;
      opacity: 0.8;
    }

    .fault-chip[aria-pressed='true'] {
      border-color: var(--pw-warn);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
      font-weight: 600;
    }

    .fault-chip:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 2px;
    }

    @media (hover: hover) {
      .fault-chip:hover:not([aria-pressed='true']) {
        background: var(--pw-surface-muted);
      }
    }

    .chip-window {
      color: var(--pw-text-muted);
      font-size: 0.72rem;
    }

    .fault-chip[aria-pressed='true'] .chip-window {
      color: inherit;
    }

    .fault-banner {
      padding: var(--app-space-2) var(--app-space-3);
      border: 1px solid var(--pw-warn-border);
      border-inline-start: 4px solid var(--pw-warn);
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
      overflow-wrap: anywhere;
    }

    .fault-banner.has-asymmetry {
      border-color: var(--pw-warn);
    }

    .head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }

    .mark {
      font-weight: 700;
    }

    .asymmetry-note {
      margin: var(--app-space-2) 0 0;
      padding: 6px 10px;
      border: 1px solid var(--pw-warn-border);
      border-radius: var(--mat-sys-corner-extra-small);
      background: color-mix(in oklab, var(--pw-surface) 65%, var(--pw-warn-soft));
      color: var(--pw-warn-ink);
      font: var(--mat-sys-body-small);
      line-height: 1.45;
    }

    .asymmetry-note strong {
      margin-inline-end: 4px;
    }

    .detail-list {
      display: grid;
      gap: 4px;
      margin: var(--app-space-2) 0 0;
      padding: 0;
      list-style: none;
    }

    .detail-item {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
      font: var(--mat-sys-body-small);
    }

    .pill {
      font-family: var(--app-font-mono);
      padding: 1px 6px;
      border: 1px solid var(--pw-border);
      border-radius: var(--mat-sys-corner-extra-small);
      font-size: 11px;
      font-weight: 600;
      background: var(--pw-surface);
      color: var(--pw-text);
    }

    .dir-pill[data-direction='rx'],
    .dir-pill[data-direction='both'] {
      border-color: var(--pw-warn-border);
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
    }

    .drops {
      font-size: 0.75rem;
    }

    @media (forced-colors: active) {
      .fault-chips,
      .fault-banner,
      .asymmetry-note,
      .fault-chip,
      .pill {
        border: 1px solid CanvasText;
      }

      .fault-chip[aria-pressed='true'] {
        border-color: Highlight;
        background: Highlight;
        color: HighlightText;
      }
    }
  `,
})
export class CanFaultBanner {
  readonly faults = input<readonly CanReplayFault[]>([]);
  readonly activeFaults = input<readonly CanReplayFault[]>([]);
  readonly cursorAtMs = input<number | null>(null);
  readonly tapAsymmetry = input(false);
  readonly jumpToFault = output<CanReplayFault>();

  protected readonly formatTime = formatTimeMs;
  protected readonly activeFaultSet = computed<ReadonlySet<CanReplayFault>>(
    () => new Set(this.activeFaults()),
  );
  protected readonly effectiveTapAsymmetry = computed<boolean>(
    () =>
      this.tapAsymmetry() &&
      this.activeFaults().some(
        (fault) => fault.networkKind === 'can' || fault.networkKind === null,
      ),
  );

  protected networkKindBadge(kind: CanReplayFault['networkKind']): string | null {
    switch (kind) {
      case 'can':
        return 'CAN';
      case 'lin':
        return 'LIN';
      case 'ethernet':
        return 'ETH';
      default:
        return null;
    }
  }

  protected placementLabel(placement: string): string {
    switch (placement) {
      case 'ecu_gate':
        return $localize`:@@canFaultPlacementEcuGate:ECU ゲート (ecu_gate)`;
      case 'can_bus_simulator':
        return $localize`:@@canFaultPlacementBusSim:バスシミュレーター (can_bus_simulator)`;
      default:
        return placement || '—';
    }
  }

  protected directionLabel(direction: string): string {
    switch (direction) {
      case 'rx':
        return $localize`:@@canFaultDirectionRx:RX 遮断 (rx)`;
      case 'tx':
        return $localize`:@@canFaultDirectionTx:TX 遮断 (tx)`;
      case 'both':
        return $localize`:@@canFaultDirectionBoth:送受信遮断 (both)`;
      default:
        return direction || '—';
    }
  }

  protected dropCountText(value: number | null): string {
    return value === null ? $localize`:@@canFaultDropUnmeasured:未計測` : String(value);
  }

  protected targetText(fault: CanReplayFault): string {
    if (fault.participant && fault.controller) {
      return `${fault.participant} / ${fault.controller}`;
    }
    return fault.participant || fault.controller || '—';
  }

  protected windowText(fault: CanReplayFault): string {
    if (fault.applied && fault.effectiveStartMs !== null && fault.effectiveEndMs !== null) {
      const start = formatTimeMs(fault.effectiveStartMs);
      if (fault.effectiveStartMs === fault.effectiveEndMs) {
        return `${start} ms`;
      }
      return `${start}–${formatTimeMs(fault.effectiveEndMs)} ms`;
    }
    const reqStart = formatTimeMs(fault.requestedStartMs);
    return $localize`:@@canFaultUnappliedWindow:未適用（要求: ${reqStart}:start: ms）`;
  }

  protected chipWindow(fault: CanReplayFault): string {
    const compactMs = (n: number) =>
      Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)));
    if (fault.applied && fault.effectiveStartMs !== null && fault.effectiveEndMs !== null) {
      return fault.effectiveStartMs === fault.effectiveEndMs
        ? `${compactMs(fault.effectiveStartMs)} ms`
        : `${compactMs(fault.effectiveStartMs)}–${compactMs(fault.effectiveEndMs)} ms`;
    }
    const req = compactMs(fault.requestedStartMs);
    return $localize`:@@canFaultChipUnapplied:${req}:start: ms (未適用)`;
  }
}
