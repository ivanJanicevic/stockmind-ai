import { useState } from 'react';

import { formatDate, formatDateTime } from '../../i18n/format';
import { useT } from '../../i18n/LocaleProvider';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Field } from '../../ui/Field';
import { Input } from '../../ui/Input';
import { confirmPriceListProposal, fetchPriceListProposals, rejectPriceListProposal, type Permissions, type PriceListProposal } from './api';
import styles from './MasterData.module.css';
import { formatDecimal, Loaded, useLoad } from './shared';

// Price lists read by the extract_price_list agent (E07-T6), waiting for a
// person. Every value is shown with the line it was quoted from; rows with
// problems are highlighted and can't be chosen. Nothing is imported until a
// person confirms.
export function PriceListProposals({ co, perms, onConfirmed }: { co: string; perms: Permissions; onConfirmed: () => void }) {
  const { t } = useT();
  const { state, reload } = useLoad(() => fetchPriceListProposals(co), co);
  return (
    <section className={styles.section}>
      <h3>{t('md.proposals.title')}</h3>
      <p className={styles.muted}>{t('md.proposals.intro')}</p>
      <Loaded state={state} reload={reload}>
        {(proposals) =>
          proposals.length === 0 ? (
            <p className={styles.muted}>{t('md.proposals.empty')}</p>
          ) : (
            proposals.map((p) => (
              <ProposalReview
                key={p.id}
                co={co}
                perms={perms}
                proposal={p}
                onDecided={() => {
                  reload();
                  onConfirmed();
                }}
              />
            ))
          )
        }
      </Loaded>
    </section>
  );
}

function ProposalReview({ co, perms, proposal, onDecided }: { co: string; perms: Permissions; proposal: PriceListProposal; onDecided: () => void }) {
  const { t } = useT();
  const verified = proposal.rows.map((r, i) => (r.problems.length === 0 && r.line > 0 ? i : -1)).filter((i) => i >= 0);
  const printedFrom = proposal.rows.map((r) => r.validFrom.value).filter(Boolean).sort()[0] ?? '';
  const [chosen, setChosen] = useState<Set<number>>(new Set(verified));
  const [name, setName] = useState(proposal.document.name);
  const [validFrom, setValidFrom] = useState(printedFrom);
  const [validTo, setValidTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const toggle = (i: number) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  const decide = async (confirm: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      if (confirm) await confirmPriceListProposal(co, proposal.id, { name, validFrom, ...(validTo ? { validTo } : {}), rows: [...chosen].sort((a, b) => a - b) });
      else await rejectPriceListProposal(co, proposal.id);
      onDecided();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      level={3}
      title={t('md.proposals.cardTitle', { supplier: proposal.supplierName, document: proposal.document.name })}
      actions={<span className={styles.muted}>{t('md.proposals.readAt', { at: formatDateTime(proposal.createdAt) })}</span>}
    >
      <div className={styles.scroll}>
        <table className={styles.grid}>
          <caption className="sr-only">{t('md.proposals.rowsCaption', { document: proposal.document.name })}</caption>
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">{t('md.proposals.import')}</span>
              </th>
              <th scope="col">{t('md.lines.code')}</th>
              <th scope="col">{t('md.proposals.name')}</th>
              <th scope="col">{t('md.proposals.unit')}</th>
              <th scope="col">{t('md.lines.price')}</th>
              <th scope="col">{t('md.lines.vat')}</th>
              <th scope="col">{t('md.proposals.validFrom')}</th>
              <th scope="col">{t('md.evidence.title')}</th>
            </tr>
          </thead>
          <tbody>
            {proposal.rows.map((r, i) => {
              const ok = verified.includes(i);
              return (
                <tr key={i} className={ok ? undefined : styles.problem}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={t('md.proposals.importRow', { code: r.code.value })}
                      checked={chosen.has(i)}
                      disabled={!ok || !perms.priceListEdit}
                      onChange={() => toggle(i)}
                    />
                  </td>
                  <td>{r.code.value}</td>
                  <td>{r.name.value}</td>
                  <td>{r.unit.value}</td>
                  <td className={styles.end}>{formatDecimal(r.price.value)}</td>
                  <td className={styles.end}>{t('md.percent', { value: formatDecimal(r.vatRate.value, 0) })}</td>
                  <td>{r.validFrom.value ? formatDate(r.validFrom.value) : ''}</td>
                  <td>
                    <div className={styles.evidence}>
                      <q className={styles.quote}>{r.price.quote}</q>
                      <span className={styles.muted}>{r.line > 0 ? t('md.evidence.document', { name: proposal.document.name }) + ' · ' + t('md.evidence.line', { n: r.line }) : t('md.proposals.notWholeLine')}</span>
                      {r.problems.map((problem) => (
                        <span key={problem} className={styles.problemText}>
                          {problem}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {perms.priceListEdit && (
        <div className={styles.form}>
          {failed && <Banner tone="danger">{t('md.proposals.failed')}</Banner>}
          <div className={styles.inlineForm}>
            <Field label={t('md.priceLists.name')}>{(f) => <Input {...f} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
            <Field label={t('md.proposals.listFrom')} hint={t('md.proposals.listFromHint')}>
              {(f) => <Input {...f} type="date" required value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />}
            </Field>
            <Field label={t('md.proposals.listTo')}>{(f) => <Input {...f} type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} />}</Field>
          </div>
          <div className={styles.actions}>
            <Button variant="primary" busy={busy} disabled={chosen.size === 0 || !name.trim() || !validFrom} onClick={() => void decide(true)}>
              {t('md.proposals.confirm', { count: chosen.size })}
            </Button>
            <Button variant="danger" busy={busy} onClick={() => void decide(false)}>
              {t('md.proposals.reject')}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
