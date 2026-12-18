// Payment batches (E13-T1): the pure rules. A batch groups payable cases of
// one company, paid from one of its accounts, into one payment order per
// invoice (no merging per supplier, no partial payments: out of MVP scope).
//
//   draft ──export──► exported ──mark_paid──► paid
//     └──cancel──► cancelled ◄──cancel──┘ (only while no order is paid)
//
// Only a person creates or advances a batch. Cases enter from ready, approved
// or accepted_in_sef (added_to_batch → in_payment_batch) and leave to paid
// (batch_paid) or, when removed, dropped at export or cancelled, back to the
// state they were added from (RETURN_EVENT). Nothing is ever sent to a bank:
// the export step is the human checkpoint that re-checks every order; the
// bank file (E13-T3) and IPS QR (E13-T4) formats plug in after it.

import type { Decision } from './ap.js';
import type { CaseEvent, CaseState } from './caseState.js';
import { sumMinor, type Minor } from './money.js';
import { normalizeAccount, validateAccount } from './validation.js';

export type BatchStatus = 'draft' | 'exported' | 'paid' | 'cancelled';
export type BatchAction = 'export' | 'mark_paid' | 'cancel';

export const BATCH_TRANSITIONS: Readonly<Record<BatchStatus, Readonly<Partial<Record<BatchAction, BatchStatus>>>>> = {
  draft: { export: 'exported', cancel: 'cancelled' },
  exported: { mark_paid: 'paid', cancel: 'cancelled' },
  paid: {},
  cancelled: {},
};

export type BatchTransition = { ok: true; status: BatchStatus } | { ok: false; error: string };

export function batchTransition(from: BatchStatus, action: BatchAction): BatchTransition {
  const to = BATCH_TRANSITIONS[from][action];
  return to ? { ok: true, status: to } : { ok: false, error: `a ${from} batch can't ${action.replace('_', ' ')}` };
}

// Cases are added and removed only while the batch is a draft.
export const isEditable = (status: BatchStatus) => status === 'draft';

// The states a case can be added from: decided payable (ready, approved), or
// accepted in SEF after that.
export const PAYABLE_STATES = ['ready', 'approved', 'accepted_in_sef'] as const;
export type PayableState = (typeof PAYABLE_STATES)[number];

export const isPayable = (state: CaseState): state is PayableState => (PAYABLE_STATES as readonly CaseState[]).includes(state);

// The event that returns a batched case to the state it was added from.
export const RETURN_EVENT: Readonly<Record<PayableState, CaseEvent>> = {
  ready: 'removed_from_batch_to_ready',
  approved: 'removed_from_batch_to_approved',
  accepted_in_sef: 'removed_from_batch_to_accepted_in_sef',
};

// The batch total: integer para, so no float drift.
export const batchTotal = (orders: readonly { amount: Minor }[]): Minor => sumMinor(orders.map((o) => o.amount));

export interface PayeeAccount {
  number: string;
  status: string; // supplier_bank_account.status: confirmed / pending_confirmation / rejected
}

// What decides whether a case may be (or stay) in a batch, read now.
export interface PayableFacts {
  state: CaseState; // at export: the state it was added from
  decision: Decision; // decide() run again on the current inputs, policy and approvals
  failed: readonly string[]; // names of the failed blocking checks of that run
  amount: Minor | null; // the invoice reading's amount to pay
  valueDate: string | null; // the due date
  invoiceAccount: string; // the account printed on the invoice
  account: PayeeAccount | null; // the supplier's account with that number, in force today
}

// Why the case can't be paid in a batch; [] when it can. The payee account is
// always the supplier's confirmed master record, never the invoice reading:
// a pending (changed) account always refuses.
export function payableProblems(f: PayableFacts): string[] {
  const problems: string[] = [];
  if (!isPayable(f.state)) problems.push(`case is ${f.state}; only ${PAYABLE_STATES.join(', ')} cases can be paid`);
  if (f.decision === 'held') problems.push(`decide() now holds it${f.failed.length ? `: ${f.failed.join(', ')}` : ''}`);
  if (f.decision === 'needs_approval') problems.push('decide() now needs an approval');
  if (f.amount === null || f.amount <= 0n) problems.push('no positive amount to pay');
  if (!f.valueDate) problems.push('no due date');
  if (!validateAccount(f.invoiceAccount)) problems.push(`invoice account ${f.invoiceAccount || '(none)'} is not a valid account`);
  else if (!f.account) problems.push(`no supplier account ${normalizeAccount(f.invoiceAccount)} in force`);
  else if (f.account.status !== 'confirmed') problems.push(`supplier account ${f.account.number} is ${f.account.status}`);
  return problems;
}

// An order as it was added, against the case now (export re-check): a new
// invoice version, another amount or another payee account drops it.
export interface OrderAsAdded {
  caseVersion: number;
  amount: Minor;
  recipientAccount: string;
}

export function orderDrift(order: OrderAsAdded, now: { caseVersion: number; amount: Minor | null; account: string | null }): string[] {
  const problems: string[] = [];
  if (now.caseVersion !== order.caseVersion) problems.push(`invoice version changed from ${order.caseVersion} to ${now.caseVersion}`);
  if (now.amount !== order.amount) problems.push('amount to pay changed since it was added');
  if (now.account === null || normalizeAccount(now.account) !== normalizeAccount(order.recipientAccount)) problems.push('payee account changed since it was added');
  return problems;
}
