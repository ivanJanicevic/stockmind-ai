import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { formatDate, formatDateTime } from '../../i18n/format';
import { useT } from '../../i18n/LocaleProvider';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import type { DocumentRef, SourceRef } from './api';
import styles from './MasterData.module.css';

export type Load<T> = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: T };

// Loads on mount and whenever `key` changes; reload() loads again.
export function useLoad<T>(load: () => Promise<T>, key: string): { state: Load<T>; reload: () => void } {
  const [state, setState] = useState<Load<T>>({ status: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    load().then(
      (data) => {
        if (live) setState({ status: 'ready', data });
      },
      () => {
        if (live) setState({ status: 'error' });
      }
    );
    return () => {
      live = false;
    };
    // `key` stands for everything `load` depends on.
  }, [key, round]);
  const reload = useCallback(() => setRound((r) => r + 1), []);
  return { state, reload };
}

// Spinner, error with retry, or the content.
export function Loaded<T>({ state, reload, children }: { state: Load<T>; reload: () => void; children: (data: T) => ReactNode }) {
  const { t } = useT();
  if (state.status === 'loading') return <Spinner label={t('common.loading')} />;
  if (state.status === 'error')
    return (
      <Banner tone="danger" action={<Button onClick={reload}>{t('common.retry')}</Button>}>
        {t('common.error')}
      </Banner>
    );
  return <>{children(state.data)}</>;
}

// A decimal string from the API ("1250", "95.5") in sr-RS form with at least
// `min` decimals: "1.250,00", "95,50". Extra decimals are kept, never rounded.
export function formatDecimal(value: string | number | null | undefined, min = 2): string {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value);
  const negative = text.startsWith('-');
  const [whole = '0', frac = ''] = text.replace(/^-/, '').split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const decimals = frac.padEnd(min, '0');
  return `${negative ? '-' : ''}${grouped}${decimals ? `,${decimals}` : ''}`;
}

// Where a value came from, shown next to it before anyone confirms it: the
// printed quote, and the document and line (or the person who typed it).
export function Evidence({ source, document, quote }: { source: SourceRef | null | undefined; document?: DocumentRef | null; quote?: string | null }) {
  const { t } = useT();
  const text = quote ?? source?.quote;
  const locator = source?.locator;
  let where: string | null = null;
  if (locator?.kind === 'line' && locator.n > 0) where = t('md.evidence.line', { n: locator.n });
  if (locator?.kind === 'ocr') where = t('md.evidence.ocr', { page: locator.page, line: locator.line });
  if (locator?.kind === 'ubl') where = t('md.evidence.ubl', { xpath: locator.xpath });
  if (locator?.kind === 'row') where = t('md.evidence.row', { table: locator.table });
  if (!text && !document && !locator) return <span className={styles.muted}>{t('md.evidence.none')}</span>;
  return (
    <div className={styles.evidence}>
      {text && <q className={styles.quote}>{text}</q>}
      <span className={styles.muted}>
        {document && t('md.evidence.document', { name: document.name })}
        {document && where && ' · '}
        {where}
        {locator?.kind === 'user' && t('md.evidence.user', { at: formatDateTime(locator.at) })}
      </span>
    </div>
  );
}

export const validity = (from: string, to: string | null, open: string) => `${formatDate(from)} – ${to ? formatDate(to) : open}`;
