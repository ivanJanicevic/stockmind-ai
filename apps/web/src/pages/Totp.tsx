import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { safeReturn } from '../approvals/api';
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

// Six-digit TOTP input, shared by verify and enrolment.
export function CodeField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  const { t } = useT();
  return (
    <Field label={t('auth.totp.code')} hint={t('auth.totp.codeHint')} error={error}>
      {({ invalid, ...control }) => (
        <Input
          {...control}
          invalid={invalid}
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          required
          value={value}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
        />
      )}
    </Field>
  );
}

// Second step of sign-in for users with TOTP set up, and the step-up before
// a large approval (E12-T2): ?return= is where to go back to (a path of this
// app only).
export function TotpVerify() {
  const { t } = useT();
  const { reload } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [code, setCode] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const { error } = await authClient.twoFactor.verifyTotp({ code });
    setBusy(false);
    if (error) {
      setInvalid(true);
      return;
    }
    await reload();
    navigate(safeReturn(params.get('return')) ?? '/', { replace: true });
  };

  return (
    <Card title={t('auth.totp.title')} level={1}>
      <p className={styles.muted}>{t('auth.totp.intro')}</p>
      <form className={styles.form} onSubmit={(e) => void submit(e)}>
        <CodeField value={code} onChange={setCode} error={invalid ? t('auth.totp.invalid') : undefined} />
        <Button type="submit" variant="primary" busy={busy}>
          {t('auth.totp.verify')}
        </Button>
      </form>
      <Link to={ROUTES.signIn}>{t('auth.backToSignIn')}</Link>
    </Card>
  );
}

type Enrolment = { totpURI: string; backupCodes: string[] };

const secretOf = (totpURI: string) => {
  try {
    return new URL(totpURI).searchParams.get('secret') ?? '';
  } catch {
    return '';
  }
};

// TOTP set-up, forced for agency admins and bookkeepers (ADR 006). Users
// sign in with Google or a magic link and have no password, so the API's
// two-factor plugin must allow enabling without one.
export function TotpEnrol() {
  const { t } = useT();
  const { reload } = useSession();
  const navigate = useNavigate();
  const [enrolment, setEnrolment] = useState<Enrolment | null>(null);
  const [code, setCode] = useState('');
  const [failed, setFailed] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setBusy(true);
    setFailed(false);
    const { data, error } = await authClient.twoFactor.enable({});
    setBusy(false);
    if (error || !data || data.method !== 'totp') setFailed(true);
    else setEnrolment({ totpURI: data.totpURI, backupCodes: data.backupCodes });
  };

  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const { error } = await authClient.twoFactor.verifyTotp({ code });
    setBusy(false);
    if (error) {
      setInvalid(true);
      return;
    }
    await reload();
    navigate('/', { replace: true });
  };

  return (
    <Card title={t('auth.enrol.title')} level={1}>
      <p className={styles.muted}>{t('auth.enrol.intro')}</p>
      {failed && <Banner tone="danger">{t('auth.enrol.failed')}</Banner>}
      {!enrolment ? (
        <Button variant="primary" onClick={() => void start()} busy={busy}>
          {t('auth.enrol.start')}
        </Button>
      ) : (
        <>
          <a href={enrolment.totpURI}>{t('auth.enrol.openApp')}</a>
          <div>
            <h2 className={styles.subheading}>{t('auth.enrol.secret')}</h2>
            <code className={styles.code}>{secretOf(enrolment.totpURI)}</code>
          </div>
          <div>
            <h2 className={styles.subheading}>{t('auth.enrol.backupCodes')}</h2>
            <p className={styles.muted}>{t('auth.enrol.backupHint')}</p>
            <ul className={styles.codes}>
              {enrolment.backupCodes.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
          </div>
          <form className={styles.form} onSubmit={(e) => void confirm(e)}>
            <CodeField value={code} onChange={setCode} error={invalid ? t('auth.totp.invalid') : undefined} />
            <Button type="submit" variant="primary" busy={busy}>
              {t('auth.enrol.confirm')}
            </Button>
          </form>
        </>
      )}
    </Card>
  );
}
