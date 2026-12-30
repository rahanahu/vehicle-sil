import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  linkedSignal,
  output,
} from '@angular/core';
import type { VariableValue, WriteValue } from '@vehicle-sil/gui-client';
import { isWriteError } from '@vehicle-sil/gui-client/low';
import {
  DEFERRED_VALUE_TEXT,
  blockText,
  numberProblemText,
  roleLabel,
  unsentInputText,
  writeText,
} from '../widgets/labels';
import { RunAction } from '../core/session/run-action';
import { bindVariable } from '../widgets/variable-binding';
import {
  parseNumber,
  variableDraft,
  variableInput,
  type VariableInputPin,
} from '../widgets/variable-state';
import { DenseVariableItem } from './workbench-model';

export interface DenseObservation {
  readonly key: string;
  readonly reading: VariableValue | undefined;
  readonly pending: WriteValue | null;
  readonly writeRejected?: boolean;
  readonly staging?: boolean;
}

const pinLabelText = (name: string) => $localize`:@@workbenchPinAction:${name}:name: をピン留め`;
const unpinLabelText = (name: string) =>
  $localize`:@@workbenchUnpinAction:${name}:name: のピン留めを外す`;
const sliderLabelText = (name: string) =>
  $localize`:@@workbenchSliderLabel:${name}:name: のスライダー`;

/** Split a signal identifier so `<wbr>` can prefer breaking after `.` and `_`. */
export function splitSignalName(name: string): readonly string[] {
  const matches = name.match(/[._]*[^._]+[._]*/g);
  if (!matches || matches.join('') !== name) return [name];
  return matches;
}

/**
 * Single high-density 4-column I/O row for the Precision Workbench view:
 * `pin (★/☆) | direction/kind badge | naturally wrapping signal name | right-aligned control`.
 *
 * Large grids use the shared IntersectionObserver. Small catalogs watch all rendered rows.
 */
