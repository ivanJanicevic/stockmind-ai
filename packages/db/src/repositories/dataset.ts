// The analytics Dataset of one company (optionally one location) for a
// period, built from the database rows the fixture loader builds from files
// (src/data/load.ts). Every sale, purchase and cost cites its row:
//   { documentId: <imported document>, locator: { kind: 'row', table, id: <uuid> } }
// so spanRef can cite many rows at once (D9). Aggregation stays in the domain.
//
// What is loaded for [from, to] (business days, YYYY-MM-DD):
//   sales      business day in [from, to], from each location's day_cutoff;
//   purchases  every register line up to `to`: the price in force and the
//              book stock depend on deliveries before the period;
//   costs      the months that overlap the period;
//   products, materials (items + supplier codes), recipes: valid on `to`,
//              each citing its master-data row and version:
//              { locator: { kind: 'row', table, id: <uuid>, version } }.

import type { Selectable } from 'kysely';

import type { Component, Cost, Dataset, Material, Product, Purchase, Sale } from '../../../domain/src/dataset.js';
import { addDays, businessDay } from '../../../domain/src/dates.js';

import type { PurchaseRegisterLineTable } from '../schema.js';
import type { Tx } from '../tx.js';

export function purchaseOf(r: Selectable<PurchaseRegisterLineTable>): Purchase {
  return {
    line: r.source_line,
    source: { documentId: r.document_id, locator: { kind: 'row', table: 'purchase_register_line', id: r.id } },
    date: r.purchase_date,
    supplier: r.supplier_name,
    invoiceNo: r.invoice_no,
    noteNo: r.note_no,
    supplierCode: r.supplier_code,
    name: r.name,
    unit: r.unit,
    qty: r.quantity,
    price: r.unit_price,
    vatRate: r.vat_rate.toNumber(),
    totalInclVat: r.total_incl_vat,
  };
}

