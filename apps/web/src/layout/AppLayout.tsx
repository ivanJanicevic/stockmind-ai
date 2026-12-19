import { NavLink, Outlet } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import { menuFor, ROUTES } from '../nav/menu';
import { membershipKey, useSession } from '../session/SessionProvider';
import styles from './Layout.module.css';
import { CompanySwitcher } from './CompanySwitcher';
import { OrgSwitcher } from './OrgSwitcher';
import { LocaleSwitch, ThemeToggle } from './Preferences';

// The signed-in frame: header with switcher and preferences, role menu, page.
export function AppLayout() {
  const { t } = useT();
  const { state, selected, companyId, signOut } = useSession();
  if (state.status !== 'ready') return null;
  const { me } = state;
  const menu = menuFor(selected?.role);

  return (
    <>
      <header className={styles.header}>
        <span className={styles.brand}>{t('app.name')}</span>
        <OrgSwitcher memberships={me.memberships} />
        {/* Agency roles pick one of their companies (GET /api/companies). */}
        {selected?.scope === 'org' && <CompanySwitcher key={membershipKey(selected)} />}
        <div className={styles.tools}>
          <LocaleSwitch />
          <ThemeToggle />
          <NavLink to={ROUTES.notificationSettings} className={styles.linkButton}>
            {t('nav.notificationSettings')}
          </NavLink>
          <span className={styles.user}>{me.user.name || me.user.email}</span>
          <button type="button" className={styles.linkButton} onClick={() => void signOut()}>
            {t('user.signOut')}
          </button>
        </div>
      </header>
      {menu.length > 0 && (
        <nav aria-label={t('nav.label')} className={styles.nav}>
          <ul>
            {menu.map((item) => (
              <li key={item.path}>
                <NavLink to={item.path} className={({ isActive }) => (isActive ? styles.active : undefined)}>
                  {t(item.label)}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
      )}
      <main id="main" className={styles.main} tabIndex={-1}>
        {/* Remounts every page when the context changes. */}
        <Outlet key={`${selected ? membershipKey(selected) : 'none'}|${companyId ?? 'all'}`} />
      </main>
    </>
  );
}