@Component({
  selector: 'app-dense-variable-row',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RunAction],
  host: {
    class: 'dense-row-host',
    '[attr.data-variable]': 'item().key',
    '[attr.data-badge]': 'item().badge',
    '[attr.data-pinned]': 'pinned() ? "true" : null',
    '[attr.data-changed]': 'changed() ? "true" : null',
    '[attr.data-staged]': 'isStaged() ? "true" : null',
    '[attr.data-inactive]': 'variable.availability() === "inactive" ? "true" : null',
    '[attr.data-stale]': 'variable.condition().kind === "stale" ? "true" : null',
    '[attr.data-error]': 'writeError() ? "true" : null',
  },
  template: `
    <div class="row" role="group" [attr.aria-labelledby]="variable.id + '-name'">
      <button
        type="button"
        class="pin-btn"
        data-testid="dense-pin"
        [attr.aria-pressed]="pinned()"
        [attr.aria-label]="pinLabel()"
        [attr.title]="pinLabel()"
        (click)="togglePin.emit(item().key)"
      >
        <span aria-hidden="true">{{ pinned() ? '★' : '☆' }}</span>
      </button>

      <span
        class="badge pw-mono"
        data-testid="dense-badge"
        [attr.data-badge]="item().badge"
        [attr.data-out]="!item().info.writable ? '' : null"
        [attr.data-role]="item().info.role"
        [attr.title]="badgeTitle()"
      >
        {{ item().badge }}
      </span>

      <!-- prettier-ignore -->
      <span
        class="name pw-mono"
        [id]="variable.id + '-name'"
        data-testid="dense-name"
        [attr.title]="nameTitle()"
      >@for (seg of nameSegments(); track $index) {{{ seg }}@if (!$last) {<wbr />}}</span>

      <div class="grp" data-testid="dense-control">
        @if (item().info.type === 'bool' && item().info.writable) {
          <button
            type="button"
            role="switch"
            class="switch-btn"
            data-testid="dense-switch"
            [attr.aria-checked]="boolChecked()"
            [attr.aria-disabled]="blocked() ? 'true' : null"
            [attr.aria-labelledby]="variable.id + '-name'"
            [attr.title]="controlTitle()"
            appRunAction
            [appRunActionContext]="inputScope.actionContext()"
            (click)="toggleBool()"
          >
            <span class="sw-track" aria-hidden="true">
              <span class="sw-thumb"></span>
            </span>
            <span class="btxt pw-mono" data-testid="dense-value">{{ boolText() }}</span>
          </button>
        } @else if (item().info.type === 'bool') {
          <span
            class="led"
            data-testid="dense-led"
            [attr.data-on]="boolOn()"
            [attr.title]="controlTitle()"
          >
            <span class="led-dot" aria-hidden="true"></span>
            <span class="btxt pw-mono" data-testid="dense-value">{{ boolText() }}</span>
          </span>
        } @else if (isNumeric() && item().info.writable) {
          <div class="grp">
            @if (item().hasRange) {
              @for (scope of [inputScope.scope()]; track scope.controlKey) {
                <input
                  #slider
                  type="range"
                  class="slider"
                  data-testid="dense-slider"
                  [min]="min()"
                  [max]="max()"
                  [step]="sliderStep()"
                  [value]="sliderPosition()"
                  [disabled]="blocked()"
                  [attr.aria-label]="sliderAriaLabel()"
                  [attr.title]="controlTitle()"
                  (input)="previewSlider(scope, slider.valueAsNumber)"
                  (change)="releaseSlider(scope, slider.valueAsNumber)"
                  (blur)="dragging.set(null)"
                  (pointercancel)="dragging.set(null)"
                />
              }
            }
            @let numberScope = inputScope.scope();
            <input
              #numField
              type="text"
              inputmode="decimal"
              class="num-field pw-mono"
              data-testid="dense-number-input"
              [attr.autocomplete]="'off'"
              [attr.aria-labelledby]="variable.id + '-name'"
              [attr.title]="controlTitle()"
              [placeholder]="emptyValue()"
              [value]="numberFieldValue()"
              [disabled]="blocked()"
              (focus)="beginFocus(numberScope, numField)"
              (pointerdown)="latchIfFocused(numberScope, numField)"
              (select)="latchSelection(numberScope, numField)"
              (compositionstart)="latchIfFocused(numberScope, numField)"
              (keydown)="onNumberKeydown(numberScope, $event, numField)"
              (input)="inputScope.editDraft(numberScope, numField, draft, numberFieldValue)"
              (keydown.enter)="commitNumber(numberScope, $event, numField)"
              (keydown.escape)="cancelDraft(numberScope, $event, numField)"
              (blur)="commitOnBlur(numberScope, numField)"
            />
            @if (unit()) {
              <span class="unit pw-mono" data-testid="dense-unit">{{ unit() }}</span>
            }
          </div>
        } @else if (isNumeric()) {
          <div class="grp" [attr.title]="controlTitle()">
            @if (item().hasRange) {
              <span class="level-bar" data-testid="dense-level-bar" aria-hidden="true">
                <span class="level-fill" [style.inline-size.%]="levelPercent()"></span>
              </span>
            }
            <span class="readout pw-mono" data-testid="dense-value">{{ readout() }}</span>
            @if (unit()) {
              <span class="unit pw-mono" data-testid="dense-unit">{{ unit() }}</span>
            }
          </div>
        } @else if (isWritableEnum()) {
          @for (scope of [inputScope.scope()]; track scope.controlKey) {
            <select
              #enumSelect
              class="enum-select pw-mono"
              data-testid="dense-select"
              [disabled]="blocked()"
              [attr.aria-labelledby]="variable.id + '-name'"
              [attr.title]="controlTitle()"
              (change)="chooseEnum(scope, enumSelect.value)"
            >
              <option value="" disabled [selected]="selectedEnum() === null">
                {{ emptyValue() }}
              </option>
              @for (opt of enumItems(); track opt.value) {
                <option [value]="opt.value" [selected]="selectedEnum() === opt.value">
                  {{ opt.name }}
                </option>
              }
            </select>
          }
        } @else {
          <div class="grp" [attr.title]="controlTitle()">
            <span class="readout pw-mono" data-testid="dense-value">{{ readout() }}</span>
            @if (unit()) {
              <span class="unit pw-mono" data-testid="dense-unit">{{ unit() }}</span>
            }
          </div>
        }
        @if (isStaged()) {
          <span class="staged-pill pw-mono" data-testid="dense-staged">
            <span i18n="@@denseStagedTag">Step-0</span>
            @if (variable.stagingMode()) {
              <button
                type="button"
                class="staged-clear-btn"
                data-testid="dense-unstage"
                [attr.aria-label]="unstageLabel"
                [attr.title]="unstageLabel"
                (click)="variable.unstage()"
              >
                ×
              </button>
            }
          </span>
        }
        @if (unsentText(); as text) {
          <span class="staged-pill pw-mono" role="status" data-testid="dense-unsent">{{
            text
          }}</span>
        }
      </div>

      @if (writeError(); as err) {
        <p class="row-error" role="alert" data-testid="dense-error">
          <span aria-hidden="true">⚠</span> {{ err }}
        </p>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
      content-visibility: auto;
      contain-intrinsic-block-size: auto var(--dense-row-est-h, 36px);
    }
    @supports not (content-visibility: auto) {
      :host {
        contain: layout style paint;
      }
    }
    * {
      box-sizing: border-box;
    }
    .row {
      display: grid;
      grid-template-columns: auto auto minmax(0, 1fr) auto;
      align-items: center;
      gap: 2px var(--dense-col-gap, 6px);
      padding: var(--dense-pad-y, 5px) var(--dense-pad-x, 8px);
      border: 1px solid var(--pw-border-subtle);
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-surface);
      font-size: var(--dense-font-size, 0.8125rem);
      line-height: 1.3;
      min-inline-size: 0;
    }
    .row:hover {
      border-color: var(--pw-border);
    }
    :host([data-pinned]) .row {
      border-inline-start: 3px solid var(--pw-warn);
    }
    :host([data-changed]) .row {
      background: var(--pw-accent-soft);
      border-color: var(--pw-accent);
    }
    :host([data-staged]) .row {
      border-inline-start: 3px solid var(--pw-warn);
    }
    .staged-pill {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 5px;
      border-radius: 999px;
      border: 1px solid var(--pw-warn-border, var(--pw-border));
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
      font-size: 0.68rem;
      font-weight: 700;
      white-space: nowrap;
    }
    .staged-clear-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      line-height: 1;
      padding: 0 2px;
      cursor: pointer;
    }
    :host([data-error]) .row {
      border-color: var(--pw-error);
    }
    :host([data-inactive]) .grp {
      opacity: 0.6;
    }
    .pin-btn,
    .badge {
      display: inline-grid;
      place-items: center;
      border-radius: 4px;
    }
    .pin-btn {
      appearance: none;
      border: 0;
      background: 0;
      color: var(--pw-text-muted);
      cursor: pointer;
      padding: 2px;
      inline-size: 1.375rem;
      block-size: 1.375rem;
    }
    .pin-btn:hover {
      background: var(--pw-surface-muted);
      color: var(--pw-text);
    }
    .pin-btn[aria-pressed='true'] {
      color: var(--pw-warn);
    }
    :focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 1px;
    }
    .badge {
      min-inline-size: 1.85rem;
      padding: 1px 4px;
      font-size: 0.68rem;
      font-weight: 700;
      background: var(--pw-accent-soft);
      color: var(--pw-accent-ink);
    }
    .badge[data-out] {
      background: var(--pw-teal-soft);
      color: var(--pw-teal-ink);
    }
    .badge[data-role='parameter'] {
      background: var(--pw-warn-soft);
      color: var(--pw-warn-ink);
    }
    .name {
      font-weight: 500;
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }
    .grp,
    .switch-btn,
    .led,
    .sw-track,
    .level-bar {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .grp {
      justify-content: flex-end;
      min-inline-size: 0;
    }
    .switch-btn,
    .led,
    .sw-track,
    .level-bar {
      border-radius: 999px;
    }
    .switch-btn,
    .led {
      padding: 2px 6px;
      border: 1px solid var(--pw-border);
      background: var(--pw-surface-subtle);
      color: var(--pw-text-muted);
      font-size: 0.72rem;
      font-weight: 700;
      line-height: 1;
      white-space: nowrap;
    }
    .switch-btn {
      appearance: none;
      padding-inline-start: 3px;
      cursor: pointer;
    }
    .switch-btn[aria-checked='true'] {
      border-color: var(--pw-accent);
      background: var(--pw-accent-soft);
      color: var(--pw-accent-ink);
    }
    .switch-btn[aria-disabled='true'],
    :disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .sw-track {
      inline-size: 26px;
      block-size: 14px;
      background: var(--pw-border);
      padding: 2px;
    }
    .switch-btn[aria-checked='true'] .sw-track {
      background: var(--pw-accent);
    }
    .sw-thumb,
    .led-dot {
      inline-size: 10px;
      block-size: 10px;
      border-radius: 50%;
    }
    .sw-thumb {
      background: var(--pw-surface);
      transition: transform 120ms ease;
    }
    .switch-btn[aria-checked='true'] .sw-thumb {
      transform: translateX(12px);
    }
    .btxt {
      min-inline-size: 2.3ch;
      text-align: center;
    }
    .led[data-on='true'] {
      border-color: var(--pw-teal);
      background: var(--pw-teal-soft);
      color: var(--pw-teal-ink);
    }
    .led-dot {
      border: 1.5px solid var(--pw-border);
      background: var(--pw-surface-muted);
    }
    .led[data-on='true'] .led-dot {
      border-color: var(--pw-teal);
      background: var(--pw-teal);
      box-shadow: 0 0 6px var(--pw-teal);
    }
    .slider {
      inline-size: var(--dense-slider-w, 56px);
      block-size: 16px;
      margin: 0;
      accent-color: var(--pw-accent);
      cursor: pointer;
    }
    .num-field,
    select.enum-select {
      border: 1px solid var(--pw-border);
      border-radius: 4px;
      background-color: var(--pw-control-bg);
      color: var(--pw-text);
      font-size: inherit;
    }
    .num-field {
      padding: 2px 6px;
      inline-size: var(--dense-input-w, 5.75rem);
      min-inline-size: 5rem;
      text-align: end;
    }
    select.enum-select {
      -webkit-appearance: none;
      -moz-appearance: none;
      appearance: none;
      min-block-size: 0;
      max-inline-size: 8.5rem;
      padding: 2px 22px 2px 6px;
      background-image: var(--pw-select-chevron);
      background-repeat: no-repeat;
      background-position: right 6px center;
      background-size: 10px 7px;
      line-height: 1.3;
    }
    select.enum-select::-ms-expand {
      display: none;
    }
    select.enum-select::picker-icon {
      display: none;
    }
    :host-context([dir='rtl']) select.enum-select {
      padding: 2px 6px 2px 22px;
      background-position: left 6px center;
    }
    .level-bar {
      inline-size: var(--dense-bar-w, 48px);
      block-size: 7px;
      background: var(--pw-surface-muted);
      border: 1px solid var(--pw-border-subtle);
      overflow: hidden;
    }
    .level-fill {
      block-size: 100%;
      background: var(--pw-teal);
    }
    .readout,
    .unit {
      white-space: nowrap;
    }
    .readout {
      font-weight: 600;
    }
    .unit {
      font-size: 0.72rem;
      color: var(--pw-text-muted);
    }
    .row-error {
      grid-column: 1 / -1;
      margin: 2px 0 0;
      font-size: 0.72rem;
      color: var(--pw-error);
      overflow-wrap: anywhere;
    }
    @media (forced-colors: active) {
      .switch-btn[aria-checked='true'] .sw-track,
      .led[data-on='true'] .led-dot,
      .level-fill {
        background: Highlight;
      }
    }
  `,
})
export class DenseVariableRow {
  readonly item = input.required<DenseVariableItem>();
  readonly pinned = input(false);
  readonly changed = input(false);
  readonly togglePin = output<string>();
  readonly observed = output<DenseObservation>();

