import { describe, expect, it } from 'vitest';

import en from '../src/i18n/en.json';
import { LOCALES, messages, translate, type MessageKey } from '../src/i18n/i18n';
import srLatn from '../src/i18n/sr-Latn.json';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('message files', () => {
  it('have exactly the same keys in every locale', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(srLatn).sort());
  });

  it('have no empty messages', () => {
    for (const locale of LOCALES) {
      for (const [key, text] of Object.entries(messages[locale])) {
        expect(text.trim(), `${locale} ${key}`).not.toBe('');
      }
    }
  });

  it('use the same placeholders in every locale', () => {
    for (const key of Object.keys(srLatn) as MessageKey[]) {
      expect(placeholders(messages.en[key]), key).toEqual(placeholders(messages['sr-Latn'][key]));
    }
  });
});

describe('translate', () => {
  it('returns the message for the locale', () => {
    expect(translate('sr-Latn', 'nav.inbox')).toBe(srLatn['nav.inbox']);
    expect(translate('en', 'nav.inbox')).toBe(en['nav.inbox']);
  });

  it('fills placeholders', () => {
    expect(translate('en', 'placeholder.coming', { task: 'E11-T2' })).toBe('Coming in E11-T2.');
    expect(translate('sr-Latn', 'placeholder.coming', { task: 'E11-T2' })).toBe('Stiže u E11-T2.');
  });

  it('leaves a placeholder visible when its variable is missing', () => {
    expect(translate('en', 'placeholder.coming')).toBe('Coming in {task}.');
  });
});
