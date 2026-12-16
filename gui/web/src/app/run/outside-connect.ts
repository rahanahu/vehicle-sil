import {
  Component,
  DestroyRef,
  Directive,
  ElementRef,
  OnInit,
  Signal,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { MatCardModule } from '@angular/material/card';
import { CheckResult, Front } from '@vehicle-sil/gui-client';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { GUI_FRONT, readableSignal } from '../core/session/gui-client';
import { extractRemediationCommands } from './labels';

/** Unusable target or connect-failed remediation note extracted from `<vsil-connect>` for wrapped display. */
export interface OutsideRemediationItem {
  readonly text: string;
  readonly commands: readonly string[];
}

/** Collects `usable: false` option notes and remediation commands from a rendered `<vsil-connect>` element. */
function collectConnectRemediations(part: HTMLElement): readonly OutsideRemediationItem[] {
  const items: OutsideRemediationItem[] = [];
  const seen = new Set<string>();
  const push = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) return;
    const commands = extractRemediationCommands(trimmed);
    if (commands.length === 0) return;
    seen.add(trimmed);
    items.push({ text: trimmed, commands });
  };

  for (const option of part.querySelectorAll<HTMLOptionElement>('select option[disabled]')) {
    if (option.value === 'none') continue;
    push(option.textContent ?? '');
  }
  for (const li of part.querySelectorAll<HTMLElement>('.vsil-why li, .vsil-findings li')) {
    push(li.textContent ?? '');
  }
  return items;
}

/** 外につなげるネットワークの種類（照合の `networks[].kind`）。 */
const CONNECTABLE = ['can', 'ethernet'];

/**
 * クライアントのライブラリの部品（`<vsil-connect>`、`<vsil-outside>`）を作り、この要素の中に置く。部品は、ページに
 * 入ったときに描く。そのとき接続がなければ自分の接続を開き（この画面の接続と 2 本になる）、`network` がなければ
 * 誤りを出す。Angular の束縛（`[client]`、`[attr.network]`）は要素がページに入った後に当たるので、使わない: 接続と
 * 属性を渡してから置く。属性は作ったときのまま（ネットワークかファイルが替わるときは、`@for` の track で部品ごと
 * 替わる）。
 */
@Directive({ selector: '[appPart]' })
export class PartHost implements OnInit {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly front = inject(GUI_FRONT);
  private readonly destroyRef = inject(DestroyRef);

  /** 部品の要素名。 */
  readonly appPart = input.required<'vsil-connect' | 'vsil-outside'>();
  /** 部品の `network` 属性（`<vsil-connect>`）。 */
  readonly partNetwork = input<string | null>(null);
  /** 部品の `file` 属性（`<vsil-connect>`: 一覧を取り、照合する構成ファイル）。 */
  readonly partFile = input<string | null>(null);
  /** Emits extracted remediation notes/commands whenever `<vsil-connect>` populates targets or findings. */
  readonly remediationsChange = output<readonly OutsideRemediationItem[]>();

  ngOnInit(): void {
    const part = document.createElement(this.appPart()) as HTMLElement & { client: Front | null };
    part.client = this.front;
    const network = this.partNetwork();
    if (network !== null) part.setAttribute('network', network);
    const file = this.partFile();
    if (file !== null) part.setAttribute('file', file);
    // 部品の語は英語のまま（部品の約束）
    part.lang = 'en';
    this.host.append(part);

    if (this.appPart() === 'vsil-connect' && typeof MutationObserver === 'function') {
      const sync = () => this.remediationsChange.emit(collectConnectRemediations(part));
      const observer = new MutationObserver(sync);
      observer.observe(part, { childList: true, subtree: true, characterData: true });
      this.destroyRef.onDestroy(() => observer.disconnect());
      sync();
    }
  }
}

const sameConnect = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * 部品が選んだ、次の実行で外につなぐ先（`pageIntent.connect`。ネットワーク名から先へ。つながないネットワークはない）。
 * 注入の文脈で呼ぶ。部品は、ページから外れるときに自分の選択を消すので、部品を置く画面より長く購読する。
 */
export function connectChoice(): Signal<Readonly<Record<string, string>>> {
  const value = signal(pageIntent.get().connect ?? {}, { equal: sameConnect });
  const stop = pageIntent.subscribe((intent) => value.set(intent.connect ?? {}));
  inject(DestroyRef).onDestroy(stop);
  return value.asReadonly();
}

