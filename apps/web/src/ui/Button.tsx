import type { ButtonHTMLAttributes } from 'react';

import { Spinner } from './Spinner';
import styles from './Button.module.css';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  busy?: boolean;
};

export function Button({ variant = 'secondary', busy = false, type = 'button', className, disabled, children, ...rest }: Props) {
  return (
    <button
      {...rest}
      type={type}
      className={[styles.button, styles[variant], className].filter(Boolean).join(' ')}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy && <Spinner size="sm" />}
      {children}
    </button>
  );
}
