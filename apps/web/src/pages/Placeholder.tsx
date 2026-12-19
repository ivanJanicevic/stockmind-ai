import { Link, Navigate } from 'react-router-dom';

import type { MessageKey } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import { menuFor } from '../nav/menu';
import { useSession } from '../session/SessionProvider';
import { EmptyState } from '../ui/EmptyState';

// A screen that a later task builds. `task` is the roadmap task id.
export function Placeholder({ titleKey, task }: { titleKey: MessageKey; task: string }) {
  const { t } = useT();
  return <EmptyState level={1} title={t(titleKey)} description={t('placeholder.coming', { task })} />;
}

// "/" sends each role to its start page; receivers go straight to receiving.
export function HomeRedirect() {
  const { t } = useT();
  const { selected } = useSession();
  const start = menuFor(selected?.role)[0];
  if (start) return <Navigate to={start.path} replace />;
  return <EmptyState level={1} title={t('page.noAccess.title')} description={t('page.noAccess.text')} />;
}

export function NotFound() {
  const { t } = useT();
  return (
    <EmptyState level={1} title={t('page.notFound.title')} action={<Link to="/">{t('page.notFound.home')}</Link>} />
  );
}
