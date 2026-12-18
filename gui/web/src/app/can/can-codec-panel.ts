import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type {
  CanCodecConflictDetail,
  CanCodecDbcMode,
  CanCodecInfo,
  CanCodecInvalidDetail,
  CanCodecRegisterRequest,
  CanCodecSyncWarning,
  CanCodecUnregisterRequest,
} from '@vehicle-sil/gui-client/can';

interface CodecNetworkGroup {
  readonly network: string;
  readonly items: readonly CanCodecInfo[];
}

async function readFileAsText(file: File, isDbc: boolean): Promise<string> {
  if (isDbc && typeof file.arrayBuffer === 'function' && typeof TextDecoder !== 'undefined') {
    const buf = await file.arrayBuffer();
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return new TextDecoder('windows-1252').decode(buf);
    }
  }
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('failed to read file'));
    reader.readAsText(file);
  });
}

/**
 * `/can` 画面のネットワーク単位 CAN / J1939 シグナル定義（DBC / YAML / JSON）管理パネル。
 *
 * - ローカルファイルアップロードまたはワークスペース相対パスからネットワークごとに定義を登録する。
 * - `.dbc` 対象時のみ DBC 解釈モード（`auto` / `raw` / `j1939`）を選択・送信する。
 * - 登録済み定義の一覧表示、個別解除、ネットワーク一括解除、および構造化エラー（競合・DBC 多重化非対応・機能無効）を表示する。
 */
