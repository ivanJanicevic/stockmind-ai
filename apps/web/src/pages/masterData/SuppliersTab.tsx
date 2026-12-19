import { useState, type FormEvent } from 'react';

import { formatDate } from '../../i18n/format';
import { useT } from '../../i18n/LocaleProvider';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { Input } from '../../ui/Input';
import { Table } from '../../ui/Table';
import { createSupplier, fetchSuppliers, today, updateSupplier, type MatchType, type Permissions, type Supplier, type SupplierInput } from './api';
import styles from './MasterData.module.css';
import { Loaded, useLoad } from './shared';

type Editing = { mode: 'create' } | { mode: 'edit'; supplier: Supplier };

export function SuppliersTab({ co, perms }: { co: string; perms: Permissions }) {
  const { t } = useT();
  const { state, reload } = useLoad(() => fetchSuppliers(co), co);
  const [editing, setEditing] = useState<Editing | null>(null);

  return (
    <>
      <div className={styles.toolbar}>
        <h2>{t('md.suppliers.title')}</h2>
        {perms.supplierEdit && (
          <Button variant="primary" onClick={() => setEditing({ mode: 'create' })}>
            {t('md.suppliers.add')}
          </Button>
        )}
      </div>
      <Loaded state={state} reload={reload}>
        {(suppliers) => (
          <Table
            caption={t('md.suppliers.title')}
            hideCaption
            rows={suppliers}
            rowKey={(s) => s.id}
            empty={t('md.suppliers.empty')}
            columns={[
              { key: 'name', header: t('md.suppliers.name'), render: (s) => s.name },
              { key: 'pib', header: t('md.suppliers.pib'), render: (s) => s.pib },
              { key: 'mb', header: t('md.suppliers.mb'), render: (s) => s.mb ?? '' },
              { key: 'emails', header: t('md.suppliers.emails'), render: (s) => s.emails.join(', ') },
              { key: 'phone', header: t('md.suppliers.phone'), render: (s) => s.phone ?? '' },
              { key: 'type', header: t('md.suppliers.matchType'), render: (s) => t(`md.matchType.${s.match_type}`) },
              { key: 'valid', header: t('md.suppliers.validFrom'), render: (s) => (s.valid_to ? t('md.archivedOn', { date: formatDate(s.valid_to) }) : formatDate(s.valid_from)) },
              ...(perms.supplierEdit
                ? [
                    {
                      key: 'actions',
                      header: <span className="sr-only">{t('md.actions')}</span>,
                      render: (s: Supplier) => (
                        <Button variant="ghost" onClick={() => setEditing({ mode: 'edit', supplier: s })}>
                          {t('md.edit')}
                        </Button>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        )}
      </Loaded>
      {editing && (
        <SupplierDialog
          co={co}
          editing={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
    </>
  );
}

function SupplierDialog({ co, editing, onClose, onSaved }: { co: string; editing: Editing; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const s = editing.mode === 'edit' ? editing.supplier : null;
  const [name, setName] = useState(s?.name ?? '');
  const [pib, setPib] = useState(s?.pib ?? '');
  const [mb, setMb] = useState(s?.mb ?? '');
  const [address, setAddress] = useState(s?.address ?? '');
  const [emails, setEmails] = useState(s?.emails.join(', ') ?? '');
  const [phone, setPhone] = useState(s?.phone ?? '');
  const [matchType, setMatchType] = useState<MatchType>(s?.match_type ?? 'three_way');
  const [validFrom, setValidFrom] = useState(today());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(false);
    const input: SupplierInput = {
      name,
      mb: mb.trim() || null,
      address: address.trim() || null,
      emails: emails
        .split(',')
        .map((e) => e.trim())
        .filter(Boolean),
      phone: phone.trim() || null,
      matchType,
    };
    try {
      if (s) await updateSupplier(co, s.id, input);
      else await createSupplier(co, { ...input, pib: pib.trim(), validFrom });
      onSaved();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={s ? t('md.suppliers.editTitle', { name: s.name }) : t('md.suppliers.add')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('md.cancel')}</Button>
          <Button variant="primary" type="submit" form="supplier-form" busy={busy}>
            {t('md.save')}
          </Button>
        </>
      }
    >
      <form id="supplier-form" className={styles.form} onSubmit={(e) => void submit(e)}>
        {failed && <Banner tone="danger">{t('md.suppliers.saveFailed')}</Banner>}
        <Field label={t('md.suppliers.name')}>{(f) => <Input {...f} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        {s ? (
          <p className={styles.muted}>{t('md.suppliers.pibFixed', { pib: s.pib })}</p>
        ) : (
          <Field label={t('md.suppliers.pib')} hint={t('md.suppliers.pibHint')}>
            {(f) => <Input {...f} required inputMode="numeric" pattern="\d{9}" value={pib} onChange={(e) => setPib(e.target.value)} />}
          </Field>
        )}
        <Field label={t('md.suppliers.mb')}>{(f) => <Input {...f} value={mb} onChange={(e) => setMb(e.target.value)} />}</Field>
        <Field label={t('md.suppliers.address')}>{(f) => <Input {...f} value={address} onChange={(e) => setAddress(e.target.value)} />}</Field>
        <Field label={t('md.suppliers.emails')} hint={t('md.suppliers.emailsHint')}>
          {(f) => <Input {...f} value={emails} onChange={(e) => setEmails(e.target.value)} />}
        </Field>
        <Field label={t('md.suppliers.phone')}>{(f) => <Input {...f} value={phone} onChange={(e) => setPhone(e.target.value)} />}</Field>
        <Field label={t('md.suppliers.matchType')}>
          {({ invalid: _invalid, ...f }) => (
            <select {...f} className={styles.select} value={matchType} onChange={(e) => setMatchType(e.target.value as MatchType)}>
              <option value="three_way">{t('md.matchType.three_way')}</option>
              <option value="two_way_recurring">{t('md.matchType.two_way_recurring')}</option>
            </select>
          )}
        </Field>
        {!s && (
          <Field label={t('md.suppliers.validFrom')}>{(f) => <Input {...f} type="date" required value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />}</Field>
        )}
      </form>
    </Dialog>
  );
}
