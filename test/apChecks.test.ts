// E10-T3: the new AP checks as pure functions (duplicate invoice, already
// paid, bank account changed, recurring amount, missing documents), and how
// matchInvoice / matchTwoWay / decide use them. No database: the history is
// built by hand. The database-fed versions are in packages/db/test/apChecks.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

import { loadCases, loadMaster, loadPurchases, matchInputOf } from '../src/data/load.js';
import { blockingFailures, decide, MATCH_DEFAULTS, matchInvoice, matchTwoWay, type ApCase, type MatchInput, type Policy, type TwoWayInput } from '../packages/domain/src/ap.js';
import {
  accountOnRecord,
  alreadyPaidCheck,
  bankAccountChangedCheck,
  duplicateInvoiceChecks,
  isDuplicateCandidate,
  missingCounterparts,
  recurringAmountCheck,
  type ApHistory,
  type OtherInvoice,
  type RecurringExpense,
} from '../packages/domain/src/apChecks.js';
import { minor, toMinor, toRsdNumber, type Minor } from '../packages/domain/src/money.js';
import type { SourceRef } from '../packages/domain/src/sources.js';
import { idealInvoice, idealNote } from './ideal.js';

const POLICY: Policy = { approvalLimitRsd: toMinor(50_000), ...MATCH_DEFAULTS };
const row = (table: string, id = ''): SourceRef => ({ locator: { kind: 'row', table, id } });
const INVOICES = row('ap_case');
const PAYMENTS = row('payment_order');
const ZERO_TOL = minor(0n);

function demoCases(): Map<string, ApCase> {
  const cases = loadCases(readdirSync(new URL('../data/text/', import.meta.url)));
  for (const c of cases) {
    c.invoice = idealInvoice(c.invoiceText);
    c.note = idealNote(c.noteText);
  }
  return new Map(cases.map((c) => [c.invoice!.invoiceNumber.value, c]));
}
const master = loadMaster();
const purchases = loadPurchases();
const inputOf = (c: ApCase, history?: ApHistory): MatchInput => ({ ...matchInputOf(c, purchases, master), policy: POLICY, ...(history ? { history } : {}) });

// A clean history: no other invoice, nothing paid, the printed account confirmed.
const clean = (): ApHistory => ({ earlierInvoices: [], paid: [], printedAccount: { status: 'confirmed', source: row('supplier_bank_account', 'a1') }, invoicesRef: INVOICES, paymentsRef: PAYMENTS });
const ready = () => demoCases().get('F-MD-2026-55302')!; // the demo's ready case, issued 2026-11-27
const other = (o: Partial<OtherInvoice> & Pick<OtherInvoice, 'invoiceNo'>): OtherInvoice => ({ amount: null, issueDate: null, source: row('ap_case', 'earlier'), ...o });
const failed = (input: MatchInput) => blockingFailures({ checks: matchInvoice(input) }).map((x) => x.name);

test('the 7 demo cases with a clean history keep the pinned decisions and pass every new check', () => {
  const pinned = {
    'F-ZP-2026-01184': 'needs_approval',
    'F-MD-2026-55271': 'held',
    'F-OPT-2026-0931': 'held',
    'F-ZP-2026-01197': 'held',
    'F-MD-2026-55302': 'ready',
    'F-OPT-2026-0988': 'held',
    'F-HS-2026-0412': 'held',
  };
  const decisions: Record<string, string> = {};
  for (const [no, c] of demoCases()) {
    const checks = matchInvoice(inputOf(c, clean()));
    for (const name of ['bank_account_changed', 'duplicate_invoice', 'already_paid']) {
      const x = checks.find((y) => y.name === name)!;
      assert.deepEqual([x.ok, x.blocking], [true, true], `${no} ${name}`);
      assert.ok(x.sources.length > 0);
    }
    assert.equal(checks.find((y) => y.name === 'duplicate_amount'), undefined);
    decisions[no] = decide({ ...c, checks }, POLICY);
  }
  assert.deepEqual(decisions, pinned);
});

test('without a history (the file inputs) the new checks do not run', () => {
  const names = matchInvoice(inputOf(ready())).map((x) => x.name);
  assert.ok(!names.some((n) => ['bank_account_changed', 'duplicate_invoice', 'duplicate_amount', 'already_paid'].includes(n)));
});

test('duplicate_invoice: the same supplier and normalised number holds, even with another amount', () => {
  const c = ready();
  const inv = c.invoice!;
  const earlier = other({ invoiceNo: ' f-md-2026-55302 ', amount: toMinor(1), issueDate: '2026-01-01' });
  const [dup] = duplicateInvoiceChecks(inv, row('document'), [earlier], INVOICES);
  assert.deepEqual([dup!.name, dup!.ok, dup!.blocking], ['duplicate_invoice', false, true]);
  assert.equal(dup!.impactRsd, inv.totalAmount.value);
  assert.ok(dup!.sources.includes(earlier.source));

  const input = inputOf(c, { ...clean(), earlierInvoices: [earlier] });
  assert.deepEqual(failed(input), ['duplicate_invoice']);
  assert.equal(decide({ ...c, checks: matchInvoice(input) }, POLICY), 'held');
  assert.equal(decide({ ...c, checks: matchInvoice(input) }, POLICY, [c.id, inv.invoiceNumber.value]), 'held'); // no approval releases it

  const [none] = duplicateInvoiceChecks(inv, row('document'), [other({ invoiceNo: 'F-MD-2026-55303' })], INVOICES);
  assert.deepEqual([none!.ok, none!.sources.at(-1)], [true, INVOICES]);
});