  protected readonly variable = bindVariable(() => this.item().ref);
  protected readonly inputScope = variableInput(this.variable, 'point');

  protected readonly unit = computed(() => this.item().info.unit || '');
  protected readonly blocked = computed(() => this.variable.block() !== null);
  protected readonly isStaged = computed(() => this.variable.staged() !== undefined);
  protected readonly unstageLabel = $localize`:@@widgetUnstageParam:Step-0 予約を解除`;
  protected readonly isNumeric = computed(() => {
    const type = this.item().info.type;
    return type === 'integer' || type === 'real';
  });
  protected readonly enumItems = computed(() => this.item().info.enum ?? []);
  protected readonly isWritableEnum = computed(
    () =>
      this.item().info.type === 'enum' && this.item().info.writable && this.enumItems().length > 0,
  );

  protected readonly pinLabel = computed(() =>
    this.pinned() ? unpinLabelText(this.item().info.name) : pinLabelText(this.item().info.name),
  );
  protected readonly nameSegments = computed(() => splitSignalName(this.item().info.name));
  protected readonly sliderAriaLabel = computed(() => sliderLabelText(this.item().info.name));
  protected readonly badgeTitle = computed(() => roleLabel(this.item().info));
  protected readonly nameTitle = computed(() => {
    const info = this.item().info;
    return info.description ? `${info.name} — ${info.description}` : info.name;
  });