/**
 * 次の実行で外につなぐネットワークを選ぶ（ネットワークごとに `<vsil-connect>`）。照合の結果の `networks[]` のうち、
 * 種類が can か ethernet のもの。最初は「つながない」で、先の一覧は、利用者が選択を開いたときに部品が取る。
 * 選んだ先は `pageIntent` に入り、画面が `connectChoice()` で読む。選択は部品がページにある間だけ残る: 走行中は
 * `hidden` で隠し（外さない）、構成ファイルを替えると部品ごと替わって消える。保存はしない（読み込み直すと「つながない」）。
 */
@Component({
  selector: 'app-outside-choice',
  imports: [PartHost],
  template: `
    @if (networks().length > 0) {
      <h3 i18n>外につなぐ</h3>
      <p class="hint" i18n>つなぐ先の一覧は、GUI サーバーが動いている PC のものです。</p>
      @for (network of networks(); track network.key) {
        <!-- eslint-disable-next-line @angular-eslint/template/label-has-associated-control -- the select is drawn inside the part -->
        <label class="network" [attr.data-testid]="'connect-' + network.name">
          <span class="name">
            {{ network.name }} <span class="kind" lang="en">({{ network.kind }})</span>
          </span>
          <span
            [appPart]="'vsil-connect'"
            [partNetwork]="network.name"
            [partFile]="network.file"
            (remediationsChange)="setRemediations(network.key, $event)"
          ></span>
        </label>
        @if (remediationsFor(network.key); as notes) {
          @if (notes.length > 0) {
            <div class="remediation-box" data-testid="outside-remediations">
              @for (item of notes; track $index) {
                <p class="remediation-note" lang="en">{{ item.text }}</p>
                @for (cmd of item.commands; track $index) {
                  <code class="remediation-cmd" data-testid="outside-remediation-cmd" lang="en">{{
                    cmd
                  }}</code>
                }
              }
            </div>
          }
        }
      }
    }
  `,
  styles: `
    :host {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: var(--app-space-2);
      min-inline-size: 0;
      margin-block-start: var(--app-space-2);
    }
    :host:empty,
    :host([hidden]) {
      display: none;
    }
    h3 {
      font: var(--mat-sys-title-medium);
      margin: 0;
    }
    .hint {
      margin: 0;
      color: var(--mat-sys-on-surface-variant);
    }
    .network {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: var(--app-space-1);
      min-inline-size: 0;
      overflow-wrap: anywhere;
    }
    .kind {
      color: var(--mat-sys-on-surface-variant);
    }
    .remediation-box {
      display: grid;
      gap: var(--app-space-1);
      padding: var(--app-space-2);
      border-inline-start: 3px solid var(--pw-warn, var(--mat-sys-tertiary));
      border-radius: var(--mat-sys-corner-extra-small);
      background: var(--pw-surface-2, var(--mat-sys-surface-container-low));
      min-inline-size: 0;
      max-inline-size: 100%;
    }
    .remediation-note {
      margin: 0;
      font: var(--mat-sys-body-small);
      color: var(--pw-text-muted, var(--mat-sys-on-surface-variant));
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      min-inline-size: 0;
    }
    .remediation-cmd {
      display: block;
      box-sizing: border-box;
      max-inline-size: 100%;
      min-inline-size: 0;
      padding: 6px 8px;
      border: 1px solid var(--pw-border, var(--mat-sys-outline-variant));
      border-radius: var(--mat-sys-corner-extra-small);
      background: var(--pw-surface, var(--mat-sys-surface-container-high));
      color: var(--pw-text, var(--mat-sys-on-surface));
      font-family: var(--app-font-mono);
      font-size: 0.8em;
      line-height: 1.4;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
      text-overflow: clip;
      user-select: all;
    }
    /*
     * 部品にはスタイルがない: 選択の箱は幅に収める（先の説明が長くても、横にはみ出さない）。部品の中の要素は
     * Angular が作らないので、閉じ込めたスタイルが届かない（::ng-deep を :host の下だけに使う）
     */
    :host ::ng-deep select {
      -webkit-appearance: none;
      -moz-appearance: none;
      appearance: none;
      max-inline-size: 100%;
      background-image: var(--pw-select-chevron);
      background-repeat: no-repeat;
      background-position: right 9px center;
      background-size: 12px 8px;
      padding-inline: 10px 26px;
    }
    :host ::ng-deep select::-ms-expand {
      display: none;
    }
    :host ::ng-deep select::picker-icon {
      display: none;
    }
    :host-context([dir='rtl']) ::ng-deep select {
      background-position: left 9px center;
    }
    :host ::ng-deep ul {
      margin: 0;
      padding-inline-start: var(--app-space-4);
      max-inline-size: 100%;
      min-inline-size: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    :host ::ng-deep li {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
  `,
})
export class OutsideChoice {
  /** 見せている照合の結果（照合し直している間も前の結果。ファイルを替えたら null）。 */
  readonly check = input.required<CheckResult | null>();
  /** 次に始める構成ファイル（root からの相対。部品が一覧を取り、照合するファイル）。 */
  readonly file = input.required<string | null>();

