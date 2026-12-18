// Items (materials), supplier codes, POS products and recipes, plus the
// planning parameters, from the domain's Product / Material / Component rows.

import { Decimal } from '../../../domain/src/money.js';
import type { Component, Material, Product, Purchase } from '../../../domain/src/dataset.js';
import type { Provenance } from '../schema.js';
import type { Tx } from '../tx.js';
import type { CompanyScope } from './documents.js';

export interface Catalog {
  products: Product[];
  materials: Map<string, Material>;
  recipes: Map<number, Component[]>;
  purchases: Purchase[]; // gives each supplier code its supplier, unit and VAT rate
}

export interface ImportedCatalog {
  productIds: Map<number, string>; // POS code → product
  itemIds: Map<string, string>; // material key → item
  itemIdsBySupplierCode: Map<string, string>; // supplier code → item
}

// A supplier code that never appears in the purchases has no known supplier
// and gets no supplier_item row.
export async function importCatalog(trx: Tx, scope: CompanyScope, c: Catalog, supplierIds: ReadonlyMap<string, string>, validFrom: string): Promise<ImportedCatalog> {
  const itemIds = new Map<string, string>();
  const itemIdsBySupplierCode = new Map<string, string>();
  const productIds = new Map<number, string>();

  for (const m of c.materials.values()) {
    const bought = m.supplierCodes.map((code) => c.purchases.find((p) => p.supplierCode === code)).filter((p) => p !== undefined);
    const { id } = await trx
      .insertInto('item')
      .values({
        org_id: scope.orgId,
        company_id: scope.companyId,
        code: m.key,
        name: m.noteName,
        note_name: m.noteName,
        unit: bought[0]?.unit ?? 'kom',
        recipe_unit: m.unit,
        recipe_factor: new Decimal(m.factor),
        vat_rate: bought[0] ? String(bought[0].vatRate) : null,
        valid_from: validFrom,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    itemIds.set(m.key, id);

    for (const p of bought) {
      const supplierId = supplierIds.get(p.supplier);
      if (!supplierId) continue;
      await trx
        .insertInto('supplier_item')
        .values({ org_id: scope.orgId, supplier_id: supplierId, item_id: id, supplier_code: p.supplierCode, supplier_name: p.name, unit: p.unit, valid_from: validFrom })
        .execute();
      itemIdsBySupplierCode.set(p.supplierCode, id);
    }
  }

  for (const p of c.products) {
    const { id } = await trx
      .insertInto('product')
      .values({
        org_id: scope.orgId,
        company_id: scope.companyId,
        code: String(p.code),
        name: p.name,
        price: p.price,
        vat_rate: String(p.vatRate),
        product_group: p.group,
        note_name: p.noteName,
        valid_from: validFrom,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    productIds.set(p.code, id);
  }

  for (const [code, components] of c.recipes) {
    const productId = productIds.get(code);
    if (!productId) throw new Error(`recipe for product ${code}, which is not in the catalogue`);
    for (const part of components) {
      const itemId = itemIds.get(part.material);
      if (!itemId) throw new Error(`recipe for product ${code} uses unknown material ${part.material}`);
      await trx
        .insertInto('recipe_line')
        .values({ org_id: scope.orgId, product_id: productId, item_id: itemId, quantity: new Decimal(part.qty), valid_from: validFrom })
        .execute();
    }
  }

  return { productIds, itemIds, itemIdsBySupplierCode };
}

export interface PlanningInput {
  leadTimeDays: Record<string, number>; // by supplier name
  safetyStockDays: number;
  reviewPeriodDays: number;
}

// One company-wide row (safety stock, review period) and one lead-time row
// per supplier, all with the given provenance.
export async function importPlanningParams(
  trx: Tx,
  scope: CompanyScope,
  params: PlanningInput,
  supplierIds: ReadonlyMap<string, string>,
  provenance: Provenance,
  validFrom: string
): Promise<void> {
  const base = { org_id: scope.orgId, company_id: scope.companyId, provenance, valid_from: validFrom };
  await trx
    .insertInto('planning_params')
    .values({ ...base, safety_stock_days: params.safetyStockDays, review_period_days: params.reviewPeriodDays })
    .execute();
  for (const [name, days] of Object.entries(params.leadTimeDays)) {
    const supplierId = supplierIds.get(name);
    if (!supplierId) throw new Error(`lead time for unknown supplier "${name}"`);
    await trx
      .insertInto('planning_params')
      .values({ ...base, supplier_id: supplierId, lead_time_days: days })
      .execute();
  }
}
