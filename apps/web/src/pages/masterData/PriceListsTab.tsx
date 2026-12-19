import { useState, type FormEvent } from 'react';

import { formatDate } from '../../i18n/format';
import { useT } from '../../i18n/LocaleProvider';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { Input } from '../../ui/Input';
import { Table } from '../../ui/Table';
import { changePrice, fetchPriceLines, fetchPriceLists, fetchSuppliers, today, type Permissions, type PriceLine, type Supplier } from './api';
import { CsvImport } from './CsvImport';
import styles from './MasterData.module.css';
import { PriceListProposals } from './PriceListProposals';
import { Evidence, formatDecimal, Loaded, useLoad, validity } from './shared';

export function PriceListsTab({ co, perms }: { co: string; perms: Permissions }) {
  const { t } = useT();
  const lists = useLoad(() => fetchPriceLists(co), co);
  const suppliers = useLoad(() => fetchSuppliers(co), co);

  return (
    <>
      <h2>{t('md.priceLists.title')}</h2>
      <Loaded state={lists.state} reload={lists.reload}>
        {(rows) => (
          <Table
            caption={t('md.priceLists.title')}
            hideCaption
            rows={rows}
            rowKey={(r) => r.id}
            empty={t('md.priceLists.empty')}
            columns={[
              { key: 'supplier', header: t('md.priceLists.supplier'), render: (r) => r.supplierName },
              { key: 'name', header: t('md.priceLists.name'), render: (r) => r.name },
              { key: 'valid', header: t('md.priceLists.validity'), render: (r) => validity(r.validFrom, r.validTo, t('md.openEnded')) },
              { key: 'document', header: t('md.priceLists.document'), render: (r) => r.document?.name ?? t('md.priceLists.noDocument') },
              { key: 'version', header: t('md.priceLists.version'), render: (r) => r.version, align: 'end' },
            ]}
          />
        )}
      </Loaded>

      <Loaded state={suppliers.state} reload={suppliers.reload}>
        {(list) => (
          <>
            <LinesOnDate co={co} perms={perms} suppliers={list} />
            <PriceListProposals co={co} perms={perms} onConfirmed={lists.reload} />
            {perms.priceListEdit && <CsvImport co={co} suppliers={list} onImported={lists.reload} />}
          </>
        )}
      </Loaded>
    </>
  );
}

// The lines in force on a day for one supplier, each with where its price
// came from.
function LinesOnDate({ co, perms, suppliers }: { co: string; perms: Permissions; suppliers: Supplier[] }) {
  const { t } = useT();
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? '');
  const [date, setDate] = useState(today());
  const [shown, setShown] = useState<{ supplierId: string; date: string } | null>(null);
  const [changing, setChanging] = useState<PriceLine | null>(null);
  const lines = useLoad(() => (shown ? fetchPriceLines(co, shown.supplierId, shown.date) : Promise.resolve(null)), shown ? `${shown.supplierId}|${shown.date}` : '');

  const show = (event: FormEvent) => {
    event.preventDefault();
    if (supplierId && date) setShown({ supplierId, date });
  };

  return (
    <section className={styles.section}>
      <h3>{t('md.lines.title')}</h3>
      <form className={styles.inlineForm} onSubmit={show}>
        <Field label={t('md.lines.supplier')}>
          {({ invalid: _invalid, ...f }) => (
            <select {...f} className={styles.select} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={t('md.lines.date')}>{(f) => <Input {...f} type="date" required value={date} onChange={(e) => setDate(e.target.value)} />}</Field>
        <Button type="submit" disabled={!supplierId}>
          {t('md.lines.show')}
        </Button>
      </form>
      {shown && (
        <Loaded state={lines.state} reload={lines.reload}>
          {(data) =>
            data &&
            (data.hasPriceList ? (
              <Table
                caption={t('md.lines.caption', { date: formatDate(shown.date) })}
                rows={data.lines}
                rowKey={(l) => l.id}
                empty={t('md.lines.empty')}
                columns={[
                  { key: 'code', header: t('md.lines.code'), render: (l) => l.supplierCode },
                  { key: 'price', header: t('md.lines.price'), render: (l) => formatDecimal(l.price), align: 'end' },
                  { key: 'vat', header: t('md.lines.vat'), render: (l) => t('md.percent', { value: formatDecimal(l.vatRate, 0) }), align: 'end' },
                  { key: 'valid', header: t('md.lines.validity'), render: (l) => validity(l.validFrom, l.validTo, t('md.openEnded')) },
                  { key: 'source', header: t('md.evidence.title'), render: (l) => <Evidence source={l.source} document={l.document} /> },
                  ...(perms.priceListEdit
                    ? [
                        {
                          key: 'actions',
                          header: <span className="sr-only">{t('md.actions')}</span>,
                          render: (l: PriceLine) => <Button onClick={() => setChanging(l)}>{t('md.lines.change')}</Button>,
                        },
                      ]
                    : []),
                ]}
              />
            ) : (
              <Banner tone="info">{t('md.lines.noPriceList')}</Banner>
            ))
          }
        </Loaded>
      )}
      {changing && shown && (
        <ChangePriceDialog
          co={co}
          supplierId={shown.supplierId}
          line={changing}
          onClose={() => setChanging(null)}
          onSaved={() => {
            setChanging(null);
            lines.reload();
          }}
        />
      )}
    </section>
  );
}

// A new price for one code from a day on (changePrice). The current value and
// its source are shown next to the new one.
function ChangePriceDialog({ co, supplierId, line, onClose, onSaved }: { co: string; supplierId: string; line: PriceLine; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [price, setPrice] = useState(formatDecimal(line.price));
  const [vat, setVat] = useState(String(line.vatRate));
  const [validFrom, setValidFrom] = useState(today());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(false);
    try {
      await changePrice(co, { supplierId, supplierCode: line.supplierCode, unitPrice: price, vatRate: vat.replace(',', '.'), validFrom });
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
      title={t('md.lines.changeTitle', { code: line.supplierCode })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('md.cancel')}</Button>
          <Button variant="primary" type="submit" form="price-change-form" busy={busy}>
            {t('md.save')}
          </Button>
        </>
      }
    >
      <form id="price-change-form" className={styles.form} onSubmit={(e) => void submit(e)}>
        <div className={styles.sideBySide}>
          <div className={styles.stack}>
            <span className={styles.label}>{t('md.lines.current')}</span>
            <span className={styles.value}>{formatDecimal(line.price)}</span>
          </div>
          <div className={styles.stack}>
            <span className={styles.label}>{t('md.evidence.title')}</span>
            <Evidence source={line.source} document={line.document} />
          </div>
        </div>
        <p className={styles.muted}>{t('md.lines.rematchHint')}</p>
        {failed && <Banner tone="danger">{t('md.lines.changeFailed')}</Banner>}
        <Field label={t('md.lines.newPrice')}>{(f) => <Input {...f} required inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />}</Field>
        <Field label={t('md.lines.vat')}>{(f) => <Input {...f} required inputMode="decimal" value={vat} onChange={(e) => setVat(e.target.value)} />}</Field>
        <Field label={t('md.lines.from')}>{(f) => <Input {...f} type="date" required value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />}</Field>
      </form>
    </Dialog>
  );
}