  protected readonly min = computed(() => this.item().info.min ?? 0);
  protected readonly max = computed(() => this.item().info.max ?? 100);
  protected readonly sliderStep = computed(() => {
    const info = this.item().info;
    if (info.step && info.step > 0) return info.step;
    if (info.type === 'integer') return 1;
    const span = this.max() - this.min();
    return span > 0 ? span / 100 : 1;
  });

  /** Slider drag preview cleared automatically when writing becomes blocked. */
  protected readonly dragging = linkedSignal({
    source: this.inputScope.scope,
    computation: (): number | null => null,
  });

  /** Uncommitted user text in the numeric input, reset on block/key/info/point/session transitions. */
  protected readonly draft = variableDraft(this.variable, null, 'point');

  /**
   * Displayed value latched while focused so incoming live updates do not overwrite DOM `value`
   * and collapse an active text selection before typing or pasting, without marking the input edited.
   */
  protected readonly focusValue = linkedSignal({
    source: () =>
      [this.inputScope.scope(), this.variable.manualPending(), this.variable.staged()] as const,
    computation: (): string | null => null,
  });

  /** Live/pending value currently shown on the control. */
  private readonly shownValue = computed(() => {
    const dragging = this.variable.block() === null ? this.dragging() : null;
    return dragging ?? this.variable.pending() ?? this.variable.reading()?.value;
  });

