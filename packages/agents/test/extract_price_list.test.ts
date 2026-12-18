// E07-T6: the price-list clerk's answer is parsed and checked against the
// PDF text by code. Every quote must be a whole line and every value printed
// in its quote; a row that fails is reported, never passed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkPriceList, type PriceListDoc } from '../../domain/src/documents.js';
import { extractPriceList } from '../src/index.js';

const TEXT = `Mlekara Test d.o.o.
CENOVNIK br. C-2027-1
Važi od 01.01.2027
Šifra Naziv JM Cena bez PDV PDV
ML-28-1 Trajno mleko 2,8% 1 l kom 98,00 20%
ML-JG-180 Jogurt 1,5% 180 g kom 1.250,50 20%
ML-PV-400 Pavlaka 20% 400 g kom 12,345 10%`;
const input = { file: 'cenovnik.pdf', text: TEXT };

const MILK = 'ML-28-1 Trajno mleko 2,8% 1 l kom 98,00 20%';
const YOGURT = 'ML-JG-180 Jogurt 1,5% 180 g kom 1.250,50 20%';
const CREAM = 'ML-PV-400 Pavlaka 20% 400 g kom 12,345 10%';
const FROM = { value: '2027-01-01', quote: 'Važi od 01.01.2027' };

type RawRow = Record<string, { value: string | number; quote: string }>;
const row = (quote: string, code: string, name: string, price: number, vatRate: number, over: Partial<RawRow> = {}): RawRow => ({
  code: { value: code, quote },
  name: { value: name, quote },
  unit: { value: 'kom', quote },
  price: { value: price, quote },
  vatRate: { value: vatRate, quote },
  validFrom: FROM,
  ...over,
});
const GOOD = [row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20), row(YOGURT, 'ML-JG-180', 'Jogurt 1,5% 180 g', 1250.5, 20), row(CREAM, 'ML-PV-400', 'Pavlaka 20% 400 g', 12.345, 10)];

const parse = (rows: unknown[]): PriceListDoc => {
  const parsed = extractPriceList.parse(JSON.stringify({ rows }), input);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.value;
};
const problemsOf = (r: RawRow) => checkPriceList(parse([r]), TEXT)[0]!.problems;

test('extract_price_list renders a prompt with INPUT, TASK, OUTPUT and RULES around the document', () => {
  const { system, user } = extractPriceList.render(input);
  for (const part of ['INPUT', 'TASK', 'OUTPUT', 'RULES']) assert.ok(system.includes(part), part);
  assert.ok(user.startsWith('<document file="cenovnik.pdf">\nMlekara Test d.o.o.'));
});

test('a good answer verifies, each row on its text line, with prices as printed', () => {
  const parsed = extractPriceList.parse(`\`\`\`json\n${JSON.stringify({ rows: GOOD })}\n\`\`\``, input);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(extractPriceList.verify!(parsed.value, input), []);
  const checked = checkPriceList(parsed.value, TEXT);
  assert.deepEqual(
    checked.map((r) => [r.code.value, r.price.value.toFixed(), r.vatRate.value, r.unit.value, r.validFrom.value, r.line]),
    [
      ['ML-28-1', '98', 20, 'kom', '2027-01-01', 5],
      ['ML-JG-180', '1250.5', 20, 'kom', '2027-01-01', 6],
      ['ML-PV-400', '12.345', 10, 'kom', '2027-01-01', 7],
    ]
  );
});

test('no unit and no valid-from date may be read as "" with an empty quote', () => {
  assert.deepEqual(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { unit: { value: '', quote: '' }, validFrom: { value: '', quote: '' } })), []);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { validFrom: { value: '', quote: 'Važi od 01.01.2027' } })).join(), /no valid-from date was read, but one is quoted/);
});

test('a quote that is not a whole line of the text is rejected', () => {
  const short = 'ML-28-1 Trajno mleko 2,8% 1 l kom 98,00';
  assert.match(problemsOf(row(short, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20)).join(), /the code quote is not a whole line/);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { validFrom: { value: '2027-01-01', quote: '01.01.2027' } })).join(), /valid-from date quote is not a whole line/);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { price: { value: 98, quote: '' } })).join(), /price quote is not a whole line/);
});

test('a value that is not printed in its quote is rejected', () => {
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98.5, 20)).join(), /read price 98,50, which is not printed/);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 10)).join(), /read VAT rate 10%, which is not printed/);
  assert.match(problemsOf(row(MILK, 'ML-28-2', 'Trajno mleko 2,8% 1 l', 98, 20)).join(), /read code ML-28-2, which is not printed/);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 3,2% 1 l', 98, 20)).join(), /read name "Trajno mleko 3,2% 1 l"/);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { unit: { value: 'kg', quote: MILK } })).join(), /read unit kg, which is not printed/);
  assert.match(problemsOf(row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { validFrom: { value: '2027-02-01', quote: FROM.quote } })).join(), /read valid-from date 2027-02-01/);
  // A price rounded to cents is not what is printed ("12,345").
  assert.match(problemsOf(row(CREAM, 'ML-PV-400', 'Pavlaka 20% 400 g', 12.35, 10)).join(), /read price 12,35, which is not printed/);
});

test('a price quoted from another row is rejected, even though it is printed there', () => {
  const borrowed = row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 1250.5, 20, { price: { value: 1250.5, quote: YOGURT } });
  assert.deepEqual(problemsOf(borrowed), ['ML-28-1 Trajno mleko 2,8% 1 l: the code, name and price must be quoted from the same row']);
});

test('a code read on two rows marks both', () => {
  const checked = checkPriceList(parse([GOOD[0], row(YOGURT, 'ML-JG-180', 'Jogurt 1,5% 180 g', 1250.5, 20, { code: { value: 'ML-28-1', quote: YOGURT } })]), TEXT);
  assert.ok(checked.every((r) => r.problems.some((p) => /read on more than one row/.test(p))));
});

test('a malformed answer does not parse', () => {
  for (const answer of [
    'no json',
    '{"rows": []}',
    JSON.stringify({ rows: [row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', -98, 20)] }),
    JSON.stringify({ rows: [row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20, { validFrom: { value: '01.01.2027', quote: FROM.quote } })] }),
    JSON.stringify({ rows: [row(MILK, '', 'Trajno mleko 2,8% 1 l', 98, 20)] }),
    JSON.stringify({ rows: [{ ...row(MILK, 'ML-28-1', 'Trajno mleko 2,8% 1 l', 98, 20), price: 98 }] }),
  ]) {
    assert.equal(extractPriceList.parse(answer, input).ok, false, answer);
  }
});
