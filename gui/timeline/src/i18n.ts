import { LANGUAGES, MESSAGES } from './messages.ts';
import type { MessageArgs, MessageEntry, MessagePart } from './messages.ts';
import type { VehicleSilTimelineMessages } from '../vehicle-sil-timeline.d.ts';

export type Translator = (key: string, args?: MessageArgs) => string;
export type RawTranslator = (key: string, args?: MessageArgs) => string | MessagePart[];

let defaultLanguage: string = 'en';

/**
 * The language of the page: ?lang= in `search` when the page has it, else the first of the browser's languages
 * (`preferred`, as navigator.languages) that it has, else English. `known`: the languages there are texts for
 * (default: English and Japanese).
 */
export function pickLanguage(
  search?: string | null,
  preferred?: readonly (string | null | undefined)[] | null,
  known?: readonly string[] | null,
): string {
  const asked = new URLSearchParams(search || '').get('lang');
  return chooseLanguage([asked, ...(preferred || [])], known);
}

/** The first of the language tags (as "ja-JP") that `known` has, by the whole tag or its first part; else 'en'. */
export function chooseLanguage(
  tags: readonly (string | null | undefined)[],
  known?: readonly string[] | null,
): string {
  const have: readonly string[] = known || LANGUAGES;
  for (const tag of tags) {
    if (typeof tag !== 'string' || tag === '') continue;
    const lower = tag.toLowerCase();
    const found =
      have.find((k) => k.toLowerCase() === lower) ??
      have.find((k) => k.toLowerCase() === lower.split('-')[0]);
    if (found) return found;
  }
  return 'en';
}

export function setLanguage(lang: string): void {
  defaultLanguage = (LANGUAGES as readonly string[]).includes(lang) ? lang : 'en';
}

/**
 * A text in a language: the page's own texts (`more`, as the element's messages property) first, then
 * messages.ts; English when the language does not have it; a function value is called with args. Unknown: the key.
 */
export function text(
  lang: string,
  key: string,
  args?: MessageArgs,
  more?: VehicleSilTimelineMessages | null,
): string | MessagePart[] {
  const builtin = MESSAGES as Record<string, Record<string, MessageEntry> | undefined>;
  const sources = [more?.[lang], builtin[lang], more?.['en'], builtin['en']];
  for (const where of sources) {
    const value = where ? where[key] : undefined;
    if (value === undefined) continue;
    return typeof value === 'function' ? value(args || {}) : (value as string | MessagePart[]);
  }
  return key;
}

/** A text of messages.ts in the default standalone language (used by globalThis.VehicleSilTimeline). */
export function t(key: string, args?: MessageArgs): string {
  return text(defaultLanguage, key, args, null) as string;
}

/** Creates an instance-bound translator for a specific element's language and custom messages. */
export function makeTranslator(lang: string, more?: VehicleSilTimelineMessages | null): Translator {
  return (key, args) => text(lang, key, args, more) as string;
}

/** Creates an instance-bound translator that preserves rich MessagePart[] entries (for fill()). */
export function makeRawTranslator(
  lang: string,
  more?: VehicleSilTimelineMessages | null,
): RawTranslator {
  return (key, args) => text(lang, key, args, more);
}

/** A step's or the scenario's status in the active language (an unknown one as the file writes it). */
export function statusWord(status: unknown, tr: Translator = t): string {
  const key = `status.${String(status)}`;
  return Object.prototype.hasOwnProperty.call(MESSAGES.en, key) ? tr(key) : String(status);
}
