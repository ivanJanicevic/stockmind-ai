import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { loadCases, loadMaster, loadPurchases, matchInputOf } from '../src/data/load.js';
import { blockingFailures, decide, DEFAULT_POLICY, matchInvoice, missingDocuments, type ApCase, type Policy } from '../packages/domain/src/ap.js';
import { toMinor, toRsdNumber } from '../packages/domain/src/money.js';
import { idealInvoice, idealNote } from './ideal.js';
import { pdfText } from '../packages/domain/src/pdf.js';

const purchases = loadPurchases();
const master = loadMaster();
const POLICY: Policy = { ...DEFAULT_POLICY, approvalLimitRsd: toMinor(50_000) };
const match = (c: ApCase) => matchInvoice({ ...matchInputOf(c, purchases, master), policy: POLICY });

// What the runtime does once both clerks answered correctly.
function runDesk(): Map<string, ApCase> {
  const cases = loadCases(readdirSync(new URL('../data/text/', import.meta.url)));
  for (const c of cases) {
    c.invoice = idealInvoice(c.invoiceText);
    c.note = idealNote(c.noteText);
    c.checks = match(c);
    c.done = true;
  }
  return new Map(cases.map((c) => [c.invoice!.invoiceNumber.value, c]));
}

const failed = (c: ApCase) => blockingFailures(c).map((x) => [x.name, toRsdNumber(x.impactRsd)]);

test('three-way match finds every planted invoice trap', () => {
  const desk = runDesk();
  assert.deepEqual(failed(desk.get('F-ZP-2026-01184')!), []);
  assert.deepEqual(failed(desk.get('F-MD-2026-55271')!), [['expired MD-MB-1000', 3744]]);
  assert.deepEqual(failed(desk.get('F-OPT-2026-0931')!), [['price OPT-CC-025', 806.4]]);
  assert.deepEqual(failed(desk.get('F-ZP-2026-01197')!), [['quantity ZP-ESP-1000', 5880]]);
  assert.deepEqual(failed(desk.get('F-MD-2026-55302')!), []);
  assert.deepEqual(failed(desk.get('F-OPT-2026-0988')!), [['quantity OPT-SP-025', 2016]]);
  assert.deepEqual(failed(desk.get('F-HS-2026-0412')!), [['quantity HS-JL-050', 2880]]);
});

test('short expiry is a warning, not a hold', () => {
  const c = runDesk().get('F-MD-2026-55271')!;
  const warning = c.checks.find((x) => x.name === 'short_expiry MD-SL-0500')!;
  assert.equal(warning.blocking, false);
  assert.match(warning.detail, /3 days after delivery/);
});

test('payment decisions and human approval', () => {
  const desk = runDesk();
  const decisions = Object.fromEntries([...desk].map(([no, c]) => [no, decide(c, POLICY)]));
  assert.deepEqual(decisions, {
    'F-ZP-2026-01184': 'needs_approval',
    'F-MD-2026-55271': 'held',
    'F-OPT-2026-0931': 'held',
    'F-ZP-2026-01197': 'held',
    'F-MD-2026-55302': 'ready',
    'F-OPT-2026-0988': 'held',
    'F-HS-2026-0412': 'held',
  });
  const approvals = ['F-ZP-2026-01184', 'F-ZP-2026-01197'];
  assert.equal(decide(desk.get('F-ZP-2026-01184')!, POLICY, approvals), 'approved');
  assert.equal(decide(desk.get('F-ZP-2026-01197')!, POLICY, approvals), 'held'); // approval can't override a hold
});

test('a wrong bank account or unknown supplier holds the invoice', () => {
  const c = runDesk().get('F-MD-2026-55302')!;
  c.invoice = { ...c.invoice!, supplierAccount: { value: '000-0000000000099-92', quote: 'Tekući račun: 000-0000000000003-89' } };
  assert.ok(failed({ ...c, checks: match(c) }).some(([name]) => name === 'bank_account'));
});

