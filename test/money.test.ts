import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  absMinor,
  Decimal,
  documentTotal,
  formatMinor,
  lineTotal,
  minor,
  moneyJson,
  parseRsd,
  sumMinor,
  toMinor,
  VAT_ROUNDING_DEFAULT,
  withVat,
  type PricedLine,
  type VatRounding,
} from '../packages/domain/src/money.js';

// Small seeded PRNG (mulberry32): a failing case can be replayed from its seed.
function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RATES = [0, 10, 20];

// 1–12 lines; quantities with up to 3 decimals (0,5 l, 1,25 kg), unit prices with up to 4.
function randomLines(next: () => number): PricedLine[] {
  return Array.from({ length: 1 + Math.floor(next() * 12) }, () => ({
    quantity: new Decimal(Math.floor(next() * 200_000)).dividedBy(1000),
    unitPrice: new Decimal(Math.floor(next() * 50_000_000)).dividedBy(10_000),
    vatRate: RATES[Math.floor(next() * RATES.length)]!,
  }));
}

test('property: under the default rule (per line, half-up) the line totals add up to the document total', () => {
  const next = rng(2026);
  for (let i = 0; i < 500; i++) {
    const lines = randomLines(next);
    const totals = lines.map((l) => lineTotal(l, VAT_ROUNDING_DEFAULT));
    assert.equal(documentTotal(lines, VAT_ROUNDING_DEFAULT), sumMinor(totals), `case ${i}`);
    lines.forEach((l, j) => {
      // Each line total is qty × unit price × (1 + rate), in para, off by at most half a para.
      const exactPara = l.quantity.times(l.unitPrice).times(new Decimal(l.vatRate).dividedBy(100).plus(1)).times(100);
      assert.ok(exactPara.minus(totals[j]!.toString()).abs().lte(0.5), `case ${i}, line ${j}`);
    });
  }
});

test('property: per-document rounding differs from per-line only by rounding', () => {
  const next = rng(24);
  const perDocument: VatRounding = { scope: 'document', mode: 'half-up' };
  for (let i = 0; i < 500; i++) {
    const lines = randomLines(next);
    const diff = absMinor(minor(documentTotal(lines, perDocument) - documentTotal(lines, VAT_ROUNDING_DEFAULT)));
    assert.ok(diff <= BigInt(lines.length), `case ${i}: ${diff} para`);
  }
});

test('VAT rounding: half-up by default, half-even when configured', () => {
  assert.equal(withVat(new Decimal('10.125'), 0), 1013n);
  assert.equal(withVat(new Decimal('10.125'), 0, 'half-even'), 1012n);
  assert.equal(withVat(new Decimal(672), 20), toMinor(806.4));
});

test('amounts are exact para, print in sr-RS format and serialise as RSD numbers', () => {
  assert.equal(parseRsd('9.240,00'), 924000n);
  assert.equal(formatMinor(parseRsd('9.240,00')), '9.240,00');
  assert.equal(formatMinor(toMinor(-16998.72)), '-16.998,72');
  assert.equal(sumMinor([toMinor(0.1), toMinor(0.2)]), toMinor(0.3));
  assert.throws(() => parseRsd('1,005'), /whole para/);
  assert.equal(moneyJson({ amount: toMinor(806.4), quantity: new Decimal('0.25') }), '{"amount":806.4,"quantity":0.25}');
});
