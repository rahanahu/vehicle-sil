import { ChangeDetectionStrategy, Component, computed, input, linkedSignal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatSliderModule } from '@angular/material/slider';
import { VariableRef } from '@vehicle-sil/gui-client';
import { appliedRangeValue } from '@vehicle-sil/gui-client/ui';
import { RunAction } from '../core/session/run-action';
import { numberProblemText } from './labels';
import { bindVariable } from './variable-binding';
import { VariableFrame } from './variable-frame';
import { parseNumber, variableDraft, variableInput, type VariableInputPin } from './variable-state';

/**
 * スライダー: 範囲（min と max）が決まっている、書ける数。動かしている間は書かず、放したとき（キーボードでは
 * キーを押すたび）に書く。前の書き込みをサーバーが受け取る前に次を放したら、最後の値だけを送る。
 * 範囲のない変数は操作させずに理由を出す。値がまだない間（t=0 など）はスライダーだけロックし、数値入力から
 * 直接設定できるようにする（値が入るとスライダーもロック解除される）。
 * 設定（options）: `step`（刻み。正の数）。
 */
@Component({
  selector: 'app-slider-widget',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RunAction, MatButtonModule, MatSliderModule, VariableFrame],
  template: `
    <app-variable-frame [variable]="variable" [label]="label()" [writable]="true">
      <p class="value" data-testid="widget-value">
        <span class="number">{{ text() }}</span>&ngsp;
        @if (unit()) {
          <span class="unit">{{ unit() }}</span>
        }
      </p>
      @for (scope of [sliderInput.scope()]; track scope.controlKey) {
        <mat-slider
          class="slider"
          [min]="min()"
          [max]="max()"
          [step]="step()"
          [disabled]="sliderDisabled()"
          [displayWith]="valueText"
        >
          <input
            #thumb
            matSliderThumb
            data-testid="widget-control"
            [value]="position()"
            [attr.aria-labelledby]="variable.id + '-name'"
            [attr.aria-describedby]="sliderDescribedBy()"
            (input)="preview(scope, thumb.valueAsNumber)"
            (change)="release(scope, thumb.valueAsNumber)"
            (blur)="dragging.set(null)"
            (pointercancel)="dragging.set(null)"
          />
        </mat-slider>
      }
      <p class="range" aria-hidden="true">
        <span>{{ variable.text(min()) }}</span>
        <span>{{ variable.text(max()) }}</span>
      </p>
      @if (showSliderHint()) {
        <p
          class="slider-hint"
          [id]="variable.id + '-slider-hint'"
          data-testid="slider-hint"
          i18n="@@sliderWaitingHint"
        >
          値が届くまでスライダーはロックされます。いまは数値入力から値を設定できます。
        </p>
      }
      <!-- Enter は form の暗黙の送信で送る: 日本語入力の変換を確定する Enter では、ブラウザーは送らない -->
      <form
        class="number-row"
        appRunAction
        [appRunActionContext]="sliderInput.actionContext()"
        (submit)="sendNumber($event)"
      >
        @let numberScope = sliderInput.scope();
        <input
          #numField
          type="text"
          inputmode="decimal"
          class="num-input pw-mono"
          data-testid="slider-number-input"
          [attr.autocomplete]="'off'"
          [attr.aria-label]="numberInputLabel"
          [attr.placeholder]="numberInputLabel"
          [value]="draft()"
          [disabled]="variable.block() !== null"
          [attr.aria-describedby]="variable.id + '-why'"
          (keydown)="sliderInput.guardRepeat(numberScope, $event)"
          (input)="sliderInput.editDraft(numberScope, numField, draft)"
        />
        @if (unit()) {
          <span class="num-unit" aria-hidden="true">{{ unit() }}</span>
        }
        <button
          matButton="tonal"
          type="submit"
          class="num-submit"
          data-testid="slider-number-submit"
          [disabled]="variable.block() !== null"
          [attr.aria-describedby]="variable.id + '-why'"
          i18n="@@sliderNumberSubmit"
        >
          書き込む
        </button>
      </form>
    </app-variable-frame>
  `,
  styles: `
    .value {
      margin: 0;
      display: flex;
      gap: var(--app-space-1);
      align-items: baseline;
    }

    .number {
      font: var(--mat-sys-title-large);
      font-variant-numeric: tabular-nums;
    }

    .unit,
    .range,
    .slider-hint,
    .num-unit {
      color: var(--mat-sys-on-surface-variant);
    }

    .slider {
      display: block;
      inline-size: auto;
      min-inline-size: 0;
      margin-inline: 0;
    }

    .range {
      margin: 0;
      display: flex;
      justify-content: space-between;
      font: var(--mat-sys-body-small);
    }

    .slider-hint {
      margin: var(--app-space-1) 0 0;
      font: var(--mat-sys-body-small);
      overflow-wrap: anywhere;
    }

    .number-row {
      margin-block-start: var(--app-space-2);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--app-space-2);
      min-inline-size: 0;
    }

    .num-input {
      flex: 1 1 6rem;
      min-inline-size: 0;
      inline-size: 6rem;
      max-inline-size: 100%;
      padding: 6px 8px;
      border: 1px solid var(--mat-sys-outline);
      border-radius: var(--mat-sys-corner-extra-small);
      background: var(--mat-sys-surface);
      color: var(--mat-sys-on-surface);
      font-size: 0.875rem;
      line-height: 1.25;
      box-sizing: border-box;
    }

    .num-input:focus-visible {
      outline: 2px solid var(--mat-sys-primary);
      outline-offset: -1px;
    }

    .num-input:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .num-unit {
      font: var(--mat-sys-body-small);
      white-space: nowrap;
    }
  `,
})
export class SliderWidget {
  readonly ref = input.required<VariableRef>();
  readonly label = input<string | null | undefined>(null);
  readonly options = input<Readonly<Record<string, unknown>> | null | undefined>(null);
  protected readonly variable = bindVariable(this.ref, { needsRange: true });
  protected readonly sliderInput = variableInput(this.variable);
  protected readonly numberInputLabel = $localize`書き込む値`;

