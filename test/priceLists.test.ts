import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

import { loadCases, loadMaster, loadPurchases, matchInputOf } from '../src/data/load.js';
import { blockingFailures, DEFAULT_POLICY, matchInvoice, type MatchInput, type Policy } from '../packages/domain/src/ap.js';
import { Decimal, minor, toMinor, toRsdNumber } from '../packages/domain/src/money.js';
import { priceLinesOn, validOn, withinTolerance, type PriceListLine } from '../packages/domain/src/priceLists.js';
import { idealInvoice, idealNote } from './ideal.js';

const POLICY: Policy = { ...DEFAULT_POLICY, approvalLimitRsd: toMinor(50_000) };
const row = (id: string) => ({ locator: { kind: 'row' as const, table: 'price_list_line', id, version: 1 } });
const line = (id: string, validFrom: string, validTo: string | null, price: number, vatRate = 20): PriceListLine => ({
  supplierCode: 'OPT-CC-025',
  price: new Decimal(price),
  vatRate,
  source: row(id),
  validFrom,
  validTo,
});
const picked = (lines: PriceListLine[], day: string) => priceLinesOn(lines, day).map((l) => l.source.locator.kind === 'row' && l.source.locator.id);

test('validity: valid_from and valid_to are inclusive, a missing valid_to is open', () => {
  const closed = { validFrom: '2026-11-01', validTo: '2026-11-30' };
  assert.equal(validOn(closed, '2026-10-31'), false);
  assert.equal(validOn(closed, '2026-11-01'), true);
  assert.equal(validOn(closed, '2026-11-30'), true);
  assert.equal(validOn(closed, '2026-12-01'), false);
  assert.equal(validOn({ validFrom: '2026-11-01', validTo: null }, '2099-12-31'), true);
  assert.equal(validOn({ validFrom: '2026-11-01', validTo: '2026-11-01' }, '2026-11-01'), true); // a one-day line
});

test('a price change effective on the 15th applies from the 15th and not before', () => {
  const lines = [line('old', '2026-11-01', '2026-11-14', 72), line('new', '2026-11-15', null, 76)];
  assert.deepEqual(picked(lines, '2026-10-31'), []);
  assert.deepEqual(picked(lines, '2026-11-14'), ['old']);
  assert.deepEqual(picked(lines, '2026-11-15'), ['new']);
  assert.deepEqual(picked(lines, '2027-03-01'), ['new']);
});

test('overlapping lines: the one that starts latest wins; a same-day conflict has no agreed price', () => {
  assert.deepEqual(picked([line('a', '2026-11-01', null, 72), line('b', '2026-11-10', null, 74)], '2026-11-12'), ['b']);
  assert.deepEqual(picked([line('b', '2026-11-10', null, 74), line('a', '2026-11-01', null, 72)], '2026-11-12'), ['b']);
  assert.deepEqual(picked([line('a', '2026-11-10', null, 72), line('b', '2026-11-10', null, 74)], '2026-11-12'), []);
  assert.deepEqual(picked([line('a', '2026-11-10', null, 72), line('b', '2026-11-10', null, 72, 10)], '2026-11-12'), []);
  assert.deepEqual(picked([line('a', '2026-11-10', null, 72), line('b', '2026-11-10', null, 72)], '2026-11-12'), ['a']);
  // a later line resolves an earlier conflict
  assert.deepEqual(picked([line('a', '2026-11-10', null, 72), line('b', '2026-11-10', null, 74), line('c', '2026-11-11', null, 75)], '2026-11-12'), ['c']);
});

test('price tolerance: an amount in para or a percentage; the same price always passes', () => {
  const agreed = new Decimal('72.00');
  assert.equal(withinTolerance(agreed, new Decimal('72.00'), { para: minor(0n) }), true);
  assert.equal(withinTolerance(agreed, new Decimal('72.01'), { para: minor(1n) }), false);
  assert.equal(withinTolerance(agreed, new Decimal('72.004'), { para: minor(1n) }), true);
  assert.equal(withinTolerance(agreed, new Decimal('72.50'), { para: minor(51n) }), true);
  assert.equal(withinTolerance(agreed, new Decimal('73.44'), { pct: 2 }), true); // exactly 2 %
  assert.equal(withinTolerance(agreed, new Decimal('73.45'), { pct: 2 }), false);
  assert.equal(withinTolerance(agreed, new Decimal('70.56'), { pct: 2 }), true);
  assert.equal(withinTolerance(new Decimal(0), new Decimal('0.01'), { pct: 50 }), false);
});

