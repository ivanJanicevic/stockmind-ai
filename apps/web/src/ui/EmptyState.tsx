import type { ReactNode } from 'react';

import styles from './EmptyState.module.css';

type Props = {
  title: string;
  level?: 1 | 2 | 3;
  description?: ReactNode;
  action?: ReactNode;
};

export function EmptyState({ title, level = 2, description, action }: Props) {
  const Heading = `h${level}` as const;
  return (
    <div className={styles.empty}>
      <Heading className={styles.title}>{title}</Heading>
      {description && <p className={styles.description}>{description}</p>}
      {action && <div>{action}</div>}
    </div>
  );
}