test('duplicate_invoice: an earlier invoice cancelled in SEF (storno, E08-T4 seam) clears it', () => {
  const inv = ready().invoice!;
  const storno = row('sef_status', 'storno-1');
  const checks = duplicateInvoiceChecks(inv, row('document'), [other({ invoiceNo: inv.invoiceNumber.value, cancelled: storno })], INVOICES);
  assert.deepEqual(checks.map((x) => [x.name, x.ok]), [['duplicate_invoice', true]]);
  assert.match(checks[0]!.detail, /cancelled/);
  assert.ok(checks[0]!.sources.includes(storno));
});

test('duplicate_amount: the same amount within 30 days under another number is a warning only', () => {
  const c = ready();
  const inv = c.invoice!;
  const near = other({ invoiceNo: 'F-MD-2026-50000', amount: inv.totalAmount.value, issueDate: '2026-10-28' }); // 30 days before
  const far = other({ invoiceNo: 'F-MD-2026-40000', amount: inv.totalAmount.value, issueDate: '2026-10-27' }); // 31 days
  assert.equal(isDuplicateCandidate(inv, near), true);
  assert.equal(isDuplicateCandidate(inv, far), false);
  assert.equal(isDuplicateCandidate(inv, { ...near, amount: minor(inv.totalAmount.value + 1n) }), false);

  const sameDay = { ...near, issueDate: inv.issueDate.value };
  const checks = duplicateInvoiceChecks(inv, row('document'), [sameDay], INVOICES);
  assert.deepEqual(checks.map((x) => [x.name, x.ok, x.blocking]), [['duplicate_invoice', true, true], ['duplicate_amount', false, false]]);
  assert.ok(checks[1]!.sources.includes(sameDay.source));
  assert.equal(decide({ ...c, checks: matchInvoice(inputOf(c, { ...clean(), earlierInvoices: [sameDay] })) }, POLICY), 'ready');
  // A corrected case's original number carries no amount: only its number counts.
  assert.equal(duplicateInvoiceChecks(inv, row('document'), [other({ invoiceNo: 'F-MD-2026-50000' })], INVOICES).length, 1);
});

test('already_paid: the invoice number in a paid batch holds, by case number or payment reference', () => {
  const c = ready();
  const inv = c.invoice!;
  const byCase = { invoiceNo: inv.invoiceNumber.value, reference: '97 12-345', source: row('payment_order', 'p1') };
  const byRef = { invoiceNo: null, reference: inv.invoiceNumber.value.toLowerCase(), source: row('payment_order', 'p2') };
  for (const p of [byCase, byRef]) {
    const x = alreadyPaidCheck(inv, row('document'), [p], PAYMENTS);
    assert.deepEqual([x.ok, x.blocking, x.impactRsd], [false, true, inv.totalAmount.value]);
    assert.ok(x.sources.includes(p.source));
  }
  const notIt = alreadyPaidCheck(inv, row('document'), [{ ...byCase, invoiceNo: 'F-MD-2026-1' }], PAYMENTS);
  assert.deepEqual([notIt.ok, notIt.sources.at(-1)], [true, PAYMENTS]);
  assert.equal(decide({ ...c, checks: matchInvoice(inputOf(c, { ...clean(), paid: [byCase] })) }, POLICY), 'held');
});

test('bank_account_changed: only a confirmed account passes; new, pending, rejected or no supplier hold', () => {
  const c = ready();
  const inv = c.invoice!;
  const supplier = matchInputOf(c, purchases, master).supplier!;
  const src = row('supplier_bank_account', 'a1');
  const status = (printed: Parameters<typeof bankAccountChangedCheck>[3], s = supplier) => {
    const x = bankAccountChangedCheck(inv, row('document'), s, printed, row('supplier'));
    assert.equal(x.blocking, true);
    return x;
  };
  assert.equal(status({ status: 'confirmed', source: src }).ok, true);
  assert.match(status({ status: 'pending_confirmation', source: src }).detail, /waiting for confirmation/);
  assert.equal(status({ status: 'pending_confirmation', source: src }).ok, false);
  assert.equal(status({ status: 'rejected', source: src }).ok, false);
  assert.match(status(null).detail, /seen for the first time/);
  assert.equal(status(null).ok, false);
  assert.equal(bankAccountChangedCheck(inv, row('document'), undefined, null, row('supplier')).ok, false);
  assert.ok(status({ status: 'pending_confirmation', source: src }).sources.includes(src));

  const pending = { ...clean(), printedAccount: { status: 'pending_confirmation' as const, source: src } };
  assert.deepEqual(failed(inputOf(c, pending)), ['bank_account_changed']);
});

