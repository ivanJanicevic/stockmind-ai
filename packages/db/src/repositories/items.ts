// Items, supplier items and item mapping (E07-T4).
//
// - item / supplier_item: created and edited here, each change audited and
//   counted in `version`. A supplier item must belong to a supplier and an
//   item of the same company.
// - mapSupplierLines: an exact supplier code seen before maps a line to its
//   item automatically (domain mapLine). Any other line opens (or reuses) an
//   item_mapping_proposal row, with a name + unit candidate when one fits.
//   An unmapped line never blocks the AP match, which works on supplier codes.
// - map_items agent: loadMapItemsInput builds its input from the open rows,
//   recordItemProposals stores its verified proposals with the agent_call_id.
// - Only a person applies a proposal: confirmItemProposals writes the
//   supplier_item (so the code maps automatically from then on),
//   rejectItemProposals closes the row. Both are audited.
//
// A line with no printed code can't become a supplier_item (supplier_code is
// required); confirming it records the item on the row only, and the next
// such line is again a candidate for a person to confirm.

import { sql, type Selectable } from 'kysely';

import { mapLine, type LineMapping, type SupplierLine } from '../../../domain/src/items.js';
import type { Decimal } from '../../../domain/src/money.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import { audit, type Actor } from '../audit.js';
import { toJsonb } from '../codec.js';
import type { ItemMappingProposalTable, ItemTable, MappingConfidence, SupplierItemTable } from '../schema.js';
import type { Tx } from '../tx.js';

const CURRENT_ORG = sql<string>`nullif(current_setting('app.org_id', true), '')::uuid`;

export type ItemRow = Selectable<ItemTable>;
export type SupplierItemRow = Selectable<SupplierItemTable>;
export type ItemMappingProposalRow = Selectable<ItemMappingProposalTable>;

// Drops the keys whose value is undefined (not given in a patch).
const given = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

// ── Items ──────────────────────────────────────────────────────────────────

export interface NewItem {
  companyId: string;
  code: string;
  name: string;
  noteName?: string | null;
  unit: string; // stock unit
  recipeUnit: string;
  recipeFactor: Decimal; // recipe units per stock unit
  vatRate?: Decimal | null;
  perishable?: boolean;
  tracksExpiry?: boolean;
  validFrom: string;
}

export interface ItemPatch {
  name?: string;
  noteName?: string | null;
  unit?: string;
  recipeUnit?: string;
  recipeFactor?: Decimal;
  vatRate?: Decimal | null;
  perishable?: boolean;
  tracksExpiry?: boolean;
  validTo?: string | null;
}

export async function createItem(trx: Tx, actor: Actor, it: NewItem): Promise<ItemRow> {
  const row = await trx
    .insertInto('item')
    .values({
      org_id: CURRENT_ORG,
      company_id: it.companyId,
      code: it.code,
      name: it.name,
      note_name: it.noteName ?? null,
      unit: it.unit,
      recipe_unit: it.recipeUnit,
      recipe_factor: it.recipeFactor,
      vat_rate: it.vatRate ?? null,
      perishable: it.perishable ?? false,
      tracks_expiry: it.tracksExpiry ?? false,
      valid_from: it.validFrom,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'item.create', entity: 'item', id: row.id, before: null, after: row });
  return row;
}

export async function updateItem(trx: Tx, actor: Actor, id: string, patch: ItemPatch): Promise<ItemRow> {
  const before = await trx.selectFrom('item').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!before) throw new Error(`item ${id} not found`);
  const after = await trx
    .updateTable('item')
    .set({
      ...given({
        name: patch.name,
        note_name: patch.noteName,
        unit: patch.unit,
        recipe_unit: patch.recipeUnit,
        recipe_factor: patch.recipeFactor,
        vat_rate: patch.vatRate,
        perishable: patch.perishable,
        tracks_expiry: patch.tracksExpiry,
        valid_to: patch.validTo,
      }),
      version: before.version + 1,
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'item.update', entity: 'item', id, before, after });
  return after;
}

export const listItems = (trx: Tx, companyId: string) => trx.selectFrom('item').selectAll().where('company_id', '=', companyId).orderBy('code').execute();

