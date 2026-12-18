import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';
import { errorMessage } from '@vehicle-sil/gui-client/low';
import { CanMonitor } from '../core/session/can-monitor';

/**
 * `/can` 画面の外部 SIL Kit レジストリ接続パネルおよび接続エラー表示。
 */
@Component({
  selector: 'app-can-external-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open()) {
      <section
        class="box filter-bar gap-b"
        data-testid="can-external-panel"
        aria-label="外部 SIL Kit レジストリ接続"
        i18n-aria-label
      >
        <div class="row filters-row">
          <label class="f-ctl f-data">
            <span class="f-lbl" i18n>レジストリ URI</span>
            <input
              #extUriInput
              type="text"
              class="f-in pw-mono"
              data-testid="can-external-uri"
              [placeholder]="'silkit://127.0.0.1:8500'"
              [disabled]="isExternalActive() || externalBusy()"
              [value]="externalUri()"
              (input)="onExternalUriInput(extUriInput.value)"
            />
          </label>
          <label class="f-ctl">
            <span class="f-lbl" i18n>ネットワーク</span>
            <input
              #extNetInput
              type="text"
              class="f-in pw-mono"
              data-testid="can-external-networks"
              [placeholder]="'CAN1'"
              [disabled]="isExternalActive() || externalBusy()"
              [value]="externalNetworks()"
              (input)="onExternalNetworksInput(extNetInput.value)"
            />
          </label>
          <label class="f-ctl">
            <span class="f-lbl" i18n>参加者名</span>
            <input
              #extNameInput
              type="text"
              class="f-in pw-mono"
              data-testid="can-external-name"
              placeholder="任意"
              i18n-placeholder
              [disabled]="isExternalActive() || externalBusy()"
              [value]="externalParticipantName()"
              (input)="onExternalNameInput(extNameInput.value)"
            />
          </label>
          @if (isExternalActive()) {
            <button
              type="button"
              class="tool-btn"
              data-testid="can-external-disconnect"
              [disabled]="externalBusy()"
              (click)="disconnectExternal()"
              i18n
            >
              切断
            </button>
          } @else {
            <button
              type="button"
              class="tool-btn"
              data-testid="can-external-connect"
              [disabled]="
                externalBusy() || (monitor.appLoaded() && !monitor.supportsExternalMonitor())
              "
              (click)="connectExternal()"
              i18n
            >
              接続
            </button>
          }
        </div>
        @if (monitor.appLoaded() && !monitor.supportsExternalMonitor()) {
          <p class="sub count-bar" data-testid="can-external-unsupported" i18n>
            このランチャーはスタンドアロン外部 CAN モニター（can-monitor）に対応していません。
          </p>
        }
      </section>
    }

    @if (externalErrorMessage(); as extErr) {
      <p class="pad mb2 banner t-err" role="alert" data-testid="can-external-error">
        {{ extErr }}
      </p>
    }
  `,
  styles: `
    :host,
    .f-ctl,
    .f-in {
      min-inline-size: 0;
    }

    :host {
      display: block;
      --b: var(--mat-sys-outline-variant);
      --m: var(--mat-sys-on-surface-variant);
      --r: var(--mat-sys-corner-small);
      --s: var(--app-space-2);
      --p: var(--pw-accent, var(--mat-sys-primary));
    }

    :host:empty {
      display: none;
    }

    p,
    .banner {
      margin: 0 0 var(--s);
    }

    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s);
    }

    .gap-b {
      margin-block-end: var(--app-space-3);
    }

    .box {
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      box-shadow: var(--pw-shadow-sm);
    }

    .pad {
      padding: var(--s) var(--app-space-3);
    }

    .t-err {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }

    .sub,
    .banner {
      overflow-wrap: anywhere;
      font-variant-numeric: tabular-nums;
    }

    .sub {
      font: var(--mat-sys-body-small);
      color: var(--m);
    }

    .banner {
      border-radius: var(--r);
    }

    .tool-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      block-size: 30px;
      padding: 3px 10px;
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--mat-sys-on-surface);
      font: inherit;
      font-size: 0.8125rem;
      font-weight: 500;
      line-height: 1.25;
      white-space: nowrap;
      cursor: pointer;
    }

    .tool-btn:hover:not(:disabled) {
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
      color: var(--mat-sys-on-surface);
    }

    .tool-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .tool-btn:focus-visible {
      outline: 2px solid var(--p);
      outline-offset: -2px;
    }

    .filter-bar {
      padding: 8px 12px;
    }

    .filters-row {
      gap: 6px;
    }

    .f-ctl {
      display: inline-flex;
      align-items: stretch;
      block-size: 30px;
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 6px;
      background: var(--pw-surface, var(--mat-sys-surface));
      overflow: hidden;
      flex: 0 1 auto;
    }

    .f-ctl:focus-within {
      border-color: var(--p);
      outline: 1px solid var(--p);
    }

    .f-lbl {
      display: inline-flex;
      align-items: center;
      padding: 0 8px;
      background: var(--pw-surface-subtle, var(--mat-sys-surface-container-low));
      border-inline-end: 1px solid var(--pw-border-subtle, var(--b));
      color: var(--m);
      font-size: 0.72rem;
      font-weight: 600;
      white-space: nowrap;
      user-select: none;
    }

    .f-in {
      block-size: 100%;
      border: 0;
      background: transparent;
      color: var(--mat-sys-on-surface);
      font: inherit;
      font-size: 0.8rem;
      padding: 0 8px;
      outline: none;
    }

    .f-data {
      flex: 1 1 11rem;
      max-inline-size: 19rem;
    }

    .f-data .f-in {
      inline-size: 100%;
    }

    .count-bar {
      margin-block-start: var(--s);
    }
  `,
})
export class CanExternalPanel {
  protected readonly monitor = inject(CanMonitor);

  readonly open = input(false);

  protected readonly externalUri = signal('silkit://127.0.0.1:8500');
  protected readonly externalNetworks = signal('CAN1');
  protected readonly externalParticipantName = signal('');
  protected readonly externalBusy = signal(false);
  protected readonly externalActionError = linkedSignal<string, string | null>({
    source: () => this.monitor.runId() ?? '',
    computation: () => null,
  });
  private externalInputsDirty = false;

  protected readonly externalMonitor = this.monitor.monitor;
  protected readonly isExternalActive = computed(() => {
    const state = this.externalMonitor()?.state;
    return state === 'connecting' || state === 'recording';
  });
  protected readonly externalErrorMessage = computed<string | null>(() => {
    const actionErr = this.externalActionError();
    if (actionErr) return actionErr;
    const ext = this.externalMonitor();
    if (ext?.state === 'failed') {
      return ext.error || $localize`外部 SIL Kit レジストリへの接続に失敗しました。`;
    }
    return null;
  });

  constructor() {
    // 未編集の入力欄は接続中の外部モニター設定へ同期する
    effect(() => {
      const ext = this.externalMonitor();
      if (ext !== null && !this.externalInputsDirty) {
        this.externalUri.set(ext.registry_uri);
        this.externalNetworks.set(ext.networks.join(', '));
        this.externalParticipantName.set(ext.participant_name ?? '');
      }
    });
  }

  protected onExternalUriInput(value: string): void {
    this.externalInputsDirty = true;
    this.externalUri.set(value);
  }

  protected onExternalNetworksInput(value: string): void {
    this.externalInputsDirty = true;
    this.externalNetworks.set(value);
  }

  protected onExternalNameInput(value: string): void {
    this.externalInputsDirty = true;
    this.externalParticipantName.set(value);
  }

  protected async connectExternal(): Promise<void> {
    const uri = this.externalUri().trim();
    const networks = [
      ...new Set(
        this.externalNetworks()
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    ];
    if (!uri) {
      this.externalActionError.set(
        $localize`Registry URI を入力してください（例: silkit://127.0.0.1:8500）。`,
      );
      return;
    }
    if (networks.length === 0) {
      this.externalActionError.set(
        $localize`監視する CAN ネットワーク名を 1 つ以上入力してください。`,
      );
      return;
    }
    const name = this.externalParticipantName().trim();
    this.externalActionError.set(null);
    this.externalBusy.set(true);
    try {
      await this.monitor.startExternalMonitor({
        registry_uri: uri,
        networks,
        ...(name ? { participant_name: name } : {}),
      });
      this.externalInputsDirty = false;
    } catch (error) {
      this.externalActionError.set(errorMessage(error));
    } finally {
      this.externalBusy.set(false);
    }
  }

  protected async disconnectExternal(): Promise<void> {
    this.externalActionError.set(null);
    this.externalBusy.set(true);
    try {
      await this.monitor.stopExternalMonitor();
    } catch (error) {
      this.externalActionError.set(errorMessage(error));
    } finally {
      this.externalBusy.set(false);
    }
  }
}