  private readonly shownText = computed(() => {
    const value = this.shownValue();
    if (value === undefined || value === null) return '';
    return this.variable.text(value);
  });

  protected readonly emptyValue = computed(() => (this.variable.deferred() ? '…' : '—'));
  protected readonly boolChecked = computed(() => this.shownValue() === true);
  protected readonly boolOn = computed(() => {
    const value = this.variable.reading()?.value;
    return typeof value === 'boolean' ? String(value) : null;
  });
  protected readonly boolText = computed(() => {
    const value = this.item().info.writable ? this.shownValue() : this.variable.reading()?.value;
    if (typeof value !== 'boolean') return this.emptyValue();
    return value ? 'ON' : 'OFF';
  });

  protected readonly sliderPosition = computed(() => {
    const value = this.shownValue();
    return typeof value === 'number' && Number.isFinite(value) ? value : this.min();
  });

  protected readonly numberFieldValue = computed(
    () => this.draft() ?? this.focusValue() ?? this.shownText(),
  );

  protected readonly readout = computed(() => {
    const value = this.variable.reading()?.value;
    return value === undefined ? this.emptyValue() : this.variable.text(value);
  });

  protected readonly levelPercent = computed(() => {
    const value = this.variable.reading()?.value;
    const min = this.min();
    const max = this.max();
    if (typeof value !== 'number' || !Number.isFinite(value) || max <= min) return 0;
    const ratio = ((value - min) / (max - min)) * 100;
    return Math.max(0, Math.min(100, ratio));
  });

  protected readonly selectedEnum = computed(() => {
    const value = this.shownValue();
    return this.enumItems().some((opt) => opt.value === value) ? value : null;
  });

  protected readonly writeError = computed(() => {
    const status = this.variable.writeStatus();
    if (!isWriteError(status)) return null;
    const rendered = writeText(status);
    return rendered.english ? `${rendered.text} ${rendered.english}` : rendered.text;
  });

  protected readonly unsentText = computed(() =>
    this.variable.manualPending() === null
      ? null
      : unsentInputText(this.variable.text(this.variable.reading()?.value)),
  );

  protected readonly controlTitle = computed(() => {
    const why = blockText(this.variable.block(), this.variable.launcherReason()).text;
    if (why) return why;
    return this.writeError() ?? (this.variable.deferred() ? DEFERRED_VALUE_TEXT : '');
  });

  constructor() {
    let hadPending = false;
    effect(() => {
      const reading = this.variable.reading()?.value;
      const pending = this.variable.pending();
      const staging = this.variable.stagingMode();
      const status = this.variable.writeStatus();
      const writeRejected =
        status.kind === 'refused' || status.kind === 'failed' || status.kind === 'dropped';
      const key = this.item().key;
      const clearingPending = hadPending && pending === null;
      hadPending = pending !== null;
      if (reading === undefined && pending === null && !writeRejected && !clearingPending) return;
      this.observed.emit({ key, reading, pending, writeRejected, staging });
    });
  }

