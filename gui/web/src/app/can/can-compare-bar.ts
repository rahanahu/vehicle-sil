import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { CanCompareRole } from './can-replay';

/**
 * `/can` リプレイ用の比較切替バー（`[Before] ⇄ [After]`）および SPA `/` タイムライン復帰アクション。
 *
 * - 比較モード（`compareActive === true`）では現在表示中のロール（Before / After）と相手側ラベルを示し、
 *   1 クリックで同一仮想時刻・モード・ビュー・フィルタを維持したまま Before ⇄ After を切り替える。
 * - `canReturnToTimeline === true` のときは `atMs === null` でも `/`（比較画面またはピン留めタイムライン）へ戻れる。
 */
@Component({
  selector: 'app-can-compare-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (compareActive() || canReturnToTimeline()) {
      <div
        class="compare-bar"
        role="region"
        aria-label="タイムライン比較と復帰"
        i18n-aria-label="@@canCompareBarAria"
        data-testid="can-compare-bar"
      >
        @if (compareActive()) {
          <div
            class="seg"
            role="group"
            aria-label="Before / After の切替"
            i18n-aria-label="@@canCompareToggleAria"
            data-testid="can-compare-toggle"
          >
            <button
              type="button"
              class="seg-btn"
              data-testid="can-compare-before"
              [attr.aria-pressed]="activeRole() === 'before'"
              (click)="onSelectRole('before')"
              i18n="@@canCompareBeforeBtn"
            >
              Before
            </button>
            <button
              type="button"
              class="swap-btn"
              data-testid="can-compare-swap"
              [attr.aria-label]="swapLabel"
              [title]="swapLabel"
              (click)="swapSide.emit()"
            >
              {{ '⇄' }}
            </button>
            <button
              type="button"
              class="seg-btn"
              data-testid="can-compare-after"
              [attr.aria-pressed]="activeRole() === 'after'"
              (click)="onSelectRole('after')"
              i18n="@@canCompareAfterBtn"
            >
              After
            </button>
          </div>

          <div class="slot-summary" data-testid="can-compare-summary">
            <span
              class="slot-chip"
              [class.is-active]="activeRole() === 'before'"
              data-testid="can-compare-before-label"
            >
              <span class="role-tag" lang="en">{{ 'Before' }}</span>
              <span class="slot-name" lang="en">{{ beforeLabel() }}</span>
            </span>
            <span class="sep" aria-hidden="true">{{ 'vs' }}</span>
            <span
              class="slot-chip"
              [class.is-active]="activeRole() === 'after'"
              data-testid="can-compare-after-label"
            >
              <span class="role-tag" lang="en">{{ 'After' }}</span>
              <span class="slot-name" lang="en">{{ afterLabel() }}</span>
            </span>
          </div>
        }

        @if (canReturnToTimeline()) {
          <button
            type="button"
            class="return-btn"
            data-testid="can-return-timeline"
            (click)="returnToTimeline.emit()"
          >
            @if (compareActive()) {
              <ng-container i18n="@@canReturnToTimelineCompare"
                >タイムライン比較へ戻る</ng-container
              >
            } @else {
              <ng-container i18n="@@canReturnToTimeline">タイムラインへ戻る</ng-container>
            }
          </button>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
    }

    .compare-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      margin: 0 0 var(--app-space-2);
      padding: 6px var(--app-space-3);
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
    }

    .seg {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      gap: 2px;
      min-block-size: 30px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
    }

    .seg-btn,
    .swap-btn,
    .return-btn {
      appearance: none;
      font: inherit;
      font-size: 0.78rem;
      font-weight: 600;
      line-height: 1.25;
      cursor: pointer;
      white-space: nowrap;
    }

    .seg-btn {
      min-block-size: 24px;
      padding: 3px 10px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--mat-sys-on-surface-variant);
    }

    .seg-btn[aria-pressed='true'] {
      background: var(--pw-accent, var(--mat-sys-primary));
      color: var(--pw-on-accent, var(--mat-sys-on-primary));
    }

    .seg-btn:hover:not([aria-pressed='true']),
    .swap-btn:hover,
    .return-btn:hover {
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
      color: var(--mat-sys-on-surface);
    }

    .swap-btn {
      min-block-size: 24px;
      min-inline-size: 28px;
      padding: 2px 6px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--mat-sys-on-surface);
    }

    .slot-summary {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
      min-inline-size: 0;
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-on-surface-variant);
    }

    .slot-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6px;
      border-radius: 4px;
      border: 1px solid transparent;
    }

    .slot-chip.is-active {
      border-color: var(--pw-accent, var(--mat-sys-primary));
      background: var(--pw-accent-soft, var(--mat-sys-secondary-container));
      color: var(--pw-accent-ink, var(--mat-sys-on-secondary-container));
      font-weight: 600;
    }

    .role-tag {
      font-family: var(--app-font-mono);
      font-size: 0.72rem;
      font-weight: 700;
    }

    .slot-name {
      overflow-wrap: anywhere;
    }

    .sep {
      font-size: 0.75rem;
      color: var(--mat-sys-on-surface-variant);
    }

    .return-btn {
      margin-inline-start: auto;
      display: inline-flex;
      align-items: center;
      block-size: 30px;
      padding: 3px 10px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--mat-sys-on-surface);
      font-size: 0.8125rem;
      font-weight: 500;
    }

    .seg-btn:focus-visible,
    .swap-btn:focus-visible,
    .return-btn:focus-visible {
      outline: 2px solid var(--pw-accent, var(--mat-sys-primary));
      outline-offset: -2px;
    }
  `,
})
export class CanCompareBar {
  readonly compareActive = input(false);
  readonly activeRole = input<CanCompareRole>('after');
  readonly beforeLabel = input('');
  readonly afterLabel = input('');
  readonly canReturnToTimeline = input(false);

  readonly selectRole = output<CanCompareRole>();
  readonly swapSide = output<void>();
  readonly returnToTimeline = output<void>();

  protected readonly swapLabel = $localize`:@@canCompareSwapAria:Before と After を切り替える`;

  protected onSelectRole(role: CanCompareRole): void {
    if (role !== this.activeRole()) {
      this.selectRole.emit(role);
    }
  }
}
