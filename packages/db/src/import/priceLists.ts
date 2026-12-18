// Price lists into price_list / price_list_line (E07-T3), through the
// repository functions (repositories/priceLists.ts), so imports are versioned
// and audited like edits:
//   readPriceListCsv            a supplier's CSV price list with a column
//                               mapping chosen by a person (MVP: no agent);
//   importPriceListsFromRegister the synthetic café's agreed prices: it has no
//                               written price lists, only its purchase
//                               register, so each supplier gets one list
//                               seeded from its register rows.

import { parseSrDecimal } from '../../../domain/src/money.js';
import type { SourceRef } from '../../../domain/src/sources.js';

import type { Actor } from '../audit.js';
import { changePrice, createPriceList, type NewPriceLine } from '../repositories/priceLists.js';
import type { Tx } from '../tx.js';
import type { CompanyScope } from './documents.js';

// Which header holds each field.
export interface PriceListColumns {
  supplierCode: string;
  unitPrice: string; // excl. VAT, Serbian format ("1.250,00")
  vatRate: string; // percent ("20")
}

// One line per row with a supplier code, citing the stored document's text
// line (1-based, header = line 1) and quoting it. Plain delimited text: no
// quoted fields. Throws on a missing column or a number that doesn't parse.
export function readPriceListCsv(text: string, columns: PriceListColumns, documentId: string, delimiter = ';'): NewPriceLine[] {
  const lines = text.replace(/\r/g, '').split('\n');
  const header = lines[0]!.split(delimiter).map((h) => h.trim());
  const index = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`price list has no column "${name}"`);
    return i;
  };
  const [code, price, vat] = [index(columns.supplierCode), index(columns.unitPrice), index(columns.vatRate)];
  const out: NewPriceLine[] = [];
  lines.forEach((line, i) => {
    if (i === 0 || !line.trim()) return;
    const cells = line.split(delimiter).map((c) => c.trim());
    if (!cells[code]) return;
    const unitPrice = parseSrDecimal(cells[price] ?? '');
    const vatRate = Number(cells[vat]?.replace(',', '.').replace('%', ''));
    if (!unitPrice.isFinite() || unitPrice.isNegative() || !Number.isFinite(vatRate) || vatRate < 0) throw new Error(`price list line ${i + 1}: unreadable price or VAT rate`);
    const source: SourceRef = { documentId, locator: { kind: 'line', n: i + 1 }, quote: line };
    out.push({ supplierCode: cells[code], unitPrice, vatRate, source });
  });
  return out;
}

export interface RegisterPriceLists {
  priceListIds: string[];
  skipped: SourceRef[]; // register rows with no supplier row or no supplier code: no agreed price
}

// Per supplier: one list from `validFrom` with each code's first registered
// price, then a price change on every purchase date where the price or VAT
// rate differs from the one before. Each line cites the register row it came
// from. Two rows of one code on the same day with different prices can't both
// be agreed, so the import fails.
export async function importPriceListsFromRegister(trx: Tx, scope: CompanyScope, opts: { name: string; validFrom: string }, actor: Actor): Promise<RegisterPriceLists> {
  const company = await trx.selectFrom('company').select('id').where('id', '=', scope.companyId).executeTakeFirst();
  if (!company) throw new Error(`company ${scope.companyId} not found`);
  const rows = await trx
    .selectFrom('purchase_register_line')
    .select(['id', 'document_id', 'purchase_date', 'supplier_id', 'supplier_code', 'unit_price', 'vat_rate'])
    .where('company_id', '=', company.id)
    .orderBy('purchase_date')
    .orderBy('source_line')
    .execute();

  const skipped: SourceRef[] = [];
  const bySupplier = new Map<string, Map<string, { day: string; line: NewPriceLine }[]>>();
  for (const r of rows) {
    const source: SourceRef = { documentId: r.document_id, locator: { kind: 'row', table: 'purchase_register_line', id: r.id } };
    if (!r.supplier_id || !r.supplier_code.trim()) {
      skipped.push(source);
      continue;
    }
    if (r.purchase_date < opts.validFrom) throw new Error(`register row ${r.id} (${r.purchase_date}) is before the price list starts (${opts.validFrom})`);
    const codes = bySupplier.get(r.supplier_id) ?? new Map<string, { day: string; line: NewPriceLine }[]>();
    bySupplier.set(r.supplier_id, codes);
    const prices = codes.get(r.supplier_code) ?? [];
    codes.set(r.supplier_code, prices);
    const last = prices.at(-1);
    const line: NewPriceLine = { supplierCode: r.supplier_code, unitPrice: r.unit_price, vatRate: r.vat_rate.toNumber(), source };
    if (last && last.line.unitPrice.eq(line.unitPrice) && last.line.vatRate === line.vatRate) continue;
    if (last?.day === r.purchase_date) throw new Error(`${r.supplier_code}: two different prices on ${r.purchase_date} in the purchase register`);
    prices.push({ day: r.purchase_date, line });
  }

  const priceListIds: string[] = [];
  for (const [supplierId, codes] of bySupplier) {
    const first = [...codes.values()].map((prices) => prices[0]!.line);
    priceListIds.push(await createPriceList(trx, scope, { supplierId, name: opts.name, validFrom: opts.validFrom, lines: first }, actor));
    const changes = [...codes.values()].flatMap((prices) => prices.slice(1)).sort((a, b) => a.day.localeCompare(b.day));
    for (const { day, line } of changes) await changePrice(trx, { ...line, supplierId, validFrom: day }, actor);
  }
  return { priceListIds, skipped };
}
