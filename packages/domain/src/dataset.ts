// The café dataset as plain rows (synthetic, RSD). Every row keeps the line
// number of its source file so any number the app reports can be traced back.
// Loading it from files is the caller's job (see src/data/load.ts).

import type { SourceRef } from './sources.js';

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

export interface Sale {
  line: number;
  date: string;
  time: string;
  receipt: string;
  refund: boolean;
  code: number;
  name: string;
  qty: number;
  unitPrice: number;
  amount: number; // incl. VAT
  vatRate: number;
}

export interface Purchase {
  line: number;
  date: string;
  supplier: string;
  invoiceNo: string;
  noteNo: string;
  supplierCode: string;
  name: string;
  unit: string;
  qty: number;
  price: number; // excl. VAT
  vatRate: number;
  totalInclVat: number;
}

export interface Cost {
  line: number;
  month: string; // YYYY-MM
  category: string;
  net: number; // excl. VAT
}

export interface Product {
  code: number;
  name: string;
  price: number; // incl. VAT
  vatRate: number;
  group: string;
  noteName: string | null;
}

// Something the café buys and uses up: a raw material (beans, milk) or a
// bottled item sold 1:1. `factor` = recipe units per purchased unit.
export interface Material {
  key: string;
  noteName: string;
  unit: string;
  factor: number;
  supplierCodes: string[];
}

export interface Component {
  material: string;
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