  protected readonly min = computed(() => this.variable.info()?.min ?? 0);
  protected readonly max = computed(() => this.variable.info()?.max ?? 100);
  /** 刻み: 設定の step、宣言の刻み、なければ整数は 1、実数は範囲の 1/100。 */
  protected readonly step = computed(() => {
    const asked = this.options()?.['step'];
    if (typeof asked === 'number' && asked > 0) return asked;
    const info = this.variable.info();
    if (info?.step && info.step > 0) return info.step;
    if (info?.type === 'integer') return 1;
    return (this.max() - this.min()) / 100;
  });
  protected readonly unit = computed(() => this.variable.info()?.unit ?? '');
  protected readonly hasValue = computed(
    () => this.variable.reading() !== undefined || this.variable.pending() !== null,
  );
  protected readonly sliderDisabled = computed(
    () => this.variable.block() !== null || !this.hasValue(),
  );
  protected readonly showSliderHint = computed(
    () => !this.hasValue() && this.variable.block() === null,
  );
  protected readonly sliderDescribedBy = computed(() =>
    this.showSliderHint()
      ? `${this.variable.id}-slider-hint ${this.variable.id}-why`
      : `${this.variable.id}-why`,
  );
  /** 数値入力欄に入れている文字（実行・変数・ブロックの変化で初期化する）。 */
  protected readonly draft = variableDraft(this.variable, '');

  /**
   * 動かしている途中の位置（放したら null）。スライダーを動かせなくなったら（実行が終わった、切れた、など）捨てる:
   * 無効にしたつまみには change が来ないことがあり、書いていない位置を値として出し続けないように。
   */
  protected readonly dragging = linkedSignal({
    source: () => [this.sliderDisabled(), this.sliderInput.scope()],
    computation: (): number | null => null,
  });
  /** 出す値: 動かしている途中の位置（スライダーを動かせるときだけ）、送っていて結果がまだの値、新しい標本が届く前の反映済みの値、読んだ値の順。 */
  private readonly shown = computed(() => {
    const dragging = !this.sliderDisabled() ? this.dragging() : null;
    return (
      dragging ??
      this.variable.pending() ??
      appliedRangeValue(this.variable.condition(), this.variable.writeStatus()) ??
      this.variable.reading()?.value
    );
  });
  protected readonly position = computed(() => {
    const value = this.shown();
    return typeof value === 'number' ? value : this.min();
  });
  protected readonly text = computed(() => this.variable.text(this.shown()));
  /** 読み上げる値（単位つき）。 */
  protected readonly valueText = (value: number) => {
    const unit = this.variable.info()?.unit;
    return unit ? `${this.variable.text(value)} ${unit}` : this.variable.text(value);
  };

  protected preview(scope: VariableInputPin, value: number): void {
    if (this.sliderInput.isCurrent(scope)) this.dragging.set(value);
  }

  protected release(scope: VariableInputPin, value: number): void {
    if (!this.sliderInput.isCurrent(scope)) return;
    this.dragging.set(null);
    if (!this.sliderDisabled() && Number.isFinite(value)) {
      this.variable.write(value);
    }
  }

  /** 数値入力欄の「書き込む」か Enter。ページは移らない（サーバーの CSP は form-action 'none'）。 */
  protected sendNumber(event: Event): void {
    event.preventDefault();
    const info = this.variable.info();
    if (!info || this.variable.block() !== null) return;
    const parsed = parseNumber(info, this.draft());
    if ('problem' in parsed) {
      this.variable.reject(numberProblemText(parsed.problem, info));
      return;
    }
    this.variable.write(parsed.value);
  }
}
