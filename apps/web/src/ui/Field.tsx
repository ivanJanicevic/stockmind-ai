import { useId, type ReactNode } from 'react';

import styles from './Field.module.css';

export type FieldControlProps = {
  id: string;
  'aria-describedby'?: string;
  invalid: boolean;
};

type Props = {
  label: string;
  hint?: string;
  error?: string;
  // Receives the id and description wiring for the control, so the label,
  // hint and error are always connected to it.
  children: (control: FieldControlProps) => ReactNode;
};

export function Field({ label, hint, error, children }: Props) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.label}>
        {label}
      </label>
      {children({ id, 'aria-describedby': describedBy, invalid: Boolean(error) })}
      {hint && (
        <p id={hintId} className={styles.hint}>
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className={styles.error}>
          {error}
        </p>
      )}
    </div>
  );
}
