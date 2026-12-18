// Money and quantity types (ADR 004). Amounts are whole para (1 RSD = 100
// para) in a branded bigint that carries its currency code; quantities and
// unit prices, which can have more than 2 decimals, are decimal.js Decimals.
// JS numbers appear only at the edges: agent JSON, the dashboard and tests.

import { Decimal as DecimalBase } from 'decimal.js';

import { refsAsText } from './sources.js';

// One configured Decimal for the whole domain: 34 significant digits for
// intermediate results (e.g. gross ÷ (1 + VAT)) and half-up rounding.
export const Decimal = DecimalBase.clone({ precision: 34, rounding: DecimalBase.ROUND_HALF_UP });
export type Decimal = DecimalBase;
export type DecimalValue = DecimalBase.Value;

export type Currency = 'RSD';
declare const currency: unique symbol;
// An amount in minor units (para for RSD). The currency code is part of the
// type, so amounts in different currencies can't be mixed by accident.
export type Minor<C extends Currency = 'RSD'> = bigint & { readonly [currency]: C };

export const minor = (para: bigint): Minor => para as Minor;
export const ZERO: Minor = minor(0n);

export type Rounding = 'half-up' | 'half-even';
const MODE = { 'half-up': Decimal.ROUND_HALF_UP, 'half-even': Decimal.ROUND_HALF_EVEN } as const;

// An exact RSD amount rounded to whole para. Every rounding point in the domain
// goes through here.
export function toMinor(rsd: DecimalValue, rounding: Rounding = 'half-up'): Minor {
  return minor(BigInt(new Decimal(rsd).times(100).toDecimalPlaces(0, MODE[rounding]).toFixed(0)));
}

// An amount that must already be whole para (printed or recorded amounts).
export function exactMinor(rsd: DecimalValue): Minor {
  const d = new Decimal(rsd);
  if (!d.isFinite() || d.decimalPlaces() > 2) throw new Error(`${d.toString()} is not an amount in whole para`);
  return toMinor(d);
}

export const toDecimal = (m: Minor): Decimal => new Decimal(m.toString()).dividedBy(100);
// RSD as a JS number: only at the edges (JSON for agents and the dashboard, tests).
export const toRsdNumber = (m: Minor): number => Number(m) / 100;

export function sumMinor(amounts: Iterable<Minor>): Minor {
  let sum = 0n;
  for (const a of amounts) sum += a;
  return minor(sum);
}
export const absMinor = (m: Minor): Minor => minor(m < 0n ? -m : m);

// sr-RS number as printed on Serbian documents: "9.240,00", "0,25", "1.200".
export function formatSr(value: DecimalValue, minDecimals: number, maxDecimals: number): string {
  const d = new Decimal(value).toDecimalPlaces(maxDecimals, Decimal.ROUND_HALF_UP);
  const [int = '0', frac = ''] = d.abs().toFixed(maxDecimals).split('.');
  const decimals = frac.replace(/0+$/, '').padEnd(minDecimals, '0');
  return `${d.isNegative() && !d.isZero() ? '-' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}${decimals ? `,${decimals}` : ''}`;
}
export const formatMinor = (m: Minor) => formatSr(toDecimal(m), 2, 2);

// Serbian number format: "1.428,00", "2450,00", "0,25".
export const parseSrDecimal = (s: string): Decimal => new Decimal(s.trim().replace(/\./g, '').replace(',', '.'));
// A Serbian-formatted amount, exact to the para.
export const parseRsd = (s: string): Minor => exactMinor(parseSrDecimal(s));

// JSON for agents and the dashboard: amounts as RSD numbers (9240, 806.4),
// decimals as numbers and sources as formatRef strings, the same text as
// before ADR 004 and SourceRef, so prompts and the figure guard
// (allowedFigures) are unchanged.
export function moneyJson(value: unknown, space?: number): string {
  return JSON.stringify(
    value,
    function (this: Record<string, unknown>, key: string, v: unknown) {
      const raw = this[key];
      if (Decimal.isDecimal(raw)) return raw.toNumber();
      return typeof v === 'bigint' ? toRsdNumber(v as Minor) : refsAsText(key, v);
    },
    space
  );
}

// ---------------------------------------------------------------------------
// VAT rounding rule: the one place it is defined.
//
// OPEN QUESTION OQ-24 (not verified): how the Serbian SEF UBL profile rounds
// VAT, per line or per VAT-category total, half-up or half-even. Until it is
// answered the default is per line, half-up, and the rule is a policy value
// (`Policy.vatRounding`) so a company can change it without code changes.
//   scope 'line':     every line total = round(qty × unit price × (1 + rate));
//                     document total = Σ line totals.
//   scope 'document': per VAT rate, round(Σ qty × unit price × (1 + rate));
//                     document total = Σ over rates.

export interface VatRounding {
  scope: 'line' | 'document';
  mode: Rounding;
}
export const VAT_ROUNDING_DEFAULT: VatRounding = { scope: 'line', mode: 'half-up' };

// Gross amount of a net amount: net × (1 + rate %), rounded to para.
export const withVat = (net: DecimalValue, vatRatePct: number, mode: Rounding = VAT_ROUNDING_DEFAULT.mode): Minor =>
  toMinor(new Decimal(net).times(new Decimal(vatRatePct).dividedBy(100).plus(1)), mode);

// Net (excl. VAT) of a gross amount or price, unrounded: gross ÷ (1 + rate %).
export const netOf = (gross: Minor | Decimal, vatRatePct: number): Decimal =>
  (typeof gross === 'bigint' ? toDecimal(gross) : gross).dividedBy(new Decimal(vatRatePct).dividedBy(100).plus(1));

export interface PricedLine {
  quantity: Decimal;
  unitPrice: Decimal; // excl. VAT
  vatRate: number; // %
}

// Line total incl. VAT, rounded once per line.
export const lineTotal = (l: PricedLine, rule: VatRounding = VAT_ROUNDING_DEFAULT): Minor => withVat(l.quantity.times(l.unitPrice), l.vatRate, rule.mode);

// Document total incl. VAT under the rule.
export function documentTotal(lines: readonly PricedLine[], rule: VatRounding = VAT_ROUNDING_DEFAULT): Minor {
  if (rule.scope === 'line') return sumMinor(lines.map((l) => lineTotal(l, rule)));
  const netByRate = new Map<number, Decimal>();
  for (const l of lines) netByRate.set(l.vatRate, (netByRate.get(l.vatRate) ?? new Decimal(0)).plus(l.quantity.times(l.unitPrice)));
  return sumMinor([...netByRate].map(([rate, net]) => withVat(net, rate, rule.mode)));
}

// Percentages, ratios and quantity estimates (not money): 2 decimals, half-up.
export const round2 = (n: DecimalValue): number => new Decimal(n).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
