// Fixture loader: reads the café dataset in data/ (synthetic, RSD) into the
// plain inputs of the domain package. Every row keeps the line number of its
// source file so any number the app reports can be traced back.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  businessDay,
  Decimal,
  FILES,
  findSupplier,
  parseRsd,
  parseSrDecimal,
  ref,
  registerLines,
  textRef,
  type ApCase,
  type Component,
  type Cost,
  type Dataset,
  type Location,
  type Master,
  type MatchInput,
  type Material,
  type PlanningParams,
  type Product,
  type Purchase,
  type Sale,
  type Supplier,
} from '../../packages/domain/src/index.js';

// Works from src/data/ (tsx) and dist/src/data/ (compiled) alike.
export const DATA_DIR = fileURLToPath(new URL(import.meta.url.includes('/dist/src/') ? '../../../data/' : '../../data/', import.meta.url));

export function readText(file: string): string {
  return readFileSync(DATA_DIR + file, 'utf8');
}

// Semicolon-separated, header on line 1. `line` is the 1-based file line.
export function readCsv(file: string): { line: number; cells: Record<string, string> }[] {
  const lines = readText(file).replace(/\r/g, '').split('\n');
  const header = lines[0]!.split(';');
  const rows: { line: number; cells: Record<string, string> }[] = [];
  lines.slice(1).forEach((text, i) => {
    if (!text.trim()) return;
    const values = text.split(';');
    rows.push({ line: i + 2, cells: Object.fromEntries(header.map((h, j) => [h, values[j] ?? ''])) });
  });
  return rows;
}

// Amounts are exact para (parseRsd), quantities and unit prices decimals
// (parseSrDecimal); both read the Serbian format "1.428,00" / "2450,00".

// The synthetic data is one café; its business day is the calendar day.
export const DEFAULT_LOCATION: Location = { id: 'main', dayCutoff: '00:00' };

// The POS export prints Belgrade local date and time.
export function loadSales(location = DEFAULT_LOCATION): Sale[] {
  return readCsv(FILES.sales).map(({ line, cells: c }) => ({
    line,
    source: ref(FILES.sales, line),
    locationId: location.id,
    date: c.datum!,
    time: c.vreme!,
    businessDay: businessDay(c.datum!, c.vreme!, location.dayCutoff),
    receipt: c.pfr_broj_racuna!,
    refund: /refund/i.test(c.vrsta_racuna!),
    code: Number(c.sifra_artikla),
    name: c.naziv!,
    qty: parseSrDecimal(c.kolicina!),
    unitPrice: parseSrDecimal(c.jed_cena!),
    amount: parseRsd(c.iznos!),
    vatRate: Number(c.pdv_stopa),
    paymentMethod: paymentMethod(c.nacin_placanja!, line),
  }));
}

// The POS export prints "Kartica" (card) or "Gotovina" (cash).
function paymentMethod(printed: string, line: number): Sale['paymentMethod'] {
  if (printed === 'Kartica') return 'card';
  if (printed === 'Gotovina') return 'cash';
  throw new Error(`${FILES.sales}:${line}: unknown nacin_placanja "${printed}"`);
}

export function loadPurchases(): Purchase[] {
  return readCsv(FILES.purchases).map(({ line, cells: c }) => ({
    line,
    source: ref(FILES.purchases, line),
    date: c.datum!,
    supplier: c.dobavljac!,
    invoiceNo: c.broj_fakture!,
    noteNo: c.veza_otpremnica!,
    supplierCode: c.sifra_dobavljaca!,
    name: c.naziv!,
    unit: c.jm!,
    qty: parseSrDecimal(c.kolicina!),
    price: parseSrDecimal(c.nabavna_cena_bez_pdv!),
    vatRate: Number(c.pdv_stopa),
    totalInclVat: parseRsd(c.iznos_sa_pdv!),
  }));
}

export function loadCosts(): Cost[] {
  return readCsv(FILES.costs).map(({ line, cells: c }) => ({
    line,
    source: ref(FILES.costs, line),
    month: c.mesec!,
    category: c.kategorija!,
    net: parseRsd(c.iznos_bez_pdv!),
  }));
}

interface RawProduct {
  sifra: number;
  naziv: string;
  prodajna_cena: number;
  pdv_stopa: number;
  grupa: string;
  veza_otpremnica: string | null;
}

export function loadProducts(): Product[] {
  const raw = JSON.parse(readText(FILES.products)) as { artikli: RawProduct[] };
  return raw.artikli.map((p) => ({
    code: p.sifra,
    source: ref(FILES.products),
    name: p.naziv,
    price: new Decimal(p.prodajna_cena),
    vatRate: p.pdv_stopa,
    group: p.grupa,
    noteName: p.veza_otpremnica,
  }));
}

interface RawRecipes {
  sirovine: Record<string, { naziv_otpremnica: string; jm_normativa: string; faktor: number; sifre_dobavljaca: string[] }>;
  normativi: { sifra_artikla: number; sastav: ({ sirovina: string; kolicina: number } | { naziv_otpremnica: string; kolicina: number })[] }[];
}

