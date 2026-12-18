import { test } from 'node:test';
import assert from 'node:assert/strict';

import { transition } from '../packages/domain/src/caseState.js';
import { minor, sumMinor, toMinor, type Minor } from '../packages/domain/src/money.js';
import {
  BATCH_TRANSITIONS,
  batchTotal,
  batchTransition,
  isEditable,
  isPayable,
  orderDrift,
  PAYABLE_STATES,
  payableProblems,
  RETURN_EVENT,
  type BatchAction,
  type BatchStatus,
  type PayableFacts,
} from '../packages/domain/src/paymentBatch.js';

// E13-T1 payment batch rules (packages/domain/src/paymentBatch.ts).

const ACCOUNT = '160-0000000000001-73'; // mod 97 valid

test('batch lifecycle: draft → exported → paid, or cancelled before payment', () => {
  const rows: [BatchStatus, BatchAction, BatchStatus][] = [
    ['draft', 'export', 'exported'],
    ['draft', 'cancel', 'cancelled'],
    ['exported', 'mark_paid', 'paid'],
    ['exported', 'cancel', 'cancelled'],
  ];
  for (const [from, action, to] of rows) assert.deepEqual(batchTransition(from, action), { ok: true, status: to });
  const listed = Object.entries(BATCH_TRANSITIONS).flatMap(([from, actions]) => Object.entries(actions).map(([a, to]) => `${from} ${a} ${to}`));
  assert.deepEqual(listed.sort(), rows.map((r) => r.join(' ')).sort());

  assert.deepEqual(batchTransition('draft', 'mark_paid'), { ok: false, error: "a draft batch can't mark paid" });
  assert.equal(batchTransition('paid', 'cancel').ok, false);
  assert.equal(batchTransition('cancelled', 'export').ok, false);
  assert.equal(batchTransition('exported', 'export').ok, false);
  assert.ok(isEditable('draft'));
  assert.ok(!isEditable('exported') && !isEditable('paid') && !isEditable('cancelled'));
});

test('only ready, approved and accepted_in_sef cases are payable, and each returns to where it came from', () => {
  assert.deepEqual([...PAYABLE_STATES], ['ready', 'approved', 'accepted_in_sef']);
  for (const s of ['held', 'needs_approval', 'matching', 'in_payment_batch', 'paid', 'closed', 'rejected_in_sef'] as const) assert.ok(!isPayable(s), s);
  for (const s of PAYABLE_STATES) {
    assert.deepEqual(transition(s, 'added_to_batch'), { ok: true, state: 'in_payment_batch' });
    assert.deepEqual(transition('in_payment_batch', RETURN_EVENT[s]), { ok: true, state: s });
  }
});

const payable: PayableFacts = {
  state: 'ready',
  decision: 'ready',
  failed: [],
  amount: toMinor('35102.80'),
  valueDate: '2026-12-12',
  invoiceAccount: ACCOUNT,
  account: { number: ACCOUNT, status: 'confirmed' },
};

test('a payable case with a confirmed account has no problems', () => {
  assert.deepEqual(payableProblems(payable), []);
  assert.deepEqual(payableProblems({ ...payable, state: 'approved', decision: 'approved' }), []);
  assert.deepEqual(payableProblems({ ...payable, state: 'accepted_in_sef' }), []);
});

test('a held or needs_approval case is refused, whatever its state says', () => {
  assert.deepEqual(payableProblems({ ...payable, state: 'held', decision: 'held', failed: ['bank_account'] }), [
    'case is held; only ready, approved, accepted_in_sef cases can be paid',
    'decide() now holds it: bank_account',
  ]);
  assert.deepEqual(payableProblems({ ...payable, state: 'needs_approval', decision: 'needs_approval' }), [
    'case is needs_approval; only ready, approved, accepted_in_sef cases can be paid',
    'decide() now needs an approval',
  ]);
  // A ready case whose inputs changed since its decision.
  assert.deepEqual(payableProblems({ ...payable, decision: 'held', failed: ['price X'] }), ['decide() now holds it: price X']);
});

test('the payee account must be the supplier’s confirmed account, never a pending one', () => {
  assert.deepEqual(payableProblems({ ...payable, account: { number: ACCOUNT, status: 'pending_confirmation' } }), [`supplier account ${ACCOUNT} is pending_confirmation`]);
  assert.deepEqual(payableProblems({ ...payable, account: { number: ACCOUNT, status: 'rejected' } }), [`supplier account ${ACCOUNT} is rejected`]);
  assert.deepEqual(payableProblems({ ...payable, account: null }), [`no supplier account ${ACCOUNT} in force`]);
  assert.deepEqual(payableProblems({ ...payable, invoiceAccount: '160-0000000000001-74', account: null }), ['invoice account 160-0000000000001-74 is not a valid account']);
});

test('no amount, a non-positive amount or no due date refuses', () => {
  assert.deepEqual(payableProblems({ ...payable, amount: null }), ['no positive amount to pay']);
  assert.deepEqual(payableProblems({ ...payable, amount: minor(0n) }), ['no positive amount to pay']);
  assert.deepEqual(payableProblems({ ...payable, valueDate: null }), ['no due date']);
});

test('an order drifts when the invoice version, amount or payee account changed', () => {
  const order = { caseVersion: 1, amount: toMinor('100.00'), recipientAccount: ACCOUNT };
  assert.deepEqual(orderDrift(order, { caseVersion: 1, amount: toMinor('100.00'), account: '160000000000000173' }), []);
  assert.deepEqual(orderDrift(order, { caseVersion: 2, amount: toMinor('99.99'), account: null }), [
    'invoice version changed from 1 to 2',
    'amount to pay changed since it was added',
    'payee account changed since it was added',
  ]);
});

test('the batch total is the sum of its orders in integer para, with no float drift', () => {
  // 0.10 + 0.20 is 0.30000000000000004 in floats; ten thousand 0,01 orders are exactly 100,00.
  const orders: { amount: Minor }[] = [{ amount: toMinor('0.10') }, { amount: toMinor('0.20') }];
  assert.equal(batchTotal(orders), minor(30n));
  const many = Array.from({ length: 10_000 }, () => ({ amount: toMinor('0.01') }));
  assert.equal(batchTotal(many), toMinor('100.00'));
  assert.equal(batchTotal([]), minor(0n));
  assert.equal(batchTotal(orders), sumMinor(orders.map((o) => o.amount)));
});
