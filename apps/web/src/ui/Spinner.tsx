import styles from './Spinner.module.css';

type Props = {
  // Announced to screen readers; omit when the spinner sits inside a control
  // that already says what is happening (a busy button).
  label?: string;
  size?: 'sm' | 'md';
};

export function Spinner({ label, size = 'md' }: Props) {
  const circle = <span className={`${styles.spinner} ${styles[size]}`} aria-hidden="true" />;
  if (!label) return circle;
  return (
    <span role="status" className={styles.wrap}>
      {circle}
      <span className="sr-only">{label}</span>
    </span>
  );
}
