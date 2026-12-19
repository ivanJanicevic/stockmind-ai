import { Navigate, Outlet, useLocation } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import styles from '../layout/Layout.module.css';
import { ROUTES } from '../nav/menu';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { useSession } from './SessionProvider';

// Route guard for signed-in screens.
// - no session (401 from /api/me) → sign-in;
// - MFA required and not set up → the enrolment screen, for every route;
// - MFA set up but not passed in this session (mfa.verified) → the TOTP
//   screen. A 403 mfa_* from any API call reloads /api/me (api.ts), which
//   lands here too: the fallback if /api/me was stale;
// - `enrolment` marks the enrolment route itself: it needs a session, but
//   must not redirect to itself, and is skipped once MFA is set up.
export function RequireSession({ enrolment = false }: { enrolment?: boolean }) {
  const { t } = useT();
  const { state, reload } = useSession();
  const location = useLocation();

  if (state.status === 'loading') {
    return (
      <div className={styles.center}>
        <Spinner label={t('common.loading')} />
      </div>
    );
  }
  if (state.status === 'anonymous') {
    return <Navigate to={ROUTES.signIn} replace state={{ from: location.pathname }} />;
  }
  if (state.status === 'error') {
    return (
      <div className={styles.center}>
        <Banner
          tone="danger"
          action={
            <Button onClick={() => void reload()}>{t('common.retry')}</Button>
          }
        >
          {t('session.error')}
        </Banner>
      </div>
    );
  }

  const { mfa } = state.me;
  if (!enrolment && mfa.required && !mfa.enrolled) return <Navigate to={ROUTES.totpEnrol} replace />;
  if (mfa.enrolled && !mfa.verified) return <Navigate to={ROUTES.totpVerify} replace />;
  if (enrolment && mfa.enrolled) return <Navigate to="/" replace />;
  return <Outlet />;
}
