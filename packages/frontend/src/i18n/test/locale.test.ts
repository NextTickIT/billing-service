import { describe, expect, it } from 'vitest';

import { localeFromLink, pickLocale } from '../locale.js';

describe('pickLocale', () => {
  it.each([
    [
      'the link beats the saved choice and the browser',
      { search: '?lang=uk', saved: 'ru', browser: 'en-US' },
      'uk',
    ],
    [
      'the link works beside other parameters',
      { search: '?a=1&lang=ru', saved: null, browser: 'uk' },
      'ru',
    ],
    [
      'the link can ask for English',
      { search: '?lang=en', saved: 'uk', browser: 'uk' },
      'en',
    ],
    [
      'no language in the link: the saved choice',
      { search: '', saved: 'uk', browser: 'ru-RU' },
      'uk',
    ],
    [
      'a language we do not have in the link: the saved choice',
      { search: '?lang=de', saved: 'ru', browser: 'uk' },
      'ru',
    ],
    [
      'an empty language in the link: the saved choice',
      { search: '?lang=', saved: 'uk', browser: 'ru' },
      'uk',
    ],
    [
      'nothing saved: a Ukrainian browser',
      { search: '', saved: null, browser: 'uk-UA' },
      'uk',
    ],
    [
      'nothing saved: a Russian browser',
      { search: '', saved: null, browser: 'RU' },
      'ru',
    ],
    [
      'nothing known: English',
      { search: '', saved: 'de', browser: 'de-DE' },
      'en',
    ],
  ])('%s', (_name, from, expected) => {
    expect(pickLocale(from)).toBe(expected);
  });
});

describe('localeFromLink', () => {
  it.each([
    ['?lang=uk', 'uk'],
    ['', null],
    ['?lang=de', null],
  ])('%s → %s', (search, expected) => {
    expect(localeFromLink(search)).toBe(expected);
  });
});
