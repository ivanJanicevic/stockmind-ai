import { useRef, useState, type KeyboardEvent } from 'react';

import { useT } from '../../i18n/LocaleProvider';
import { useSession } from '../../session/SessionProvider';
import { EmptyState } from '../../ui/EmptyState';
import { AccountsTab } from './AccountsTab';
import { fetchPermissions } from './api';
import { ItemsTab } from './ItemsTab';
import styles from './MasterData.module.css';
import { PriceListsTab } from './PriceListsTab';
import { Loaded, useLoad } from './shared';
import { SuppliersTab } from './SuppliersTab';

const TABS = ['suppliers', 'accounts', 'priceLists', 'items'] as const;
type Tab = (typeof TABS)[number];

// Master data of one company (E11-T4): suppliers, bank accounts, price lists
// and items. An agency role picks the company in the switcher; a company
// role works in its own. Buttons follow the API's can() answer
// (GET …/master-data/permissions); the API checks again on every action.
export function MasterData() {
  const { t } = useT();
  const { selected, companyId } = useSession();
  const co = selected?.scope === 'company' ? selected.id : companyId;
  const [tab, setTab] = useState<Tab>('suppliers');
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const permissions = useLoad(() => (co ? fetchPermissions(co) : Promise.resolve(null)), co ?? '');

  if (!co) return <EmptyState level={1} title={t('nav.masterData')} description={t('md.chooseCompany')} />;

  // Arrow keys move between tabs (WAI-ARIA tabs pattern).
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    const next = (index + step + TABS.length) % TABS.length;
    setTab(TABS[next]!);
    tabs.current[next]?.focus();
  };

  return (
    <div className={styles.page}>
      <h1>{t('nav.masterData')}</h1>
      <div role="tablist" aria-label={t('md.tabs')} className={styles.tabs}>
        {TABS.map((key, index) => (
          <button
            key={key}
            ref={(el) => {
              tabs.current[index] = el;
            }}
            type="button"
            role="tab"
            id={`md-tab-${key}`}
            aria-controls={`md-panel-${key}`}
            aria-selected={tab === key}
            tabIndex={tab === key ? 0 : -1}
            className={tab === key ? styles.tabActive : styles.tab}
            onClick={() => setTab(key)}
            onKeyDown={(e) => onKeyDown(e, index)}
          >
            {t(`md.tab.${key}`)}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`md-panel-${tab}`} aria-labelledby={`md-tab-${tab}`} className={styles.panel}>
        <Loaded state={permissions.state} reload={permissions.reload}>
          {(perms) =>
            perms && (
              <>
                {tab === 'suppliers' && <SuppliersTab co={co} perms={perms} />}
                {tab === 'accounts' && <AccountsTab co={co} perms={perms} />}
                {tab === 'priceLists' && <PriceListsTab co={co} perms={perms} />}
                {tab === 'items' && <ItemsTab co={co} perms={perms} />}
              </>
            )
          }
        </Loaded>
      </div>
    </div>
  );
}
