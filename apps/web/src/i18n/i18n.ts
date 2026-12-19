// Messages and a tiny typed t(). Serbian Latin is the source locale: its file
// defines the keys, and every other locale must have exactly the same keys
// (the type below and test/i18n.test.ts both check it).
//
// Cyrillic (sr-Cyrl) is planned for later: add `sr-Cyrl.json` (it can be
// generated from sr-Latn by transliteration and then reviewed), add it to
// LOCALES and `messages`, and the locale switch picks it up. Formatting stays
// sr-RS in every locale (see format.ts).

import en from './en.json';
import srLatn from './sr-Latn.json';

export type Locale = 'sr-Latn' | 'en';
export const LOCALES: readonly Locale[] = ['sr-Latn', 'en'];
export const DEFAULT_LOCALE: Locale = 'sr-Latn';

export type MessageKey = keyof typeof srLatn;
export type MessageVars = Record<string, string | number>;

export const messages: Record<Locale, Record<MessageKey, string>> = { 'sr-Latn': srLatn, en };

export const isLocale = (value: unknown): value is Locale => LOCALES.includes(value as Locale);

// "{name}" placeholders are replaced from vars; unknown placeholders stay as
// they are, so a missing variable is visible instead of silently empty.
export function translate(locale: Locale, key: MessageKey, vars?: MessageVars): string {
  const text = messages[locale][key] ?? messages[DEFAULT_LOCALE][key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}
