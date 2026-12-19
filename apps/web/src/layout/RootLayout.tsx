import { useEffect, useState } from 'react';
import { Outlet } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import { Banner } from '../ui/Banner';
import styles from './Layout.module.css';

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}

// Wraps every page, public or signed in: skip link, offline banner and the
// footer with the disclaimer.
export function RootLayout() {
  const { t } = useT();
  const online = useOnline();
  return (
    <div className={styles.root}>
      <a href="#main" className={styles.skip}>
        {t('app.skipToContent')}
      </a>
      {!online && (
        <div className={styles.offline}>
          <Banner tone="warning">{t('common.offline')}</Banner>
        </div>
      )}
      <Outlet />
      <footer className={styles.footer}>
        <p>{t('footer.disclaimer')}</p>
      </footer>
    </div>
  );
}
