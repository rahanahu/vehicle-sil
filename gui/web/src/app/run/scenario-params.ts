import { Component, computed, effect, input, model, output } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import type { CheckScenario, ScenarioParamValue } from '@vehicle-sil/gui-client';
import {
  buildScenarioParamRows,
  parseScenarioParamText,
  type ParamRow,
} from '@vehicle-sil/gui-client/ui';
import { paramProvenanceLabel } from './labels';

function sameParamOverrides(
  a: Readonly<Record<string, ScenarioParamValue>>,
  b: Readonly<Record<string, ScenarioParamValue>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]));
}

/**
 * シナリオのパラメータ確認・上書き表:
 * `check.scenario.params`・`param_meta`・`missing_params` を組み合わせて、実効値・由来バッジ・
 * 型に応じた入力欄（候補リスト / 真偽値 / 整数 / 数値 / 文字列）・個別および一括リセットを提供する。
 */
@Component({
  selector: 'app-scenario-params',
  imports: [MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule],
  template: `
    @if (rows().length > 0) {
      <section class="params" data-testid="scenario-params-panel">
        <div class="header">
          <h3 class="heading" i18n>パラメータ</h3>
          @if (hasChanges()) {
            <button
              matButton
              type="button"
              data-testid="params-reset-all"
              [disabled]="locked()"
              (click)="resetAll()"
              i18n
            >
              すべてリセット
            </button>
          }
        </div>
        @if (missingCount() > 0) {
          <p class="missing-banner" role="status" data-testid="params-missing-banner" i18n>
            必須パラメータが {{ missingCount() }} 件未指定です。値を入力してください。
          </p>
        }
        <ul class="list" aria-label="シナリオのパラメータ" i18n-aria-label>
          @for (row of rows(); track row.name) {
            <li
              class="row"
              [class.missing]="row.missing"
              [class.overridden]="row.overridden"
              [class.invalid]="row.invalid"
              [attr.data-testid]="'param-row-' + row.name"
              [attr.data-provenance]="row.provenance"
              [attr.data-missing]="row.missing ? 'true' : null"
            >
              <div class="meta">
                <code class="name" lang="en">{{ row.name }}</code>
                <span
                  class="badge"
                  [attr.data-source]="row.provenance"
                  [attr.data-testid]="'param-badge-' + row.name"
                  >{{ provenanceText(row) }}</span
                >
                @if (row.type) {
                  <span class="type" lang="en">{{ row.type }}</span>
                }
                @if (row.overridden || hasDraft(row.name)) {
                  <button
                    matButton
                    type="button"
                    class="reset"
                    [attr.data-testid]="'param-reset-' + row.name"
                    [disabled]="locked()"
                    (click)="resetOne(row.name)"
                    i18n
                  >
                    戻す
                  </button>
                }
              </div>
              @if (row.description) {
                <p class="desc" lang="en">{{ row.description }}</p>
              }
              <div class="control">
                @switch (row.control) {
                  @case ('select') {
                    <mat-form-field class="field" subscriptSizing="dynamic">
                      <mat-select
                        [aria-label]="row.name"
                        [attr.aria-invalid]="row.invalid"
                        [attr.data-testid]="'param-input-' + row.name"
                        [value]="
                          row.effectiveValue === undefined && !hasDraft(row.name)
                            ? null
                            : row.displayText
                        "
                        [disabled]="locked()"
                        (valueChange)="onSelect(row, $event)"
                      >
                        @if (row.missing) {
                          <mat-option [value]="null" disabled i18n>選択してください</mat-option>
                        }
                        @for (option of row.values ?? []; track option) {
                          <mat-option [value]="option">{{ option }}</mat-option>
                        }
                      </mat-select>
                    </mat-form-field>
                  }
                  @case ('boolean') {
                    <mat-form-field class="field" subscriptSizing="dynamic">
                      <mat-select
                        [aria-label]="row.name"
                        [attr.data-testid]="'param-input-' + row.name"
                        [value]="
                          row.effectiveValue === undefined ? null : String(row.effectiveValue)
                        "
                        [disabled]="locked()"
                        (valueChange)="onBoolean(row, $event)"
                      >
                        @if (row.missing) {
                          <mat-option [value]="null" disabled i18n>選択してください</mat-option>
                        }
                        <mat-option value="true">{{ 'true' }}</mat-option>
                        <mat-option value="false">{{ 'false' }}</mat-option>
                      </mat-select>
                    </mat-form-field>
                  }
                  @default {
                    <mat-form-field class="field" subscriptSizing="dynamic">
                      <input
                        matInput
                        type="text"
                        [attr.inputmode]="
                          row.control === 'integer'
                            ? 'numeric'
                            : row.control === 'number'
                              ? 'decimal'
                              : null
                        "
                        [attr.aria-label]="row.name"
                        [attr.aria-invalid]="row.invalid"
                        [attr.data-testid]="'param-input-' + row.name"
                        [placeholder]="row.missing ? missingPlaceholder : ''"
                        [value]="row.displayText"
                        [disabled]="locked()"
                        #inputEl
                        (input)="onTextInput(row, inputEl.value)"
                      />
                    </mat-form-field>
                  }
                }
              </div>
              @if (row.invalid) {
                <p class="error" role="status" [attr.data-testid]="'param-error-' + row.name">
                  @if (row.invalidReason === 'unsafe-integer') {
                    <ng-container i18n
                      >整数は -9007199254740991 から 9007199254740991
                      の範囲で入力してください。</ng-container
                    >
                  } @else if (row.invalidReason === 'integer') {
                    <ng-container i18n>整数を入力してください。</ng-container>
                  } @else if (row.invalidReason === 'boolean') {
                    <ng-container i18n>true または false を選んでください。</ng-container>
                  } @else {
                    <ng-container i18n>数値を入力してください。</ng-container>
                  }
                </p>
              }
            </li>
          }
        </ul>
      </section>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .params {
      margin-block-start: var(--app-space-3);
      padding-block-start: var(--app-space-2);
      border-block-start: 1px solid var(--mat-sys-outline-variant);
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--app-space-2);
      margin-block-end: var(--app-space-2);
    }
    .heading {
      margin: 0;
      font: var(--mat-sys-title-small);
    }
    .missing-banner {
      margin: 0 0 var(--app-space-2);
      padding: var(--app-space-1) var(--app-space-2);
      border-inline-start: 3px solid var(--mat-sys-error);
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
      border-radius: var(--mat-sys-corner-small);
      font: var(--mat-sys-body-small);
    }
    .list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      gap: var(--app-space-2);
    }
    .row {
      display: grid;
      gap: var(--app-space-1);
      padding: var(--app-space-2);
      border: 1px solid var(--mat-sys-outline-variant);
      border-radius: var(--mat-sys-corner-small);
      background: var(--mat-sys-surface-container-lowest);
    }
    .row.missing {
      border-color: var(--mat-sys-error);
      background: var(--mat-sys-surface-container-low);
    }
    .row.overridden {
      border-inline-start: 3px solid var(--mat-sys-primary);
    }
    .meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--app-space-1) var(--app-space-2);
    }
    .name {
      font: var(--mat-sys-label-large);
    }
    .badge {
      padding: 1px 6px;
      border-radius: 4px;
      font: var(--mat-sys-label-small);
      font-weight: 600;
      background: var(--mat-sys-surface-container-high);
      color: var(--mat-sys-on-surface-variant);
    }
    .badge[data-source='override'] {
      background: var(--mat-sys-primary-container);
      color: var(--mat-sys-on-primary-container);
    }
    .badge[data-source='missing'] {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }
    .badge[data-source='case'],
    .badge[data-source='variant'] {
      background: var(--mat-sys-secondary-container);
      color: var(--mat-sys-on-secondary-container);
    }
    .type {
      font: var(--mat-sys-label-small);
      color: var(--mat-sys-on-surface-variant);
    }
    .reset {
      margin-inline-start: auto;
    }
    .desc {
      margin: 0;
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-on-surface-variant);
    }
    .field {
      inline-size: 100%;
    }
    .error {
      margin: 0;
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-error);
    }
  `,
})
export class ScenarioParamsPanel {
  readonly scenario = input<CheckScenario | null>(null);
  /** ユーザーが選択した構成ファイル（指定時は照合結果ではなく選択状態に編集寿命を結び付ける）。 */
  readonly configFile = input<string | null | undefined>(undefined);
  /** ユーザーが選択した実効シナリオパス。 */
  readonly scenarioFile = input<string | null | undefined>(undefined);
  /** ユーザーが選択したケース名。 */
  readonly selectedCase = input<string | null | undefined>(undefined);
  /** ユーザーが上書きしたパラメータ（正しい JSON 型）。 */
  readonly overrides = model<Readonly<Record<string, ScenarioParamValue>>>({});
  /** 入力中の生テキストドラフト（親と共有すると、一覧更新・画面遷移・フリーラン切替をまたいで保持される）。 */
  readonly drafts = model<Readonly<Record<string, string>>>({});
  /** 実行中などで編集できないとき。 */
  readonly locked = input(false);
  /** テキスト入力中の不正な値があるか。 */
  readonly invalidChange = output<boolean>();

