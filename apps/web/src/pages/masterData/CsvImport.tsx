import { useState } from 'react';

import { useT } from '../../i18n/LocaleProvider';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Field } from '../../ui/Field';
import { Input } from '../../ui/Input';
import { Table } from '../../ui/Table';
import { importCsv, previewCsv, today, type CsvColumns, type CsvPreview, type Supplier } from './api';
import styles from './MasterData.module.css';
import { formatDecimal } from './shared';

const DELIMITERS = [';', ',', '\t'] as const;
const FIELDS = ['supplierCode', 'unitPrice', 'vatRate'] as const;

// A supplier's CSV price list in three steps: read the header, map its
// columns, check the lines it would import (each quoting its CSV line), then
// import. The file is stored as the price list's document.
export function CsvImport({ co, suppliers, onImported }: { co: string; suppliers: Supplier[]; onImported: () => void }) {
  const { t } = useT();
  const [file, setFile] = useState<File | null>(null);
  const [delimiter, setDelimiter] = useState<string>(';');
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [columns, setColumns] = useState<CsvColumns>({ supplierCode: '', unitPrice: '', vatRate: '' });
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? '');
  const [name, setName] = useState('');
  const [validFrom, setValidFrom] = useState(today());
  const [validTo, setValidTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'read' | 'import' | null>(null);
  const [imported, setImported] = useState<number | null>(null);

  const mapped = FIELDS.every((f) => columns[f] !== '');

  const run = async (step: () => Promise<void>, failure: 'read' | 'import') => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const readHeader = () =>
    run(async () => {
      if (!file) return;
      setPreview(await previewCsv(co, file, delimiter, null));
      setColumns({ supplierCode: '', unitPrice: '', vatRate: '' });
    }, 'read');

  const checkLines = () =>
    run(async () => {
      if (file) setPreview(await previewCsv(co, file, delimiter, columns));
    }, 'read');

  const doImport = () =>
    run(async () => {
      if (!file) return;
      const result = await importCsv(co, file, delimiter, columns, { supplierId, name, validFrom, validTo });
      setImported(result.lines);
      setFile(null);
      setPreview(null);
      onImported();
    }, 'import');

  return (
    <section className={styles.section}>
      <h3>{t('md.csv.title')}</h3>
      <p className={styles.muted}>{t('md.csv.intro')}</p>
      {imported !== null && <Banner tone="success">{t('md.csv.imported', { count: imported })}</Banner>}
      {error && <Banner tone="danger">{error === 'read' ? t('md.csv.readFailed') : t('md.csv.importFailed')}</Banner>}
      <div className={styles.inlineForm}>
        <Field label={t('md.csv.file')}>
          {({ invalid: _invalid, ...f }) => (
            <input
              {...f}
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
                setImported(null);
              }}
            />
          )}
        </Field>
        <Field label={t('md.csv.delimiter')}>
          {({ invalid: _invalid, ...f }) => (
            <select {...f} className={styles.select} value={delimiter} onChange={(e) => setDelimiter(e.target.value)}>
              {DELIMITERS.map((d) => (
                <option key={d} value={d}>
                  {t(`md.csv.delimiter.${d === '\t' ? 'tab' : d === ';' ? 'semicolon' : 'comma'}`)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button disabled={!file} busy={busy} onClick={() => void readHeader()}>
          {t('md.csv.readHeader')}
        </Button>
      </div>

      {preview && (
        <>
          <h4>{t('md.csv.mapping')}</h4>
          <div className={styles.inlineForm}>
            {FIELDS.map((field) => (
              <Field key={field} label={t(`md.csv.column.${field}`)}>
                {({ invalid: _invalid, ...f }) => (
                  <select {...f} className={styles.select} value={columns[field]} onChange={(e) => setColumns({ ...columns, [field]: e.target.value })}>
                    <option value="">{t('md.csv.chooseColumn')}</option>
                    {preview.header.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ))}
            <Button disabled={!mapped} busy={busy} onClick={() => void checkLines()}>
              {t('md.csv.check')}
            </Button>
          </div>
        </>
      )}

      {preview?.lines && (
        <>
          <Table
            caption={t('md.csv.previewCaption', { count: preview.lines.length })}
            rows={preview.lines}
            rowKey={(l) => String(l.line)}
            columns={[
              { key: 'code', header: t('md.lines.code'), render: (l) => l.supplierCode },
              { key: 'price', header: t('md.lines.price'), render: (l) => formatDecimal(l.unitPrice), align: 'end' },
              { key: 'vat', header: t('md.lines.vat'), render: (l) => t('md.percent', { value: formatDecimal(l.vatRate, 0) }), align: 'end' },
              {
                key: 'source',
                header: t('md.evidence.title'),
                render: (l) => (
                  <div className={styles.evidence}>
                    <q className={styles.quote}>{l.quote}</q>
                    <span className={styles.muted}>{t('md.evidence.line', { n: l.line })}</span>
                  </div>
                ),
              },
            ]}
          />
          <div className={styles.inlineForm}>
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
            <Field label={t('md.priceLists.name')}>{(f) => <Input {...f} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
            <Field label={t('md.proposals.listFrom')}>{(f) => <Input {...f} type="date" required value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />}</Field>
            <Field label={t('md.proposals.listTo')}>{(f) => <Input {...f} type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} />}</Field>
          </div>
          <p className={styles.muted}>{t('md.lines.rematchHint')}</p>
          <Button variant="primary" busy={busy} disabled={!supplierId || !name.trim() || !validFrom || preview.lines.length === 0} onClick={() => void doImport()}>
            {t('md.csv.import', { count: preview.lines.length })}
          </Button>
        </>
      )}
    </section>
  );
}
