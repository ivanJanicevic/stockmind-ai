import { Outlet } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import styles from './Layout.module.css';
import { LocaleSwitch, ThemeToggle } from './Preferences';

// Sign-in, magic-link and TOTP screens: brand, preferences, one centred card.
export function PublicLayout() {
  const { t } = useT();
  return (
    <>
      <header className={styles.header}>
        <span className={styles.brand}>{t('app.name')}</span>
        <div className={styles.tools}>
          <LocaleSwitch />
          <ThemeToggle />
        </div>
      </header>
      <main id="main" className={styles.publicMain} tabIndex={-1}>
        <Outlet />
      </main>
    </>
  );
}
