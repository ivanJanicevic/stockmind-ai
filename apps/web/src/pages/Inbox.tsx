import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { formatDate, formatDateTime, formatMoney } from '../i18n/format';
import { useT } from '../i18n/LocaleProvider';
import { useSession } from '../session/SessionProvider';
import { Badge, CASE_STATES, CaseStateBadge } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Spinner } from '../ui/Spinner';
import { Table, type Column } from '../ui/Table';
import styles from './Inbox.module.css';
import { DEFAULT_QUERY, fetchInbox, INBOX_SORTS, PAGE_SIZE, rsdToPara, type InboxQuery, type InboxResponse, type InboxRow } from './inboxApi';

type Load = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: InboxResponse };

// The cross-company inbox (E11-T2): the cases of every company the user may
// view in the selected org, from GET /api/inbox. Paged and filtered on the
// server. The company filter is the shell's company switcher (switching it
// remounts the page), so the page doesn't load the company list again. SEF
// deadlines and statuses come with the SEF sync (E08-T4); the column is there
// and stays empty until then.
export function InboxPage() {
  const { t } = useT();
  const { companyId } = useSession();
  const [query, setQuery] = useState<InboxQuery>({ ...DEFAULT_QUERY, companyId });
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // The typed filters apply on submit (Enter or the button).
  const [amountMin, setAmountMin] = useState('');
  const [amountMax, setAmountMax] = useState('');
  const [issuedFrom, setIssuedFrom] = useState('');
  const [issuedTo, setIssuedTo] = useState('');
  const [invalid, setInvalid] = useState<{ min: boolean; max: boolean }>({ min: false, max: false });

  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading' });
    fetchInbox(query).then(
      (data) => {
        if (live) setLoad({ status: 'ready', data });
      },
      () => {
        if (live) setLoad({ status: 'error' });
      }
    );
    return () => {
      live = false;
    };
  }, [query, attempt]);

  const update = (change: Partial<InboxQuery>) => setQuery((q) => ({ ...q, page: 1, ...change }));

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const min = rsdToPara(amountMin);
    const max = rsdToPara(amountMax);
    setInvalid({ min: min === undefined, max: max === undefined });
    if (min === undefined || max === undefined) return;
    update({ amountMin: min, amountMax: max, issuedFrom: issuedFrom || null, issuedTo: issuedTo || null });
  };

  const reset = () => {
    setAmountMin('');
    setAmountMax('');
    setIssuedFrom('');
    setIssuedTo('');
    setInvalid({ min: false, max: false });
    setQuery({ ...DEFAULT_QUERY, companyId: query.companyId });
  };

  const data = load.status === 'ready' ? load.data : null;
  const counts = data?.counts;
  const all = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : 0;
  const queues = CASE_STATES.filter((s) => (counts?.[s] ?? 0) > 0 || s === query.state);
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  const columns: Column<InboxRow>[] = [
    { key: 'company', header: t('inbox.col.company'), render: (r) => r.companyName },
    { key: 'supplier', header: t('inbox.col.supplier'), render: (r) => r.supplierName ?? '—' },
    {
      key: 'invoice',
      header: t('inbox.col.invoiceNo'),
      render: (r) => <Link to={`/cases/${r.id}`}>{r.invoiceNo ?? t('inbox.noInvoiceNo')}</Link>,
    },
    { key: 'amount', header: t('inbox.col.amount'), align: 'end', render: (r) => (r.amount === null ? '—' : formatMoney(r.amount, r.currency)) },
    { key: 'due', header: t('inbox.col.dueDate'), render: (r) => (r.dueDate ? formatDate(r.dueDate) : '—') },
    {
      key: 'sef',
      header: t('inbox.col.sefDeadline'),
      render: (r) => (r.sefDeadline ? formatDateTime(r.sefDeadline) : <span title={t('inbox.sefComing')}>—</span>),
    },
    { key: 'state', header: t('inbox.col.state'), render: (r) => <CaseStateBadge state={r.state} /> },
    { key: 'reason', header: t('inbox.col.reason'), render: (r) => <Reason row={r} /> },
  ];

  return (
    <div className={styles.page}>
      <h1>{t('nav.inbox')}</h1>

      <div role="group" aria-label={t('inbox.queues')} className={styles.queues}>
        <Button variant={query.state === null ? 'primary' : 'secondary'} aria-pressed={query.state === null} onClick={() => update({ state: null })}>
          {t('inbox.queue.all', { count: all })}
        </Button>
        {queues.map((s) => (
          <Button key={s} variant={query.state === s ? 'primary' : 'secondary'} aria-pressed={query.state === s} onClick={() => update({ state: s })}>
            {t('inbox.queue.state', { state: t(`caseState.${s}`), count: counts?.[s] ?? 0 })}
          </Button>
        ))}
      </div>

      <form className={styles.filters} onSubmit={apply} aria-label={t('inbox.filters')}>
        <Field label={t('inbox.filter.supplier')}>
          {({ invalid: _invalid, ...f }) => (
            <select {...f} className={styles.select} value={query.supplierId ?? ''} onChange={(e) => update({ supplierId: e.target.value || null })}>
              <option value="">{t('inbox.filter.supplierAll')}</option>
              {(data?.suppliers ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={t('inbox.filter.amountMin')} error={invalid.min ? t('inbox.filter.amountInvalid') : undefined}>
          {(f) => <Input {...f} inputMode="decimal" value={amountMin} onChange={(e) => setAmountMin(e.target.value)} />}
        </Field>
        <Field label={t('inbox.filter.amountMax')} error={invalid.max ? t('inbox.filter.amountInvalid') : undefined}>
          {(f) => <Input {...f} inputMode="decimal" value={amountMax} onChange={(e) => setAmountMax(e.target.value)} />}
        </Field>
        <Field label={t('inbox.filter.issuedFrom')}>
          {(f) => <Input {...f} type="date" value={issuedFrom} onChange={(e) => setIssuedFrom(e.target.value)} />}
        </Field>
        <Field label={t('inbox.filter.issuedTo')}>
          {(f) => <Input {...f} type="date" value={issuedTo} onChange={(e) => setIssuedTo(e.target.value)} />}
        </Field>
        <Field label={t('inbox.sort.label')}>
          {({ invalid: _invalid, ...f }) => (
            <select {...f} className={styles.select} value={query.sort} onChange={(e) => update({ sort: e.target.value as InboxQuery['sort'] })}>
              {INBOX_SORTS.map((s) => (
                <option key={s} value={s}>
                  {t(`inbox.sort.${s}`)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className={styles.actions}>
          <Button type="submit" variant="primary">
            {t('inbox.filter.apply')}
          </Button>
          <Button variant="ghost" onClick={reset}>
            {t('inbox.filter.reset')}
          </Button>
        </div>
      </form>

      <p className={styles.muted}>{t('inbox.sefComing')}</p>

      {load.status === 'error' && (
        <Banner tone="danger" action={<Button onClick={() => setAttempt((n) => n + 1)}>{t('common.retry')}</Button>}>
          {t('common.error')}
        </Banner>
      )}
      {load.status === 'loading' && <Spinner label={t('common.loading')} />}
      {data && (
        <>
          <p className={styles.muted} aria-live="polite">
            {t('inbox.total', { count: data.total })}
          </p>
          <Table caption={t('inbox.table.caption')} hideCaption columns={columns} rows={data.rows} rowKey={(r) => r.id} empty={t('inbox.empty')} />
          {pages > 1 && (
            <nav aria-label={t('inbox.pagination')} className={styles.pager}>
              <Button disabled={query.page <= 1} onClick={() => setQuery((q) => ({ ...q, page: q.page - 1 }))}>
                {t('inbox.prev')}
              </Button>
              <span>{t('inbox.page', { page: query.page, pages })}</span>
              <Button disabled={query.page >= pages} onClick={() => setQuery((q) => ({ ...q, page: q.page + 1 }))}>
                {t('inbox.next')}
              </Button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}

// Why the case waits: the main failed blocking check with its sources, or the
// state's own reason (pairing, manual reading).
function Reason({ row }: { row: InboxRow }) {
  const { t } = useT();
  const { reason } = row;
  if (!reason) return row.stateReason ? <span className={styles.muted}>{row.stateReason}</span> : <>—</>;
  const more = row.failedChecks.length - 1;
  return (
    <div className={styles.reason}>
      <span>
        <Badge tone="danger">{reason.check}</Badge> <span>{reason.detail}</span>
      </span>
      {more > 0 && <span className={styles.muted}>{t('inbox.reason.more', { count: more })}</span>}
      {BigInt(reason.impact) !== 0n && <span className={styles.muted}>{t('inbox.reason.impact', { amount: formatMoney(reason.impact) })}</span>}
      {reason.sources.length > 0 && (
        <details>
          <summary>{t('inbox.reason.sources', { count: reason.sources.length })}</summary>
          <ul className={styles.sources}>
            {reason.sources.map((s, i) => (
              <li key={i}>{s.label}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