// ── Supplier items ─────────────────────────────────────────────────────────

export interface NewSupplierItem {
  supplierId: string;
  itemId: string;
  code: string;
  name: string; // as the supplier prints it
  unit: string; // the supplier's purchase unit
  factor: Decimal; // stock units per supplier unit
  validFrom: string;
}

export interface SupplierItemPatch {
  itemId?: string;
  name?: string;
  unit?: string;
  factor?: Decimal;
  validTo?: string | null;
}

// Throws unless the supplier and the item are both visible and of one company.
async function sameCompany(trx: Tx, supplierId: string, itemId: string): Promise<void> {
  const supplier = await trx.selectFrom('supplier').select('company_id').where('id', '=', supplierId).executeTakeFirst();
  if (!supplier) throw new Error(`supplier ${supplierId} not found`);
  const item = await trx.selectFrom('item').select('company_id').where('id', '=', itemId).executeTakeFirst();
  if (!item) throw new Error(`item ${itemId} not found`);
  if (item.company_id !== supplier.company_id) throw new Error(`item ${itemId} and supplier ${supplierId} belong to different companies`);
}

export async function createSupplierItem(trx: Tx, actor: Actor, si: NewSupplierItem): Promise<SupplierItemRow> {
  await sameCompany(trx, si.supplierId, si.itemId);
  const row = await trx
    .insertInto('supplier_item')
    .values({
      org_id: CURRENT_ORG,
      supplier_id: si.supplierId,
      item_id: si.itemId,
      supplier_code: si.code,
      supplier_name: si.name,
      unit: si.unit,
      conversion_factor: si.factor,
      valid_from: si.validFrom,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'supplier_item.create', entity: 'supplier_item', id: row.id, before: null, after: row });
  return row;
}

export async function updateSupplierItem(trx: Tx, actor: Actor, id: string, patch: SupplierItemPatch): Promise<SupplierItemRow> {
  const before = await trx.selectFrom('supplier_item').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!before) throw new Error(`supplier item ${id} not found`);
  if (patch.itemId !== undefined) await sameCompany(trx, before.supplier_id, patch.itemId);
  const after = await trx
    .updateTable('supplier_item')
    .set({
      ...given({ item_id: patch.itemId, supplier_name: patch.name, unit: patch.unit, conversion_factor: patch.factor, valid_to: patch.validTo }),
      version: before.version + 1,
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'supplier_item.update', entity: 'supplier_item', id, before, after });
  return after;
}

export const listSupplierItems = (trx: Tx, supplierId: string) =>
  trx.selectFrom('supplier_item').selectAll().where('supplier_id', '=', supplierId).orderBy('supplier_code').execute();

// ── Mapping supplier lines ─────────────────────────────────────────────────

// A line from an invoice or delivery note. code '' when none is printed;
// text is the whole printed line, source where it is.
export interface LineToMap extends SupplierLine {
  text: string;
  source: SourceRef;
}

// The mapping of each line, in order. A line that isn't mapped carries the
// open proposal row it is waiting on.
export type MappedLine = LineMapping & { proposalId?: string };

// Supplier items valid on `date` (the delivery date) are used for mapping.
export async function mapSupplierLines(trx: Tx, supplierId: string, date: string, lines: readonly LineToMap[]): Promise<MappedLine[]> {
  const supplier = await trx.selectFrom('supplier').select('company_id').where('id', '=', supplierId).executeTakeFirst();
  if (!supplier) throw new Error(`supplier ${supplierId} not found`);
  const known = (
    await trx
      .selectFrom('supplier_item')
      .select(['id', 'item_id', 'supplier_code', 'supplier_name', 'unit'])
      .where('supplier_id', '=', supplierId)
      .where('valid_from', '<=', date)
      .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', date)]))
      .orderBy('supplier_code')
      .execute()
  ).map((k) => ({ id: k.id, itemId: k.item_id, code: k.supplier_code, name: k.supplier_name, unit: k.unit }));

  const mapped: MappedLine[] = [];
  for (const line of lines) {
    const m = mapLine(line, known);
    if (m.kind === 'mapped') mapped.push(m);
    else mapped.push({ ...m, proposalId: await openProposal(trx, supplier.company_id, supplierId, line, m.kind === 'candidate' ? m.supplierItemId : null) });
  }
  return mapped;
}

