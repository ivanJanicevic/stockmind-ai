// The café dataset as plain rows (synthetic, RSD). Every row keeps the line
// number of its source file so any number the app reports can be traced back.
// Loading it from files is the caller's job (see src/data/load.ts).

import type { Decimal, Minor } from './money.js';
import type { SourceRef } from './sources.js';

// The fixture files and their row refs. Only code that reads data/ uses them
// (src/data/load.ts, src/index.ts, scripts/seed-demo.ts, tests); domain code
// cites each row's own `source` instead.
export const FILES = {
  sales: 'promet_2026-11-26_do_2026-12-25.csv',
  purchases: 'nabavne_cene.csv',
  costs: 'troskovi.csv',
  products: 'artikli.json',
  recipes: 'normativi.json',
  suppliers: 'dobavljaci.json',
  planning: 'planiranje.json', // synthetic planning parameters (optional)
} as const;

// A row of a fixture file ("nabavne_cene.csv:45"). `line` may also be a span
// ("12..980 (55 rows)"); without one the ref cites the whole file.
export const ref = (file: string, line: number | string = ''): SourceRef => ({ locator: { kind: 'row', table: file, id: String(line) } });

// A document's text layer (text/faktura-04-….txt), with the printed text when
// one is quoted. The line within the text isn't tracked yet.
export const textRef = (file: string, quote?: string): SourceRef => ({
  documentId: file,
  locator: { kind: 'line', n: 0 },
  ...(quote !== undefined ? { quote } : {}),
});

// A café location. Business days start at `dayCutoff` (HH:MM, Belgrade time);
// the default 00:00 makes the business day the calendar day.
export interface Location {
  id: string;
  dayCutoff: string;
}

export interface Sale {
  line: number;
  source: SourceRef; // the row it was read from (fixture file line, later a database row)
  locationId: string;
  date: string; // Belgrade local date as printed on the receipt (ISO YYYY-MM-DD)
  time: string; // Belgrade local time, HH:MM:SS
  businessDay: string; // ISO date the sale counts for, after the location's day cut-off
  receipt: string;
  refund: boolean;
  code: number;
  name: string;
  qty: Decimal;
  unitPrice: Decimal; // incl. VAT
  amount: Minor; // incl. VAT
  vatRate: number;
  paymentMethod: 'card' | 'cash';
}

export interface Purchase {
  line: number;
  source: SourceRef;
  date: string;
  supplier: string;
  invoiceNo: string;
  noteNo: string;
  supplierCode: string;
  name: string;
  unit: string;
  qty: Decimal;
  price: Decimal; // excl. VAT
  vatRate: number;
  totalInclVat: Minor;
}

export interface Cost {
  line: number;
  source: SourceRef;
  month: string; // YYYY-MM
  category: string;
  net: Minor; // excl. VAT
}

export interface Product {
  code: number;
  source: SourceRef; // the catalogue row (artikli.json, later a product row)
  name: string;
  price: Decimal; // incl. VAT
  vatRate: number;
  group: string;
  noteName: string | null;
}

// Something the café buys and uses up: a raw material (beans, milk) or a
// bottled item sold 1:1. `factor` = recipe units per purchased unit.
export interface Material {
  key: string;
  source: SourceRef; // the material row (normativi.json, later an item row)
  noteName: string;
  unit: string;
  factor: number;
  supplierCodes: string[];
}

// One recipe line.
export interface Component {
  material: string;
  source: SourceRef; // the recipe row (normativi.json, later a recipe_line row)
  qty: number;
}

export interface Dataset {
  sales: Sale[];
  purchases: Purchase[];
  costs: Cost[];
  products: Product[];
  materials: Map<string, Material>;
  recipes: Map<number, Component[]>;
}

// Sales in time order (printed local date and time, then source line). Every
// analytics and planning function sorts its own input with this, so callers
// may pass rows in any order.
export const chronological = (sales: Sale[]) =>
  [...sales].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.line - b.line || a.locationId.localeCompare(b.locationId));

// First and last business day with sales.
export function salesSpan(sales: Sale[]): { first: string; last: string } {
  let first = sales[0]!.businessDay;
  let last = first;
  for (const s of sales) {
    if (s.businessDay < first) first = s.businessDay;
    if (s.businessDay > last) last = s.businessDay;
  }
  return { first, last };
}

// The dataset with only one location's sales. Analytics and planning aggregate
// every sale they are given (all locations = company total); pass
// atLocation(ds, id) for one location. Purchases and costs carry no location.
export const atLocation = (ds: Dataset, locationId: string): Dataset => ({ ...ds, sales: ds.sales.filter((s) => s.locationId === locationId) });