// Case 04 (F-OPT-2026-0931, Coca-Cola overcharged) with its register lines as
// a price list valid on the delivery date.
function case04(): MatchInput {
  const c = loadCases(readdirSync(new URL('../data/text/', import.meta.url))).find((x) => x.id === '04')!;
  c.invoice = idealInvoice(c.invoiceText);
  c.note = idealNote(c.noteText);
  const fromRegister = matchInputOf(c, loadPurchases(), loadMaster());
  const listed: PriceListLine[] = fromRegister.priceLines.map((p, i) => ({ supplierCode: p.supplierCode, price: p.price, vatRate: p.vatRate, source: row(`l${i}`), validFrom: '2026-10-01', validTo: null }));
  return {
    ...fromRegister,
    priceLines: priceLinesOn(listed, c.note.deliveryDate.value),
    priceSource: 'price_list',
    registerRef: { locator: { kind: 'row', table: 'price_list_line', id: '' } },
    policy: POLICY,
  };
}
const failed = (input: MatchInput) => blockingFailures({ checks: matchInvoice(input) }).map((x) => [x.name, toRsdNumber(x.impactRsd)]);

test('price-list lines give the same holds as the register, without the register-only delivery_date check', () => {
  const input = case04();
  assert.deepEqual(failed(input), [['price OPT-CC-025', 806.4]]);
  const checks = matchInvoice(input);
  assert.equal(checks.find((x) => x.name === 'delivery_date'), undefined);
  assert.match(checks.find((x) => x.name === 'in_purchase_register')!.detail, /agreed lines for F-OPT-2026-0931 in the price list valid on 2026-11-26/);
  assert.ok(checks.filter((x) => x.name.startsWith('price ')).every((x) => x.sources.some((s) => s.locator.kind === 'row' && s.locator.table === 'price_list_line')));
});

test('an invoice line with no valid price-list line is no_agreed_price, blocking', () => {
  const input = case04();
  const without = { ...input, priceLines: input.priceLines.filter((p) => p.supplierCode !== 'OPT-FA-025') };
  const check = matchInvoice(without).find((x) => x.name === 'no_agreed_price OPT-FA-025')!;
  assert.equal(check.ok, false);
  assert.equal(check.blocking, true);
  assert.match(check.detail, /no agreed price in the price list valid on 2026-11-26/);
  const none = matchInvoice({ ...input, priceLines: [] });
  assert.equal(none.find((x) => x.name === 'in_purchase_register')!.ok, false);
});

test('within tolerance the price check passes and shows the difference; a line override wins over the policy', () => {
  const input = case04();
  const lenient = { ...input, priceLines: input.priceLines.map((p) => (p.supplierCode === 'OPT-CC-025' ? { ...p, tolerance: { pct: 50 } } : p)) };
  assert.deepEqual(failed(lenient), []);
  const info = matchInvoice(lenient).find((x) => x.name === 'price_tolerance OPT-CC-025')!;
  assert.deepEqual([info.ok, info.blocking, toRsdNumber(info.impactRsd)], [true, false, 0]);
  assert.match(info.detail, /agreed 72,00 .*within tolerance/);

  // a company-wide percentage, overridden by a strict line
  const company = { ...input, policy: { ...POLICY, priceTolerance: { pct: 50 } } };
  assert.deepEqual(failed(company), []);
  const strict = { ...company, priceLines: input.priceLines.map((p) => (p.supplierCode === 'OPT-CC-025' ? { ...p, tolerance: { para: minor(1n) } } : p)) };
  assert.deepEqual(failed(strict), [['price OPT-CC-025', 806.4]]);
});
