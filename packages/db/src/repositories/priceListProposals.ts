// Price-list readings (E07-T6). A supplier's text-PDF price list is read by
// the extract_price_list agent (apps/worker/src/extractPriceList.ts); this is
// the database side:
//   loadPriceListText         the document's pdf_text layer, the agent's input;
//   recordPriceListProposal   stores the checked rows (checkPriceList) with
//                             the agent_call_id; nothing is applied;
//   confirmPriceListProposal  a person picks the verified rows to import and
//                             the list's validity; only then is a price list
//                             created (createPriceList), each line citing the
//                             document line its price was quoted from;
//   rejectPriceListProposal   closes the proposal, nothing imported.
// Rows with problems can't be imported. Only the net price is stored; the
// name and unit stay on the proposal and in the line's quote.

import { sql, type Selectable } from 'kysely';

import type { CheckedPriceListRow } from '../../../domain/src/documents.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import { audit } from '../audit.js';
import { toJsonb } from '../codec.js';
import type { PriceListProposalTable } from '../schema.js';
import type { Tx } from '../tx.js';
import { changePrice, createPriceList, type NewPriceLine } from './priceLists.js';

export type PriceListProposalRow = Selectable<PriceListProposalTable>;

// A stored price list's text, as the agent reads and code verifies it: its
// pdf_text lines joined with '\n' (line n of the text is document_text line
// n). null when the document isn't a visible price list or has no PDF text
// (scans need OCR first, E09-T2).
export async function loadPriceListText(trx: Tx, documentId: string): Promise<{ companyId: string; file: string; text: string } | null> {
  const doc = await trx.selectFrom('document').select(['id', 'company_id', 'kind', 'original_name']).where('id', '=', documentId).executeTakeFirst();
  if (!doc || doc.kind !== 'price_list') return null;
  const lines = await trx.selectFrom('document_text').select('text').where('document_id', '=', doc.id).where('layer', '=', 'pdf_text').orderBy('line_no').execute();
  if (!lines.length) return null;
  return { companyId: doc.company_id, file: doc.original_name ?? doc.id, text: lines.map((l) => l.text).join('\n') };
}

// Stores one reading as an open proposal. The supplier must belong to the
// document's company.
export async function recordPriceListProposal(
  trx: Tx,
  reading: { documentId: string; supplierId: string; agentCallId: string; rows: readonly CheckedPriceListRow[] }
): Promise<string> {
  const doc = await trx.selectFrom('document').select(['org_id', 'company_id']).where('id', '=', reading.documentId).executeTakeFirst();
  if (!doc) throw new Error(`document ${reading.documentId} not found`);
  const supplier = await trx.selectFrom('supplier').select('id').where('id', '=', reading.supplierId).where('company_id', '=', doc.company_id).executeTakeFirst();
  if (!supplier) throw new Error(`supplier ${reading.supplierId} not found in the document's company`);
  const { id } = await trx
    .insertInto('price_list_proposal')
    .values({
      org_id: doc.org_id,
      company_id: doc.company_id,
      supplier_id: supplier.id,
      document_id: reading.documentId,
      agent_call_id: reading.agentCallId,
      rows: toJsonb([...reading.rows]),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

async function openProposal(trx: Tx, id: string): Promise<PriceListProposalRow> {
  const row = await trx.selectFrom('price_list_proposal').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!row) throw new Error(`price list proposal ${id} not found`);
  if (row.status !== 'open') throw new Error(`price list proposal ${id} is already ${row.status}`);
  return row;
}

export interface PriceListConfirmation {
  proposalId: string;
  name: string;
  validFrom: string; // the list's first day, chosen by the person (usually the printed "Važi od")
  validTo?: string;
  rows: readonly number[]; // indexes of the proposal's rows to import; each must be verified
}

// Creates the price list from the chosen rows. A row whose printed valid-from
// date is after the list's first day becomes a price change from that day.
// Returns the price list id.
export async function confirmPriceListProposal(trx: Tx, actor: { userId: string }, c: PriceListConfirmation): Promise<string> {
  const before = await openProposal(trx, c.proposalId);
  if (!c.rows.length) throw new Error(`price list proposal ${c.proposalId}: no rows chosen`);
  if (new Set(c.rows).size !== c.rows.length) throw new Error(`price list proposal ${c.proposalId}: a row is chosen twice`);
  const chosen = c.rows.map((i) => {
    const row = before.rows[i];
    if (!row) throw new Error(`price list proposal ${c.proposalId} has no row ${i}`);
    if (row.problems.length || row.line < 1) throw new Error(`price list proposal ${c.proposalId}: row ${i} (${row.code.value}) is not verified: ${row.problems.join('; ')}`);
    const source: SourceRef = { documentId: before.document_id, locator: { kind: 'line', n: row.line }, quote: row.price.quote };
    const line: NewPriceLine = { supplierCode: row.code.value.trim(), unitPrice: row.price.value, vatRate: row.vatRate.value, source };
    return { from: row.validFrom.value, line };
  });
  const later = chosen.filter((r) => r.from > c.validFrom).sort((a, b) => a.from.localeCompare(b.from));
  const priceListId = await createPriceList(
    trx,
    { orgId: before.org_id, companyId: before.company_id },
    {
      supplierId: before.supplier_id,
      name: c.name,
      validFrom: c.validFrom,
      ...(c.validTo !== undefined && { validTo: c.validTo }),
      documentId: before.document_id,
      lines: chosen.filter((r) => !(r.from > c.validFrom)).map((r) => r.line),
    },
    actor
  );
  for (const r of later) await changePrice(trx, { ...r.line, supplierId: before.supplier_id, validFrom: r.from }, actor);

  const after = await trx
    .updateTable('price_list_proposal')
    .set({ status: 'confirmed', price_list_id: priceListId, decided_by: actor.userId, decided_at: sql<Date>`now()` })
    .where('id', '=', c.proposalId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'price_list_proposal.confirm', entity: 'price_list_proposal', id: c.proposalId, before, after: { ...after, importedRows: c.rows } });
  return priceListId;
}

export async function rejectPriceListProposal(trx: Tx, actor: { userId: string }, id: string): Promise<void> {
  const before = await openProposal(trx, id);
  const after = await trx
    .updateTable('price_list_proposal')
    .set({ status: 'rejected', decided_by: actor.userId, decided_at: sql<Date>`now()` })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(trx, { actor, action: 'price_list_proposal.reject', entity: 'price_list_proposal', id, before, after });
}