test('review fixes: wrong delivery date or due date holds the invoice', () => {
  const c = runDesk().get('F-MD-2026-55271')!;
  c.note = { ...c.note!, deliveryDate: { value: '2026-11-20', quote: '20.11.2026' } };
  assert.ok(failed({ ...c, checks: match(c) }).some(([name]) => name === 'delivery_date'));
  const d = runDesk().get('F-MD-2026-55302')!;
  d.invoice = { ...d.invoice!, dueDate: { value: '2026-11-01', quote: '01.11.2026' } };
  assert.ok(failed({ ...d, checks: match(d) }).some(([name]) => name === 'due_date'));
});

test('register invoices without a document are reported, not paid', () => {
  const cases = [...runDesk().values()];
  assert.deepEqual(
    missingDocuments(purchases, cases.map((c) => c.invoice!.invoiceNumber.value)).map((m) => [m.invoiceNo, toRsdNumber(m.totalInclVat)]),
    [['R-47/2026', 8668], ['F-ZP-2026-01262', 44040], ['F-MD-2026-55390', 15523.2]]
  );
});

test('a case whose Invoice Clerk failed has its document, so it is not reported missing', () => {
  const cases = [...runDesk().values()];
  const unread = cases.find((c) => c.invoice!.invoiceNumber.value === 'F-OPT-2026-0931')!;
  delete unread.invoice;
  const read = cases.filter((c) => c.invoice).map((c) => c.invoice!.invoiceNumber.value);
  const missing = (texts: string[]) => missingDocuments(purchases, read, texts).map((m) => [m.invoiceNo, toRsdNumber(m.totalInclVat)]);
  assert.deepEqual(missing([unread.invoiceText]), [['R-47/2026', 8668], ['F-ZP-2026-01262', 44040], ['F-MD-2026-55390', 15523.2]]);
  assert.deepEqual(missing([]).map(([no]) => no), ['R-47/2026', 'F-OPT-2026-0931', 'F-ZP-2026-01262', 'F-MD-2026-55390']); // without the text it would be
});

// A held invoice replaced by the supplier's corrected invoice (see submitCorrection).
function corrected(pdfText: string): ApCase {
  const c = runDesk().get('F-OPT-2026-0988')!;
  c.history = [{ version: 1, invoiceNo: 'F-OPT-2026-0988', supplier: c.invoice!.supplierName.value, invoicePdf: c.invoicePdf, decision: 'held', problems: [], atStakeRsd: toMinor(2016) }];
  c.corrects = { invoiceNo: 'F-OPT-2026-0988', pib: c.invoice!.supplierPib.value };
  Object.assign(c, { version: 2, invoiceText: pdfText, invoiceRef: 'uploads/07-v2.txt', invoice: idealInvoice(pdfText) });
  c.checks = match(c);
  return c;
}
const correctedText = () => pdfText(readFileSync(new URL('../data/korekcije/faktura-07-sokovi-dopuna-korekcija.pdf', import.meta.url)));

test('a corrected invoice is matched against the same delivery note and the original agreed prices', () => {
  const c = corrected(correctedText());
  assert.deepEqual(failed(c), []);
  assert.equal(decide(c, POLICY), 'ready');
  assert.match(c.checks.find((x) => x.name === 'in_purchase_register')!.detail, /agreed lines for F-OPT-2026-0988/);
});

test('a "correction" that is the original again stays held; one that does not name the original is fine', () => {
  const original = runDesk().get('F-OPT-2026-0988')!.invoiceText;
  assert.deepEqual(failed(corrected(original)).map(([name]) => name), ['quantity OPT-SP-025']);
  const unnamed = corrected(correctedText().replace(/^Korigovani račun.*\n/m, ''));
  assert.deepEqual(failed(unnamed), []);
  assert.equal(decide(unnamed, POLICY), 'ready');
});
