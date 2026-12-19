import { useState } from 'react';

import { formatDate, formatDateTime } from '../../i18n/format';
import { useT } from '../../i18n/LocaleProvider';
import { Badge, type Tone } from '../../ui/Badge';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { Table } from '../../ui/Table';
import { confirmAccount, fetchAccounts, rejectAccount, type AccountStatus, type Permissions, type SupplierAccount } from './api';
import styles from './MasterData.module.css';
import { Evidence, Loaded, useLoad } from './shared';

const TONES: Record<AccountStatus, Tone> = { pending_confirmation: 'warning', confirmed: 'success', rejected: 'danger' };

// Pending accounts first (they hold invoices), then the history.
const ORDER: Record<AccountStatus, number> = { pending_confirmation: 0, confirmed: 1, rejected: 2 };

type Deciding = { account: SupplierAccount; action: 'confirm' | 'reject' };

export function AccountsTab({ co, perms }: { co: string; perms: Permissions }) {
  const { t } = useT();
  const { state, reload } = useLoad(() => fetchAccounts(co), co);
  const [deciding, setDeciding] = useState<Deciding | null>(null);
  const [done, setDone] = useState<string | null>(null);

  return (
    <>
      <h2>{t('md.accounts.title')}</h2>
      <p className={styles.muted}>{t('md.accounts.intro')}</p>
      {done && <Banner tone="success">{done}</Banner>}
      <Loaded state={state} reload={reload}>
        {(accounts) => (
          <Table
            caption={t('md.accounts.title')}
            hideCaption
            rows={[...accounts].sort((a, b) => ORDER[a.status] - ORDER[b.status])}
            rowKey={(a) => a.id}
            empty={t('md.accounts.empty')}
            columns={[
              { key: 'supplier', header: t('md.accounts.supplier'), render: (a) => a.supplierName },
              { key: 'account', header: t('md.accounts.account'), render: (a) => <span className={styles.mono}>{a.accountNumber}</span> },
              { key: 'status', header: t('md.accounts.status'), render: (a) => <Badge tone={TONES[a.status]}>{t(`md.accounts.status.${a.status}`)}</Badge> },
              { key: 'evidence', header: t('md.evidence.title'), render: (a) => <Evidence source={a.source} document={a.document} /> },
              { key: 'entered', header: t('md.accounts.enteredBy'), render: (a) => a.proposedByName ?? t('md.accounts.seenByCode') },
              {
                key: 'decided',
                header: t('md.accounts.decidedBy'),
                render: (a) =>
                  a.verifiedAt ? (
                    <div className={styles.stack}>
                      <span>{t('md.accounts.decision', { name: a.verifiedByName ?? '', at: formatDateTime(a.verifiedAt) })}</span>
                      {a.note && <span className={styles.muted}>{t('md.accounts.note', { note: a.note })}</span>}
                    </div>
                  ) : (
                    ''
                  ),
              },
              ...(perms.bankAccountConfirm
                ? [
                    {
                      key: 'actions',
                      header: <span className="sr-only">{t('md.actions')}</span>,
                      render: (a: SupplierAccount) =>
                        a.status === 'pending_confirmation' && (
                          <div className={styles.actions}>
                            <Button variant="primary" onClick={() => setDeciding({ account: a, action: 'confirm' })}>
                              {t('md.accounts.confirm')}
                            </Button>
                            <Button onClick={() => setDeciding({ account: a, action: 'reject' })}>{t('md.accounts.reject')}</Button>
                          </div>
                        ),
                    },
                  ]
                : []),
            ]}
          />
        )}
      </Loaded>
      {deciding && (
        <DecideDialog
          co={co}
          userId={perms.userId}
          deciding={deciding}
          onClose={() => setDeciding(null)}
          onDone={(message) => {
            setDeciding(null);
            setDone(message);
            reload();
          }}
        />
      )}
    </>
  );
}

// The account, its evidence and the four-eyes rule side by side; the note
// (how it was checked with the supplier) is required. The person who entered
// the account sees why they can't confirm it.
function DecideDialog({ co, userId, deciding, onClose, onDone }: { co: string; userId: string; deciding: Deciding; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT();
  const { account, action } = deciding;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ownEntry = action === 'confirm' && account.proposedBy === userId;

  const submit = async () => {
    setBusy(true);
    setFailed(false);
    try {
      if (action === 'confirm') {
        const { matchJobIds } = await confirmAccount(co, account.id, note.trim());
        onDone(t('md.accounts.confirmed', { count: matchJobIds.length }));
      } else {
        await rejectAccount(co, account.id, note.trim());
        onDone(t('md.accounts.rejected'));
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={action === 'confirm' ? t('md.accounts.confirmTitle') : t('md.accounts.rejectTitle')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('md.cancel')}</Button>
          <Button variant={action === 'confirm' ? 'primary' : 'danger'} busy={busy} disabled={ownEntry || !note.trim()} onClick={() => void submit()}>
            {action === 'confirm' ? t('md.accounts.confirm') : t('md.accounts.reject')}
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <div className={styles.sideBySide}>
          <div className={styles.stack}>
            <span className={styles.muted}>{account.supplierName}</span>
            <span className={styles.value}>{account.accountNumber}</span>
            <span className={styles.muted}>{t('md.accounts.validFrom', { date: formatDate(account.validFrom) })}</span>
          </div>
          <div className={styles.stack}>
            <span className={styles.label}>{t('md.evidence.title')}</span>
            <Evidence source={account.source} document={account.document} />
          </div>
        </div>
        {action === 'confirm' && <Banner tone="warning">{t('md.accounts.rule')}</Banner>}
        {ownEntry && <Banner tone="danger">{t('md.accounts.ownEntry')}</Banner>}
        {failed && <Banner tone="danger">{t('md.accounts.failed')}</Banner>}
        <Field label={action === 'confirm' ? t('md.accounts.noteLabel') : t('md.accounts.reasonLabel')} hint={action === 'confirm' ? t('md.accounts.noteHint') : undefined}>
          {({ invalid: _invalid, ...f }) => <textarea {...f} className={styles.textarea} rows={3} required disabled={ownEntry} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
      </div>
    </Dialog>
  );
}
