// The café dataset as plain rows (synthetic, RSD). Every row keeps the line
// number of its source file so any number the app reports can be traced back.
// Loading it from files is the caller's job (see src/data/load.ts).

import type { Decimal, Minor } from './money.js';

export const FILES = {
  sales: 'promet_2026-11-26_do_2026-12-25.csv',
  purchases: 'nabavne_cene.csv',
  costs: 'troskovi.csv',
  products: 'artikli.json',
  recipes: 'normativi.json',
  suppliers: 'dobavljaci.json',
  planning: 'planiranje.json', // synthetic planning parameters (optional)
} as const;

export const ref = (file: string, line: number) => `${file}:${line}`;

export interface Sale {
  line: number;
  date: string;
  time: string;
  receipt: string;
  refund: boolean;
  code: number;
  name: string;
  qty: Decimal;
  unitPrice: Decimal; // incl. VAT
  amount: Minor; // incl. VAT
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
  qty: Decimal;
  price: Decimal; // excl. VAT
  vatRate: number;
  totalInclVat: Minor;
}

export interface Cost {
  line: number;
  month: string; // YYYY-MM
  category: string;
  net: Minor; // excl. VAT
}

export interface Product {
  code: number;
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
