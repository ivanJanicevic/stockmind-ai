import type { ReactNode } from 'react';

import styles from './Card.module.css';

type Props = {
  title?: ReactNode;
  // Heading level for the title, so cards fit the page's heading outline.
  level?: 1 | 2 | 3;
  actions?: ReactNode;
  children: ReactNode;
};

export function Card({ title, level = 2, actions, children }: Props) {
  const Heading = `h${level}` as const;
  return (
    <section className={styles.card}>
      {(title || actions) && (
        <header className={styles.header}>
          {title && <Heading className={styles.title}>{title}</Heading>}
          {actions && <div className={styles.actions}>{actions}</div>}
        </header>
      )}
      <div className={styles.body}>{children}</div>
    </section>
  );
}
