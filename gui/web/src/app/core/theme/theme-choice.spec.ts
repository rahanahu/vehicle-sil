import { DOCUMENT } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { THEME_STORAGE_KEY, ThemeChoice, applyStoredTheme } from './theme-choice';

describe('ThemeChoice', () => {
  let originalMatchMedia: typeof window.matchMedia;
  let mediaListeners: ((event: MediaQueryListEvent) => void)[];
  let systemDark: boolean;

  beforeEach(() => {
    localStorage.removeItem(THEME_STORAGE_KEY);
    document.querySelector('meta[name="color-scheme"]')?.remove();
    systemDark = false;
    mediaListeners = [];
    originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({
        matches: query.includes('dark') ? systemDark : !systemDark,
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          mediaListeners.push(listener);
        },
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          mediaListeners = mediaListeners.filter((l) => l !== listener);
        },
        dispatchEvent: () => true,
        addListener: () => undefined,
        removeListener: () => undefined,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.matchMedia = originalMatchMedia;
    localStorage.removeItem(THEME_STORAGE_KEY);
    document.querySelector('meta[name="color-scheme"]')?.remove();
    document.documentElement.classList.remove('pw-theme-switching');
  });

  function metaContent(): string | null {
    return document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content ?? null;
  }

  it('temporarily suppresses CSS transitions during theme toggle', () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    TestBed.configureTestingModule({ providers: [{ provide: DOCUMENT, useValue: document }] });
    const theme = TestBed.inject(ThemeChoice);

    expect(document.documentElement.classList.contains('pw-theme-switching')).toBe(false);
    theme.toggle();
    expect(document.documentElement.classList.contains('pw-theme-switching')).toBe(true);

    // Removed after two animation frames once styles settle
    frames.shift()?.(0);
    expect(document.documentElement.classList.contains('pw-theme-switching')).toBe(true);
    frames.shift()?.(16);
    expect(document.documentElement.classList.contains('pw-theme-switching')).toBe(false);
  });

  it('follows the system preference by default and persists overrides', () => {
    TestBed.configureTestingModule({ providers: [{ provide: DOCUMENT, useValue: document }] });
    const theme = TestBed.inject(ThemeChoice);

    expect(theme.effectiveScheme()).toBe('light');
    expect(theme.stored()).toBeNull();
    expect(metaContent()).toBe('light dark');

    theme.toggle();
    expect(theme.effectiveScheme()).toBe('dark');
    expect(theme.stored()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(metaContent()).toBe('dark');

    // Toggling back to match system removes the stored override so OS changes apply again.
    theme.toggle();
    expect(theme.effectiveScheme()).toBe('light');
    expect(theme.stored()).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(metaContent()).toBe('light dark');
  });

  it('keeps an explicit override pinned even if the OS scheme later matches it', () => {
    TestBed.configureTestingModule({ providers: [{ provide: DOCUMENT, useValue: document }] });
    const theme = TestBed.inject(ThemeChoice);

    theme.toggle();
    expect(theme.stored()).toBe('dark');

    systemDark = true;
    for (const listener of mediaListeners) {
      listener({ matches: true } as MediaQueryListEvent);
    }
    expect(theme.stored()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    systemDark = false;
    for (const listener of mediaListeners) {
      listener({ matches: false } as MediaQueryListEvent);
    }
    expect(theme.effectiveScheme()).toBe('dark');
    expect(metaContent()).toBe('dark');
  });

  it('syncs across tabs via the storage event and applies stored theme before bootstrap', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    expect(applyStoredTheme(document, window)).toBe('dark');
    expect(metaContent()).toBe('dark');

    TestBed.configureTestingModule({ providers: [{ provide: DOCUMENT, useValue: document }] });
    const theme = TestBed.inject(ThemeChoice);
    expect(theme.effectiveScheme()).toBe('dark');

    window.dispatchEvent(
      new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'light' }),
    );
    expect(theme.effectiveScheme()).toBe('light');
    expect(metaContent()).toBe('light');
  });
});