  protected toggleBool(): void {
    if (this.blocked()) return;
    this.variable.write(!this.boolChecked());
  }

  protected previewSlider(scope: VariableInputPin, value: number): void {
    if (this.inputScope.isCurrent(scope)) {
      this.focusValue.set(null);
      this.dragging.set(value);
    }
  }

  protected releaseSlider(scope: VariableInputPin, value: number): void {
    if (!this.inputScope.isCurrent(scope)) return;
    this.dragging.set(null);
    this.draft.set(null);
    this.focusValue.set(null);
    this.variable.clearInvalid();
    if (Number.isFinite(value)) {
      this.variable.write(value);
    }
  }

  protected beginFocus(scope: VariableInputPin, field: HTMLInputElement): void {
    if (!this.inputScope.isCurrent(scope)) return;
    if (this.focusValue() === null) {
      this.focusValue.set(field.value);
    }
  }

  protected latchIfFocused(scope: VariableInputPin, field: HTMLInputElement): void {
    if (this.isFocused(field)) {
      this.beginFocus(scope, field);
    }
  }

  protected latchSelection(scope: VariableInputPin, field: HTMLInputElement): void {
    const { selectionStart, selectionEnd } = field;
    if (selectionStart !== null && selectionEnd !== null && selectionStart !== selectionEnd) {
      this.latchIfFocused(scope, field);
    }
  }

  protected onNumberKeydown(
    scope: VariableInputPin,
    event: KeyboardEvent,
    field: HTMLInputElement,
  ): void {
    this.inputScope.guardRepeat(scope, event);
    if (
      !event.defaultPrevented &&
      event.key !== 'Enter' &&
      event.key !== 'Escape' &&
      event.key !== 'Tab'
    ) {
      this.latchIfFocused(scope, field);
    }
  }

  protected commitNumber(scope: VariableInputPin, event: Event, field: HTMLInputElement): void {
    if ((event as KeyboardEvent).isComposing || (event as KeyboardEvent).repeat) return;
    event.preventDefault();
    if (this.draft() === null) {
      const text = this.shownText();
      if (field.value !== text) {
        field.value = text;
      }
      this.focusValue.set(this.isFocused(field) && this.inputScope.isCurrent(scope) ? text : null);
      return;
    }
    this.submitDraft(scope, field, true);
  }

  protected commitOnBlur(scope: VariableInputPin, field: HTMLInputElement): void {
    this.focusValue.set(null);
    if (this.draft() !== null) {
      this.submitDraft(scope, field, false);
      return;
    }
    const text = this.numberFieldValue();
    if (field.value !== text) {
      field.value = text;
    }
  }

  protected cancelDraft(scope: VariableInputPin, event: Event, field: HTMLInputElement): void {
    if ((event as KeyboardEvent).isComposing) return;
    this.draft.set(null);
    this.variable.clearInvalid();
    const text = this.shownText();
    if (field.value !== text) {
      field.value = text;
    }
    this.focusValue.set(this.isFocused(field) && this.inputScope.isCurrent(scope) ? text : null);
  }

  protected chooseEnum(scope: VariableInputPin, raw: string): void {
    if (!this.inputScope.isCurrent(scope) || raw === '') return;
    const value = Number(raw);
    if (Number.isFinite(value)) {
      this.variable.write(value);
    }
  }

  private isFocused(field: HTMLInputElement): boolean {
    return field.ownerDocument.activeElement === field;
  }

  private submitDraft(scope: VariableInputPin, field: HTMLInputElement, keepFocus: boolean): void {
    const raw = this.draft();
    if (raw === null) return;
    const info = this.variable.info() ?? this.item().info;
    if (!this.inputScope.isCurrent(scope)) {
      this.draft.set(null);
      this.focusValue.set(null);
      this.variable.clearInvalid();
      const text = this.shownText();
      if (field.value !== text) {
        field.value = text;
      }
      return;
    }
    const parsed = parseNumber(info, raw);
    if ('problem' in parsed) {
      this.variable.reject(numberProblemText(parsed.problem, info));
      return;
    }
    this.draft.set(null);
    this.variable.write(parsed.value);
    // Flush any linkedSignal reset from manualPending() or staged() before latching the post-commit display text.
    this.focusValue();
    const text = this.shownText();
    if (field.value !== text) {
      field.value = text;
    }
    this.focusValue.set(keepFocus && this.isFocused(field) ? text : null);
  }
}
