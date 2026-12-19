import { useState, type FormEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';

import { useT } from '../i18n/LocaleProvider';
import { ROUTES } from '../nav/menu';
import { authClient } from '../session/authClient';
import { useSession } from '../session/SessionProvider';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import styles from './Pages.module.css';

export function SignIn() {
  const { t } = useT();
  const { state } = useSession();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [failed, setFailed] = useState(params.has('error'));
  const [busy, setBusy] = useState<'google' | 'link' | null>(null);

  if (state.status === 'ready') return <Navigate to="/" replace />;

  const google = async () => {
    setBusy('google');
    setFailed(false);
    // On success the browser leaves for Google and comes back to "/".
    const { error } = await authClient.signIn.social({
      provider: 'google',
      callbackURL: '/',
      errorCallbackURL: ROUTES.signIn,
    });
    if (error) {
      setFailed(true);
      setBusy(null);
    }
  };

  const sendLink = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('link');
    setFailed(false);
    // The link comes back to the landing page, which loads the session.
    const { error } = await authClient.signIn.magicLink({ email, callbackURL: ROUTES.magicLink });
    setBusy(null);
    if (error) setFailed(true);
    else setSentTo(email);
  };

  return (
    <Card title={t('auth.signIn.title')} level={1}>
      <p className={styles.muted}>{t('auth.signIn.intro')}</p>
      {failed && <Banner tone="danger">{t('auth.signIn.failed')}</Banner>}
      <Button variant="primary" onClick={() => void google()} busy={busy === 'google'} disabled={busy !== null}>
        {t('auth.signIn.google')}
      </Button>
      <p className={styles.divider}>
        <span>{t('auth.signIn.or')}</span>
      </p>
      {sentTo ? (
        <Banner tone="success">{t('auth.signIn.linkSent', { email: sentTo })}</Banner>
      ) : (
        <form className={styles.form} onSubmit={(e) => void sendLink(e)}>
          <Field label={t('auth.signIn.email')}>
            {({ invalid, ...control }) => (
              <Input
                {...control}
                invalid={invalid}
                type="email"
                name="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" busy={busy === 'link'} disabled={busy !== null}>
            {t('auth.signIn.sendLink')}
          </Button>
        </form>
      )}
    </Card>
  );
}
