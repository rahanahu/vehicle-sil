import { NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Type,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { EcuVariables } from '../core/session/ecu-variables';
import {
  DashboardPanel,
  DashboardSpan,
  DashboardSpec,
  ItemProblem,
  WidgetKind,
  checkItem,
  isPanel,
} from './dashboard-spec';
import { itemProblemText, missingParticipantText } from './labels';
import { BusConnection } from './bus-connection';
import { BusGates } from './bus-gates';
import { PanelHost } from './panel-host';
import { EAGER_VARIABLE_WATCH } from './visibility';
import { WIDGETS } from './widgets';

/** 描く部品 1 つ: 部品か、使えない理由。 */
type Cell =
  | {
      kind: 'widget';
      key: string;
      /** 部品を作るまで代わりに出す名前（部品の見出しと同じ）。 */
      name: string;
      widget: WidgetKind;
      span: DashboardSpan;
      component: Type<unknown>;
      inputs: Record<string, unknown>;
    }
  | { kind: 'panel'; key: string; span: DashboardSpan; panel: DashboardPanel }
  | { kind: 'problem'; key: string; span: DashboardSpan; problem: string; name: string };

/**
 * ダッシュボードを描く: まとまりごとに見出しと部品を、幅に合わせて並べる。描くのは DashboardSpec だけで、
 * どこから来たか（変数の一覧から自動で作った、ファイルから読んだ）は問わない。部品の種類が変数に合わなければ
 * （checkItem）、その場所に理由を出し、ほかの部品は描く。畳んだまとまり（collapsed）は、開くまで部品を作らない
 * （値も受け取らない）。大量の変数があるときは、画面に近づいてから部品を作る（@defer の viewport。それまでは変数の名前だけの
 * 枠を置く。ページ内検索で名前が見つかる）。少数なら画面外の部品も作って watch する。
 */
@Component({
  selector: 'app-dashboard-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BusConnection, BusGates, NgComponentOutlet, PanelHost],
  template: `
    @for (section of sections(); track section.key) {
      <section
        class="section"
        [attr.aria-labelledby]="section.id + '-title'"
        [attr.data-span]="section.span"
      >
        @if (section.collapsible) {
          <h2 [id]="section.id + '-title'" data-testid="dashboard-section">
            <button
              type="button"
              class="toggle"
              data-testid="dashboard-toggle"
              [attr.aria-expanded]="section.open"
              [attr.aria-controls]="section.id + '-items'"
              (click)="toggle(section.title)"
            >
              <span class="mark" aria-hidden="true">{{ section.open ? '▾' : '▸' }}</span>
              {{ section.title }}
              <span class="count" i18n>（{{ section.cells.length }} 個）</span>
            </button>
          </h2>
        } @else {
          <h2 [id]="section.id + '-title'" data-testid="dashboard-section">{{ section.title }}</h2>
        }
        @if (section.connection; as connection) {
          <app-bus-connection [ref]="connection" [showPeer]="section.multiPeer" />
        }
        @if (section.busGates.length > 0) {
          <app-bus-gates [gates]="section.busGates" [showPeer]="section.multiPeer" />
        }
        @if (section.open) {
          <div class="grid-wrap">
            <div class="grid" [id]="section.id + '-items'">
              @for (cell of section.cells; track cell.key) {
                <div class="cell" data-testid="dashboard-cell" [attr.data-span]="cell.span">
                  @if (cell.kind === 'panel') {
                    <app-panel-host [panel]="cell.panel" [modules]="modules()" />
                  } @else if (cell.kind === 'widget') {
                    <!-- 大きな一覧の部品は、画面に近づいてから作る（変数が数千あっても、画面に入るのが重くならない） -->
                    @defer (
                      when eager() || hydratedKeys().has(cell.key);
                      on viewport({ rootMargin: '100% 0px' });
                      prefetch on immediate
                    ) {
                      <ng-container
                        [ngComponentOutlet]="cell.component"
                        [ngComponentOutletInputs]="cell.inputs"
                      />
                    } @placeholder {
                      <div
                        class="placeholder"
                        data-testid="widget-placeholder"
                        [attr.data-widget]="cell.widget"
                        [attr.data-cell-key]="cell.key"
                      >
                        <span class="name">{{ cell.name }}</span>
                        <span class="ph-line" aria-hidden="true"></span>
                        <span class="ph-line short" aria-hidden="true"></span>
                      </div>
                    }
                  } @else {
                    <p class="problem" data-testid="widget-problem">
                      <span class="name">{{ cell.name }}</span>
                      <span><span class="mark" aria-hidden="true">⚠</span>{{ cell.problem }}</span>
                    </p>
                  }
                </div>
              }
            </div>
          </div>
        }
      </section>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--app-space-4);
    }

    h2 {
      font: var(--mat-sys-title-large);
      margin: 0 0 var(--app-space-2);
      overflow-wrap: anywhere;
    }

    .toggle {
      font: inherit;
      color: inherit;
      background: none;
      border: none;
      padding: var(--app-space-1) 0;
      cursor: pointer;
      text-align: start;
      overflow-wrap: anywhere;
    }

    .toggle:focus-visible {
      outline: 2px solid var(--mat-sys-primary);
      outline-offset: 2px;
    }

    .count {
      font: var(--mat-sys-body-medium);
      color: var(--mat-sys-on-surface-variant);
    }

    .mark {
      margin-inline-end: var(--app-space-1);
    }

    /* バスから外れている ECU のまとまり: 色だけでなく、スイッチの横の文と印でも出す */
    .section:has(app-bus-connection[data-connected='false']) {
      border-inline-start: 4px solid var(--mat-sys-error);
      padding-inline-start: var(--app-space-3);
    }

    .grid-wrap {
      container-type: inline-size;
      min-inline-size: 0;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr));
      gap: var(--app-space-3);
      min-inline-size: 0;
    }

    .cell {
      display: grid;
      min-inline-size: 0;
    }

    .cell[data-span='full'] {
      grid-column: 1 / -1;
    }

    @container (inline-size >= 34rem) {
      .cell[data-span='wide'] {
        grid-column: span 2;
      }
    }

    /* 作る前の部品の代わり: 部品の枠と同じ形と、おおよその高さ（作ったときに並びが大きく動かないように） */
    .placeholder {
      display: grid;
      align-content: start;
      gap: 8px;
      box-sizing: border-box;
      min-block-size: 7rem;
      padding: 10px 12px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: var(--mat-sys-corner-medium);
      background: var(--pw-surface, var(--mat-sys-surface));
      color: var(--pw-text, var(--mat-sys-on-surface));
      box-shadow: var(--pw-shadow-sm);
      min-inline-size: 0;
      overflow-wrap: anywhere;
    }

    .placeholder[data-widget='select'] {
      min-block-size: 7.75rem;
    }

    .placeholder[data-widget='number'] {
      min-block-size: 10.5rem;
    }

    .placeholder[data-widget='slider'],
    .placeholder[data-widget='graph'] {
      min-block-size: 12.25rem;
    }

    .placeholder .name {
      font: var(--mat-sys-title-small);
      padding-block-end: 6px;
      border-block-end: 1px solid var(--pw-border-subtle, var(--mat-sys-outline-variant));
    }

    .placeholder .ph-line {
      display: block;
      block-size: 12px;
      inline-size: 70%;
      border-radius: 4px;
      background: var(--pw-surface-muted, var(--mat-sys-surface-container));
    }

    .placeholder .ph-line.short {
      block-size: 10px;
      inline-size: 42%;
    }

    .problem {
      display: grid;
      gap: var(--app-space-1);
      margin: 0;
      padding: var(--app-space-3);
      border: 1px dashed var(--mat-sys-error);
      border-radius: var(--mat-sys-corner-medium);
      color: var(--mat-sys-error);
      overflow-wrap: anywhere;
    }

    .problem .name {
      font: var(--mat-sys-title-small);
      color: var(--mat-sys-on-surface);
    }
  `,
})
export class DashboardView {
  private readonly variables = inject(EcuVariables);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly eager = inject(EAGER_VARIABLE_WATCH);
  readonly spec = input.required<DashboardSpec>();
  /** 畳んだまとまりも開いて出す（絞り込みの最中: 当たった部品を隠さない）。 */
  readonly expandAll = input(false);

  /** 持ち込みのパネルを定義するモジュール。 */
  protected readonly modules = computed(() => this.spec().modules ?? []);

  /** 利用者が開いた、畳んであったまとまり（見出し）。 */
  private readonly flipped = signal<ReadonlySet<string>>(new Set());

  /** mat-sidenav-content のスクロール領域に対して近づいた部品キー（root: null のクリップで未描画になるのを防ぐ）。 */
  protected readonly hydratedKeys = signal<ReadonlySet<string>>(new Set());
  private scrollObserver: IntersectionObserver | null = null;
  private readonly observedPlaceholders = new Set<Element>();

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.scrollObserver?.disconnect();
      this.scrollObserver = null;
      this.observedPlaceholders.clear();
    });

    afterRenderEffect(() => {
      if (this.eager()) {
        this.scrollObserver?.disconnect();
        this.observedPlaceholders.clear();
        return;
      }
      this.sections();
      const scrollRoot = this.host.nativeElement.closest('mat-sidenav-content');
      if (!scrollRoot || typeof IntersectionObserver === 'undefined') return;

      this.scrollObserver ??= new IntersectionObserver(
        (entries) => {
          const revealed: string[] = [];
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const key = (entry.target as HTMLElement).dataset['cellKey'];
            if (key) revealed.push(key);
            this.scrollObserver?.unobserve(entry.target);
            this.observedPlaceholders.delete(entry.target);
          }
          if (revealed.length > 0) this.revealCells(revealed);
        },
        { root: scrollRoot, rootMargin: '100% 0px' },
      );

      const rootRect = scrollRoot.getBoundingClientRect();
      const margin = rootRect.height;
      const immediate: string[] = [];
      for (const el of this.host.nativeElement.querySelectorAll<HTMLElement>(
        '[data-testid="widget-placeholder"][data-cell-key]',
      )) {
        const key = el.dataset['cellKey'];
        if (!key || untracked(() => this.hydratedKeys()).has(key)) continue;
        const rect = el.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom >= rootRect.top - margin &&
          rect.top <= rootRect.bottom + margin
        ) {
          immediate.push(key);
        } else if (!this.observedPlaceholders.has(el)) {
          this.observedPlaceholders.add(el);
          this.scrollObserver.observe(el);
        }
      }
      if (immediate.length > 0) this.revealCells(immediate);
    });
  }

  private revealCells(keys: readonly string[]): void {
    this.hydratedKeys.update((current) => {
      let changed = false;
      const next = new Set(current);
      for (const key of keys) {
        if (!next.has(key)) {
          next.add(key);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }

  /** 描くもの。部品の input は spec か一覧が変わったときだけ作り直す（同じ変数の部品は、そのまま残る）。 */
  private readonly cells = computed(() => {
    // 同じ部品が 2 度あっても、key は重ならないようにする
    const seen = new Map<string, number>();
    const unique = (key: string) => {
      const count = seen.get(key) ?? 0;
      seen.set(key, count + 1);
      return count === 0 ? key : `${key}-${count}`;
    };
    return this.spec().sections.map((section, s) => {
      const sectionPeers = new Set<string>();
      if (section.connection) sectionPeers.add(section.connection.peer);
      for (const gate of section.busGates ?? []) sectionPeers.add(gate.peer);
      for (const item of section.items) {
        if (isPanel(item)) {
          for (const v of item.variables ?? []) sectionPeers.add(v.peer);
        } else if ('missing' in item) {
          sectionPeers.add(item.missing);
        } else {
          sectionPeers.add(item.peer);
        }
      }
      const multiPeer = sectionPeers.size > 1;
      const sectionSpan: DashboardSpan = section.span ?? 'normal';
      return {
        // 絞り込みでまとまりの番号が変わっても、同じまとまりの部品を作り直さない
        key: unique(`section\u0000${section.title}`),
        id: `dashboard-section-${s}`,
        title: section.title,
        span: sectionSpan,
        collapsed: section.collapsed === true,
        connection: section.connection ?? null,
        busGates: section.busGates ?? [],
        multiPeer,
        cells: section.items.map((item): Cell => {
          if (isPanel(item)) {
            return {
              kind: 'panel',
              key: unique(`panel\u0000${item.panel}`),
              span: item.span ?? sectionSpan,
              panel: item,
            };
          }
          if ('missing' in item) {
            return {
              kind: 'problem',
              key: unique(`auto\u0000${item.missing}`),
              span: sectionSpan,
              name: `auto: ${item.missing}`,
              problem: missingParticipantText(item.missing),
            };
          }
          const key = unique(`${item.peer}\u0000${item.name}\u0000${item.widget}`);
          const span = item.span ?? sectionSpan;
          const info = this.variables.find(item);
          const problem: ItemProblem | null = checkItem(item, info);
          if (problem) {
            return {
              kind: 'problem',
              key,
              span,
              name: item.label ?? `${item.peer} / ${item.name}`,
              problem: itemProblemText(problem, item.widget, info?.type ?? ''),
            };
          }
          const label = item.label ?? (multiPeer ? `${item.peer} / ${item.name}` : null);
          return {
            kind: 'widget',
            key,
            name: label ?? item.name,
            widget: item.widget as WidgetKind,
            span,
            component: WIDGETS[item.widget as WidgetKind],
            inputs: {
              ref: { peer: item.peer, name: item.name },
              label,
              options: item.options ?? null,
            },
          };
        }),
      };
    });
  });

  protected readonly sections = computed(() =>
    this.cells().map((section) => ({
      ...section,
      collapsible: section.collapsed,
      open: !section.collapsed || this.expandAll() || this.flipped().has(section.title),
    })),
  );

  protected toggle(title: string): void {
    this.flipped.update((flipped) => {
      const next = new Set(flipped);
      if (next.has(title)) next.delete(title);
      else next.add(title);
      return next;
    });
  }
}
