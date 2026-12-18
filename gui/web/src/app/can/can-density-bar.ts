import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { CanBucketItem } from '@vehicle-sil/gui-client/can';

interface DensityBarItem {
  readonly index: number;
  readonly bucket: CanBucketItem;
  readonly heightPct: number;
  readonly inView: boolean;
  readonly title: string;
}

function formatRangeMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms >= 60_000) {
    const totalSec = ms / 1000;
    const mins = Math.floor(totalSec / 60);
    const secs = (totalSec - mins * 60).toFixed(1).padStart(4, '0');
    return `${mins}m ${secs}s`;
  }
  if (ms >= 10_000) {
    return `${(ms / 1000).toFixed(2)} s`;
  }
  return `${ms.toFixed(1)} ms`;
}

/**
 * 15 分超の記録全体を俯瞰し、クリックした時刻帯へ直接ジャンプする CAN 密度バー。
 * スタイルを独立コンポーネントに分離し、`can-page.css` のスタイル予算内に収める。
 */
@Component({
  selector: 'app-can-density-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="density-box"
      data-testid="can-density-bar"
      aria-label="CAN フレーム密度オーバービュー"
      i18n-aria-label
    >
      <div class="density-head tabnum">
        <span class="density-title" i18n>記録タイムライン密度</span>
        @if (rangeMs(); as r) {
          <span class="density-range" data-testid="can-density-range" lang="en">
            {{ formatMs(r.fromMs) }} – {{ formatMs(r.toMs) }}
          </span>
        }
        @if (approximate()) {
          <span class="density-approx" data-testid="can-density-approx" i18n>概算</span>
        }
        @if (loading()) {
          <span class="density-loading" i18n>集計中…</span>
        }
      </div>
      <div class="density-track" role="group" aria-label="時刻へジャンプ" i18n-aria-label>
        @for (item of barItems(); track item.index) {
          <button
            type="button"
            class="density-slot"
            data-testid="can-density-bucket"
            [class.has-frames]="item.bucket.count > 0"
            [class.in-view]="item.inView"
            [attr.data-from-ms]="item.bucket.from_ms"
            [attr.data-count]="item.bucket.count"
            [title]="item.title"
            [attr.aria-label]="item.title"
            (click)="jump.emit(item.bucket.from_ms)"
          >
            <span class="density-fill" [style.height.%]="item.heightPct"></span>
          </button>
        }
      </div>
    </section>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
      margin-block-end: var(--app-space-2);
    }

    .density-box {
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      padding: 6px 10px 8px;
      min-inline-size: 0;
      overflow: hidden;
    }

    .density-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-block-end: 4px;
      font: var(--mat-sys-label-small);
      color: var(--mat-sys-on-surface-variant);
      font-variant-numeric: tabular-nums;
    }

    .density-title {
      font-weight: 600;
      color: var(--mat-sys-on-surface);
    }

    .density-approx,
    .density-loading {
      padding: 0 5px;
      border-radius: 4px;
      background: var(--mat-sys-surface-container-high);
    }

    .density-track {
      display: flex;
      align-items: flex-end;
      gap: 1px;
      block-size: 28px;
      inline-size: 100%;
      min-inline-size: 0;
      overflow: hidden;
    }

    .density-slot {
      appearance: none;
      flex: 1 1 0;
      min-inline-size: 1px;
      block-size: 100%;
      padding: 0;
      border: 0;
      background: transparent;
      display: flex;
      align-items: flex-end;
      cursor: pointer;
    }

    .density-slot:hover {
      background: var(--mat-sys-surface-container-high);
    }

    .density-slot:focus-visible {
      outline: 2px solid var(--pw-accent, var(--mat-sys-primary));
      outline-offset: -1px;
    }

    .density-fill {
      display: block;
      inline-size: 100%;
      min-block-size: 2px;
      border-radius: 1px 1px 0 0;
      background: var(--mat-sys-outline-variant);
    }

    .density-slot.has-frames .density-fill {
      background: var(--pw-accent, var(--mat-sys-primary));
      opacity: 0.72;
    }

    .density-slot.has-frames:hover .density-fill {
      opacity: 1;
    }

    .density-slot.in-view {
      background: var(--pw-accent-soft, var(--mat-sys-secondary-container));
    }

    .density-slot.in-view.has-frames .density-fill {
      opacity: 1;
    }
  `,
})
export class CanDensityBar {
  readonly buckets = input.required<readonly CanBucketItem[]>();
  readonly rangeMs = input<{ readonly fromMs: number; readonly toMs: number } | null>(null);
  readonly activeFromMs = input<number | null>(null);
  readonly activeToMs = input<number | null>(null);
  readonly approximate = input(false);
  readonly loading = input(false);

  readonly jump = output<number>();

  protected readonly formatMs = formatRangeMs;

  protected readonly barItems = computed<readonly DensityBarItem[]>(() => {
    const list = this.buckets();
    if (list.length === 0) return [];
    let maxCount = 0;
    for (const b of list) {
      if (b.count > maxCount) maxCount = b.count;
    }
    const viewFrom = this.activeFromMs();
    const viewTo = this.activeToMs();
    return list.map((bucket, index) => {
      const heightPct =
        bucket.count === 0 || maxCount === 0
          ? 7
          : Math.max(18, Math.round((bucket.count / maxCount) * 100));
      const inView =
        viewFrom !== null &&
        viewTo !== null &&
        bucket.to_ms >= viewFrom &&
        bucket.from_ms <= viewTo;
      const title = `${formatRangeMs(bucket.from_ms)} – ${formatRangeMs(bucket.to_ms)}: ${bucket.count}`;
      return { index, bucket, heightPct, inView, title };
    });
  });
}
