import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import { TimelineSourceToken, isLocalTimelineSlot } from '../core/timeline-compare-store';
import { formatRetainedTimelineOption } from './scenario-panel';

interface SelectOption {
  readonly value: string;
  readonly label: string;
}

/**
 * Source selection bar for 2-run timeline comparison (After target × Before baseline).
 * Supports both server-retained runs and local `.timeline.json` uploads, side swapping,
 * standalone `/timeline/` opening, and returning to the live Run screen.
 */
@Component({
  selector: 'app-timeline-compare-bar',
  imports: [MatButtonModule],
  template: `
    <div class="compare-bar" data-testid="timeline-compare-bar">
      <div class="slot-group">
        <label class="slot-label" for="compare-after-select" i18n>After（比較対象）</label>
        <div class="slot-controls">
          <select
            #afterSelectEl
            id="compare-after-select"
            class="slot-select"
            data-testid="compare-after-select"
            [value]="afterToken() ?? ''"
            (change)="onAfterSelectChange($event)"
          >
            @for (opt of afterOptions(); track opt.value) {
              <option [value]="opt.value" [selected]="opt.value === (afterToken() ?? '')">
                {{ opt.label }}
              </option>
            }
          </select>
          <button
            type="button"
            class="file-btn"
            data-testid="compare-after-file-btn"
            (click)="afterFileInput.click()"
            i18n
          >
            ファイル…
          </button>
          <input
            #afterFileInput
            type="file"
            [attr.accept]="'.json,.timeline.json,application/json'"
            hidden
            data-testid="compare-after-file-input"
            (change)="onFileSelected('after', $event)"
          />
        </div>
      </div>

      <button
        type="button"
        class="swap-btn"
        data-testid="compare-swap-btn"
        [disabled]="!canSwap()"
        [attr.aria-label]="swapLabel"
        [title]="swapLabel"
        (click)="swapSides.emit()"
      >
        {{ '⇄' }}
      </button>

      <div class="slot-group">
        <label class="slot-label" for="compare-before-select" i18n>Before（基準）</label>
        <div class="slot-controls">
          <select
            #beforeSelectEl
            id="compare-before-select"
            class="slot-select"
            data-testid="compare-before-select"
            [value]="beforeToken() ?? ''"
            (change)="onBeforeSelectChange($event)"
          >
            <option value="" [selected]="beforeToken() === null" i18n>なし（単独表示）</option>
            @for (opt of beforeOptions(); track opt.value) {
              <option [value]="opt.value" [selected]="opt.value === (beforeToken() ?? '')">
                {{ opt.label }}
              </option>
            }
          </select>
          <button
            type="button"
            class="file-btn"
            data-testid="compare-before-file-btn"
            (click)="beforeFileInput.click()"
            i18n
          >
            ファイル…
          </button>
          <input
            #beforeFileInput
            type="file"
            [attr.accept]="'.json,.timeline.json,application/json'"
            hidden
            data-testid="compare-before-file-input"
            (change)="onFileSelected('before', $event)"
          />
        </div>
      </div>

      <div class="bar-actions">
        @if (standaloneHref(); as href) {
          <a
            class="standalone-link"
            [href]="href"
            target="_blank"
            rel="opener"
            data-testid="compare-standalone-link"
            i18n-title
            title="比較を時間の軸の図で開く（新しいタブ）"
            i18n
            >別タブで開く</a
          >
        }
        <button
          matButton="outlined"
          type="button"
          class="live-btn"
          data-testid="compare-return-live"
          (click)="returnToLive.emit()"
          i18n
        >
          ライブ表示に戻る
        </button>
      </div>
    </div>

    @if (localFileError(); as err) {
      <div class="file-error" role="alert" data-testid="compare-local-file-error">
        <span>
          <ng-container i18n>ローカルファイルを読み込めませんでした:</ng-container>&ngsp;
          <span lang="en">{{ err }}</span>
        </span>
        <button
          type="button"
          class="dismiss-btn"
          data-testid="compare-dismiss-file-error"
          (click)="dismissLocalFileError.emit()"
          i18n
        >
          閉じる
        </button>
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
      align-items: flex-end;
      gap: var(--app-space-2);
      padding: var(--app-space-2);
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 6px;
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
    }
    .slot-group {
      display: grid;
      gap: 4px;
      flex: 1 1 240px;
      min-inline-size: 0;
    }
    .slot-label {
      font: var(--mat-sys-label-medium);
      color: var(--mat-sys-on-surface-variant);
    }
    .slot-controls {
      display: flex;
      align-items: center;
      gap: 4px;
      min-inline-size: 0;
    }
    .slot-select {
      flex: 1 1 auto;
      min-inline-size: 0;
      min-block-size: 32px;
      padding: 4px 8px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline));
      border-radius: 5px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
      font: var(--mat-sys-body-small);
    }
    .file-btn,
    .swap-btn,
    .dismiss-btn {
      min-block-size: 32px;
      padding: 4px 10px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 5px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
      font: var(--mat-sys-label-medium);
      cursor: pointer;
      white-space: nowrap;
    }
    .swap-btn {
      min-inline-size: 36px;
      font-size: 1rem;
      line-height: 1;
    }
    .swap-btn:disabled {
      opacity: 0.45;
      cursor: default;
    }
    .bar-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--app-space-2);
      margin-inline-start: auto;
    }
    .standalone-link {
      white-space: nowrap;
      font: var(--mat-sys-label-large);
    }
    .live-btn {
      white-space: nowrap;
    }
    .file-error {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--app-space-2);
      margin-block-start: var(--app-space-2);
      padding: var(--app-space-1) var(--app-space-2);
      border: 1px solid var(--mat-sys-error);
      border-radius: var(--mat-sys-corner-small);
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
      font: var(--mat-sys-body-small);
    }
    .slot-select:focus-visible,
    .file-btn:focus-visible,
    .swap-btn:focus-visible,
    .dismiss-btn:focus-visible {
      outline: 2px solid var(--mat-sys-primary);
      outline-offset: 2px;
    }
  `,
})
export class TimelineCompareBar {
  private readonly injector = inject(Injector);

