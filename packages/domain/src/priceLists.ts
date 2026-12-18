// Agreed prices (E07-T3). The price checks of the three-way match compare
// each invoice line with the agreed price of its supplier code: the price-list
// line valid on the delivery date, or, for a supplier with no price list yet,
// the invoice's lines in the purchase register (the prototype's source).

import { toMinor, type Decimal, type Minor } from './money.js';
import type { SourceRef } from './sources.js';

// How far an invoiced unit price may be from the agreed one: an absolute
// amount (a difference is flagged when it rounds to at least `para`) or a
// percentage of the agreed price (a difference up to `pct` % passes). The
// same shape as the company's Policy.priceTolerance.
export type PriceTolerance = { para: Minor } | { pct: number };

// One agreed price as the match uses it.
export interface PriceLine {
  supplierCode: string;
  price: Decimal; // excl. VAT, per supplier unit
  vatRate: number;
  source: SourceRef; // the price_list_line row and version, or the register row
  // Register lines only: the receipt date the register recorded, cross-checked
  // against the delivery note (the delivery_date check).
  date?: string;
  tolerance?: PriceTolerance; // a line-level override of the policy's tolerance
}

// A stored price-list line with its validity (inclusive; validTo null = open),
// already narrowed to its price list's validity.
export interface PriceListLine extends Omit<PriceLine, 'date'> {
  validFrom: string;
  validTo: string | null;
}

export const validOn = (r: { validFrom: string; validTo: string | null }, day: string) => r.validFrom <= day && (r.validTo === null || day <= r.validTo);

// The line valid on `day` for each supplier code, in the order the codes first
// appear. `day` is the delivery date of the confirmed receipt (the invoice date
// when there is no receipt). When lines overlap, the one that starts latest
// wins; two lines starting the same day with a different price or VAT rate are
// ambiguous, so the code gets no agreed price (no_agreed_price holds the
// invoice until someone fixes the price list).
export function priceLinesOn(lines: readonly PriceListLine[], day: string): PriceLine[] {
  const best = new Map<string, { line: PriceListLine; ambiguous: boolean }>();
  for (const l of lines) {
    if (!validOn(l, day)) continue;
    const b = best.get(l.supplierCode);
    if (!b || l.validFrom > b.line.validFrom) best.set(l.supplierCode, { line: l, ambiguous: false });
    else if (l.validFrom === b.line.validFrom && (!l.price.eq(b.line.price) || l.vatRate !== b.line.vatRate)) b.ambiguous = true;
  }
  return [...best.values()].filter((b) => !b.ambiguous).map(({ line: { validFrom: _from, validTo: _to, ...line } }) => line);
}

// Whether an invoiced unit price is within the tolerance of the agreed one.
// The same price always is.
export function withinTolerance(agreed: Decimal, invoiced: Decimal, tolerance: PriceTolerance): boolean {
  const diff = invoiced.minus(agreed).abs();
  if (diff.isZero()) return true;
  return 'para' in tolerance ? toMinor(diff) < tolerance.para : diff.times(100).lte(agreed.times(tolerance.pct));
}
