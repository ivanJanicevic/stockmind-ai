import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { safeReturn } from '../approvals/api';
import { useT } from '../i18n/LocaleProvider';
import { ROUTES } from '../nav/menu';
import { authClient } from '../session/authClient';
import { useSession } from '../session/SessionProvider';
import { Banner } from '../ui/Banner';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

// Where a magic link lands. Two shapes are handled:
// - ?token=…: the link points here; we verify it with the API;
// - no token: the API already verified it and redirected here (or sent
//   ?error=… if it failed).
// Then the session is loaded and the guard picks the next screen (home or
// MFA enrolment), or ?return= (the approval card after a step-up, E12-T2).
export function MagicLinkLanding() {
  const { t } = useT();
  const { reload } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [failed, setFailed] = useState(params.has('error'));
  // A token works once; StrictMode runs effects twice in development.
  const started = useRef(false);

  useEffect(() => {
    if (started.current || failed) return;
    started.current = true;
    const token = params.get('token');
    void (async () => {
      if (token) {
        const { error } = await authClient.magicLink.verify({ query: { token } });
        if (error) {
          setFailed(true);
          return;
        }
      }
      await reload();
      navigate(safeReturn(params.get('return')) ?? '/', { replace: true });
    })();
  }, [failed, params, reload, navigate]);

  return (
    <Card title={t('auth.magicLink.title')} level={1}>
      {failed ? (
        <>
          <Banner tone="danger">{t('auth.magicLink.failed')}</Banner>
          <Link to={ROUTES.signIn}>{t('auth.backToSignIn')}</Link>
        </>
      ) : (
        <Spinner label={t('auth.magicLink.checking')} />
      )}
    </Card>
  );
}
