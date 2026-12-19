import type { ReactNode } from 'react';

import { useT } from '../i18n/LocaleProvider';
import styles from './Badge.module.css';

export type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`${styles.badge} ${styles[tone]}`}>{children}</span>;
}

// AP case states (architecture.md, E10). Colour never carries the meaning
// alone: the badge always shows the state's name.
export const CASE_STATES = [
  'awaiting_receipt',
  'awaiting_invoice',
  'awaiting_pairing',
  'needs_manual_reading',
  'matching',
  'held',
  'needs_approval',
  'approved',
  'ready',
  'accepted_in_sef',
  'rejected_in_sef',
  'in_payment_batch',
  'paid',
  'closed',
] as const;
export type CaseState = (typeof CASE_STATES)[number];

const CASE_TONES: Record<CaseState, Tone> = {
  awaiting_receipt: 'neutral',
  awaiting_invoice: 'neutral',
  awaiting_pairing: 'neutral',
  needs_manual_reading: 'warning',
  matching: 'info',
  held: 'danger',
  needs_approval: 'warning',
  approved: 'success',
  ready: 'success',
  accepted_in_sef: 'success',
  rejected_in_sef: 'danger',
  in_payment_batch: 'info',
  paid: 'success',
  closed: 'neutral',
};

export function CaseStateBadge({ state }: { state: CaseState }) {
  const { t } = useT();
  return <Badge tone={CASE_TONES[state]}>{t(`caseState.${state}`)}</Badge>;
}
