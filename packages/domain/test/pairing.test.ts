import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { InvoiceDoc } from '../src/documents.js';
import { Decimal, minor } from '../src/money.js';
import { noteRefs, PAIRING_WINDOW_DAYS, rankCandidates, sameNoteRefs, type CandidateReceipt } from '../src/pairing.js';

const d = (v: string | number) => new Decimal(v);
const s = <T>(value: T) => ({ value, quote: '' });

const invoice = (issueDate: string, lines: [code: string, qty: number, price: number][]): InvoiceDoc => ({
  invoiceNumber: s('F-1'),
  supplierName: s('Dobavljač d.o.o.'),
  supplierPib: s('100000029'),
  supplierAccount: s(''),
  issueDate: s(issueDate),
  dueDate: s(issueDate),
  deliveryNote: s(''),
  totalAmount: s(minor(0n)),
  lines: lines.map(([code, qty, price]) => ({ code, name: code, quantity: d(qty), unit: 'kom', unitPrice: d(price), vatRate: 20, lineTotal: minor(0n), quote: '' })),
});

const receipt = (receiptId: string, deliveryDate: string, lines: [code: string, qty: number][]): CandidateReceipt => ({
  receiptId,
  noteNo: `OT-${receiptId}`,
  deliveryDate,
  lines: lines.map(([code, qty]) => ({ code, quantity: d(qty) })),
});

test('noteRefs compacts the cited numbers, splits on , and ; but never on /', () => {
  assert.deepEqual(noteRefs('OT-2026-01184'), ['OT-2026-01184']);
  assert.deepEqual(noteRefs(' ot-2026 01184 '), ['OT-202601184']);
  assert.deepEqual(noteRefs('HSD-11/2026-0412'), ['HSD-11/2026-0412']);
  assert.deepEqual(noteRefs('OT-1, OT-2; ot-1'), ['OT-1', 'OT-2']);
  assert.deepEqual(noteRefs(''), []);
  assert.deepEqual(noteRefs(' , '), []);
});

test('sameNoteRefs: the reference cites exactly the receipts’ numbers, in any order', () => {
  assert.equal(sameNoteRefs('OT-1, OT-2', ['ot-2', 'OT-1']), true);
  assert.equal(sameNoteRefs('OT-1, OT-2', ['OT-1']), false);
  assert.equal(sameNoteRefs('OT-1', ['OT-1', 'OT-2']), false);
  assert.equal(sameNoteRefs('', ['']), false);
});

test('rankCandidates keeps receipts within the window and ranks by item overlap, then amount, then date', () => {
  const inv = invoice('2026-11-26', [
    ['A', 10, 100],
    ['B', 5, 50],
  ]);
  const ranked = rankCandidates(inv, [
    receipt('far', '2026-12-10', [
      ['A', 10],
      ['B', 5],
    ]), // 14 days: out
    receipt('one-code', '2026-11-26', [['A', 10]]),
    receipt('both-short', '2026-11-28', [
      ['A', 2],
      ['B', 5],
    ]),
    receipt('both-exact', '2026-11-30', [
      ['A', 10],
      ['B', 5],
      ['C', 1],
    ]),
  ]);
  assert.deepEqual(
    ranked.map((c) => c.receiptId),
    ['both-exact', 'both-short', 'one-code']
  );
  assert.deepEqual(ranked[0], { receiptId: 'both-exact', noteNo: 'OT-both-exact', deliveryDate: '2026-11-30', daysFromIssue: 4, sharedCodes: 2, invoiceCodes: 2 });
  assert.ok(ranked.every((c) => (c.daysFromIssue ?? 0) <= PAIRING_WINDOW_DAYS));
});

test('rankCandidates without a readable issue date keeps every receipt, with no day distance', () => {
  const ranked = rankCandidates(invoice('', [['A', 1, 1]]), [receipt('r', '2026-01-01', [['A', 1]])]);
  assert.deepEqual(
    ranked.map((c) => [c.receiptId, c.daysFromIssue]),
    [['r', null]]
  );
});
