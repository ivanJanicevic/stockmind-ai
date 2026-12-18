// Items, supplier items and unit conversion (E07-T4).
//
// One internal item has three units:
//   supplier  the unit a supplier sells it in (supplier_item.unit), per supplier;
//   stock     the item's own unit, as received and counted (item.unit);
//   recipe    the unit recipes use (item.recipe_unit).
// supplier_item.conversion_factor = stock units per supplier unit, and
// item.recipe_factor = recipe units per stock unit. Example: beans bought as
// "kom" (a 1 kg pack, factor 1), counted in "kom", used in recipes in "g"
// (recipe factor 1000).
//
// Mapping a supplier's line to an item: an exact supplier code seen before is
// the same item, automatically. A line without a known code may match a known
// supplier item by name and unit; that is only a candidate and a person
// confirms it.

import { Decimal } from './money.js';
import { squash } from './parsing.js';

export type UnitRole = 'supplier' | 'stock' | 'recipe';

export interface ItemUnits {
  unit: string; // stock unit
  recipeUnit: string;
  recipeFactor: Decimal; // recipe units per stock unit
}

export interface SupplierUnits {
  unit: string; // the supplier's purchase unit
  factor: Decimal; // stock units per supplier unit
}

// Stock units in one unit of `role`, as a fraction, so a conversion divides
// once at the end: supplier → recipe is exact, only the way back may round
// (at the 34 significant digits of the domain Decimal).
function perStock(role: UnitRole, item: ItemUnits, supplier: SupplierUnits | undefined): [Decimal, Decimal] {
  switch (role) {
    case 'stock':
      return [new Decimal(1), new Decimal(1)];
    case 'recipe':
      return [new Decimal(1), positive(item.recipeFactor, 'recipe factor')];
    case 'supplier':
      if (!supplier) throw new Error('converting a supplier unit needs the supplier item');
      return [positive(supplier.factor, 'supplier factor'), new Decimal(1)];
  }
}

function positive(factor: Decimal, what: string): Decimal {
  if (!factor.isFinite() || factor.lte(0)) throw new Error(`${what} must be a positive number, got ${factor.toString()}`);
  return factor;
}

// qty in the `from` unit → the same amount in the `to` unit.
export function convertQty(qty: Decimal, from: UnitRole, to: UnitRole, item: ItemUnits, supplier?: SupplierUnits): Decimal {
  const [fromNum, fromDen] = perStock(from, item, supplier);
  const [toNum, toDen] = perStock(to, item, supplier);
  return qty.times(fromNum).times(toDen).dividedBy(fromDen.times(toNum));
}

// Printed units differ in case, spacing and a trailing dot: "KOM", "kom.", " kom".
export const sameUnit = (a: string, b: string) => normalUnit(a) === normalUnit(b);
const normalUnit = (u: string) => squash(u).toLowerCase().replace(/\.$/, '');

// Names compared for the name + unit fallback: case, spacing, dashes and quotes.
const normalName = (n: string) => squash(n).toLowerCase();

// A supplier item already on file for one supplier.
export interface KnownSupplierItem {
  id: string;
  itemId: string;
  code: string;
  name: string;
  unit: string;
}

// A line as the supplier printed it; code '' when none is printed.
export interface SupplierLine {
  code: string;
  name: string;
  unit: string;
}

export type LineMapping =
  | { kind: 'mapped'; supplierItemId: string; itemId: string } // exact code seen before: applied automatically
  | { kind: 'candidate'; supplierItemId: string; itemId: string } // same name and unit: a person confirms
  | { kind: 'unmapped' };

// `known` holds the supplier items of the line's own supplier only.
export function mapLine(line: SupplierLine, known: readonly KnownSupplierItem[]): LineMapping {
  const code = line.code.trim();
  if (code !== '') {
    const exact = known.find((k) => k.code.trim() === code);
    if (exact) return { kind: 'mapped', supplierItemId: exact.id, itemId: exact.itemId };
  }
  const byName = known.filter((k) => normalName(k.name) === normalName(line.name) && sameUnit(k.unit, line.unit));
  const items = new Set(byName.map((k) => k.itemId));
  if (byName.length && items.size === 1) return { kind: 'candidate', supplierItemId: byName[0]!.id, itemId: byName[0]!.itemId };
  return { kind: 'unmapped' };
}
