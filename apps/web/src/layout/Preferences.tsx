import { useState } from 'react';

import { LOCALES, type Locale } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import styles from './Layout.module.css';

export function LocaleSwitch() {
  const { t, locale, setLocale } = useT();
  return (
    <label className={styles.inline}>
      <span className="sr-only">{t('locale.label')}</span>
      <select className={styles.select} value={locale} onChange={(e) => setLocale(e.target.value as Locale)}>
        {LOCALES.map((l) => (
          <option key={l} value={l} lang={l}>
            {t(`locale.${l}`)}
          </option>
        ))}
      </select>
    </label>
  );
}

type Theme = 'light' | 'dark';
const THEME_KEY = 'stockmind.theme';

function currentTheme(): Theme {
  const set = document.documentElement.dataset.theme;
  if (set === 'light' || set === 'dark') return set;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

// Called once before the first render (main.tsx) so there is no flash.
export function applyStoredTheme() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark') document.documentElement.dataset.theme = stored;
  } catch {
    // No storage: follow the system theme.
  }
}

export function ThemeToggle() {
  const { t } = useT();
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const next: Theme = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      className={styles.linkButton}
      onClick={() => {
        document.documentElement.dataset.theme = next;
        try {
          localStorage.setItem(THEME_KEY, next);
        } catch {
          // Lasts until reload.
        }
        setTheme(next);
      }}
    >
      {t(next === 'dark' ? 'theme.toDark' : 'theme.toLight')}
    </button>
  );
}