  private readonly remediationsByKey = signal<
    Readonly<Record<string, readonly OutsideRemediationItem[]>>
  >({});

  protected readonly networks = computed(() => {
    const file = this.file();
    if (file === null) return [];
    return (this.check()?.networks ?? []).flatMap((network) =>
      network.name !== null && CONNECTABLE.includes(network.kind ?? '')
        ? [{ key: `${file}\n${network.name}`, file, name: network.name, kind: network.kind }]
        : [],
    );
  });

  private previousFile: string | null = null;
  private previousNetworkNames: ReadonlySet<string> = new Set();

  constructor() {
    effect(() => {
      const nextFile = this.file();
      const nextNames = new Set(this.networks().map((n) => n.name));
      const fileChanged = this.previousFile !== null && nextFile !== this.previousFile;
      const removed = fileChanged
        ? [...this.previousNetworkNames]
        : [...this.previousNetworkNames].filter((name) => !nextNames.has(name));
      this.previousFile = nextFile;
      this.previousNetworkNames = nextNames;
      if (removed.length === 0) return;
      const current = pageIntent.get().connect;
      if (!current) return;
      let changed = false;
      const next = { ...current };
      for (const name of removed) {
        if (Object.hasOwn(next, name)) {
          delete next[name];
          changed = true;
        }
      }
      if (changed) {
        pageIntent.update({ connect: Object.keys(next).length > 0 ? next : undefined });
      }
    });
  }

  protected setRemediations(key: string, items: readonly OutsideRemediationItem[]): void {
    this.remediationsByKey.update((current) => ({ ...current, [key]: items }));
  }

  protected remediationsFor(key: string): readonly OutsideRemediationItem[] {
    return this.remediationsByKey()[key] ?? [];
  }
}

/** 実行が外につないだネットワーク（`<vsil-outside>`。1 つ 1 行）。なければ何も出さない。 */
@Component({
  selector: 'app-outside-rows',
  imports: [MatCardModule, PartHost],
  template: `
    @if (rows().length > 0) {
      <mat-card appearance="outlined" data-testid="outside-card">
        <mat-card-header>
          <mat-card-title
            ><h2 id="run-outside" tabindex="-1" i18n>外につないだネットワーク</h2></mat-card-title
          >
        </mat-card-header>
        <mat-card-content>
          <div [appPart]="'vsil-outside'" data-testid="outside"></div>
        </mat-card-content>
      </mat-card>
    }
  `,
  styles: `
    :host {
      display: contents;
    }
    h2 {
      font: var(--mat-sys-title-medium);
      font-size: 0.9375rem;
      font-weight: 600;
      line-height: 1.35;
      margin: 0;
    }
    mat-card {
      min-inline-size: 0;
    }
    mat-card-content {
      padding-block-start: var(--app-space-2);
      overflow-wrap: anywhere;
    }
  `,
})
export class OutsideRows {
  protected readonly rows = readableSignal(inject(GUI_FRONT).outside);
}

/** 外につなぐ先の 1 行（「ETH_EXT → fake0」を並べたもの）。つながないなら null。 */
export function connectText(
  connect: Readonly<Record<string, string>>,
  list: Intl.ListFormat,
): string | null {
  const pairs = Object.entries(connect).map(([network, target]) => `${network} → ${target}`);
  return pairs.length > 0 ? list.format(pairs) : null;
}
