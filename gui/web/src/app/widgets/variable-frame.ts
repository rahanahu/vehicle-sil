import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { isWriteError } from '@vehicle-sil/gui-client/low';
import {
  DEFERRED_VALUE_TEXT,
  blockText,
  conditionText,
  roleLabel,
  unsentInputText,
  writeText,
} from './labels';
import { VariableBinding } from './variable-binding';

/**
 * 部品の枠: 変数の名前、役割、単位、中身（部品が差し込む）、値の状態、書き込みの様子、書けない理由。どの部品も
 * この枠に入れる（自分で作る部品も）。読み上げでは、枠が 1 つのまとまり（名前つき）になる。
 *
 * 中身の操作には `[attr.aria-labelledby]="variable.id + '-name'"`（名前）と
 * `[attr.aria-describedby]="variable.id + '-why'"`（書けない理由）を付ける。
 */
@Component({
  selector: 'app-variable-frame',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="frame"
      role="group"
      [attr.aria-labelledby]="variable().id + '-name'"
      [attr.data-condition]="variable().condition().kind"
      [attr.data-write]="variable().writeStatus().kind"
      [attr.data-availability]="variable().availability()"
      [attr.data-variable]="variable().ref().peer + '/' + variable().ref().name"
    >
      <header class="head">
        <span class="name" [id]="variable().id + '-name'" [attr.title]="description()">
          {{ label() ?? variable().ref().name }}
        </span>
        @if (role()) {
          <span class="role">{{ role() }}</span>
        }
        @if (isStaged()) {
          <span class="staged-badge" data-testid="widget-staged">
            <span i18n="@@widgetStagedBadge">Step-0 予約済み</span>
            @if (variable().stagingMode()) {
              <button
                type="button"
                class="unstage-btn"
                data-testid="widget-unstage"
                [attr.aria-label]="unstageLabel"
                [attr.title]="unstageLabel"
                (click)="variable().unstage()"
              >
                ×
              </button>
            }
          </span>
        }
        @if (variable().availability() === 'inactive') {
          <!-- 表示だけ。操作は止めない -->
          <span class="unused" title="この ECU はいま使っていません" i18n-title i18n>未使用</span>
        }
      </header>
      <div class="body">
        <ng-content />
      </div>
      <p class="condition" data-testid="widget-condition">
        @if (condition().mark) {
          <span class="mark" aria-hidden="true">{{ condition().mark }}</span>
        }
        {{ condition().text }}
      </p>
      @if (writable()) {
        <!-- 書き込みの誤りは alert、それ以外の様子は status。領域は中身が変わる前から置いておく -->
        <p class="write" role="status" data-testid="widget-write">
          @if (unsentText(); as text) {
            <span data-testid="widget-unsent">{{ text }}</span>
          } @else if (!failed()) {
            @if (stagedStatusText(); as stagedText) {
              <span class="mark" aria-hidden="true">✓</span>
              {{ stagedText }}
            } @else {
              @if (write().mark) {
                <span class="mark" aria-hidden="true">{{ write().mark }}</span>
              }
              {{ write().text }}
            }
          }
        </p>
        <p class="write error" role="alert" data-testid="widget-error">
          @if (failed()) {
            <span class="mark" aria-hidden="true">{{ write().mark }}</span>
            {{ write().text }}
            @if (write().english; as english) {
              <span lang="en">{{ english }}</span>
            }
          }
        </p>
        <p class="why" [id]="variable().id + '-why'" data-testid="widget-why">
          <span [attr.lang]="why().english ? 'en' : null">{{ why().text }}</span>
          @if (stagingHint(); as hint) {
            <span>{{ hint }}</span>
          }
          @if (variable().availability() === 'inactive') {
            <!-- 操作に Tab で入ったとき、理由の文と一緒に読まれる（見た目には出さない） -->
            <span class="sr" i18n>この ECU はいま使っていません</span>
          }
        </p>
      }
    </section>
  `,
  styles: `
    :host {
      display: block;
      min-inline-size: 0;
    }

    .frame {
      display: grid;
      gap: var(--app-space-2);
      padding: 10px 12px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: var(--mat-sys-corner-medium);
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
      box-shadow: var(--pw-shadow-sm);
      min-inline-size: 0;
    }

    .head {
      display: flex;
      flex-wrap: wrap;
      gap: var(--app-space-2);
      align-items: baseline;
      padding-block-end: 6px;
      border-block-end: 1px solid var(--pw-border-subtle, var(--mat-sys-outline-variant));
      min-inline-size: 0;
    }

    .name {
      font: var(--mat-sys-title-small);
      color: var(--pw-text, var(--mat-sys-on-surface));
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }

    .role {
      font: var(--mat-sys-label-small);
      color: var(--pw-text-muted, var(--mat-sys-on-surface-variant));
    }

    .staged-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--pw-warn-border, var(--mat-sys-outline));
      background: var(--pw-warn-soft, var(--mat-sys-tertiary-container));
      color: var(--pw-warn-ink, var(--mat-sys-on-tertiary-container));
      font: var(--mat-sys-label-small);
      font-weight: 600;
    }

    .unstage-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      line-height: 1;
      padding: 0 2px;
      cursor: pointer;
    }

    .unstage-btn:focus-visible {
      outline: 2px solid var(--pw-accent);
      outline-offset: 1px;
    }

    .body {
      min-inline-size: 0;
      color: var(--pw-text, var(--mat-sys-on-surface));
    }

    p {
      margin: 0;
      font: var(--mat-sys-body-small);
      color: var(--pw-text-muted, var(--mat-sys-on-surface-variant));
      overflow-wrap: anywhere;
    }

    p:empty {
      display: none;
    }

    .error {
      color: var(--mat-sys-error);
    }

    [data-condition='stale'] .condition,
    [data-condition='missing'] .condition {
      color: var(--mat-sys-error);
    }

    /* ECU がいま使っていない変数の値と操作は薄くする（操作はそのまま使える）。見出し、印、理由、誤りの文、フォーカスの輪は
       薄くしない（小さい文字のコントラストを保つ） */
    [data-availability='inactive'] .body {
      opacity: 0.6;
    }

    .sr {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .unused {
      font: var(--mat-sys-label-small);
      color: var(--mat-sys-on-surface-variant);
    }

    .mark {
      margin-inline-end: var(--app-space-1);
    }
  `,
})
export class VariableFrame {
  /** 部品のつながり（bindVariable の戻り値）。 */
  readonly variable = input.required<VariableBinding>();
  /** 見出しに出す名前（省くと変数の名前）。 */
  readonly label = input<string | null | undefined>(null);
  /** 書く部品か（書き込みの様子と、書けない理由の欄を出す）。 */
  readonly writable = input(false);

  protected readonly role = computed(() => roleLabel(this.variable().info()));
  protected readonly description = computed(() => this.variable().info()?.description || null);
  protected readonly condition = computed(() =>
    this.variable().deferred()
      ? { mark: '…', text: DEFERRED_VALUE_TEXT }
      : conditionText(this.variable().condition()),
  );
  protected readonly write = computed(() => writeText(this.variable().writeStatus()));
  protected readonly unsentText = computed(() => {
    const variable = this.variable();
    return variable.manualPending() === null
      ? null
      : unsentInputText(variable.text(variable.reading()?.value));
  });
  protected readonly failed = computed(() => isWriteError(this.variable().writeStatus()));
  protected readonly why = computed(() =>
    blockText(this.variable().block(), this.variable().launcherReason()),
  );
  protected readonly isStaged = computed(() => this.variable().staged() !== undefined);
  protected readonly unstageLabel = $localize`:@@widgetUnstageParam:Step-0 予約を解除`;
  protected readonly stagedStatusText = computed(() =>
    this.variable().stagingMode() && this.isStaged()
      ? $localize`:@@widgetStagedAppliedNextStart:次の実行開始時に Step 0 で適用されます`
      : null,
  );
  protected readonly stagingHint = computed(() =>
    this.variable().stagingMode() && !this.isStaged() && this.why().text === ''
      ? $localize`:@@widgetStagingHint:実行開始時の Step 0 に適用するパラメーター値を予約できます`
      : null,
  );
}
