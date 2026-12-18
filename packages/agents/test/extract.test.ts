import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Decimal, toMinor } from '../../domain/src/money.js';
import { extractInvoice, extractNote } from '../src/index.js';

const INVOICE = `Osvežavajuća Pića Trade d.o.o.
PIB: 100000050
Tekući račun: 000-0000000000004-00
Račun broj: R-2026-1
Datum izdavanja: 26.11.2026
Rok plaćanja: 11.12.2026
Po otpremnici br. OPT-2026-11-0931
1. OPT-CC-025 Coca-Cola 0,25 l staklo 96 kom 79,00 0% 20 9.100,80
Za uplatu RSD: 9.100,80`;

const NOTE = `PIB: 100000050
OTPREMNICA br. OPT-2026-11-0931
Datum otpremnice: 26.11.2026
1 OPT-CC-025 Coca-Cola 0,25 l staklo kom 96 30.06.2027 4 gajbe x 24`;

const invoiceAnswer = {
  invoiceNumber: { value: 'R-2026-1', quote: 'Račun broj: R-2026-1' },
  supplierName: { value: 'Osvežavajuća Pića Trade d.o.o.', quote: 'Osvežavajuća Pića Trade d.o.o.' },
  supplierPib: { value: '100000050', quote: 'PIB: 100000050' },
  supplierAccount: { value: '000-0000000000004-00', quote: 'Tekući račun: 000-0000000000004-00' },
  issueDate: { value: '2026-11-26', quote: 'Datum izdavanja: 26.11.2026' },
  dueDate: { value: '2026-12-11', quote: 'Rok plaćanja: 11.12.2026' },
  deliveryNote: { value: 'OPT-2026-11-0931', quote: 'Po otpremnici br. OPT-2026-11-0931' },
  totalAmount: { value: 9100.8, quote: 'Za uplatu RSD: 9.100,80' },
  lines: [
    {
      code: 'OPT-CC-025',
      name: 'Coca-Cola 0,25 l staklo',
      quantity: 96,
      unit: 'kom',
      unitPrice: 79,
      vatRate: 20,
      lineTotal: 9100.8,
      quote: '1. OPT-CC-025 Coca-Cola 0,25 l staklo 96 kom 79,00 0% 20 9.100,80',
    },
  ],
};

const noteAnswer = {
  noteNumber: { value: 'OPT-2026-11-0931', quote: 'OTPREMNICA br. OPT-2026-11-0931' },
  supplierPib: { value: '100000050', quote: 'PIB: 100000050' },
  deliveryDate: { value: '2026-11-26', quote: 'Datum otpremnice: 26.11.2026' },
  lines: [
    {
      code: 'OPT-CC-025',
      name: 'Coca-Cola 0,25 l staklo',
      unit: 'kom',
      quantity: 96,
      expiryDate: '2027-06-30',
      quote: '1 OPT-CC-025 Coca-Cola 0,25 l staklo kom 96 30.06.2027 4 gajbe x 24',
    },
  ],
};

// The answers as parsed: quantities and unit prices are Decimals, amounts Minor (para).
const invoiceRead = {
  ...invoiceAnswer,
  totalAmount: { ...invoiceAnswer.totalAmount, value: toMinor(invoiceAnswer.totalAmount.value) },
  lines: invoiceAnswer.lines.map((l) => ({ ...l, quantity: new Decimal(l.quantity), unitPrice: new Decimal(l.unitPrice), lineTotal: toMinor(l.lineTotal) })),
};
const noteRead = { ...noteAnswer, lines: noteAnswer.lines.map((l) => ({ ...l, quantity: new Decimal(l.quantity) })) };

test('extract_invoice renders the clerk prompt and the document', () => {
  const input = { file: 'data/fakture/r1.pdf', text: INVOICE };
  const { system, user } = extractInvoice.render(input);
  assert.match(system, /You are the invoice clerk/);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.equal(user, `<document file="data/fakture/r1.pdf">\n${INVOICE}\n</document>`);
});

test('extract_invoice parses a recorded answer and verifies it', () => {
  const input = { file: 'r1.pdf', text: INVOICE };
  const parsed = extractInvoice.parse('```json\n' + JSON.stringify(invoiceAnswer) + '\n```', input);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, invoiceRead);
  assert.deepEqual(extractInvoice.verify!(parsed.value, input), []);

  const cheaper = { ...parsed.value, lines: parsed.value.lines.map((l) => ({ ...l, unitPrice: new Decimal(72) })) };
  const problems = extractInvoice.verify!(cheaper, input);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /OPT-CC-025 Coca-Cola 0,25 l staklo: read 72,00, which is not printed/);
  assert.equal(extractInvoice.parse('{"lines": []}', input).ok, false);
});

test('extract_note renders the clerk prompt and the document', () => {
  const { system, user } = extractNote.render({ file: 'n1.pdf', text: NOTE });
  assert.match(system, /You are the receiving clerk/);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.equal(user, `<document file="n1.pdf">\n${NOTE}\n</document>`);
});

test('extract_note parses a recorded answer and verifies it', () => {
  const input = { file: 'n1.pdf', text: NOTE };
  const parsed = extractNote.parse(JSON.stringify(noteAnswer), input);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, noteRead);
  assert.deepEqual(extractNote.verify!(parsed.value, input), []);

  const wrongExpiry = { ...parsed.value, lines: parsed.value.lines.map((l) => ({ ...l, expiryDate: '2027-07-30' })) };
  assert.deepEqual(extractNote.verify!(wrongExpiry, input), [
    'OPT-CC-025 Coca-Cola 0,25 l staklo: read expiry 2027-07-30, which is not in the row "1 OPT-CC-025 Coca-Cola 0,25 l staklo kom 96 30.06.2027 4 gajbe x 24"',
  ]);
});
