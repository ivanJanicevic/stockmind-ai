// The `ap_case` state machine from E10 (docs/roadmap/epics/E10-ap-pipeline.md).
// Pure data: the table below is the only source of allowed transitions, and
// `transition` only looks it up. Only `decide()` may produce the `decide_*`
// events, so only `decide()` moves a case into held / needs_approval / ready,
// with one exception: an approver's explicit rejection (`approval_rejected`)
// moves a `needs_approval` case to `held`.
//
// Decided 2026-12-18 (the three rows E10 left open, prototype-like):
// - a rejected approval moves a `needs_approval` case to `held`;
// - a corrected invoice can be linked from `held` as well as `rejected_in_sef`
//   (`correction_linked` → `matching`, version + 1);
// - an `accepted_in_sef` case is not re-matched on `input_changed`: there is
//   no such row; the pipeline only records a warning event.
//
// Added with E10-T6 (manual reading): fields entered for an invoice with no
// confirmed receipt yet move needs_manual_reading → awaiting_receipt
// (`invoice_awaiting_receipt`); matching needs the receipt.
//
// E13-T1 (payment batches): a case leaves a batch that is cancelled, or is
// removed from one, back to the state it was added from. The table maps an
// event to one state, so there is one event per payable state
// (packages/domain/src/paymentBatch.ts RETURN_EVENT). Only a person removes,
// cancels or exports a batch (the export drops a case that no longer passes).

export type CaseState =
  | 'awaiting_receipt'
  | 'awaiting_invoice'
  | 'awaiting_pairing'
  | 'needs_manual_reading'
  | 'matching'
  | 'held'
  | 'needs_approval'
  | 'approved'
  | 'ready'
  | 'accepted_in_sef'
  | 'rejected_in_sef'
  | 'in_payment_batch'
  | 'paid'
  | 'closed';

// `new` is not a stored state: it is the case before its first transition.
export type CaseFrom = 'new' | CaseState;

export type CaseEvent =
  | 'invoice_paired' // invoice parsed/extracted, receipt exists and paired
  | 'invoice_awaiting_receipt' // invoice in, no receipt, three-way supplier
  | 'invoice_two_way' // invoice in, supplier marked two-way / recurring
  | 'receipt_confirmed' // receipt confirmed, no invoice
  | 'document_paired' // the other document arrives and pairs
  | 'pairing_ambiguous'
  | 'pair_confirmed' // bookkeeper confirms the pair
  | 'reading_failed' // agent terminal error / budget exceeded
  | 'fields_entered' // bookkeeper enters the fields by hand
  | 'decide_held'
  | 'decide_needs_approval'
  | 'decide_ready'
  | 'approval_granted'
  | 'approval_rejected' // an approver's explicit rejection: needs_approval → held
  | 'input_changed' // receipt adjusted, price list edited, account confirmed, correction
  | 'sef_rejected'
  | 'correction_linked' // corrected invoice / credit note linked (version + 1)
  | 'sef_accepted'
  | 'added_to_batch'
  | 'removed_from_batch_to_ready' // removed, dropped at export, or its batch cancelled
  | 'removed_from_batch_to_approved'
  | 'removed_from_batch_to_accepted_in_sef'
  | 'batch_paid'
  | 'case_closed'; // SEF storno / full credit / manual close

export type CaseTransitions = Readonly<Record<CaseFrom, Readonly<Partial<Record<CaseEvent, CaseState>>>>>;

const close = { case_closed: 'closed' } as const;
const inputChanged = { input_changed: 'matching' } as const;

export const CASE_TRANSITIONS: CaseTransitions = {
  new: {
    invoice_paired: 'matching',
    invoice_awaiting_receipt: 'awaiting_receipt',
    invoice_two_way: 'matching',
    receipt_confirmed: 'awaiting_invoice',
    reading_failed: 'needs_manual_reading',
  },
  awaiting_receipt: { document_paired: 'matching', pairing_ambiguous: 'awaiting_pairing', ...close },
  awaiting_invoice: { document_paired: 'matching', pairing_ambiguous: 'awaiting_pairing', ...close },
  awaiting_pairing: { pair_confirmed: 'matching', ...close },
  needs_manual_reading: { fields_entered: 'matching', invoice_awaiting_receipt: 'awaiting_receipt', ...close },
  matching: {
    decide_held: 'held',
    decide_needs_approval: 'needs_approval',
    decide_ready: 'ready',
    ...close,
  },
  held: { ...inputChanged, sef_rejected: 'rejected_in_sef', correction_linked: 'matching', ...close },
  needs_approval: { approval_granted: 'approved', approval_rejected: 'held', ...inputChanged, ...close },
  approved: { ...inputChanged, sef_accepted: 'accepted_in_sef', added_to_batch: 'in_payment_batch', ...close },
  ready: { ...inputChanged, sef_accepted: 'accepted_in_sef', added_to_batch: 'in_payment_batch', ...close },
  accepted_in_sef: { added_to_batch: 'in_payment_batch', ...close },
  rejected_in_sef: { correction_linked: 'matching', ...close },
  in_payment_batch: {
    batch_paid: 'paid',
    removed_from_batch_to_ready: 'ready',
    removed_from_batch_to_approved: 'approved',
    removed_from_batch_to_accepted_in_sef: 'accepted_in_sef',
    ...close,
  },
  paid: {},
  closed: {},
};

export type TransitionResult = { ok: true; state: CaseState } | { ok: false; error: string };

export function transition(from: CaseFrom, event: CaseEvent): TransitionResult {
  const to = CASE_TRANSITIONS[from][event];
  return to ? { ok: true, state: to } : { ok: false, error: `no transition from ${from} on ${event}` };
}
