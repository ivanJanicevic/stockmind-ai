import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import type { MessageKey } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import { acceptInvite, fetchInvite, InviteError, prepareInvite, sendInviteLink, type InvitationView } from '../invitations/api';
import { roleLabel, ROUTES } from '../nav/menu';
import { authClient } from '../session/authClient';
import { useSession } from '../session/SessionProvider';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';
import pages from './Pages.module.css';
import styles from './Invitations.module.css';

// Where an invite link lands (/invite/:token, E04-T3). It says what the
// invitation is for, or why the link no longer works. A visitor without a
// session signs in with Google or a link mailed to the invited address, both
// coming back here; a signed-in user with the invited email accepts. The role
// and place are the invitation's: nothing on this page chooses them.
type Load = { status: 'loading' } | { status: 'ready'; invitation: InvitationView } | { status: 'gone'; code: string };

const GONE: Record<string, MessageKey> = {
  invitation_expired: 'invite.gone.invitation_expired',
  invitation_used: 'invite.gone.invitation_used',
  invitation_revoked: 'invite.gone.invitation_revoked',
  invitation_invalid: 'invite.gone.invitation_invalid',
};

const codeOf = (error: unknown) => (error instanceof InviteError ? error.code : 'error');

export function InviteLanding() {
  const { t } = useT();
  const { token = '' } = useParams();
  const [params] = useSearchParams();
  const { state, reload, signOut } = useSession();
  const navigate = useNavigate();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [busy, setBusy] = useState<'google' | 'link' | 'accept' | null>(null);
  const [sent, setSent] = useState(false);
  // Google sends the visitor back with ?error=… (e.g. an account of another email).
  const [problem, setProblem] = useState<MessageKey | null>(params.has('error') ? 'invite.landing.signInFailed' : null);

  useEffect(() => {
    let live = true;
    fetchInvite(token).then(
      (invitation) => {
        if (live) setLoad({ status: 'ready', invitation });
      },
      (error: unknown) => {
        if (live) setLoad({ status: 'gone', code: codeOf(error) });
      }
    );
    return () => {
      live = false;
    };
  }, [token]);

  if (load.status === 'loading' || state.status === 'loading') {
    return (
      <Card title={t('invite.landing.title')} level={1}>
        <Spinner label={t('invite.landing.checking')} />
      </Card>
    );
  }

  if (load.status === 'gone') {
    return (
      <Card title={t('invite.landing.title')} level={1}>
        <Banner tone="danger">{t(GONE[load.code] ?? 'common.error')}</Banner>
        <Link to={ROUTES.signIn}>{t('auth.backToSignIn')}</Link>
      </Card>
    );
  }

  const { invitation } = load;
  const role = roleLabel(invitation.role);
  const back = `/invite/${encodeURIComponent(token)}`;
  const me = state.status === 'ready' ? state.me : null;
  const sameEmail = me !== null && me.user.email.toLowerCase() === invitation.email;

  const fail = (error: unknown) => {
    const code = codeOf(error);
    const gone = GONE[code];
    if (gone) setLoad({ status: 'gone', code });
    else setProblem(code === 'already_member' ? 'invite.landing.alreadyMember' : code === 'email_mismatch' ? 'invite.landing.signInFailed' : 'invite.landing.failed');
  };

  const google = async () => {
    setBusy('google');
    setProblem(null);
    try {
      await prepareInvite(token);
      // On success the browser leaves for Google and comes back here.
      const { error } = await authClient.signIn.social({ provider: 'google', callbackURL: back, errorCallbackURL: back });
      if (error) throw new InviteError('google');
    } catch (error) {
      fail(error);
      setBusy(null);
    }
  };

  const sendLink = async () => {
    setBusy('link');
    setProblem(null);
    try {
      await sendInviteLink(token);
      setSent(true);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const accept = async () => {
    setBusy('accept');
    setProblem(null);
    try {
      await acceptInvite(token);
      await reload();
      navigate('/', { replace: true });
    } catch (error) {
      fail(error);
      setBusy(null);
    }
  };

  return (
    <Card title={t('invite.landing.title')} level={1}>
      <div className={styles.stack}>
        <p>{t('invite.landing.summary', { org: invitation.orgName, role: role ? t(role) : invitation.role })}</p>
        {invitation.scopeName && <p>{t('invite.landing.place', { place: invitation.scopeName })}</p>}
        {invitation.inviterName && <p className={pages.muted}>{t('invite.landing.inviter', { name: invitation.inviterName })}</p>}
        <p className={pages.muted}>{t('invite.landing.email', { email: invitation.email })}</p>
        {problem && <Banner tone="danger">{t(problem, { email: invitation.email })}</Banner>}

        {me && sameEmail && (
          <Button variant="primary" busy={busy === 'accept'} onClick={() => void accept()}>
            {t('invite.landing.accept')}
          </Button>
        )}

        {me && !sameEmail && (
          <Banner tone="warning" action={<Button onClick={() => void signOut()}>{t('user.signOut')}</Button>}>
            {t('invite.landing.wrongAccount', { current: me.user.email, email: invitation.email })}
          </Banner>
        )}

        {!me &&
          (sent ? (
            <Banner tone="success">{t('invite.landing.linkSent', { email: invitation.email })}</Banner>
          ) : (
            <>
              <Button variant="primary" busy={busy === 'google'} disabled={busy !== null} onClick={() => void google()}>
                {t('invite.landing.google')}
              </Button>
              <p className={pages.divider}>
                <span>{t('auth.signIn.or')}</span>
              </p>
              <Button busy={busy === 'link'} disabled={busy !== null} onClick={() => void sendLink()}>
                {t('invite.landing.sendLink', { email: invitation.email })}
              </Button>
            </>
          ))}
      </div>
    </Card>
  );
}