  readonly afterToken = input<TimelineSourceToken | null>(null);
  readonly beforeToken = input<TimelineSourceToken | null>(null);
  readonly afterLabel = input('');
  readonly beforeLabel = input('');
  readonly retainedTimelines = input<readonly RetainedTimelineSummary[]>([]);
  readonly localAfterName = input<string | null>(null);
  readonly localBeforeName = input<string | null>(null);
  readonly standaloneHref = input<string | null>(null);
  readonly localFileError = input<string | null>(null);

  readonly selectAfter = output<string>();
  readonly selectBefore = output<string | null>();
  readonly selectAfterFile = output<File>();
  readonly selectBeforeFile = output<File>();
  readonly swapSides = output();
  readonly returnToLive = output();
  readonly dismissLocalFileError = output();

  private readonly afterSelectEl = viewChild<ElementRef<HTMLSelectElement>>('afterSelectEl');
  private readonly beforeSelectEl = viewChild<ElementRef<HTMLSelectElement>>('beforeSelectEl');

  protected readonly swapLabel = $localize`Before と After を入れ替える`;

  protected readonly reversedRetained = computed(() => [...this.retainedTimelines()].reverse());
  protected readonly canSwap = computed(
    () => this.afterToken() !== null && this.beforeToken() !== null,
  );

  protected readonly afterOptions = computed<readonly SelectOption[]>(() =>
    this.buildOptions(this.afterToken(), this.afterLabel(), 'after'),
  );
  protected readonly beforeOptions = computed<readonly SelectOption[]>(() =>
    this.buildOptions(this.beforeToken(), this.beforeLabel(), 'before'),
  );

  constructor() {
    effect(() => {
      const targetAfter = this.afterToken() ?? '';
      const targetBefore = this.beforeToken() ?? '';
      this.afterOptions();
      this.beforeOptions();
      afterNextRender(
        () => {
          const afterEl = this.afterSelectEl()?.nativeElement;
          if (afterEl && afterEl.value !== targetAfter) afterEl.value = targetAfter;
          const beforeEl = this.beforeSelectEl()?.nativeElement;
          if (beforeEl && beforeEl.value !== targetBefore) beforeEl.value = targetBefore;
        },
        { injector: this.injector },
      );
    });
  }

  protected formatLocalOption(fileName: string): string {
    return $localize`ローカル: ${fileName}:fileName:`;
  }

  protected onAfterSelectChange(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    if (value) this.selectAfter.emit(value);
  }

  protected onBeforeSelectChange(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.selectBefore.emit(value || null);
  }

  protected onFileSelected(role: 'after' | 'before', event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0] ?? null;
    inputEl.value = '';
    if (!file) return;
    if (role === 'after') this.selectAfterFile.emit(file);
    else this.selectBeforeFile.emit(file);
  }

  private buildOptions(
    activeToken: TimelineSourceToken | null,
    activeLabel: string,
    role: 'after' | 'before',
  ): SelectOption[] {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    const add = (value: string, label: string) => {
      if (seen.has(value)) return;
      seen.add(value);
      options.push({ value, label });
    };

    const retained = this.reversedRetained();
    if (
      activeToken !== null &&
      !isLocalTimelineSlot(activeToken) &&
      !retained.some((item) => item.timeline_url === activeToken)
    ) {
      const display = activeLabel || activeToken;
      add(activeToken, $localize`${display}:label:（キャッシュ保持）`);
    }

    const firstLocal =
      role === 'after'
        ? (['local:after', this.localAfterName()] as const)
        : (['local:before', this.localBeforeName()] as const);
    const secondLocal =
      role === 'after'
        ? (['local:before', this.localBeforeName()] as const)
        : (['local:after', this.localAfterName()] as const);
    if (firstLocal[1] !== null) add(firstLocal[0], this.formatLocalOption(firstLocal[1]));
    if (secondLocal[1] !== null) add(secondLocal[0], this.formatLocalOption(secondLocal[1]));

    for (const item of retained) {
      add(item.timeline_url, formatRetainedTimelineOption(item));
    }
    return options;
  }
}
