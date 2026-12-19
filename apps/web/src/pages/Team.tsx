import { useCallback, useEffect, useState, type FormEvent } from 'react';

import { formatDate } from '../i18n/format';
import { useT } from '../i18n/LocaleProvider';
import {
  createInvitation,
  fetchInvitations,
  fetchInviteOptions,
  revokeInvitation,
  type CreatedInvitation,
  type InvitationStatus,
  type InvitationSummary,
  type InviteOption,
  type InviteTarget,
} from '../invitations/api';
import { roleLabel } from '../nav/menu';
import { Badge, type Tone } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Spinner } from '../ui/Spinner';
import { Table, type Column } from '../ui/Table';
import styles from './Invitations.module.css';

// Team (E04-T3): invite someone with a role the API allows (GET
// /api/invitations/options follows can() user.invite), and the invitations
// sent so far, with revoke. The link of a new invitation is shown once, to
// share through Viber or SMS as well as the email.
export function Team() {
  const { t } = useT();
  const [options, setOptions] = useState<InviteOption[] | null>(null);
  const [invitations, setInvitations] = useState<InvitationSummary[] | null>(null);
  const [failed, setFailed] = useState(false);

  const loadList = useCallback(async () => {
    try {
      setInvitations(await fetchInvitations());
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    let live = true;
    fetchInviteOptions().then(
      (list) => {
        if (live) setOptions(list);
      },
      () => {
        if (live) setFailed(true);
      }
    );
    void loadList();
    return () => {
      live = false;
    };
  }, [loadList]);

  return (
    <div className={styles.stack}>
      <h1>{t('team.title')}</h1>
      {failed && <Banner tone="danger">{t('common.error')}</Banner>}
      {options ? <InviteForm options={options} onCreated={() => void loadList()} /> : !failed && <Spinner label={t('common.loading')} />}
      {invitations && <InvitationList invitations={invitations} onRevoked={() => void loadList()} />}
    </div>
  );
}

const targetKey = (target: InviteTarget) => target.locationId ?? target.companyId ?? '';

function useRoleName() {
  const { t } = useT();
  return (role: string) => {
    const key = roleLabel(role);
    return key ? t(key) : role;
  };
}

export function InviteForm({ options, onCreated }: { options: InviteOption[]; onCreated?: (created: CreatedInvitation) => void }) {
  const { t } = useT();
  const roleName = useRoleName();
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState(options[0]?.role ?? '');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [created, setCreated] = useState<CreatedInvitation | null>(null);
  const [copied, setCopied] = useState(false);

  if (options.length === 0) {
    return (
      <Card title={t('invite.form.title')}>
        <p className={styles.muted}>{t('invite.form.none')}</p>
      </Card>
    );
  }

  const option = options.find((o) => o.role === role) ?? options[0];
  const chosen = option?.targets.find((x) => targetKey(x) === target) ?? option?.targets[0];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!option || !chosen) return;
    setBusy(true);
    setFailed(false);
    setCopied(false);
    try {
      const result = await createInvitation({
        email,
        name,
        role: option.role,
        ...(chosen.companyId ? { companyId: chosen.companyId } : {}),
        ...(chosen.locationId ? { locationId: chosen.locationId } : {}),
      });
      setCreated(result);
      setEmail('');
      setName('');
      onCreated?.(result);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      // No clipboard access: the link stays selectable in the field.
    }
  };

  return (
    <Card title={t('invite.form.title')}>
      <form className={styles.stack} onSubmit={(e) => void submit(e)}>
        <p className={styles.muted}>{t('invite.form.intro')}</p>
        {failed && <Banner tone="danger">{t('invite.form.failed')}</Banner>}
        <Field label={t('invite.form.email')}>
          {({ invalid, ...control }) => (
            <Input {...control} invalid={invalid} type="email" name="email" autoComplete="off" required value={email} onChange={(e) => setEmail(e.target.value)} />
          )}
        </Field>
        <Field label={t('invite.form.name')}>
          {({ invalid, ...control }) => <Input {...control} invalid={invalid} name="name" autoComplete="off" required value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label={t('invite.form.role')}>
          {({ invalid: _invalid, ...control }) => (
            <select
              {...control}
              className={styles.select}
              name="role"
              value={option?.role ?? ''}
              onChange={(e) => {
                setRole(e.target.value);
                setTarget('');
              }}
            >
              {options.map((o) => (
                <option key={o.role} value={o.role}>
                  {roleName(o.role)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {option && option.scope !== 'org' && (
          <Field label={t(option.scope === 'company' ? 'invite.form.company' : 'invite.form.location')}>
            {({ invalid: _invalid, ...control }) => (
              <select {...control} className={styles.select} name="target" value={chosen ? targetKey(chosen) : ''} onChange={(e) => setTarget(e.target.value)}>
                {option.targets.map((x) => (
                  <option key={targetKey(x)} value={targetKey(x)}>
                    {x.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        <Button type="submit" variant="primary" busy={busy}>
          {t('invite.form.submit')}
        </Button>
      </form>
      {created && (
        <div className={styles.stack}>
          <Banner tone={created.emailSent ? 'success' : 'warning'}>
            {t(created.emailSent ? 'invite.created.sent' : 'invite.created.emailFailed', { email: created.invitation.email })}
          </Banner>
          <Field label={t('invite.created.link')} hint={t('invite.created.hint')}>
            {({ invalid, ...control }) => (
              <div className={styles.linkRow}>
                <Input {...control} invalid={invalid} readOnly value={created.link} onFocus={(e) => e.target.select()} />
                <Button onClick={() => void copy(created.link)}>{t('invite.created.copy')}</Button>
              </div>
            )}
          </Field>
          {copied && <p className={styles.muted}>{t('invite.created.copied')}</p>}
        </div>
      )}
    </Card>
  );
}

const STATUS_TONES: Record<InvitationStatus, Tone> = { pending: 'info', accepted: 'success', revoked: 'neutral', expired: 'warning' };

export function InvitationList({ invitations, onRevoked }: { invitations: InvitationSummary[]; onRevoked?: () => void }) {
  const { t } = useT();
  const roleName = useRoleName();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const revoke = async (id: string) => {
    setBusy(id);
    setFailed(false);
    try {
      await revokeInvitation(id);
      onRevoked?.();
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  const columns: Column<InvitationSummary>[] = [
    {
      key: 'person',
      header: t('invite.list.person'),
      render: (r) => (
        <>
          {r.name && <div>{r.name}</div>}
          <div className={styles.muted}>{r.email}</div>
        </>
      ),
    },
    { key: 'role', header: t('invite.list.role'), render: (r) => roleName(r.role) },
    { key: 'place', header: t('invite.list.place'), render: (r) => r.scopeName },
    { key: 'status', header: t('invite.list.status'), render: (r) => <Badge tone={STATUS_TONES[r.status]}>{t(`invite.status.${r.status}`)}</Badge> },
    { key: 'expires', header: t('invite.list.expires'), render: (r) => formatDate(r.expiresAt) },
    {
      key: 'actions',
      header: <span className="sr-only">{t('invite.list.actions')}</span>,
      align: 'end',
      render: (r) =>
        r.status === 'pending' ? (
          <Button variant="danger" busy={busy === r.id} disabled={busy !== null} onClick={() => void revoke(r.id)}>
            {t('invite.list.revoke')}
          </Button>
        ) : null,
    },
  ];

  return (
    <Card title={t('invite.list.title')}>
      {failed && <Banner tone="danger">{t('invite.list.revokeFailed')}</Banner>}
      <Table caption={t('invite.list.title')} hideCaption columns={columns} rows={invitations} rowKey={(r) => r.id} empty={t('invite.list.empty')} />
    </Card>
  );
}
