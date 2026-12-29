import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import type { VariableRef } from '@vehicle-sil/gui-client';
import { isWriteError } from '@vehicle-sil/gui-client/low';
import { RunAction } from '../core/session/run-action';
import { blockText, busToggleLabel, writeText } from './labels';
import { bindVariable } from './variable-binding';
import { variableInput } from './variable-state';

/**
 * ECU の見出しに置く「バスにつなぐ」のスイッチ（vehicle-sil がどの ECU にも付ける入力 `ecu.connected`）。
 * 外れている間（読んだ値が false）は、印と文で出す（ホストの `data-connected` が "false" になるので、まとまりの
 * 側も印を付けられる）。書き込みの扱いはほかの部品と同じ（bindVariable）。
 */
@Component({
  selector: 'app-bus-connection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RunAction, MatSlideToggleModule],
  host: {
    '[attr.data-connected]': 'connected()',
    '[attr.data-variable]': "ref().peer + '/' + ref().name",
    'data-testid': 'bus-connection',
  },
  template: `
    @if (showPeer()) {
      <span class="peer pw-mono" data-testid="bus-connection-peer">{{ ref().peer }}</span>
    }
    <mat-slide-toggle
      data-testid="bus-toggle"
      [checked]="checked()"
      appRunAction
      [appRunActionContext]="inputScope.actionContext()"
      [disabled]="variable.block() !== null"
      disabledInteractive
      [aria-label]="toggleLabel()"
      [aria-describedby]="variable.id + '-state'"
      (change)="variable.write($event.checked)"
      i18n
    >
      バスにつなぐ
    </mat-slide-toggle>
    <p class="state" [id]="variable.id + '-state'" role="status" data-testid="bus-state">
      @if (connected() === 'false') {
        <span class="mark" aria-hidden="true">⚠</span>
        <ng-container i18n
          >この ECU
          はバスから外れています（CAN、LIN、イーサネットに送らず、受けません。ステップは動き続けます）。</ng-container
        >
      }
      @if (why().text) {
        <span [attr.lang]="why().english ? 'en' : null">{{ why().text }}</span>
      }
    </p>
    <p class="state error" role="alert" data-testid="bus-error">
      @if (error(); as text) {
        <span class="mark" aria-hidden="true">⚠</span>{{ text }}
      }
    </p>
  `,
  styles: `
    :host {
      display: flex;
      flex-wrap: wrap;
      gap: var(--app-space-1) var(--app-space-3);
      align-items: center;
      margin-block-end: var(--app-space-2);
    }

    .peer {
      padding: 1px 6px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 4px;
      font-size: 0.75rem;
      font-weight: 600;
      background: var(--pw-surface-2, var(--mat-sys-surface-container));
      color: var(--pw-text-muted, var(--mat-sys-on-surface-variant));
      overflow-wrap: anywhere;
    }

    .state {
      margin: 0;
      font: var(--mat-sys-body-small);
      color: var(--mat-sys-on-surface-variant);
      overflow-wrap: anywhere;
    }

    .state:empty {
      display: none;
    }

    :host([data-connected='false']) .state,
    .error {
      color: var(--mat-sys-error);
    }

    .mark {
      margin-inline-end: var(--app-space-1);
    }
  `,
})
export class BusConnection {
  readonly ref = input.required<VariableRef>();
  readonly showPeer = input(false);
  protected readonly variable = bindVariable(this.ref, { immediate: true });
  protected readonly inputScope = variableInput(this.variable);

  /** 読んだ値で: "true"、"false"、まだわからなければ null。 */
  protected readonly connected = computed(() => {
    const value = this.variable.reading()?.value;
    return typeof value === 'boolean' ? String(value) : null;
  });
  /** スイッチの位置: 送っていて結果がまだなら送った値、なければ読んだ値（わからなければ、つないでいる）。 */
  protected readonly checked = computed(() => {
    const shown = this.variable.pending() ?? this.variable.reading()?.value;
    return shown !== false;
  });
  protected readonly toggleLabel = computed(() => busToggleLabel(this.ref().peer));
  protected readonly why = computed(() =>
    blockText(this.variable.block(), this.variable.launcherReason()),
  );
  protected readonly error = computed(() => {
    const status = this.variable.writeStatus();
    return isWriteError(status) ? writeText(status).text : null;
  });
}