// null when the company (or the location within it) isn't visible.
export async function loadDataset(trx: Tx, companyId: string, locationId: string | undefined, from: string, to: string): Promise<Dataset | null> {
  const company = await trx.selectFrom('company').select('id').where('id', '=', companyId).executeTakeFirst();
  if (!company) return null;

  let locationQuery = trx.selectFrom('location').select(['id', 'day_cutoff']).where('company_id', '=', companyId);
  if (locationId !== undefined) locationQuery = locationQuery.where('id', '=', locationId);
  const locations = await locationQuery.execute();
  if (locationId !== undefined && !locations.length) return null;
  const cutoff = new Map(locations.map((l) => [l.id, l.day_cutoff]));

  // A day cut-off moves a sale at most one calendar day back.
  let salesQuery = trx
    .selectFrom('pos_receipt_line as l')
    .innerJoin('pos_import as i', 'i.id', 'l.pos_import_id')
    .select([
      'l.id',
      'l.location_id',
      'l.source_line',
      'l.pfr_number',
      'l.transaction_type',
      'l.sale_date',
      'l.sale_time',
      'l.product_code',
      'l.name',
      'l.quantity',
      'l.unit_price',
      'l.vat_rate',
      'l.amount',
      'l.payment_method',
      'i.document_id',
    ])
    .where('i.company_id', '=', companyId)
    .where('l.sale_date', '>=', addDays(from, -1))
    .where('l.sale_date', '<=', to);
  if (locationId !== undefined) salesQuery = salesQuery.where('l.location_id', '=', locationId);
  const saleRows = await salesQuery.orderBy('l.sale_date').orderBy('l.sale_time').orderBy('l.source_line').execute();

  const sales: Sale[] = [];
  for (const r of saleRows) {
    const dayCutoff = cutoff.get(r.location_id);
    if (dayCutoff === undefined) throw new Error(`pos_receipt_line ${r.id}: location ${r.location_id} is not a location of company ${companyId}`);
    const day = businessDay(r.sale_date, r.sale_time, dayCutoff);
    if (day < from || day > to) continue;
    sales.push({
      line: r.source_line,
      source: { documentId: r.document_id, locator: { kind: 'row', table: 'pos_receipt_line', id: r.id } },
      locationId: r.location_id,
      date: r.sale_date,
      time: r.sale_time,
      businessDay: day,
      receipt: r.pfr_number,
      refund: r.transaction_type === 'refund',
      code: Number(r.product_code),
      name: r.name,
      qty: r.quantity,
      unitPrice: r.unit_price,
      amount: r.amount,
      vatRate: r.vat_rate.toNumber(),
      paymentMethod: r.payment_method,
    });
  }

  const purchases = (
    await trx
      .selectFrom('purchase_register_line')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('purchase_date', '<=', to)
      .orderBy('purchase_date')
      .orderBy('source_line')
      .execute()
  ).map(purchaseOf);

  const costs: Cost[] = (
    await trx
      .selectFrom('operating_cost')
      .select(['id', 'document_id', 'source_line', 'month', 'category', 'net_amount'])
      .where('company_id', '=', companyId)
      .where('month', '>=', from.slice(0, 7))
      .where('month', '<=', to.slice(0, 7))
      .orderBy('month')
      .orderBy('source_line')
      .execute()
  ).map((r) => ({
    line: r.source_line,
    source: { documentId: r.document_id, locator: { kind: 'row', table: 'operating_cost', id: r.id } },
    month: r.month,
    category: r.category,
    net: r.net_amount,
  }));

  // Master data in force on the last day of the period.
  const products: Product[] = (
    await trx
      .selectFrom('product')
      .select(['id', 'version', 'code', 'name', 'price', 'vat_rate', 'product_group', 'note_name'])
      .where('company_id', '=', companyId)
      .where('valid_from', '<=', to)
      .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', to)]))
      .execute()
  )
    .map((p): Product => ({
      code: Number(p.code),
      source: { locator: { kind: 'row', table: 'product', id: p.id, version: p.version } },
      name: p.name,
      price: p.price,
      vatRate: p.vat_rate.toNumber(),
      group: p.product_group,
      noteName: p.note_name,
    }))
    .sort((a, b) => a.code - b.code);

  const items = await trx
    .selectFrom('item')
    .select(['id', 'version', 'code', 'name', 'note_name', 'recipe_unit', 'recipe_factor'])
    .where('company_id', '=', companyId)
    .where('valid_from', '<=', to)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', to)]))
    .orderBy('code')
    .execute();
  const codes = await trx
    .selectFrom('supplier_item as si')
    .innerJoin('item as it', 'it.id', 'si.item_id')
    .select(['si.item_id', 'si.supplier_code'])
    .where('it.company_id', '=', companyId)
    .where('si.valid_from', '<=', to)
    .where((eb) => eb.or([eb('si.valid_to', 'is', null), eb('si.valid_to', '>=', to)]))
    .orderBy('si.supplier_code')
    .execute();
  const materials = new Map<string, Material>();
  for (const it of items) {
    const supplierCodes = [...new Set(codes.filter((c) => c.item_id === it.id).map((c) => c.supplier_code))];
    materials.set(it.code, {
      key: it.code,
      source: { locator: { kind: 'row', table: 'item', id: it.id, version: it.version } },
      noteName: it.note_name ?? it.name,
      unit: it.recipe_unit,
      factor: it.recipe_factor.toNumber(),
      supplierCodes,
    });
  }

  // Recipe lines point at the product and item rows they were written for.
  const recipeRows = await trx
    .selectFrom('recipe_line as r')
    .innerJoin('product as p', 'p.id', 'r.product_id')
    .innerJoin('item as it', 'it.id', 'r.item_id')
    .select(['r.id', 'r.version', 'p.code as product_code', 'it.code as item_code', 'r.quantity'])
    .where('p.company_id', '=', companyId)
    .where('r.valid_from', '<=', to)
    .where((eb) => eb.or([eb('r.valid_to', 'is', null), eb('r.valid_to', '>=', to)]))
    .orderBy('p.code')
    .orderBy('it.code')
    .execute();
  const recipes = new Map<number, Component[]>();
  for (const r of recipeRows) {
    const code = Number(r.product_code);
    const parts = recipes.get(code) ?? [];
    parts.push({ material: r.item_code, source: { locator: { kind: 'row', table: 'recipe_line', id: r.id, version: r.version } }, qty: r.quantity.toNumber() });
    recipes.set(code, parts);
  }

  return { sales, purchases, costs, products, materials, recipes };
}