  private lastScenarioKey: string | null | undefined = undefined;
  private lastOwnOverrides: Readonly<Record<string, ScenarioParamValue>> | null = null;
  private lastEmittedInvalid: boolean | null = null;

  protected readonly missingPlaceholder = $localize`必須`;
  protected readonly String = String;

  private readonly scenarioKey = computed<string | null>(() => {
    const file = this.configFile();
    const scenario = this.scenarioFile();
    const chosenCase = this.selectedCase();
    if (file !== undefined || scenario !== undefined || chosenCase !== undefined) {
      if (scenario === null) return null;
      const resolvedScenario = scenario ?? this.scenario()?.file ?? null;
      if (resolvedScenario === null) return null;
      return `${file ?? ''}\0${resolvedScenario}\0${chosenCase ?? ''}`;
    }
    const sc = this.scenario();
    return sc ? `${sc.file}\0${sc.case ?? ''}` : null;
  });

  protected readonly rows = computed<ParamRow[]>(() =>
    buildScenarioParamRows(this.scenario(), this.overrides(), this.drafts()),
  );
  protected readonly missingCount = computed(() => this.rows().filter((row) => row.missing).length);
  protected readonly hasInvalid = computed(() => this.rows().some((row) => row.invalid));
  protected readonly hasChanges = computed(
    () => Object.keys(this.overrides()).length > 0 || Object.keys(this.drafts()).length > 0,
  );

