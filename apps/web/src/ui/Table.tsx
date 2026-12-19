import type { ReactNode } from 'react';

import { useT } from '../i18n/LocaleProvider';
import styles from './Table.module.css';

export type Column<T> = {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  // Amounts and counts are right-aligned so digits line up.
  align?: 'start' | 'end';
};

type Props<T> = {
  caption: string;
  // Hide the caption visually; it is still read by screen readers.
  hideCaption?: boolean;
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  empty?: ReactNode;
};

export function Table<T>({ caption, hideCaption = false, columns, rows, rowKey, empty }: Props<T>) {
  const { t } = useT();
  return (
    <div className={styles.scroll}>
      <table className={styles.table}>
        <caption className={hideCaption ? 'sr-only' : styles.caption}>{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={c.align === 'end' ? styles.end : undefined}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className={styles.empty}>
                {empty ?? t('common.noData')}
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((c) => (
                  <td key={c.key} className={c.align === 'end' ? styles.end : undefined}>
                    {c.render(row)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