test('accountOnRecord: the printed account by its normalised form; confirmed wins over pending over rejected', () => {
  const acc = (accountNumber: string, s: 'confirmed' | 'pending_confirmation' | 'rejected', id: string) => ({ accountNumber, status: s, source: row('supplier_bank_account', id) });
  const rows = [acc('160-0000000004242-25', 'rejected', 'r'), acc('160-4242-25', 'pending_confirmation', 'p')];
  assert.equal(accountOnRecord('160000000000424225', rows)?.status, 'pending_confirmation');
  assert.equal(accountOnRecord('160-4242-25', [...rows, acc('160-0000000004242-25', 'confirmed', 'c')])?.status, 'confirmed');
  assert.equal(accountOnRecord('160-9999-25', rows), null);
  assert.equal(accountOnRecord('not an account', rows), null);
});

test('recurring_amount: within the tolerance of a recurring expense passes; outside or none holds', () => {
  const inv = ready().invoice!;
  const amount = inv.totalAmount.value;
  const rent = (expected: Minor, tolerance: Minor): RecurringExpense => ({ category: 'rent', expected, tolerance, source: row('recurring_expense', 'rent') });
  const ok = recurringAmountCheck(inv, row('document'), [rent(minor(amount + 500n), minor(500n))], row('recurring_expense'));
  assert.deepEqual([ok.ok, ok.blocking], [true, true]);
  const off = recurringAmountCheck(inv, row('document'), [rent(minor(amount + 501n), minor(500n))], row('recurring_expense'));
  assert.deepEqual([off.ok, off.blocking, off.impactRsd], [false, true, minor(501n)]);
  const none = recurringAmountCheck(inv, row('document'), [], row('recurring_expense'));
  assert.deepEqual([none.ok, none.sources.at(-1)], [false, row('recurring_expense')]);
  // Of several expenses one in tolerance is enough.
  assert.equal(recurringAmountCheck(inv, row('document'), [rent(minor(1n), ZERO_TOL), rent(amount, ZERO_TOL)], row('recurring_expense')).ok, true);
});

test('two-way: matched against the recurring expense with no delivery note; decide needs a passing recurring_amount', () => {
  const c = ready();
  const base = matchInputOf(c, purchases, master);
  const input = (recurring: RecurringExpense[]): TwoWayInput => ({
    invoice: base.invoice,
    recurring,
    recurringRef: row('recurring_expense'),
    supplier: base.supplier,
    masterRef: base.masterRef,
    history: clean(),
    policy: POLICY,
  });
  const expense = { category: 'utilities', expected: c.invoice!.totalAmount.value, tolerance: ZERO_TOL, source: row('recurring_expense', 'u') };
  const checks = matchTwoWay(input([expense]));
  assert.deepEqual(blockingFailures({ checks }), []);
  assert.ok(!checks.some((x) => ['note_sources', 'same_supplier', 'note_reference', 'in_purchase_register'].includes(x.name)));
  assert.ok(checks.every((x) => x.sources.length > 0));
  const twoWay = { id: c.id, invoice: c.invoice!, errors: [], matchType: 'two_way_recurring' as const };
  assert.equal(decide({ ...twoWay, checks }, POLICY), 'ready');

  const none = matchTwoWay(input([]));
  assert.deepEqual(blockingFailures({ checks: none }).map((x) => x.name), ['recurring_amount']);
  assert.equal(decide({ ...twoWay, checks: none }, POLICY), 'held');
  // Without the recurring check there is no basis; a three-way case without its note holds.
  assert.equal(decide({ ...twoWay, checks: checks.filter((x) => x.name !== 'recurring_amount') }, POLICY), 'held');
  assert.equal(decide({ id: c.id, invoice: c.invoice!, errors: [], checks }, POLICY), 'held');
});

test('missing_invoice / missing_receipt: open documents waiting at least N days, oldest first', () => {
  const doc = (kind: 'receipt' | 'invoice' | 'register', number: string, date: string) => ({ kind, number, supplier: 'S', date, amount: kind === 'receipt' ? null : toMinor(100), sources: [row(kind, number)] });
  const rows = missingCounterparts([doc('invoice', 'F-2', '2026-12-10'), doc('receipt', 'OTP-1', '2026-12-01'), doc('register', 'R-1', '2026-12-14'), doc('receipt', 'OTP-3', '2026-12-15')], '2026-12-18', 7);
  assert.deepEqual(
    rows.map((r) => [r.check, r.number, r.days]),
    [
      ['missing_invoice', 'OTP-1', 17],
      ['missing_receipt', 'F-2', 8],
    ]
  );
  assert.equal(missingCounterparts([doc('register', 'R-1', '2026-12-14')], '2026-12-18', 0).length, 1);
  assert.ok(rows.every((r) => r.sources.length > 0));
  assert.equal(toRsdNumber(rows[1]!.amount!), 100);
});
