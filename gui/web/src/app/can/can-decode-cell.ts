import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { CanRowDecodeSummary, CanRowDecodedSignalSummary } from '@vehicle-sil/gui-client';

function formatSummaryPhysical(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return String(value);
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toFixed(1);
  if (abs >= 10) return value.toFixed(2);
  return Number(value.toPrecision(4)).toString();
}

function formatSignalDisplay(sig: CanRowDecodedSignalSummary): {
  text: string;
  abnormal: boolean;
} {
  switch (sig.state) {
    case 'error':
      return { text: 'ERR', abnormal: true };
    case 'out_of_range':
      return { text: 'OOR', abnormal: true };
    case 'undefined':
      return { text: 'UNDEF', abnormal: true };
    case 'not_available':
      return { text: 'N/A', abnormal: false };
    case 'special':
      return { text: sig.label || 'SPEC', abnormal: false };
    case 'valid': {
      const valueText =
        sig.exact ??
        (sig.physical !== null ? formatSummaryPhysical(sig.physical) : (sig.label ?? '—'));
      const withUnit = sig.unit ? `${valueText} ${sig.unit}` : valueText;
      if ((sig.exact !== undefined && sig.exact !== null) || sig.physical !== null) {
        if (sig.label) {
          return { text: `${withUnit} (${sig.label})`, abnormal: false };
        }
      }
      return { text: withUnit, abnormal: false };
    }
  }
}

/**
 * Compact inline CAN/J1939 row decode summary cell rendered inside `/can` Trace and Latest tables.
 * Preserves fixed 28px row height (`CdkVirtualScrollViewport`) with `tabular-nums` alignment
 * and explicit non-decoded status pills (`transfer_incomplete`, `payload_too_short`, `rtr_frame`).
 */
@Component({
  selector: 'app-can-decode-cell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (summary(); as s) {
      <div class="decode-inline" [title]="tooltipText()">
        @if (s.message_name; as msgName) {
          <span class="pill msg-pill" data-testid="can-row-decode-msg" lang="en">{{
            msgName
          }}</span>
        }
        @if (s.status !== 'decoded') {
          <span
            class="pill status-pill"
            data-testid="can-row-decode-status"
            [attr.data-decode-status]="s.status"
          >
            @switch (s.status) {
              @case ('transfer_incomplete') {
                <ng-container i18n="@@canDecodeTpIncomplete">TP未完了</ng-container>
              }
              @case ('payload_too_short') {
                <ng-container i18n="@@canDecodeShort">DLC不足</ng-container>
              }
              @case ('rtr_frame') {
                <ng-container>{{ 'RTR' }}</ng-container>
              }
            }
          </span>
        } @else {
          @if (s.error_count > 0) {
            <span class="pill err-badge" data-testid="can-row-decode-errors"
              >!{{ s.error_count }}</span
            >
          }
          @if (signalViews().length > 0) {
            <span class="sig-strip">
              @for (sig of signalViews(); track sig.name) {
                <span
                  class="sig-chip"
                  data-testid="can-row-decode-sig"
                  [attr.data-signal-state]="sig.state"
                  [class.is-abnormal]="sig.abnormal"
                  [class.is-muted]="sig.state === 'not_available'"
                >
                  <span class="sig-name" lang="en">{{ sig.name }}</span>
                  <span class="sig-val pw-mono tabnum" lang="en">{{ sig.valueText }}</span>
                </span>
              }
            </span>
          }
          @if (overflowCount() > 0) {
            <span class="pill more-badge" data-testid="can-row-decode-more"
              >+{{ overflowCount() }}</span
            >
          }
        }
      </div>
    } @else {
      <span class="muted" data-testid="can-row-decode-empty">—</span>
    }
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
      max-inline-size: 460px;
    }

    .decode-inline {
      display: flex;
      align-items: center;
      gap: 4px;
      min-inline-size: 0;
      max-inline-size: 100%;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      border-radius: var(--mat-sys-corner-extra-small);
      font-family: var(--app-font-mono);
      padding: 1px 5px;
      font-size: 11px;
      line-height: 1.3;
      flex-shrink: 0;
    }

    .msg-pill {
      background: var(--mat-sys-surface-container-high);
      font-weight: 600;
      flex-shrink: 0;
    }

    .status-pill,
    .err-badge {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
      font-weight: 700;
      flex-shrink: 0;
    }

    .more-badge {
      background: var(--mat-sys-secondary-container);
      color: var(--mat-sys-on-secondary-container);
      font-weight: 600;
      flex-shrink: 0;
    }

    .sig-strip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      min-inline-size: 0;
      flex: 0 1 auto;
      overflow: hidden;
    }

    .sig-chip {
      display: inline-flex;
      align-items: baseline;
      gap: 3px;
      padding: 0 4px;
      border-radius: 4px;
      background: var(--mat-sys-surface-container-low);
      flex-shrink: 0;
    }

    .sig-chip.is-abnormal {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
      font-weight: 600;
    }

    .sig-chip.is-muted {
      color: var(--mat-sys-on-surface-variant);
    }

    .sig-name {
      display: inline-block;
      max-inline-size: 11ch;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--mat-sys-on-surface-variant);
      font-size: 11px;
    }

    .sig-chip.is-abnormal .sig-name {
      color: inherit;
      opacity: 0.9;
    }

    .tabnum {
      font-variant-numeric: tabular-nums;
      font-size: 11px;
    }

    .muted {
      color: var(--mat-sys-on-surface-variant);
    }
  `,
})
export class CanDecodeCell {
  readonly summary = input<CanRowDecodeSummary | null>(null);

  protected readonly signalViews = computed(() => {
    const s = this.summary();
    if (!s || s.status !== 'decoded') return [];
    return s.signals.map((sig) => {
      const formatted = formatSignalDisplay(sig);
      return {
        name: sig.name,
        state: sig.state,
        valueText: formatted.text,
        abnormal: formatted.abnormal,
      };
    });
  });

  protected readonly overflowCount = computed(() => {
    const s = this.summary();
    if (!s || s.status !== 'decoded') return 0;
    return Math.max(0, s.total_signals - s.signals.length);
  });

  protected readonly tooltipText = computed(() => {
    const s = this.summary();
    if (!s) return '';
    const head = s.message_name ? `${s.message_name}: ` : '';
    if (s.status !== 'decoded') return `${head}${s.status}`;
    const sigs = this.signalViews()
      .map((v) => `${v.name}=${v.valueText}`)
      .join(' | ');
    const more = this.overflowCount() > 0 ? ` (+${this.overflowCount()})` : '';
    const err = s.error_count > 0 ? ` [!${s.error_count}]` : '';
    return `${head}${sigs}${more}${err}`;
  });
}