// Bottled items have no raw-material entry; they are matched to purchases by
// their delivery-note name and consumed 1:1.
export function loadRecipes(purchases: Purchase[]): { materials: Map<string, Material>; recipes: Map<number, Component[]> } {
  const raw = JSON.parse(readText(FILES.recipes)) as RawRecipes;
  const source = ref(FILES.recipes);
  const materials = new Map<string, Material>();
  for (const [key, m] of Object.entries(raw.sirovine)) {
    materials.set(key, { key, source, noteName: m.naziv_otpremnica, unit: m.jm_normativa, factor: m.faktor, supplierCodes: m.sifre_dobavljaca });
  }

  const recipes = new Map<number, Component[]>();
  for (const r of raw.normativi) {
    recipes.set(
      r.sifra_artikla,
      r.sastav.map((part) => {
        if ('sirovina' in part) return { material: part.sirovina, source, qty: part.kolicina };
        if (!materials.has(part.naziv_otpremnica)) {
          const codes = [...new Set(purchases.filter((p) => p.name === part.naziv_otpremnica).map((p) => p.supplierCode))];
          materials.set(part.naziv_otpremnica, { key: part.naziv_otpremnica, source, noteName: part.naziv_otpremnica, unit: 'kom', factor: 1, supplierCodes: codes });
        }
        return { material: part.naziv_otpremnica, source, qty: part.kolicina };
      })
    );
  }
  return { materials, recipes };
}

// Optional synthetic planning parameters (lead times, safety stock). Absent
// file → null, and replenishment reports what is missing instead.
export function loadPlanningParams(): PlanningParams | null {
  if (!existsSync(DATA_DIR + FILES.planning)) return null;
  const raw = JSON.parse(readText(FILES.planning)) as {
    sinteticki_podaci: boolean;
    rok_isporuke_dana: Record<string, number>;
    sigurnosna_zaliha_dana: number;
    period_pregleda_dana: number;
  };
  const source = ref(FILES.planning);
  return {
    synthetic: raw.sinteticki_podaci,
    leadTimeDays: raw.rok_isporuke_dana,
    leadTimeSources: Object.fromEntries(Object.keys(raw.rok_isporuke_dana).map((name) => [name, source])),
    safetyStockDays: raw.sigurnosna_zaliha_dana,
    reviewPeriodDays: raw.period_pregleda_dana,
    source,
  };
}

export function loadDataset(): Dataset {
  const purchases = loadPurchases();
  return { sales: loadSales(), purchases, costs: loadCosts(), products: loadProducts(), ...loadRecipes(purchases) };
}

// The supplier master has no row numbers: every supplier and account cites the file.
export function loadMaster(): Master {
  const raw = JSON.parse(readText(FILES.suppliers)) as { platilac: Master['platilac']; dobavljaci: Omit<Supplier, 'source' | 'accountSource'>[] };
  const source = ref(FILES.suppliers);
  return { platilac: raw.platilac, dobavljaci: raw.dobavljaci.map((s) => ({ ...s, source, accountSource: source })) };
}

// Pairs faktura-NN-x.txt with otpremnica-NN-x.txt.
export function loadCases(files: string[]): ApCase[] {
  return files
    .filter((f) => f.startsWith('faktura-'))
    .sort()
    .map((invoiceFile) => {
      const noteFile = invoiceFile.replace(/^faktura-/, 'otpremnica-');
      return {
        id: /faktura-(\d+)/.exec(invoiceFile)![1]!,
        invoiceFile,
        noteFile,
        invoicePdf: `data/fakture/${invoiceFile.replace(/\.txt$/, '.pdf')}`,
        invoiceRef: `text/${invoiceFile}`,
        version: 1,
        history: [],
        invoiceText: readText(`text/${invoiceFile}`),
        noteText: readText(`text/${noteFile}`),
        checks: [],
        errors: [],
        done: false,
      };
    });
}

// The three-way match inputs of a case whose invoice and delivery note were
// read: agreed lines from the purchase register (a corrected invoice uses the
// original's), the supplier from the master by the invoice's PIB.
export function matchInputOf(c: ApCase, purchases: Purchase[], master: Master): Omit<MatchInput, 'policy'> {
  const invoice = c.invoice!;
  const registerNo = c.corrects?.invoiceNo ?? invoice.invoiceNumber.value;
  return {
    invoice: { doc: invoice, text: c.invoiceText, ref: textRef(c.invoiceRef), registerNo },
    receipt: { doc: c.note!, text: c.noteText, ref: textRef(`text/${c.noteFile}`) },
    priceLines: registerLines(purchases, registerNo),
    registerRef: ref(FILES.purchases),
    supplier: findSupplier(master, invoice.supplierPib.value),
    masterRef: ref(FILES.suppliers),
    payer: master.platilac,
  };
}
