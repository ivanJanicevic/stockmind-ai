import { useNavigate } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import { roleLabel } from '../nav/menu';
import type { Membership } from '../session/api';
import { membershipKey, useSession } from '../session/SessionProvider';
import styles from './Layout.module.css';

// Org / company / location switcher, built from the memberships in /api/me.
export function OrgSwitcher({ memberships }: { memberships: Membership[] }) {
  const { t } = useT();
  const { selected, select } = useSession();
  const navigate = useNavigate();

  const optionLabel = (m: Membership) => {
    const key = roleLabel(m.role);
    return t('switcher.option', { name: m.name, role: key ? t(key) : m.role });
  };

  if (memberships.length === 0 || !selected) return null;
  if (memberships.length === 1) return <span className={styles.context}>{optionLabel(selected)}</span>;

  return (
    <label className={styles.inline}>
      <span className="sr-only">{t('switcher.label')}</span>
      <select
        className={styles.select}
        value={membershipKey(selected)}
        onChange={(e) => {
          select(e.target.value);
          // Start over on the new context's start page, so no screen keeps
          // showing data from the previous company.
          navigate('/', { replace: true });
        }}
      >
        {memberships.map((m) => (
          <option key={membershipKey(m)} value={membershipKey(m)}>
            {optionLabel(m)}
          </option>
        ))}
      </select>
    </label>
  );
}