@Component({
  selector: 'app-can-codec-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="box filter-bar gap-b codec-panel"
      data-testid="can-codec-panel"
      aria-label="CAN / J1939 シグナル定義"
      i18n-aria-label="@@canCodecPanelAria"
    >
      @if (!available()) {
        <div class="pad mb2 banner t-err" role="alert" data-testid="can-codec-unavailable">
          <strong i18n="@@canCodecUnavailableTitle">
            シグナルデコード機能はこのサーバーで利用できません。
          </strong>
          @if (unavailableReason(); as reason) {
            <span class="reason-text" lang="en">{{ reason }}</span>
          }
        </div>
      }

      <form class="row filters-row" (submit)="onSubmit($event)">
        <label class="f-ctl f-bus">
          <span class="f-lbl" i18n="@@canCodecNetworkLabel">バス</span>
          <input
            #networkInput
            type="text"
            class="f-in pw-mono"
            list="can-codec-bus-options"
            autocomplete="off"
            [placeholder]="'CAN1'"
            data-testid="can-codec-network"
            [disabled]="!available() || busy()"
            [value]="network()"
            (input)="onNetworkInput(networkInput.value)"
          />
        </label>
        <datalist id="can-codec-bus-options">
          @for (bus of availableBuses(); track bus) {
            <option [value]="bus"></option>
          }
        </datalist>

        <label class="f-ctl f-path">
          <span class="f-lbl" i18n="@@canCodecPathLabel">ファイルパス</span>
          <input
            #pathInput
            type="text"
            class="f-in pw-mono"
            autocomplete="off"
            placeholder="codecs/j1939.yaml"
            i18n-placeholder="@@canCodecPathPlaceholder"
            data-testid="can-codec-path-input"
            [disabled]="!available() || busy()"
            [value]="filePath()"
            (input)="onPathInput(pathInput.value)"
          />
        </label>

        <label class="f-ctl f-file">
          <span class="f-lbl" i18n="@@canCodecFileLabel">アップロード</span>
          <input
            #codecFileInput
            type="file"
            class="f-in f-file-in"
            [accept]="'.yaml,.yml,.dbc,.json'"
            data-testid="can-codec-file-input"
            [disabled]="!available() || busy()"
            (click)="onFileInputClick($event)"
            (change)="onFileSelected($event)"
          />
        </label>

        @if (isDbcTarget()) {
          <label class="f-ctl">
            <span class="f-lbl" i18n="@@canCodecDbcModeLabel">DBC モード</span>
            <select
              #dbcModeSel
              class="f-in f-sel"
              data-testid="can-codec-dbc-mode"
              [disabled]="!available() || busy()"
              [value]="dbcMode()"
              (change)="onDbcModeChange(dbcModeSel.value)"
            >
              <option value="auto" [selected]="dbcMode() === 'auto'" i18n="@@canCodecDbcModeAuto">
                自動 (auto)
              </option>
              <option value="raw" [selected]="dbcMode() === 'raw'" i18n="@@canCodecDbcModeRaw">
                Raw CAN (raw)
              </option>
              <option
                value="j1939"
                [selected]="dbcMode() === 'j1939'"
                i18n="@@canCodecDbcModeJ1939"
              >
                J1939 (j1939)
              </option>
            </select>
          </label>
        }

        <button
          type="submit"
          class="tool-btn"
          data-testid="can-codec-register-btn"
          [disabled]="!available() || busy() || readingFile() || !canSubmit()"
          i18n="@@canCodecRegisterBtn"
        >
          定義を登録
        </button>
      </form>

      @if (fileReadError(); as readErr) {
        <p class="pad mt2 banner t-err" role="alert" data-testid="can-codec-error">
          {{ readErr }}
        </p>
      } @else if (activeConflict(); as conflict) {
        <div class="pad mt2 banner t-err" role="alert" data-testid="can-codec-conflict-list">
          <p class="m0 mb1">
            <strong i18n="@@canCodecConflictTitle">
              既存のシグナル定義と重複しているため登録できませんでした（原子的に拒否されました）。
            </strong>
          </p>
          <ul class="conflict-list">
            @for (c of conflict.conflicts; track $index) {
              <li data-testid="can-codec-conflict-item">
                <code lang="en">{{ c.network }}</code>:
                <span lang="en">{{ c.existing_file }}</span>
                (<code lang="en">{{ c.existing_definition }}</code
                >)
                <ng-container i18n="@@canCodecConflictVersus">と</ng-container>
                <span lang="en">{{ c.incoming_file }}</span>
                (<code lang="en">{{ c.incoming_definition }}</code
                >)
                @if (c.reason) {
                  — <span lang="en">{{ c.reason }}</span>
                }
              </li>
            }
          </ul>
        </div>
      } @else if (isMultiplexError() && invalidDetail(); as inv) {
        <div class="pad mt2 banner t-err" role="alert" data-testid="can-codec-multiplex-error">
          <p class="m0 mb1">
            <strong i18n="@@canCodecMultiplexTitle">
              DBC の多重化シグナル（M / m0 / m1）は v0.10.0 では非対応です。
            </strong>
          </p>
          <p class="m0 sub-err">
            @if (inv.filename) {
              <span lang="en">{{ inv.filename }}</span>
            }
            @if (inv.line !== null) {
              <span class="pw-mono" lang="en">:{{ inv.line }}</span>
            }
            @if (inv.message_name) {
              <span> — </span>
              <code lang="en">{{ inv.message_name }}</code>
            }
            @if (inv.signal_name) {
              <span> / </span>
              <code lang="en">{{ inv.signal_name }}</code>
            }
          </p>
        </div>
      } @else if (activeGenericError(); as err) {
        <p class="pad mt2 banner t-err" role="alert" data-testid="can-codec-error">
          {{ err }}
        </p>
      }

      @if (syncWarnings().length > 0) {
        <div class="pad mt2 banner t-warn" role="status" data-testid="can-codec-sync-warnings">
          <p class="m0 mb1">
            <strong i18n="@@canCodecSyncWarningsTitle">
              {{ syncSourceLabel() }}
              のシグナル定義同期で警告があります（他の定義や実行は継続しています）。
            </strong>
          </p>
          <ul class="conflict-list">
            @for (w of syncWarnings(); track $index) {
              <li
                data-testid="can-codec-sync-warning-item"
                [attr.data-warning-code]="w.code"
                [attr.data-network]="w.network"
              >
                <code lang="en">{{ w.network }}</code>:
                <span class="pw-mono" lang="en">{{ w.file }}</span>
                <span class="pill warn-code-pill" lang="en">{{ w.code }}</span>
                @if (w.message) {
                  — <span lang="en">{{ w.message }}</span>
                }
              </li>
            }
          </ul>
        </div>
      }

      <div class="codec-list-wrap" data-testid="can-codec-list">
        @if (loading() && items().length === 0) {
          <p class="sub m0" i18n="@@canCodecLoading">シグナル定義を読み込んでいます…</p>
        } @else if (networkGroups().length === 0) {
          <p class="sub m0" i18n="@@canCodecEmpty">
            登録済みのシグナル定義はありません（DBC / YAML / JSON をバスごとに登録できます）。
          </p>
        } @else {
          @for (group of networkGroups(); track group.network) {
            <div class="net-group" [attr.data-network]="group.network">
              <div class="row between net-head">
                <span class="net-title">
                  <ng-container i18n="@@canCodecGroupNetworkLabel">バス:</ng-container>
                  <code lang="en">{{ group.network }}</code>
                </span>
                <button
                  type="button"
                  class="tool-btn btn-sm"
                  data-testid="can-codec-clear-network"
                  [attr.data-network]="group.network"
                  [disabled]="!available() || busy()"
                  (click)="unregister.emit({ network: group.network })"
                  i18n="@@canCodecClearNetworkBtn"
                >
                  このバスの定義を解除
                </button>
              </div>
              <ul class="item-list">
                @for (item of group.items; track item.id) {
                  <li
                    class="row between codec-item"
                    data-testid="can-codec-item"
                    [attr.data-codec-id]="item.id"
                    [attr.data-network]="item.network"
                    [attr.data-codec-origin]="item.origin ?? 'user'"
                  >
                    <span class="row item-meta">
                      <span class="pill" lang="en">{{ item.network }}</span>
                      <strong class="pw-mono" lang="en">{{ item.filename }}</strong>
                      <span class="pill fmt-pill" lang="en">{{ item.format.toUpperCase() }}</span>
                      @if (item.origin === 'config') {
                        <span
                          class="pill origin-pill origin-config"
                          data-testid="can-codec-origin"
                          [attr.data-origin]="'config'"
                          [title]="configOriginTitle()"
                          i18n="@@canCodecOriginConfig"
                          >設定</span
                        >
                      } @else {
                        <span
                          class="pill origin-pill origin-user"
                          data-testid="can-codec-origin"
                          [attr.data-origin]="'user'"
                          title="このセッションで手動登録"
                          i18n-title="@@canCodecOriginUserTitle"
                          i18n="@@canCodecOriginUser"
                          >手動</span
                        >
                      }
                      <span class="sub tabnum" i18n="@@canCodecItemCounts">
                        計 {{ item.message_count }} 件（Raw {{ item.raw_count }} / J1939
                        {{ item.j1939_count }}）
                      </span>
                    </span>
                    <button
                      type="button"
                      class="tool-btn btn-sm"
                      data-testid="can-codec-unregister"
                      [attr.data-codec-id]="item.id"
                      [disabled]="!available() || busy()"
                      (click)="unregister.emit({ id: item.id })"
                      i18n="@@canCodecUnregisterBtn"
                    >
                      解除
                    </button>
                  </li>
                }
              </ul>
            </div>
          }
        }
      </div>
    </section>
  `,
  styles: `
    :host {
      display: block;
      --b: var(--mat-sys-outline-variant);
      --m: var(--mat-sys-on-surface-variant);
      --r: var(--mat-sys-corner-small);
      --s: var(--app-space-2);
      --p: var(--pw-accent, var(--mat-sys-primary));
    }

    .m0 {
      margin: 0;
    }

    .mb1 {
      margin-block-end: var(--app-space-1);
    }

    .mb2 {
      margin-block-end: var(--s);
    }

    .mt2 {
      margin-block-start: var(--s);
    }

    .gap-b {
      margin-block-end: var(--app-space-3);
    }

    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--s);
    }

    .between {
      justify-content: space-between;
    }

    .box {
      border: 1px solid var(--pw-border, var(--b));
      border-radius: 8px;
      background: var(--pw-surface, var(--mat-sys-surface-container-lowest));
      box-shadow: var(--pw-shadow-sm);
    }

    .filter-bar {
      padding: 8px 12px;
    }

    .filters-row {
      gap: 6px;
    }

    .pad {
      padding: var(--s) var(--app-space-3);
    }

    .banner {
      border-radius: var(--r);
      overflow-wrap: anywhere;
    }

    .t-err {
      background: var(--mat-sys-error-container);
      color: var(--mat-sys-on-error-container);
    }

    .t-warn {
      background: var(--pw-warn-soft, var(--mat-sys-tertiary-container));
      color: var(--pw-warn-ink, var(--mat-sys-on-tertiary-container));
    }

    .reason-text {
      margin-inline-start: var(--app-space-1);
    }

    .sub {
      font: var(--mat-sys-body-small);
      color: var(--m);
      overflow-wrap: anywhere;
    }

    .sub-err {
      font: var(--mat-sys-body-small);
      overflow-wrap: anywhere;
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
      min-inline-size: 0;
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
      min-inline-size: 0;
    }

    .f-bus .f-in {
      inline-size: 7.5rem;
    }

    .f-path {
      flex: 1 1 12rem;
      max-inline-size: 22rem;
    }

    .f-path .f-in {
      inline-size: 100%;
    }

    .f-file-in {
      padding: 3px 6px;
      font-size: 0.75rem;
      max-inline-size: 15rem;
    }

    select.f-sel {
      appearance: none;
      border: 0;
      border-radius: 0;
      height: 28px;
      padding: 2px 26px 2px 8px;
      background: transparent var(--pw-select-chevron) no-repeat right 8px center / 12px 8px;
      box-shadow: none;
      font-size: 0.78rem;
      cursor: pointer;
    }

    .f-sel option {
      background: var(--pw-surface-2, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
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

    .btn-sm {
      block-size: 26px;
      padding: 2px 8px;
      font-size: 0.75rem;
    }

    .codec-list-wrap {
      margin-block-start: var(--s);
      padding-block-start: var(--s);
      border-block-start: 1px solid var(--b);
    }

    .net-group + .net-group {
      margin-block-start: var(--s);
      padding-block-start: var(--s);
      border-block-start: 1px dashed var(--b);
    }

    .net-head {
      margin-block-end: var(--app-space-1);
    }

    .net-title {
      font: var(--mat-sys-label-medium);
      font-weight: 600;
    }

    .net-title code {
      margin-inline-start: var(--app-space-1);
    }

    .item-list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      gap: 4px;
    }

    .codec-item {
      padding: 4px 8px;
      border-radius: var(--r);
      background: var(--mat-sys-surface-container-low);
    }

    .item-meta {
      gap: 6px;
    }

    .pill {
      border-radius: var(--mat-sys-corner-extra-small);
      font-family: var(--app-font-mono);
      padding: 1px 6px;
      font-size: 11px;
      font-weight: 600;
      background: var(--mat-sys-surface-container-high);
    }

    .fmt-pill {
      background: var(--mat-sys-secondary-container);
      color: var(--mat-sys-on-secondary-container);
    }

    .origin-config {
      background: var(--mat-sys-primary-container);
      color: var(--mat-sys-on-primary-container);
    }

    .origin-user {
      background: var(--mat-sys-surface-container-high);
      color: var(--m);
    }

    .warn-code-pill {
      margin-inline-start: 4px;
      background: var(--mat-sys-surface-container-highest);
      color: var(--mat-sys-on-surface);
    }

    .conflict-list {
      margin: 0;
      padding-inline-start: 1.25rem;
      font: var(--mat-sys-body-small);
    }

    .conflict-list li + li {
      margin-block-start: 2px;
    }
  `,
})
export class CanCodecPanel {
  readonly available = input(true);
  readonly unavailableReason = input<string | null>(null);
  readonly items = input<readonly CanCodecInfo[]>([]);
  readonly syncWarnings = input<readonly CanCodecSyncWarning[]>([]);
  readonly configFile = input<string | null>(null);
  readonly availableBuses = input<readonly string[]>([]);
  readonly loading = input(false);
  readonly busy = input(false);
  readonly error = input<string | null>(null);
  readonly conflictDetail = input<CanCodecConflictDetail | null>(null);
  readonly invalidDetail = input<CanCodecInvalidDetail | null>(null);

  readonly register = output<CanCodecRegisterRequest>();
  readonly unregister = output<CanCodecUnregisterRequest>();

  private readonly codecFileInput = viewChild<ElementRef<HTMLInputElement>>('codecFileInput');

  protected readonly network = signal('');
  protected readonly filePath = signal('');
  protected readonly selectedFile = signal<File | null>(null);
  protected readonly dbcMode = signal<CanCodecDbcMode>('auto');
  protected readonly readingFile = signal(false);
  protected readonly fileReadError = signal<string | null>(null);
  private networkDirty = false;

  protected readonly isDbcTarget = computed(() => {
    const name = this.selectedFile()?.name ?? this.filePath().trim();
    return name.toLowerCase().endsWith('.dbc');
  });

  protected readonly canSubmit = computed(() => {
    if (this.network().trim().length === 0) return false;
    return this.selectedFile() !== null || this.filePath().trim().length > 0;
  });

  protected readonly activeConflict = computed<CanCodecConflictDetail | null>(() => {
    const conflict = this.conflictDetail();
    return conflict && conflict.conflicts.length > 0 ? conflict : null;
  });

  protected readonly isMultiplexError = computed(
    () => this.invalidDetail()?.reason === 'multiplexing-unsupported',
  );

  protected readonly activeGenericError = computed<string | null>(() => {
    if (this.activeConflict() !== null) return null;
    if (this.isMultiplexError()) return null;
    return this.error();
  });

  protected readonly syncSourceLabel = computed(() => {
    const file = this.configFile()?.trim();
    if (file) return file;
    return $localize`:@@canCodecConfigFileFallback:構成ファイル`;
  });

  protected readonly configOriginTitle = computed(() => {
    const source = this.syncSourceLabel();
    return $localize`:@@canCodecOriginConfigTitle:${source}:source: から自動同期`;
  });

  protected readonly networkGroups = computed<readonly CodecNetworkGroup[]>(() => {
    const byNet = new Map<string, CanCodecInfo[]>();
    for (const item of this.items()) {
      const list = byNet.get(item.network);
      if (list) list.push(item);
      else byNet.set(item.network, [item]);
    }
    return [...byNet.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([network, items]) => ({ network, items }));
  });

  constructor() {
    effect(() => {
      const buses = this.availableBuses();
      if (!this.networkDirty && untracked(() => this.network()).length === 0 && buses.length > 0) {
        this.network.set(buses[0]);
      }
    });
  }

  protected onNetworkInput(value: string): void {
    this.networkDirty = true;
    this.network.set(value);
  }

  protected onPathInput(value: string): void {
    this.filePath.set(value);
    this.fileReadError.set(null);
    if (value.trim().length > 0 && this.selectedFile() !== null) {
      this.selectedFile.set(null);
      const inputEl = this.codecFileInput()?.nativeElement;
      if (inputEl) inputEl.value = '';
    }
  }

  protected onFileInputClick(event: Event): void {
    (event.target as HTMLInputElement).value = '';
  }

  protected onFileSelected(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0] ?? null;
    this.selectedFile.set(file);
    this.fileReadError.set(null);
    if (file) {
      this.filePath.set('');
    }
  }

  protected onDbcModeChange(value: string): void {
    if (value === 'auto' || value === 'raw' || value === 'j1939') {
      this.dbcMode.set(value);
    }
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.available() || this.busy() || this.readingFile()) return;
    const network = this.network().trim();
    if (!network) return;

    const file = this.selectedFile();
    if (file) {
      const isDbc = file.name.toLowerCase().endsWith('.dbc');
      this.readingFile.set(true);
      this.fileReadError.set(null);
      try {
        const text = await readFileAsText(file, isDbc);
        const req: CanCodecRegisterRequest = isDbc
          ? { network, filename: file.name, text, mode: this.dbcMode() }
          : { network, filename: file.name, text };
        this.register.emit(req);
      } catch {
        this.fileReadError.set(
          $localize`:@@canCodecFileReadError:シグナル定義ファイルを読み込めませんでした。`,
        );
      } finally {
        this.readingFile.set(false);
      }
      return;
    }

    const path = this.filePath().trim();
    if (!path) return;
    const isDbc = path.toLowerCase().endsWith('.dbc');
    const req: CanCodecRegisterRequest = isDbc
      ? { network, file: path, mode: this.dbcMode() }
      : { network, file: path };
    this.register.emit(req);
  }
}
