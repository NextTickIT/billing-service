export type Locale = 'uk' | 'en' | 'ru';

const asLocale = (value: string | null): Locale | null =>
  value === 'uk' || value === 'en' || value === 'ru' ? value : null;

/** The language named by the link: `/checkout/<id>?lang=uk`. */
export const localeFromLink = (search: string): Locale | null =>
  asLocale(new URLSearchParams(search).get('lang'));

/** A link that names a language wins, then the visitor's earlier choice, then the browser. */
export function pickLocale(from: {
  readonly search: string;
  readonly saved: string | null;
  readonly browser: string;
}): Locale {
  const chosen = localeFromLink(from.search) ?? asLocale(from.saved);
  if (chosen !== null) return chosen;
  const browser = from.browser.toLowerCase();
  if (browser.startsWith('uk')) return 'uk';
  if (browser.startsWith('ru')) return 'ru';
  return 'en';
}
