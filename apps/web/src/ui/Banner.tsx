import type { ReactNode } from 'react';

import type { Tone } from './Badge';
import styles from './Banner.module.css';

type Props = {
  tone?: Exclude<Tone, 'neutral'>;
  action?: ReactNode;
  children: ReactNode;
};

// Errors interrupt the screen reader (alert); everything else waits (status).
export function Banner({ tone = 'info', action, children }: Props) {
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={`${styles.banner} ${styles[tone]}`}>
      <div className={styles.text}>{children}</div>
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
