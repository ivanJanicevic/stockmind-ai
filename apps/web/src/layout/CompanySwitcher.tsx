import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import { fetchCompanies, type Company } from '../session/api';
import { useSession } from '../session/SessionProvider';
import styles from './Layout.module.css';

// Company switcher for agency roles: the companies the API says the user can
// see in the selected organisation (all of them for an agency admin, the
// assigned ones for a bookkeeper). AppLayout mounts it once per org
// membership.
export function CompanySwitcher() {
  const { t } = useT();
  const { companyId, selectCompany } = useSession();
  const navigate = useNavigate();
  const [companies, setCompanies] = useState<Company[] | null>(null);

  useEffect(() => {
    let live = true;
    fetchCompanies().then(
      (list) => {
        if (live) setCompanies(list);
      },
      () => {
        if (live) setCompanies([]);
      }
    );
    return () => {
      live = false;
    };
  }, []);

  // A stored choice the user can no longer see (an assignment was removed)
  // falls back to all companies.
  useEffect(() => {
    if (companies && companyId && !companies.some((c) => c.id === companyId)) selectCompany(null);
  }, [companies, companyId, selectCompany]);

  if (!companies || companies.length === 0) return null;

  return (
    <label className={styles.inline}>
      <span className="sr-only">{t('switcher.company.label')}</span>
      <select
        className={styles.select}
        value={companyId ?? ''}
        onChange={(e) => {
          selectCompany(e.target.value || null);
          // As with the org switcher: start over, so no screen keeps showing
          // the previous company's data.
          navigate('/', { replace: true });
        }}
      >
        <option value="">{t('switcher.company.all')}</option>
        {companies.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
