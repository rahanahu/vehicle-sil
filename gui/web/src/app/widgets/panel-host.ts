import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  Injectable,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { DashboardPanelModule, errorMessage } from '@vehicle-sil/gui-client';
import { EcuVariables } from '../core/session/ecu-variables';
import { GUI_CLIENT, GUI_FRONT } from '../core/session/gui-client';
import { DashboardPanel } from './dashboard-spec';
import { panelProblemText } from './labels';

/** モジュールを読み込めなかった理由（ファイルに書いたモジュールの名前ごと。文に URL を入れない）。 */
export interface ModuleFailure {
  module: string;
  message: string;
  /** ホットリロード時に既存の `customElements.define` 重複（`NotSupportedError`）で失敗したか。 */
  alreadyDefined?: boolean;
}

function isAlreadyDefinedError(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    if (error.name === 'NotSupportedError') return true;
  }
  if (typeof error === 'object' && error !== null) {
    if ((error as { name?: unknown }).name === 'NotSupportedError') return true;
  }
  return /has already been (used with this registry|defined)/i.test(errorMessage(error));
}

/**
 * 持ち込みのパネルのモジュールを読み込む（同じ URL は 1 回だけ）。モジュールは GUI サーバーが同じ origin で配る
 * （CSP の `script-src 'self'` のまま）。`reload()` は `?v=<n>` / `&v=<n>` を付与して再読込する。
 * 試験は、この置き換えで偽の読み込みにする。
 */
@Injectable({ providedIn: 'root' })
export class PanelModules {
  private readonly base = inject(DOCUMENT).baseURI;
  private readonly loading = new Map<string, Promise<ModuleFailure | null>>();
  private reloadVersion = 0;

  /** 全部を読み込み終えるのを待ち、読み込めなかったものを返す。 */
  async load(modules: readonly DashboardPanelModule[]): Promise<ModuleFailure[]> {
    const results = await Promise.all(modules.map((m) => this.one(m)));
    return results.filter((failure): failure is ModuleFailure => failure !== null);
  }

  /** キャッシュバストクエリ（`?v=<n>` / `&v=<n>`）を付けて同じ origin のモジュールを再読み込みする。 */
  async reload(modules: readonly DashboardPanelModule[]): Promise<ModuleFailure[]> {
    const version = ++this.reloadVersion;
    const results = await Promise.all(modules.map((m) => this.importFresh(m, version)));
    return results.filter((failure): failure is ModuleFailure => failure !== null);
  }

  private one(entry: DashboardPanelModule): Promise<ModuleFailure | null> {
    let loading = this.loading.get(entry.url);
    if (!loading) {
      loading = this.importFresh(entry);
    }
    return loading;
  }

  private importFresh(
    { module, url }: DashboardPanelModule,
    version?: number,
  ): Promise<ModuleFailure | null> {
    const baseOrigin = new URL(this.base).origin;
    const plain = new URL(url, this.base);
    if (plain.origin !== baseOrigin) {
      const failure: ModuleFailure = { module, message: 'module URL must be same-origin' };
      const rejected = Promise.resolve(failure);
      if (version === undefined) {
        this.loading.set(url, rejected);
      }
      return rejected;
    }
    const plainHref = plain.href;
    const target = new URL(plainHref);
    if (version !== undefined) {
      target.searchParams.set('v', String(version));
    }
    const href = target.href;
    const loading = Promise.resolve()
      .then(() => this.importModule(href))
      .then(
        () => {
          if (version !== undefined) {
            this.loading.set(url, Promise.resolve(null));
          }
          return null;
        },
        // ブラウザの文は URL を含むことがある: 画面に出す文では、URL（起動ごとの key 入り）を名前に置き換える
        (error: unknown): ModuleFailure => ({
          module,
          message: errorMessage(error)
            .split(href)
            .join(module)
            .split(plainHref)
            .join(module)
            .split(url)
            .join(module),
          ...(isAlreadyDefinedError(error) ? { alreadyDefined: true } : {}),
        }),
      );
    if (version === undefined) {
      this.loading.set(url, loading);
    }
    return loading;
  }

  protected importModule(href: string): Promise<unknown> {
    return import(/* @vite-ignore */ href);
  }
}

/**
 * 持ち込みのパネル 1 つを置く枠: モジュールを読み込み終えたら custom element を作り、`client`（ライブラリの
 * GuiClient）、`front`（正面の口 Front）、`options`、`variables` をプロパティで渡してから、ページに入れる。
 * 読み込みや定義に失敗したら、その場所に理由を出す（ほかの部品は描く）。ヘッダーの `↻` からモジュールを再読み込みし
 * 要素を再マウントできる。パネルの中身はパネルの責任（自分の PC に置いたコードとして信頼する）。
 */
