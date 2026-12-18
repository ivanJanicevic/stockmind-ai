// Price lists with validity dates (E07-T3): the agreed price per supplier
// code, versioned. A supplier has one price list in force at a time:
//   createPriceList  a new list from its first day; the supplier's list in
//                    force then is closed the day before (version + 1);
//   changePrice      one code's price from a day on, inside the list in force
//                    that day: the line in force is closed the day before and
//                    a new line starts (or, when it starts that same day, it
//                    is edited in place, version + 1);
//   agreedPrice      the price of one supplier code on a day;
//   priceListLinesOn the lines in force on a day, or null when the supplier
//                    has no price list at all (the match then falls back to
//                    the purchase register, matchInputs.ts).
// Every change writes an audit_log row in the same transaction. Lines cite
// their price_list_line row and version; `source` keeps where the price came
// from (the price list document, a register row, a user). Lines are keyed by
// the supplier's code; supplier_item_id is filled in when the code is mapped
// to an item (E07-T4), and an unmapped code still has its agreed price.

import { sql } from 'kysely';

import { addDays } from '../../../domain/src/dates.js';
import type { Decimal } from '../../../domain/src/money.js';
import { priceLinesOn, type PriceLine, type PriceListLine, type PriceTolerance } from '../../../domain/src/priceLists.js';
import type { SourceRef } from '../../../domain/src/sources.js';

import { audit, type Actor } from '../audit.js';
import { toJsonb } from '../codec.js';
import type { CompanyScope } from '../import/documents.js';
import type { Tx } from '../tx.js';

export interface NewPriceLine {
  supplierCode: string; // as printed on the price list and the invoice
  unitPrice: Decimal; // excl. VAT, per supplier unit
  vatRate: number;
  tolerance?: PriceTolerance;
  source?: SourceRef; // where the price came from
}

export interface NewPriceList {
  supplierId: string;
  name: string;
  validFrom: string;
  validTo?: string; // open-ended when missing
  documentId?: string; // the price list as received
  lines: NewPriceLine[];
}

export interface PriceChange extends NewPriceLine {
  supplierId: string;
  validFrom: string; // the first delivery day the new price applies to
}

const tolerancePara = (t: PriceTolerance | undefined) => (t && 'para' in t ? t.para : null);
const tolerancePct = (t: PriceTolerance | undefined) => (t && 'pct' in t ? String(t.pct) : null);
const lineValues = (l: NewPriceLine) => ({
  unit_price: l.unitPrice,
  vat_rate: String(l.vatRate),
  tolerance_para: tolerancePara(l.tolerance),
  tolerance_pct: tolerancePct(l.tolerance),
  source: l.source ? toJsonb(l.source) : null,
});

