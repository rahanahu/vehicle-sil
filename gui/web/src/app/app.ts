import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  linkedSignal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatListModule } from '@angular/material/list';
import { MatMenuModule } from '@angular/material/menu';
import { MatSidenav, MatSidenavContent, MatSidenavModule } from '@angular/material/sidenav';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { ControlBar } from './control-bar';
import { LanguageCode } from './core/i18n/language';
import { LanguageChoice } from './core/i18n/language-choice';
import { BREAKPOINTS, Layout } from './core/layout/layout';
import { ThemeChoice } from './core/theme/theme-choice';
import { NAV_ITEMS } from './navigation';

/** ナビゲーションの形。compact は引き出し、medium / wide は上段の水平タブ。 */
export type NavMode = 'drawer' | 'tabs';

@Component({
  selector: 'app-root',
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    MatSidenavModule,
    MatListModule,
    MatMenuModule,
    ControlBar,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
  host: {
    '[attr.data-width]': 'widthClass()',
    // 境目を CSS へ渡す（CSS の値は BREAKPOINTS だけから決まる）
    '[style.--app-breakpoint-medium]': `'${BREAKPOINTS.medium}px'`,
    '[style.--app-breakpoint-wide]': `'${BREAKPOINTS.wide}px'`,
  },
})
export class App {
  protected readonly widthClass = inject(Layout).widthClass;
  private readonly language = inject(LanguageChoice);
  protected readonly theme = inject(ThemeChoice);
  private readonly router = inject(Router);

  private readonly drawer = viewChild.required(MatSidenav, { read: ElementRef });
  private readonly sidenavContent = viewChild(MatSidenavContent, { read: ElementRef });
  private readonly toggle = viewChild('navToggle', { read: ElementRef<HTMLElement> });
  private readonly languageButton = viewChild.required('languageButton', {
    read: ElementRef<HTMLElement>,
  });

  protected readonly navMode = computed<NavMode>(() =>
    this.widthClass() === 'compact' ? 'drawer' : 'tabs',
  );

  /** 引き出しが開いているか。幅の区分が変わったら閉じた状態に戻す。 */
  protected readonly drawerOpen = linkedSignal({
    source: this.widthClass,
    computation: () => false,
  });

  protected readonly navItems = NAV_ITEMS;
  protected readonly openLabel = $localize`ナビゲーションを開く`;
  protected readonly closeLabel = $localize`ナビゲーションを閉じる`;
  private readonly darkThemeLabel = $localize`暗い配色に切り替え`;
  private readonly lightThemeLabel = $localize`明るい配色に切り替え`;

  protected readonly themeLabel = computed(() =>
    this.theme.isDark() ? this.lightThemeLabel : this.darkThemeLabel,
  );

  protected readonly languages = this.language.languages;
  protected readonly currentLanguage =
    this.languages.find((language) => language.code === this.language.current) ?? this.languages[0];
  /** 言語のメニューの名前。どの言語でも「Language」を含める（訳では、その言語の語に「Language」を添える）。 */
  protected readonly languageLabel = $localize`言語（Language）: ${this.currentLanguage.name}:language:`;

  constructor() {
    // 言語を変えて読み込み直したら、フォーカスを言語のメニューへ戻す（キーボードで続けて操作できる）
    if (this.language.take('shell') === 'language') {
      afterNextRender(() => this.languageButton().nativeElement.focus());
    }
    this.language.keep('shell', () => 'language', inject(DestroyRef));

    let previousPath: string | null = null;
    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        const parsed = this.router.parseUrl(event.urlAfterRedirects);
        const nextPath = event.urlAfterRedirects.split(/[?#]/)[0];
        if (parsed.fragment === null && previousPath !== null && nextPath !== previousPath) {
          const content = this.sidenavContent()?.nativeElement as HTMLElement | undefined;
          if (content) content.scrollTop = 0;
        }
        previousPath = nextPath;
      });
  }

  protected toggleTheme(): void {
    this.theme.toggle();
  }

  protected chooseLanguage(code: LanguageCode): void {
    this.language.choose(code);
  }

  protected toggleDrawer(): void {
    this.drawerOpen.update((open) => !open);
  }

  protected closeDrawer(): void {
    if (!this.drawerOpen()) return;
    // フォーカスが引き出しの中にあれば、開くボタンへ戻す。Material に任せると、開く動きの最中に閉じたとき
    // （戻し先をまだ覚えていない）に body へ落ちる。先に移すので、Material は戻さない。
    const drawer = this.drawer().nativeElement as HTMLElement;
    if (drawer.contains(drawer.ownerDocument.activeElement)) this.toggle()?.nativeElement.focus();
    this.drawerOpen.set(false);
  }
}
