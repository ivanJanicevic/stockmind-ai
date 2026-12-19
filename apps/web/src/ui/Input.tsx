import type { InputHTMLAttributes } from 'react';

import styles from './Input.module.css';

type Props = InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean };

export function Input({ invalid = false, className, ...rest }: Props) {
  return (
    <input
      {...rest}
      aria-invalid={invalid || undefined}
      className={[styles.input, className].filter(Boolean).join(' ')}
    />
  );
}