export async function createPriceList(trx: Tx, scope: CompanyScope, list: NewPriceList, actor: Actor): Promise<string> {
  if (list.validTo !== undefined && list.validTo < list.validFrom) throw new Error(`price list "${list.name}" ends before it starts`);
  const supplier = await trx
    .selectFrom('supplier')
    .select('id')
    .where('id', '=', list.supplierId)
    .where('company_id', '=', scope.companyId)
    .executeTakeFirst();
  if (!supplier) throw new Error(`supplier ${list.supplierId} not found in company ${scope.companyId}`);

  const later = await trx.selectFrom('price_list').select(['id', 'valid_from']).where('supplier_id', '=', supplier.id).where('valid_from', '>=', list.validFrom).executeTakeFirst();
  if (later) throw new Error(`supplier ${supplier.id} already has price list ${later.id} from ${later.valid_from}; a new list must start after it`);

  const codes = list.lines.map((l) => l.supplierCode);
  const duplicate = codes.find((c, i) => codes.indexOf(c) !== i);
  if (duplicate !== undefined) throw new Error(`price list "${list.name}" has ${duplicate} twice`);
  if (codes.some((c) => !c.trim())) throw new Error(`price list "${list.name}" has a line without a supplier code`);
  const itemIds = await supplierItemIds(trx, supplier.id, codes);

  const open = await trx
    .selectFrom('price_list')
    .selectAll()
    .where('supplier_id', '=', supplier.id)
    .where('valid_from', '<', list.validFrom)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', list.validFrom)]))
    .execute();
  for (const previous of open) await closePriceList(trx, previous.id, addDays(list.validFrom, -1), actor);

  const { id } = await trx
    .insertInto('price_list')
    .values({
      org_id: scope.orgId,
      company_id: scope.companyId,
      supplier_id: supplier.id,
      document_id: list.documentId ?? null,
      name: list.name,
      valid_from: list.validFrom,
      valid_to: list.validTo ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (list.lines.length) {
    await trx
      .insertInto('price_list_line')
      .values(
        list.lines.map((l) => ({
          org_id: scope.orgId,
          price_list_id: id,
          supplier_code: l.supplierCode,
          supplier_item_id: itemIds.get(l.supplierCode) ?? null,
          ...lineValues(l),
          valid_from: list.validFrom,
          valid_to: list.validTo ?? null,
        }))
      )
      .execute();
  }
  await audit(trx, { actor, action: 'price_list.create', entity: 'price_list', id, before: null, after: { ...list } });
  return id;
}

// Ends a list and its lines in force on `lastDay`.
async function closePriceList(trx: Tx, priceListId: string, lastDay: string, actor: Actor): Promise<void> {
  const before = await trx.selectFrom('price_list').selectAll().where('id', '=', priceListId).executeTakeFirstOrThrow();
  const after = await trx
    .updateTable('price_list')
    .set({ valid_to: lastDay, version: sql<number>`version + 1` })
    .where('id', '=', priceListId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'price_list.close', entity: 'price_list', id: priceListId, before, after });
  const lines = await trx
    .selectFrom('price_list_line')
    .selectAll()
    .where('price_list_id', '=', priceListId)
    .where('valid_from', '<=', lastDay)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>', lastDay)]))
    .execute();
  for (const line of lines) await closeLine(trx, line, lastDay, actor);
}

// The item mapping of each code, where there is one (read only; E07-T4 owns it).
async function supplierItemIds(trx: Tx, supplierId: string, codes: string[]): Promise<Map<string, string>> {
  if (!codes.length) return new Map();
  const items = await trx.selectFrom('supplier_item').select(['id', 'supplier_code']).where('supplier_id', '=', supplierId).where('supplier_code', 'in', codes).execute();
  return new Map(items.map((i) => [i.supplier_code, i.id]));
}

async function closeLine(trx: Tx, line: { id: string }, lastDay: string, actor: Actor): Promise<void> {
  const before = await trx.selectFrom('price_list_line').selectAll().where('id', '=', line.id).executeTakeFirstOrThrow();
  const after = await trx
    .updateTable('price_list_line')
    .set({ valid_to: lastDay, version: sql<number>`version + 1` })
    .where('id', '=', line.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'price_list_line.close', entity: 'price_list_line', id: line.id, before, after });
}