  constructor() {
    effect(() => {
      this.syncScenarioKey();
    });
    effect(() => {
      const current = this.overrides();
      if (this.lastOwnOverrides === null) {
        this.lastOwnOverrides = current;
        return;
      }
      if (sameParamOverrides(current, this.lastOwnOverrides)) {
        this.lastOwnOverrides = current;
        return;
      }
      this.lastOwnOverrides = current;
      if (Object.keys(this.drafts()).length > 0) {
        this.drafts.set({});
      }
    });
    effect(() => {
      this.emitInvalidIfChanged();
    });
  }

  protected provenanceText(row: ParamRow): string {
    return paramProvenanceLabel(row.provenance, row.rawFrom);
  }

  protected hasDraft(name: string): boolean {
    return Object.hasOwn(this.drafts(), name);
  }

  protected onSelect(row: ParamRow, value: string | null): void {
    if (value === null) return;
    this.syncScenarioKey();
    const parsed = parseScenarioParamText(value, 'select', row.type, row.resolvedValue);
    if (parsed.ok) {
      this.clearDraft(row.name);
      this.setOverride(row.name, parsed.value);
    } else {
      this.drafts.update((current) => ({ ...current, [row.name]: value }));
    }
    this.emitInvalidIfChanged();
  }

  protected onBoolean(row: ParamRow, value: string | null): void {
    if (value !== 'true' && value !== 'false') return;
    this.syncScenarioKey();
    this.clearDraft(row.name);
    this.setOverride(row.name, value === 'true');
    this.emitInvalidIfChanged();
  }

  protected onTextInput(row: ParamRow, raw: string): void {
    this.syncScenarioKey();
    this.drafts.update((current) => ({ ...current, [row.name]: raw }));
    const parsed = parseScenarioParamText(raw, row.control, row.type, row.resolvedValue);
    if (parsed.ok) {
      this.setOverride(row.name, parsed.value);
    }
    this.emitInvalidIfChanged();
  }

  protected resetOne(name: string): void {
    this.clearDraft(name);
    const current = this.overrides();
    if (Object.hasOwn(current, name)) {
      const next = { ...current };
      delete next[name];
      this.lastOwnOverrides = next;
      this.overrides.set(next);
    }
    this.emitInvalidIfChanged();
  }

  protected resetAll(): void {
    this.drafts.set({});
    if (Object.keys(this.overrides()).length > 0) {
      const next: Readonly<Record<string, ScenarioParamValue>> = {};
      this.lastOwnOverrides = next;
      this.overrides.set(next);
    }
    this.emitInvalidIfChanged();
  }

  private emitInvalidIfChanged(): void {
    // When scenario metadata is absent while preserved drafts still exist,
    // do not falsely clear the parent's paramInvalid flag before metadata arrives.
    if (this.scenario() === null && Object.keys(this.drafts()).length > 0) return;
    const invalid = this.hasInvalid();
    if (invalid !== this.lastEmittedInvalid) {
      this.lastEmittedInvalid = invalid;
      this.invalidChange.emit(invalid);
    }
  }

  private syncScenarioKey(): void {
    const key = this.scenarioKey();
    if (this.lastScenarioKey !== undefined && key !== this.lastScenarioKey) {
      this.drafts.set({});
    }
    this.lastScenarioKey = key;
  }

  private clearDraft(name: string): void {
    this.drafts.update((current) => {
      if (!Object.hasOwn(current, name)) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  }

  private setOverride(name: string, value: ScenarioParamValue): void {
    const next = { ...this.overrides(), [name]: value };
    this.lastOwnOverrides = next;
    this.overrides.set(next);
  }
}
