import { DOCUMENT, DestroyRef, Injectable, computed, inject, signal } from '@angular/core';

/** Light or dark color scheme override. */
export type ThemeScheme = 'light' | 'dark';

/** localStorage key for the user's manual theme override (absent means follow system). */
export const THEME_STORAGE_KEY = 'vehicle-sil-gui-theme';

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';
const SWITCHING_CLASS = 'pw-theme-switching';

export function isThemeScheme(value: unknown): value is ThemeScheme {
  return value === 'light' || value === 'dark';
}

export function readStoredTheme(win: Window | null | undefined): ThemeScheme | null {
  try {
    const stored = win?.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeScheme(stored) ? stored : null;
  } catch {
    return null;
  }
}

function storeTheme(win: Window | null | undefined, scheme: ThemeScheme | null): void {
  try {
    if (scheme === null) {
      win?.localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      win?.localStorage.setItem(THEME_STORAGE_KEY, scheme);
    }
  } catch {
    // Theme still applies in-memory when storage is blocked.
  }
}

/** Syncs `<meta name="color-scheme">` to the given override (or `light dark` for system default). */
export function applyThemeMeta(doc: Document, scheme: ThemeScheme | null): void {
  const content = scheme ?? 'light dark';
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) {
    meta = doc.createElement('meta');
    meta.name = 'color-scheme';
    doc.head?.appendChild(meta);
  }
  meta.content = content;
}

/**
 * Applies any stored theme preference to `<meta name="color-scheme">` as early as possible
 * during startup (called before async translation loading in `main.ts` so CSP stays strict).
 */
export function applyStoredTheme(doc: Document, win: Window): ThemeScheme | null {
  const stored = readStoredTheme(win);
  applyThemeMeta(doc, stored);
  return stored;
}

/**
 * Two-state Light/Dark theme override backed by `localStorage` and `<meta name="color-scheme">`.
 *
 * Follows the system preference by default (no stored value). Toggling switches to the opposite
 * of the currently rendered scheme: if that differs from the OS preference it is persisted; if
 * it matches the OS preference the stored entry is removed so the app follows the OS again.
 */
@Injectable({ providedIn: 'root' })
export class ThemeChoice {
  private readonly document = inject(DOCUMENT);
  private readonly window = this.document.defaultView;
  private readonly override = signal<ThemeScheme | null>(readStoredTheme(this.window));
  private readonly systemDark = signal(this.readSystemDark());
  private switchTimer: number | null = null;
  private switchRaf: number | null = null;

  /** The explicit user override, or null when following the OS preference. */
  readonly stored = this.override.asReadonly();

  /** The currently rendered scheme (override if set, otherwise OS preference). */
  readonly effectiveScheme = computed<ThemeScheme>(
    () => this.override() ?? (this.systemDark() ? 'dark' : 'light'),
  );

  readonly isDark = computed(() => this.effectiveScheme() === 'dark');

  constructor() {
    applyThemeMeta(this.document, this.override());

    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => this.clearSwitchSuppression());
    const media = this.window?.matchMedia?.(DARK_MEDIA_QUERY);
    if (media) {
      const onMediaChange = (event: MediaQueryListEvent) => {
        // Keep any explicit override pinned even when the OS preference changes to match it.
        this.systemDark.set(event.matches);
      };
      media.addEventListener('change', onMediaChange);
      destroyRef.onDestroy(() => media.removeEventListener('change', onMediaChange));
    }

    if (this.window) {
      const onStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
        const next = isThemeScheme(event.newValue) ? event.newValue : null;
        this.suppressTransitionsBriefly();
        this.override.set(next);
        applyThemeMeta(this.document, next);
      };
      this.window.addEventListener('storage', onStorage);
      destroyRef.onDestroy(() => this.window?.removeEventListener('storage', onStorage));
    }
  }

  /** Switches between light and dark, reverting to system default when matching the OS. */
  toggle(): void {
    const target: ThemeScheme = this.effectiveScheme() === 'dark' ? 'light' : 'dark';
    const system: ThemeScheme = this.systemDark() ? 'dark' : 'light';
    const next: ThemeScheme | null = target === system ? null : target;
    this.suppressTransitionsBriefly();
    this.override.set(next);
    storeTheme(this.window, next);
    applyThemeMeta(this.document, next);
  }

  private suppressTransitionsBriefly(): void {
    const root = this.document.documentElement;
    if (!root) return;
    this.clearSwitchSuppression();
    root.classList.add(SWITCHING_CLASS);
    const cleanup = () => {
      this.switchRaf = null;
      this.switchTimer = null;
      root.classList.remove(SWITCHING_CLASS);
    };
    if (typeof this.window?.requestAnimationFrame === 'function') {
      this.switchRaf = this.window.requestAnimationFrame(() => {
        this.switchRaf = this.window?.requestAnimationFrame(cleanup) ?? null;
        if (this.switchRaf === null) cleanup();
      });
    } else if (typeof this.window?.setTimeout === 'function') {
      this.switchTimer = this.window.setTimeout(cleanup, 0);
    } else {
      cleanup();
    }
  }

  private clearSwitchSuppression(): void {
    if (this.switchRaf !== null && typeof this.window?.cancelAnimationFrame === 'function') {
      this.window.cancelAnimationFrame(this.switchRaf);
      this.switchRaf = null;
    }
    if (this.switchTimer !== null && typeof this.window?.clearTimeout === 'function') {
      this.window.clearTimeout(this.switchTimer);
      this.switchTimer = null;
    }
    this.document.documentElement?.classList.remove(SWITCHING_CLASS);
  }

  private readSystemDark(): boolean {
    return this.window?.matchMedia?.(DARK_MEDIA_QUERY)?.matches ?? false;
  }
}
