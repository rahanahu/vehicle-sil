import { ChangeDetectionStrategy, Component, input, model, output } from '@angular/core';
import { BusConnection } from '../widgets/bus-connection';
import { BusGates } from '../widgets/bus-gates';
import { DenseObservation, DenseVariableRow } from './dense-variable-row';
import {
  DenseEcuGroup,
  WorkbenchDensity,
  WorkbenchFilter,
  WorkbenchFilterCounts,
  countDenseGroupItems,
} from './workbench-model';

interface FilterChipSpec {
  readonly id: WorkbenchFilter;
  readonly label: string;
}

const FILTER_CHIPS: readonly FilterChipSpec[] = [
  { id: 'all', label: $localize`:@@workbenchFilterAll:すべて` },
  { id: 'input', label: $localize`:@@workbenchFilterInput:入力` },
  { id: 'output', label: $localize`:@@workbenchFilterOutput:出力` },
  { id: 'pinned', label: $localize`:@@workbenchFilterPinned:★ ピン留め` },
  { id: 'changed', label: $localize`:@@workbenchFilterChanged:変更あり` },
];

/**
 * High-Density 400-IO Workbench grid view.
 * Expands naturally inside the page (no inner scrollbar), with responsive multi-column grids
 * scaled by 3-stage density (S / M / L) and filter chips (All / Input / Output / Pinned / Changed).
 */