// Returns the id of the line that holds the new price.
export async function changePrice(trx: Tx, change: PriceChange, actor: Actor): Promise<string> {
  const day = change.validFrom;
  if (!change.supplierCode.trim()) throw new Error('a price change needs a supplier code');
  const list = await trx
    .selectFrom('price_list')
    .selectAll()
    .where('supplier_id', '=', change.supplierId)
    .where('valid_from', '<=', day)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
    .orderBy('valid_from', 'desc')
    .executeTakeFirst();
  if (!list) throw new Error(`supplier ${change.supplierId} has no price list in force on ${day}`);

  const lines = trx.selectFrom('price_list_line').selectAll().where('price_list_id', '=', list.id).where('supplier_code', '=', change.supplierCode);
  const current = await lines
    .where('valid_from', '<=', day)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
    .orderBy('valid_from', 'desc')
    .executeTakeFirst();

  if (current?.valid_from === day) {
    const after = await trx
      .updateTable('price_list_line')
      .set({ ...lineValues(change), version: sql<number>`version + 1` })
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(trx, { actor, action: 'price_list_line.update', entity: 'price_list_line', id: current.id, before: current, after });
    return current.id;
  }

  // The new line runs as long as the one it replaces, else up to the code's
  // next line in this list, else as long as the list.
  const next = await lines.where('valid_from', '>', day).orderBy('valid_from').executeTakeFirst();
  const validTo = current ? current.valid_to : next ? addDays(next.valid_from, -1) : list.valid_to;
  if (current) await closeLine(trx, current, addDays(day, -1), actor);
  const created = await trx
    .insertInto('price_list_line')
    .values({
      org_id: list.org_id,
      price_list_id: list.id,
      supplier_code: change.supplierCode,
      supplier_item_id: (await supplierItemIds(trx, change.supplierId, [change.supplierCode])).get(change.supplierCode) ?? null,
      ...lineValues(change),
      valid_from: day,
      valid_to: validTo,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'price_list_line.create', entity: 'price_list_line', id: created.id, before: null, after: created });
  return created.id;
}

// The supplier's price-list lines in force on `day` (line and list both
// valid), narrowed to their list's validity; null when the supplier has no
// price list at all, or isn't visible.
export async function priceListLinesOn(trx: Tx, supplierId: string, day: string): Promise<PriceListLine[] | null> {
  const any = await trx.selectFrom('price_list').select('id').where('supplier_id', '=', supplierId).limit(1).executeTakeFirst();
  if (!any) return null;
  const rows = await trx
    .selectFrom('price_list_line as l')
    .innerJoin('price_list as pl', 'pl.id', 'l.price_list_id')
    .select([
      'l.id',
      'l.version',
      'l.unit_price',
      'l.vat_rate',
      'l.tolerance_para',
      'l.tolerance_pct',
      'l.valid_from',
      'l.valid_to',
      'pl.valid_from as list_valid_from',
      'pl.valid_to as list_valid_to',
      'l.supplier_code',
    ])
    .where('pl.supplier_id', '=', supplierId)
    .where('l.valid_from', '<=', day)
    .where((eb) => eb.or([eb('l.valid_to', 'is', null), eb('l.valid_to', '>=', day)]))
    .where('pl.valid_from', '<=', day)
    .where((eb) => eb.or([eb('pl.valid_to', 'is', null), eb('pl.valid_to', '>=', day)]))
    .orderBy('l.supplier_code')
    .orderBy('l.valid_from')
    .execute();
  return rows.map((r): PriceListLine => {
    const validTo = r.valid_to === null ? r.list_valid_to : r.list_valid_to === null || r.valid_to < r.list_valid_to ? r.valid_to : r.list_valid_to;
    const tolerance: PriceTolerance | undefined =
      r.tolerance_para !== null ? { para: r.tolerance_para } : r.tolerance_pct !== null ? { pct: r.tolerance_pct.toNumber() } : undefined;
    return {
      supplierCode: r.supplier_code,
      price: r.unit_price,
      vatRate: r.vat_rate.toNumber(),
      source: { locator: { kind: 'row', table: 'price_list_line', id: r.id, version: r.version } },
      validFrom: r.valid_from > r.list_valid_from ? r.valid_from : r.list_valid_from,
      validTo,
      ...(tolerance ? { tolerance } : {}),
    };
  });
}

// The agreed price of one supplier code on `day`, if any.
export async function agreedPrice(trx: Tx, supplierId: string, supplierCode: string, day: string): Promise<PriceLine | undefined> {
  const lines = await priceListLinesOn(trx, supplierId, day);
  return priceLinesOn((lines ?? []).filter((l) => l.supplierCode === supplierCode), day)[0];
}
