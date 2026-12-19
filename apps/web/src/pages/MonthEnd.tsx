import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { formatDate, formatDateTime, formatMoney } from '../i18n/format';
import { useT } from '../i18n/LocaleProvider';
import { useSession } from '../session/SessionProvider';
import { Badge, CaseStateBadge, type CaseState, type Tone } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { EmptyState } from '../ui/EmptyState';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Spinner } from '../ui/Spinner';
import { Table, type Column } from '../ui/Table';
import { closeMonth, fetchMonthEnd, isMonth, previousMonth, reopenMonth, type ChecklistEntry, type ChecklistItem, type MonthEnd as MonthEndData } from './monthEndApi';
import styles from './MonthEnd.module.css';

const SEVERITY_TONE: Record<ChecklistItem['severity'], Tone> = { blocker: 'danger', warning: 'warning', info: 'info' };

type Load = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: MonthEndData };

// Month-end (E11-T5): the checklist of the selected company and month, and
// closing or reopening the month. The API decides what is allowed; the page
// only shows the buttons the API says the user may use.
export function MonthEnd() {
  const { t } = useT();
  const { companyId } = useSession();
  const [params, setParams] = useSearchParams();
  const period = isMonth(params.get('period')) ? params.get('period')! : previousMonth();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [dialog, setDialog] = useState<'close' | 'reopen' | null>(null);

  const reload = useCallback(async () => {
    if (!companyId) return;
    setLoad({ status: 'loading' });
    try {
      setLoad({ status: 'ready', data: await fetchMonthEnd(companyId, period) });
    } catch {
      setLoad({ status: 'error' });
    }
  }, [companyId, period]);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (!companyId) return <EmptyState level={1} title={t('monthEnd.chooseCompany.title')} description={t('monthEnd.chooseCompany.text')} />;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>{t('nav.monthEnd')}</h1>
        <Field label={t('monthEnd.period')}>
          {({ invalid, ...control }) => (
            <Input {...control} invalid={invalid} type="month" value={period} onChange={(e) => isMonth(e.target.value) && setParams({ period: e.target.value })} />
          )}
        </Field>
      </header>

      {load.status === 'loading' && <Spinner label={t('common.loading')} />}
      {load.status === 'error' && (
        <Banner tone="danger" action={<Button onClick={() => void reload()}>{t('common.retry')}</Button>}>
          {t('common.error')}
        </Banner>
      )}
      {load.status === 'ready' && (
        <>
          <Status data={load.data} onClose={() => setDialog('close')} onReopen={() => setDialog('reopen')} />
          {load.data.checklist.items.map((item) => (
            <ItemCard key={item.kind} item={item} />
          ))}
          {!load.data.export.available && <p className={styles.muted}>{t('monthEnd.export', { task: load.data.export.pendingTask })}</p>}
          <ReasonDialog
            mode={dialog}
            period={period}
            blockers={load.data.checklist.blockers}
            onCancel={() => setDialog(null)}
            onConfirm={async (reason) => {
              if (dialog === 'close') await closeMonth(companyId, period, reason);
              else await reopenMonth(companyId, period, reason);
              setDialog(null);
              await reload();
            }}
          />
        </>
      )}
    </div>
  );
}

function Status({ data, onClose, onReopen }: { data: MonthEndData; onClose: () => void; onReopen: () => void }) {
  const { t } = useT();
  const { lock, permissions, checklist } = data;
  if (lock) {
    return (
      <Banner tone="info" action={permissions.reopen ? <Button onClick={onReopen}>{t('monthEnd.reopen')}</Button> : undefined}>
        <p>{t('monthEnd.status.closed', { name: lock.lockedBy.name, date: formatDateTime(lock.lockedAt) })}</p>
        {lock.closeReason && <p>{t('monthEnd.status.closeReason', { reason: lock.closeReason })}</p>}
      </Banner>
    );
  }
  return (
    <Banner
      tone={checklist.blockers > 0 ? 'warning' : 'success'}
      action={
        permissions.close ? (
          <Button variant="primary" onClick={onClose}>
            {t('monthEnd.close')}
          </Button>
        ) : undefined
      }
    >
      {t('monthEnd.status.open', { count: checklist.blockers })}
    </Banner>
  );
}