@Component({
  selector: 'app-dense-workbench-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BusConnection, BusGates, DenseVariableRow],
  host: {
    '[attr.data-density]': 'density()',
    'data-testid': 'dense-workbench-view',
  },
  template: `
    <div
      class="filter-bar"
      role="group"
      data-testid="workbench-filter-bar"
      aria-label="変数の種別フィルター"
      i18n-aria-label="@@workbenchFilterBarLabel"
    >
      @for (chip of filterChips; track chip.id) {
        <button
          type="button"
          class="filter-chip"
          [attr.data-testid]="'workbench-filter-' + chip.id"
          [attr.aria-pressed]="filter() === chip.id"
          (click)="filter.set(chip.id)"
        >
          <span>{{ chip.label }}</span>
          <span class="chip-count pw-mono">{{ countOf(chip.id) }}</span>
        </button>
      }
      <button
        type="button"
        class="filter-chip monitoring-chip"
        data-testid="workbench-toggle-monitoring"
        [attr.aria-pressed]="showMonitoring()"
        (click)="toggleMonitoring()"
      >
        <span class="toggle-mark" aria-hidden="true">{{ showMonitoring() ? '▾' : '▸' }}</span>
        <span i18n="@@workbenchFilterMonitoring">監視変数</span>
        <span class="chip-count pw-mono">{{ counts().monitoring }}</span>
      </button>
    </div>

    @if (groups().length === 0) {
      <p class="empty" data-testid="workbench-empty">
        @switch (filter()) {
          @case ('pinned') {
            <ng-container i18n="@@workbenchEmptyPinned"
              >ピン留めされた変数はありません。</ng-container
            >
          }
          @case ('changed') {
            <ng-container i18n="@@workbenchEmptyChanged"
              >初期値から変化した変数はまだありません。</ng-container
            >
          }
          @default {
            <ng-container i18n="@@workbenchEmptyDefault">条件に合う変数はありません。</ng-container>
          }
        }
      </p>
    } @else {
      <div class="sections">
        @for (group of groups(); track group.peer) {
          <section
            class="ecu-section"
            data-testid="workbench-ecu-section"
            [attr.data-ecu]="group.peer"
          >
            <header class="ecu-head">
              <div class="ecu-title-row">
                <h2 class="ecu-title" data-testid="workbench-ecu-title">{{ group.peer }}</h2>
                <span class="ecu-count pw-mono">{{ groupCount(group) }}</span>
              </div>
              @if (group.connection; as connection) {
                <app-bus-connection [ref]="connection" />
              }
            </header>

            @if (group.busGates.length > 0) {
              <app-bus-gates [gates]="group.busGates" [compact]="true" />
            }

            @if (group.items.length > 0) {
              <div class="dense-grid" data-testid="workbench-grid">
                @for (item of group.items; track item.key) {
                  <app-dense-variable-row
                    [item]="item"
                    [pinned]="pins().has(item.key)"
                    [changed]="changed().has(item.key)"
                    (togglePin)="togglePin.emit($event)"
                    (observed)="observed.emit($event)"
                  />
                }
              </div>
            }
          </section>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
      --dense-col-min: 24rem;
      --dense-grid-gap: 6px;
      --dense-pad-y: 5px;
      --dense-pad-x: 8px;
      --dense-font-size: 0.8125rem;
      --dense-col-gap: 6px;
      --dense-slider-w: 56px;
      --dense-input-w: 5.75rem;
      --dense-bar-w: 48px;
      --dense-row-est-h: 36px;
    }

    :host([data-density='S']) {
      --dense-col-min: 20rem;
      --dense-grid-gap: 4px;
      --dense-pad-y: 3px;
      --dense-pad-x: 6px;
      --dense-font-size: 0.75rem;
      --dense-col-gap: 5px;
      --dense-slider-w: 44px;
      --dense-input-w: 5.25rem;
      --dense-bar-w: 36px;
      --dense-row-est-h: 30px;
    }

    :host([data-density='L']) {
      --dense-col-min: 29rem;
      --dense-grid-gap: 8px;
      --dense-pad-y: 9px;
      --dense-pad-x: 11px;
      --dense-font-size: 0.875rem;
      --dense-col-gap: 8px;
      --dense-slider-w: 72px;
      --dense-input-w: 6.5rem;
      --dense-bar-w: 64px;
      --dense-row-est-h: 46px;
    }

    .filter-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-block-end: var(--app-space-3);
      min-inline-size: 0;
    }

    .filter-chip {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-block-size: 26px;
      padding: 3px 9px;
      border: 1px solid var(--pw-border);
      border-radius: 5px;
      background: var(--pw-surface);
      color: var(--pw-text-muted);
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1.25;
      cursor: pointer;
      white-space: nowrap;
    }

    .filter-chip:hover {
      background: var(--pw-surface-2);
      color: var(--pw-text);
    }

    .filter-chip[aria-pressed='true'] {
      border-color: var(--pw-accent);
      background: var(--pw-accent);
      color: var(--pw-on-accent);
    }

    .filter-chip:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 2px;
    }

    .chip-count {
      font-size: 0.72rem;
      opacity: 0.85;
    }

    .monitoring-chip {
      margin-inline-start: auto;
    }

    .toggle-mark {
      font-size: 0.7rem;
      line-height: 1;
    }

    .sections {
      display: grid;
      gap: var(--app-space-4);
      min-inline-size: 0;
    }

    .ecu-section {
      display: grid;
      gap: var(--app-space-2);
      min-inline-size: 0;
      container-type: inline-size;
    }

    .ecu-section:has(app-bus-connection[data-connected='false']) {
      border-inline-start: 4px solid var(--pw-error);
      padding-inline-start: var(--app-space-3);
    }

    .ecu-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--app-space-2) var(--app-space-3);
      padding-block-end: var(--app-space-1);
      border-block-end: 1px solid var(--pw-border-subtle);
      min-inline-size: 0;
    }

    .ecu-title-row {
      display: inline-flex;
      align-items: baseline;
      gap: var(--app-space-2);
      min-inline-size: 0;
    }

    .ecu-title {
      font: var(--mat-sys-title-medium);
      font-weight: 600;
      margin: 0;
      overflow-wrap: anywhere;
    }

    .ecu-count {
      font-size: 0.75rem;
      padding: 1px 7px;
      border-radius: 4px;
      background: var(--pw-surface-muted);
      color: var(--pw-text-muted);
      font-weight: 600;
    }

    .ecu-head app-bus-connection {
      margin-block-end: 0;
    }

    .dense-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--dense-col-min)), 1fr));
      gap: var(--dense-grid-gap);
      min-inline-size: 0;
    }

    .empty {
      margin: 0 0 var(--app-space-3);
      color: var(--pw-text-muted);
    }

    @container (max-width: 380px) {
      .dense-grid {
        --dense-slider-w: 40px;
        --dense-input-w: 5rem;
        --dense-bar-w: 36px;
        --dense-pad-x: 6px;
      }
    }

    @media (forced-colors: active) {
      .filter-chip[aria-pressed='true'] {
        background: Highlight;
        color: HighlightText;
      }
    }
  `,
})
export class DenseWorkbenchView {
  readonly groups = input.required<readonly DenseEcuGroup[]>();
  readonly density = input<WorkbenchDensity>('M');
  readonly filter = model<WorkbenchFilter>('all');
  readonly showMonitoring = model<boolean>(false);
  readonly counts = input.required<WorkbenchFilterCounts>();
  readonly pins = input.required<ReadonlySet<string>>();
  readonly changed = input.required<ReadonlySet<string>>();

  readonly togglePin = output<string>();
  readonly observed = output<DenseObservation>();

  protected readonly filterChips = FILTER_CHIPS;

  protected toggleMonitoring(): void {
    this.showMonitoring.update((shown) => !shown);
  }

  protected countOf(id: WorkbenchFilter): number {
    return this.counts()[id];
  }

  protected groupCount(group: DenseEcuGroup): number {
    return countDenseGroupItems(group);
  }
}