// The open row for this code (or name and unit), created if there is none.
// "on conflict do nothing" covers a concurrent insert of the same row.
async function openProposal(trx: Tx, companyId: string, supplierId: string, line: LineToMap, candidate: string | null): Promise<string> {
  const code = line.code.trim() || null;
  const find = () => {
    let q = trx.selectFrom('item_mapping_proposal').select('id').where('supplier_id', '=', supplierId).where('status', '=', 'open');
    q = code
      ? q.where('supplier_code', '=', code)
      : q.where('supplier_code', 'is', null).where(sql`lower(supplier_name)`, '=', sql`lower(${line.name})`).where(sql`lower(unit)`, '=', sql`lower(${line.unit})`);
    return q.executeTakeFirst();
  };
  const existing = await find();
  if (existing) return existing.id;
  await trx
    .insertInto('item_mapping_proposal')
    .values({
      org_id: CURRENT_ORG,
      company_id: companyId,
      supplier_id: supplierId,
      supplier_code: code,
      supplier_name: line.name,
      unit: line.unit,
      line_text: line.text,
      source: toJsonb(line.source),
      candidate_supplier_item_id: candidate,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
  const row = await find();
  if (!row) throw new Error(`could not open an item mapping proposal for supplier ${supplierId}`);
  return row.id;
}

export const listOpenItemProposals = (trx: Tx, companyId: string) =>
  trx.selectFrom('item_mapping_proposal').selectAll().where('company_id', '=', companyId).where('status', '=', 'open').orderBy('created_at').orderBy('id').execute();

// ── map_items agent ────────────────────────────────────────────────────────

// The input of the map_items task (packages/agents tasks/map_items.ts): the
// supplier's open rows not yet given to the agent, and the company's items
// valid on `date`. null when the supplier isn't visible or nothing is open.
export interface MapItemsData {
  supplier: string;
  items: { code: string; name: string; unit: string; recipeUnit: string }[];
  lines: { id: string; code: string; name: string; unit: string; text: string }[];
}

export async function loadMapItemsInput(trx: Tx, supplierId: string, date: string): Promise<MapItemsData | null> {
  const supplier = await trx.selectFrom('supplier').select(['name', 'company_id']).where('id', '=', supplierId).executeTakeFirst();
  if (!supplier) return null;
  const open = await trx
    .selectFrom('item_mapping_proposal')
    .select(['id', 'supplier_code', 'supplier_name', 'unit', 'line_text'])
    .where('supplier_id', '=', supplierId)
    .where('status', '=', 'open')
    .where('agent_call_id', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  if (!open.length) return null;
  const items = await trx
    .selectFrom('item')
    .select(['code', 'name', 'unit', 'recipe_unit'])
    .where('company_id', '=', supplier.company_id)
    .where('valid_from', '<=', date)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', date)]))
    .orderBy('code')
    .execute();
  return {
    supplier: supplier.name,
    items: items.map((it) => ({ code: it.code, name: it.name, unit: it.unit, recipeUnit: it.recipe_unit })),
    lines: open.map((l) => ({ id: l.id, code: l.supplier_code ?? '', name: l.supplier_name, unit: l.unit, text: l.line_text })),
  };
}

// A verified map_items proposal (verifyItemProposals): line = proposal row id,
// item = our item code.
export interface VerifiedProposal {
  line: string;
  item: string;
  confidence: MappingConfidence;
  quote: string;
}

// Stores the proposals on rows that are still open and not yet proposed for.
// Nothing is applied: the row stays open until a person confirms or rejects it.
export async function recordItemProposals(trx: Tx, callId: string, supplierId: string, proposals: readonly VerifiedProposal[]): Promise<number> {
  const supplier = await trx.selectFrom('supplier').select('company_id').where('id', '=', supplierId).executeTakeFirst();
  if (!supplier) throw new Error(`supplier ${supplierId} not found`);
  let stored = 0;
  for (const p of proposals) {
    const item = await trx.selectFrom('item').select('id').where('company_id', '=', supplier.company_id).where('code', '=', p.item).executeTakeFirst();
    if (!item) continue;
    const updated = await trx
      .updateTable('item_mapping_proposal')
      .set({ proposed_item_id: item.id, confidence: p.confidence, quote: p.quote, agent_call_id: callId })
      .where('id', '=', p.line)
      .where('supplier_id', '=', supplierId)
      .where('status', '=', 'open')
      .where('agent_call_id', 'is', null)
      .executeTakeFirst();
    stored += Number(updated.numUpdatedRows);
  }
  return stored;
}

// ── A person decides ───────────────────────────────────────────────────────

export interface MappingDecision {
  proposalId: string;
  itemId: string; // the item the person chose (the proposal's or another one)
  factor: Decimal; // stock units per supplier unit, used when a supplier item is written
  validFrom: string;
}

async function openRow(trx: Tx, id: string): Promise<ItemMappingProposalRow> {
  const row = await trx.selectFrom('item_mapping_proposal').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!row) throw new Error(`item mapping proposal ${id} not found`);
  if (row.status !== 'open') throw new Error(`item mapping proposal ${id} is already ${row.status}`);
  return row;
}

// Bulk confirm. A row with a supplier code gets a supplier_item (or reuses the
// one for that code if it maps to the same item), so the next line with the
// code maps automatically. Returns the supplier item per row (null for a row
// with no code and no matching candidate).
export async function confirmItemProposals(trx: Tx, actor: { userId: string }, decisions: readonly MappingDecision[]): Promise<{ proposalId: string; supplierItemId: string | null }[]> {
  const results: { proposalId: string; supplierItemId: string | null }[] = [];
  for (const d of decisions) {
    const before = await openRow(trx, d.proposalId);
    const item = await trx.selectFrom('item').select('id').where('id', '=', d.itemId).where('company_id', '=', before.company_id).executeTakeFirst();
    if (!item) throw new Error(`item ${d.itemId} is not an item of the proposal's company`);

    let supplierItemId: string | null = null;
    if (before.supplier_code !== null) {
      const existing = await trx
        .selectFrom('supplier_item')
        .select(['id', 'item_id'])
        .where('supplier_id', '=', before.supplier_id)
        .where('supplier_code', '=', before.supplier_code)
        .executeTakeFirst();
      if (existing && existing.item_id !== d.itemId) throw new Error(`supplier code ${before.supplier_code} is already mapped to another item; edit that supplier item instead`);
      supplierItemId =
        existing?.id ??
        (
          await createSupplierItem(trx, actor, {
            supplierId: before.supplier_id,
            itemId: d.itemId,
            code: before.supplier_code,
            name: before.supplier_name,
            unit: before.unit,
            factor: d.factor,
            validFrom: d.validFrom,
          })
        ).id;
    } else if (before.candidate_supplier_item_id !== null) {
      const candidate = await trx.selectFrom('supplier_item').select('item_id').where('id', '=', before.candidate_supplier_item_id).executeTakeFirst();
      if (candidate?.item_id === d.itemId) supplierItemId = before.candidate_supplier_item_id;
    }

    const after = await trx
      .updateTable('item_mapping_proposal')
      .set({ status: 'confirmed', item_id: d.itemId, supplier_item_id: supplierItemId, decided_by: actor.userId, decided_at: sql<Date>`now()` })
      .where('id', '=', d.proposalId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(trx, { actor, action: 'item_mapping.confirm', entity: 'item_mapping_proposal', id: d.proposalId, before, after });
    results.push({ proposalId: d.proposalId, supplierItemId });
  }
  return results;
}

export async function rejectItemProposals(trx: Tx, actor: { userId: string }, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const before = await openRow(trx, id);
    const after = await trx
      .updateTable('item_mapping_proposal')
      .set({ status: 'rejected', decided_by: actor.userId, decided_at: sql<Date>`now()` })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(trx, { actor, action: 'item_mapping.reject', entity: 'item_mapping_proposal', id, before, after });
  }
}