function ItemCard({ item }: { item: ChecklistItem }) {
  const { t } = useT();
  const title = t(`monthEnd.item.${item.kind}`);
  const columns: Column<ChecklistEntry>[] = [
    { key: 'number', header: t('monthEnd.col.number'), render: (e) => e.number },
    { key: 'supplier', header: t('monthEnd.col.supplier'), render: (e) => e.supplier },
    {
      key: 'date',
      header: t('monthEnd.col.date'),
      render: (e) => (
        <>
          {e.date ? formatDate(e.date) : ''}
          {e.carriedOver && <span className={styles.muted}> {t('monthEnd.carriedOver')}</span>}
        </>
      ),
    },
    { key: 'amount', header: t('monthEnd.col.amount'), align: 'end', render: (e) => (e.amount === null ? '' : formatMoney(e.amount)) },
    { key: 'state', header: t('monthEnd.col.state'), render: (e) => (e.state ? <CaseStateBadge state={e.state} /> : '') },
    { key: 'link', header: t('monthEnd.col.link'), render: (e) => (e.caseId ? <Link to={`/cases/${e.caseId}`}>{t('monthEnd.openCase')}</Link> : '') },
  ];
  return (
    <Card
      title={title}
      actions={
        <Badge tone={SEVERITY_TONE[item.severity]}>
          {t(`monthEnd.severity.${item.severity}`)} · {item.count}
        </Badge>
      }
    >
      {!item.available ? (
        <p className={styles.muted}>{t('monthEnd.unavailable', { task: item.pendingTask ?? '' })}</p>
      ) : (
        <>
          {item.byState && (
            <ul className={styles.states}>
              {(Object.entries(item.byState) as [CaseState, number][]).map(([state, count]) => (
                <li key={state}>
                  <CaseStateBadge state={state} /> {count}
                </li>
              ))}
            </ul>
          )}
          <Table caption={title} hideCaption columns={columns} rows={item.entries} rowKey={(e) => `${e.caseId ?? ''}:${e.receiptId ?? ''}:${e.supplierId ?? ''}:${e.number}`} empty={t('monthEnd.none')} />
        </>
      )}
    </Card>
  );
}

function ReasonDialog({
  mode,
  period,
  blockers,
  onCancel,
  onConfirm,
}: {
  mode: 'close' | 'reopen' | null;
  period: string;
  blockers: number;
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const { t } = useT();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // A reason is always needed to reopen, and to close with open blockers.
  const required = mode === 'reopen' || blockers > 0;

  useEffect(() => {
    setReason('');
    setFailed(false);
  }, [mode]);

  const confirm = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await onConfirm(reason.trim());
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={mode !== null}
      title={t(mode === 'reopen' ? 'monthEnd.reopen.title' : 'monthEnd.close.title', { period })}
      onClose={onCancel}
      footer={
        <>
          <Button onClick={onCancel}>{t('monthEnd.cancel')}</Button>
          <Button variant="primary" busy={busy} disabled={required && !reason.trim()} onClick={() => void confirm()}>
            {t('monthEnd.confirm')}
          </Button>
        </>
      }
    >
      <p>{t(mode === 'reopen' ? 'monthEnd.reopen.intro' : 'monthEnd.close.intro')}</p>
      {mode === 'close' && blockers > 0 && <p>{t('monthEnd.close.withBlockers', { count: blockers })}</p>}
      <Field label={t('monthEnd.reason')}>
        {({ invalid, ...control }) => <Input {...control} invalid={invalid} name="reason" value={reason} onChange={(e) => setReason(e.target.value)} />}
      </Field>
      {failed && <Banner tone="danger">{t('monthEnd.error.conflict')}</Banner>}
    </Dialog>
  );
}
