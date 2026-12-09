import { Component, computed, input, output } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import { TimelineSourceToken, isLocalTimelineSlot } from '../core/timeline-compare-store';
import { formatRetainedTimelineOption } from './scenario-panel';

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
            id="compare-after-select"
            class="slot-select"
            data-testid="compare-after-select"
            [value]="afterToken() ?? ''"
            (change)="onAfterSelectChange($event)"
          >
            @if (afterFallbackOption(); as fallback) {
              <option [value]="fallback.value">{{ fallback.label }}</option>
            }
            @if (localAfterName(); as name) {
              <option value="local:after">{{ formatLocalOption(name) }}</option>
            }
            @if (localBeforeName(); as name) {
              <option value="local:before">{{ formatLocalOption(name) }}</option>
            }
            @for (item of reversedRetained(); track item.run_id) {
              <option [value]="item.timeline_url">{{ formatOption(item) }}</option>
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
            id="compare-before-select"
            class="slot-select"
            data-testid="compare-before-select"
            [value]="beforeToken() ?? ''"
            (change)="onBeforeSelectChange($event)"
          >
            <option value="" i18n>なし（単独表示）</option>
            @if (beforeFallbackOption(); as fallback) {
              <option [value]="fallback.value">{{ fallback.label }}</option>
            }
            @if (localBeforeName(); as name) {
              <option value="local:before">{{ formatLocalOption(name) }}</option>
            }
            @if (localAfterName(); as name) {
              <option value="local:after">{{ formatLocalOption(name) }}</option>
            }
            @for (item of reversedRetained(); track item.run_id) {
              <option [value]="item.timeline_url">{{ formatOption(item) }}</option>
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

  protected readonly swapLabel = $localize`Before と After を入れ替える`;

  protected readonly reversedRetained = computed(() => [...this.retainedTimelines()].reverse());
  protected readonly canSwap = computed(
    () => this.afterToken() !== null && this.beforeToken() !== null,
  );

  protected readonly afterFallbackOption = computed(() =>
    this.fallbackOptionFor(this.afterToken(), this.afterLabel()),
  );
  protected readonly beforeFallbackOption = computed(() =>
    this.fallbackOptionFor(this.beforeToken(), this.beforeLabel()),
  );

  protected formatOption(item: RetainedTimelineSummary): string {
    return formatRetainedTimelineOption(item);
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

  private fallbackOptionFor(
    token: TimelineSourceToken | null,
    label: string,
  ): { readonly value: string; readonly label: string } | null {
    if (token === null || isLocalTimelineSlot(token)) return null;
    if (this.retainedTimelines().some((item) => item.timeline_url === token)) return null;
    const display = label || token;
    return { value: token, label: $localize`${display}:label:（キャッシュ保持）` };
  }
}
