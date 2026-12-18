import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CASE_TRANSITIONS, transition, type CaseEvent, type CaseFrom, type CaseState } from '../packages/domain/src/caseState.js';

// The E10 transition table (docs/roadmap/epics/E10-ap-pipeline.md), one row per
// from-state, written out by hand so the module is checked against the doc.
const OPEN: CaseState[] = [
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
];

const ROWS: [CaseFrom, CaseEvent, CaseState][] = [
  ['new', 'invoice_paired', 'matching'],
  ['new', 'invoice_awaiting_receipt', 'awaiting_receipt'],
  ['new', 'invoice_two_way', 'matching'],
  ['new', 'receipt_confirmed', 'awaiting_invoice'],
  ['awaiting_receipt', 'document_paired', 'matching'],
  ['awaiting_invoice', 'document_paired', 'matching'],
  ['awaiting_receipt', 'pairing_ambiguous', 'awaiting_pairing'],
  ['awaiting_invoice', 'pairing_ambiguous', 'awaiting_pairing'],
  ['awaiting_pairing', 'pair_confirmed', 'matching'],
  ['new', 'reading_failed', 'needs_manual_reading'],
  ['needs_manual_reading', 'fields_entered', 'matching'],
  ['matching', 'decide_held', 'held'],
  ['matching', 'decide_needs_approval', 'needs_approval'],
  ['matching', 'decide_ready', 'ready'],
  ['needs_approval', 'approval_granted', 'approved'],
  ['held', 'input_changed', 'matching'],
  ['needs_approval', 'input_changed', 'matching'],
  ['ready', 'input_changed', 'matching'],
  ['approved', 'input_changed', 'matching'],
  ['held', 'sef_rejected', 'rejected_in_sef'],
  ['rejected_in_sef', 'correction_linked', 'matching'],
  ['ready', 'sef_accepted', 'accepted_in_sef'],
  ['approved', 'sef_accepted', 'accepted_in_sef'],
  ['ready', 'added_to_batch', 'in_payment_batch'],
  ['approved', 'added_to_batch', 'in_payment_batch'],
  ['accepted_in_sef', 'added_to_batch', 'in_payment_batch'],
  ['in_payment_batch', 'batch_paid', 'paid'],
  ...OPEN.map((s): [CaseFrom, CaseEvent, CaseState] => [s, 'case_closed', 'closed']),
];

for (const [from, event, to] of ROWS) {
  test(`${from} --${event}--> ${to}`, () => {
    assert.deepEqual(transition(from, event), { ok: true, state: to });
  });
}

test('the table holds exactly the E10 rows', () => {
  const listed = Object.entries(CASE_TRANSITIONS).flatMap(([from, events]) =>
    Object.entries(events).map(([event, to]) => `${from} ${event} ${to}`),
  );
  assert.deepEqual(listed.sort(), ROWS.map((r) => r.join(' ')).sort());
});

test('invalid transitions are rejected', () => {
  const invalid: [CaseFrom, CaseEvent][] = [
    ['held', 'approval_granted'], // an approval can never act on a held case
    ['held', 'added_to_batch'],
    ['held', 'decide_ready'], // only a new match run leaves held
    ['ready', 'decide_held'], // decide_* only from matching
    ['awaiting_receipt', 'decide_ready'],
    ['needs_approval', 'added_to_batch'],
    ['needs_approval', 'sef_accepted'],
    ['matching', 'batch_paid'],
    ['new', 'case_closed'],
    ['paid', 'case_closed'],
    ['paid', 'input_changed'],
    ['closed', 'input_changed'],
    ['closed', 'correction_linked'],
  ];
  for (const [from, event] of invalid) {
    assert.deepEqual(transition(from, event), { ok: false, error: `no transition from ${from} on ${event}` });
  }
});

test('terminal states have no transitions', () => {
  assert.deepEqual(CASE_TRANSITIONS.paid, {});
  assert.deepEqual(CASE_TRANSITIONS.closed, {});
});

// E10 leaves these two rows open (see E10-T1 "Risks / open questions" and its
// `needs_approval --approver rejects--> held` row); E03 plan D10 says leave
// them out until there is a product decision.
test('the two rows E10 leaves open are not allowed', () => {
  assert.equal(transition('accepted_in_sef', 'input_changed').ok, false);
  assert.equal(transition('needs_approval', 'approval_rejected').ok, false);
});
