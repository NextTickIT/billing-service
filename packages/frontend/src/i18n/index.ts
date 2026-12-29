import { createI18n } from 'vue-i18n';
import en from './locales/en.js';
import ru from './locales/ru.js';
import uk from './locales/uk.js';
import { localeFromLink, pickLocale, type Locale } from './locale.js';

function detectLocale(): Locale {
  const { search } = window.location;
  // Kept, so the page the payment provider returns to speaks the same language.
  const linked = localeFromLink(search);
  if (linked !== null) localStorage.setItem('lang', linked);
  return pickLocale({
    search,
    saved: localStorage.getItem('lang'),
    browser: navigator.language,
  });
}

export const i18n = createI18n({
  legacy: false,
  locale: detectLocale(),
  fallbackLocale: false,
  messages: { en, ru, uk },
  missingWarn: false,
  fallbackWarn: false,
});