@Component({
  selector: 'app-panel-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="frame"
      data-testid="dashboard-panel"
      [attr.data-panel]="panel().panel"
      [attr.aria-label]="title()"
    >
      <div class="head">
        <header class="name">{{ title() }}</header>
        @if (modules().length > 0) {
          <button
            type="button"
            class="reload-btn"
            data-testid="panel-reload"
            [disabled]="reloading()"
            [attr.aria-label]="reloadLabel()"
            [attr.title]="reloadLabel()"
            (click)="reload()"
          >
            <span aria-hidden="true">↻</span>
          </button>
        }
      </div>
      @if (missingVariables().length > 0) {
        <div class="var-warning" role="status" data-testid="panel-missing-variables">
          <span class="mark" aria-hidden="true">⚠</span>
          <span class="var-warning-body">
            <span i18n="@@panelMissingVariablesHeading">この実行にない変数が指定されています:</span>
            @for (name of missingVariables(); track name) {
              <code class="var-name" lang="en">{{ name }}</code>
            }
          </span>
        </div>
      }
      <div #slot class="slot"></div>
      @if (problem(); as text) {
        <p class="problem" data-testid="panel-problem">
          <span class="mark" aria-hidden="true">⚠</span>{{ text }}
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
      gap: var(--app-space-1);
      padding: var(--app-space-3);
      border: 1px solid var(--mat-sys-outline-variant);
      border-radius: var(--mat-sys-corner-medium);
      background: var(--mat-sys-surface);
      min-inline-size: 0;
    }

    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--app-space-2);
      min-inline-size: 0;
    }

    .name {
      font: var(--mat-sys-title-small);
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }

    .reload-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      inline-size: 26px;
      block-size: 26px;
      padding: 0;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: 5px;
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
      color: var(--pw-text-muted, var(--mat-sys-on-surface-variant));
      font-size: 0.9rem;
      line-height: 1;
      cursor: pointer;
    }

    .reload-btn:hover:not(:disabled) {
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
      color: var(--pw-text, var(--mat-sys-on-surface));
    }

    .reload-btn:disabled {
      opacity: 0.5;
      cursor: progress;
    }

    .reload-btn:focus-visible {
      outline: 2px solid var(--pw-accent, var(--mat-sys-primary));
      outline-offset: 2px;
    }

    .slot {
      min-inline-size: 0;
      overflow-wrap: anywhere;
    }

    .problem {
      margin: 0;
      color: var(--mat-sys-error);
      overflow-wrap: anywhere;
    }

    .var-warning {
      display: flex;
      align-items: baseline;
      gap: var(--app-space-1);
      padding: var(--app-space-1) var(--app-space-2);
      border: 1px solid var(--pw-warn-border, var(--mat-sys-error));
      border-radius: var(--mat-sys-corner-small);
      background: var(--pw-warn-soft, var(--mat-sys-error-container));
      color: var(--pw-warn-ink, var(--mat-sys-on-error-container));
      font: var(--mat-sys-body-small);
      overflow-wrap: anywhere;
    }

    .var-warning-body {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 4px 6px;
      min-inline-size: 0;
    }

    .var-name {
      font-family: var(--app-font-mono);
      font-size: 0.85em;
      font-weight: 600;
      overflow-wrap: anywhere;
    }

    .mark {
      margin-inline-end: var(--app-space-1);
    }

    @media (forced-colors: active) {
      .reload-btn {
        border-color: CanvasText;
      }
    }
  `,
})
export class PanelHost {
  private readonly client = inject(GUI_CLIENT);
  private readonly front = inject(GUI_FRONT);
  private readonly variables = inject(EcuVariables);
  private readonly loader = inject(PanelModules);
  private readonly document = inject(DOCUMENT);
  readonly panel = input.required<DashboardPanel>();
  /** 読み込むモジュール（DashboardSpec の modules）。 */
  readonly modules = input<readonly DashboardPanelModule[]>([]);

  private readonly slot = viewChild<ElementRef<HTMLElement>>('slot');
  protected readonly problem = signal<string | null>(null);
  protected readonly reloading = signal(false);
  protected readonly missingVariables = computed<readonly string[]>(() =>
    this.variables.missingRunVariables(this.panel().variables ?? []),
  );
  protected readonly title = computed(() => this.panel().label ?? this.panel().panel);
  protected readonly reloadLabel = computed(
    () => $localize`:@@panelReloadAria:${this.title()}:title: パネルを再読み込み`,
  );
  /** 作る要素と読み込むモジュール（中身が同じなら、ダッシュボードを作り直しても要素を作り直さない）。 */
  private readonly wanted = computed(() => ({ panel: this.panel(), modules: this.modules() }), {
    equal: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
  private readonly reloadTick = signal(0);
  private lastReloadTick = 0;

  constructor() {
    effect((onCleanup) => {
      const slot = this.slot()?.nativeElement;
      const { panel, modules } = this.wanted();
      const tick = this.reloadTick();
      if (!slot) return;
      const isReload = tick !== this.lastReloadTick;
      this.lastReloadTick = tick;
      let gone = false;
      onCleanup(() => {
        gone = true;
        slot.replaceChildren(); // パネルの disconnectedCallback が watch をやめる
      });
      this.problem.set(null);
      if (isReload) this.reloading.set(true);
      const loadPromise = isReload ? this.loader.reload(modules) : this.loader.load(modules);
      void loadPromise
        .then((failures) => {
          if (gone) return;
          const registry = this.document.defaultView?.customElements;
          if (!registry?.get(panel.panel)) {
            this.problem.set(
              panelProblemText({ kind: 'not-defined', name: panel.panel, failures }),
            );
            return;
          }
          try {
            const element = this.document.createElement(panel.panel);
            Object.assign(element, {
              client: this.client,
              front: this.front,
              options: { ...(panel.options ?? {}) },
              variables: (panel.variables ?? []).map((v) => ({ peer: v.peer, name: v.name })),
            });
            slot.replaceChildren(element);
            if (failures.length > 0) {
              const alreadyDefined = failures.some((f) => f.alreadyDefined);
              this.problem.set(
                panelProblemText({
                  kind: isReload && alreadyDefined ? 'reload-already-defined' : 'load-failed',
                  name: panel.panel,
                  failures,
                }),
              );
            }
          } catch (error) {
            this.problem.set(
              panelProblemText({
                kind: 'failed',
                name: panel.panel,
                message: errorMessage(error),
              }),
            );
          }
        })
        .finally(() => {
          if (!gone) this.reloading.set(false);
        });
    });
  }

  protected reload(): void {
    if (this.reloading() || this.modules().length === 0) return;
    this.reloadTick.update((n) => n + 1);
  }
}
