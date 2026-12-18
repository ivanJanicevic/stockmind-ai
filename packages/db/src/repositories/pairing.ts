// Pairing lookups (E10-T2): which confirmed receipts carry a delivery-note
// number, which ones no invoice uses yet, the receipts of a case, and the
// open invoice cases of a supplier with the reference their invoice cites.
// The rule itself is in the domain (pairing.ts) and the worker
// (apps/worker/src/ap/pairing.ts).
//
// A receipt's note number is receipt.delivery_note_no, or, when the receipt
// has none, the number its delivery note's latest reading printed. Numbers
// are compared after `compact` (here in SQL, the same as matchInputs.ts does
// for register numbers). A receipt is "in use" when a case with an invoice
// has it, as its first receipt (ap_case.receipt_id) or a later one
// (ap_case_receipt); a receipt-only case (awaiting_invoice) doesn't count.

import { sql, type RawBuilder } from 'kysely';

import type { InvoiceDoc } from '../../../domain/src/documents.js';
import { PAIRING_WINDOW_DAYS, rankCandidates, type CandidateReceipt, type PairingCandidate } from '../../../domain/src/pairing.js';
import { compact } from '../../../domain/src/parsing.js';
import type { ApCaseState } from '../schema.js';
import type { Tx } from '../tx.js';

const NOTE_NO = sql<string | null>`coalesce(
  nullif(btrim(receipt.delivery_note_no), ''),
  (select e.payload->'noteNumber'->>'value' from extraction e
    where e.document_id = receipt.delivery_note_document_id and e.payload_kind = 'delivery_note'
    order by e.created_at desc, e.id desc limit 1)
)`;
const compacted = (value: RawBuilder<string | null>) => sql<string>`upper(regexp_replace(${value}, '[[:space:]]+', '', 'g'))`;
const USED_BY = sql<string | null>`coalesce(
  (select c.id from ap_case c where c.receipt_id = receipt.id and c.invoice_document_id is not null order by c.created_at, c.id limit 1),
  (select cr.case_id from ap_case_receipt cr where cr.receipt_id = receipt.id)
)`;

export interface PairingReceipt {
  id: string;
  noteNo: string | null;
  deliveryDate: string;
  locationId: string;
  usedBy: string | null; // the invoice case that has this receipt
}

const receiptsOfSupplier = (trx: Tx, companyId: string, supplierPib: string) =>
  trx
    .selectFrom('receipt')
    .innerJoin('supplier', 'supplier.id', 'receipt.supplier_id')
    .select(['receipt.id', 'receipt.delivery_date', 'receipt.location_id', NOTE_NO.as('note_no'), USED_BY.as('used_by')])
    .where('receipt.company_id', '=', companyId)
    .where('receipt.status', '=', 'confirmed')
    .where('supplier.pib', '=', supplierPib.trim());

const pairingReceipt = (r: { id: string; delivery_date: string; location_id: string; note_no: string | null; used_by: string | null }): PairingReceipt => ({
  id: r.id,
  noteNo: r.note_no,
  deliveryDate: r.delivery_date,
  locationId: r.location_id,
  usedBy: r.used_by,
});

// The supplier's confirmed receipts whose note number is `noteNo` after compact.
export async function receiptsWithNoteNo(trx: Tx, companyId: string, supplierPib: string, noteNo: string): Promise<PairingReceipt[]> {
  const rows = await receiptsOfSupplier(trx, companyId, supplierPib)
    .where(compacted(NOTE_NO), '=', compact(noteNo))
    .orderBy('receipt.delivery_date')
    .orderBy('receipt.id')
    .execute();
  return rows.map(pairingReceipt);
}

// The supplier's confirmed receipts no invoice uses yet, with their lines;
// with an issue date, only those delivered within PAIRING_WINDOW_DAYS of it.
export async function freeReceipts(trx: Tx, companyId: string, supplierPib: string, issueDate: string | null): Promise<CandidateReceipt[]> {
  let query = receiptsOfSupplier(trx, companyId, supplierPib).where(USED_BY, 'is', null);
  if (issueDate) {
    query = query
      .where('receipt.delivery_date', '>=', sql<string>`${issueDate}::date - ${PAIRING_WINDOW_DAYS}::int`)
      .where('receipt.delivery_date', '<=', sql<string>`${issueDate}::date + ${PAIRING_WINDOW_DAYS}::int`);
  }
  const receipts = await query.orderBy('receipt.delivery_date').orderBy('receipt.id').execute();
  if (!receipts.length) return [];
  const lines = await trx
    .selectFrom('receipt_line')
    .select(['receipt_id', 'supplier_code', 'quantity'])
    .where(
      'receipt_id',
      'in',
      receipts.map((r) => r.id)
    )
    .orderBy('receipt_id')
    .orderBy('line_no')
    .execute();
  return receipts.map((r) => ({
    receiptId: r.id,
    noteNo: r.note_no,
    deliveryDate: r.delivery_date,
    lines: lines.filter((l) => l.receipt_id === r.id).map((l) => ({ code: l.supplier_code, quantity: l.quantity })),
  }));
}

// The invoice case using each of these receipts, if any.
export async function receiptUse(trx: Tx, receiptIds: string[]): Promise<Map<string, string | null>> {
  if (!receiptIds.length) return new Map();
  const rows = await trx.selectFrom('receipt').select(['receipt.id', USED_BY.as('used_by')]).where('receipt.id', 'in', receiptIds).execute();
  return new Map(rows.map((r) => [r.id, r.used_by]));
}

// The case's receipts: ap_case.receipt_id, then ap_case_receipt by ordinal.
// [] when the case isn't visible or has none.
export async function caseReceiptIds(trx: Tx, caseId: string): Promise<string[]> {
  const c = await trx.selectFrom('ap_case').select('receipt_id').where('id', '=', caseId).executeTakeFirst();
  if (!c?.receipt_id) return [];
  const more = await trx.selectFrom('ap_case_receipt').select('receipt_id').where('case_id', '=', caseId).orderBy('ordinal').execute();
  return [c.receipt_id, ...more.map((m) => m.receipt_id)];
}

// Adds the second and later receipts of a case, numbered after the ones it has.
export async function addCaseReceipts(trx: Tx, orgId: string, caseId: string, receiptIds: string[]): Promise<void> {
  if (!receiptIds.length) return;
  const last = await trx
    .selectFrom('ap_case_receipt')
    .select((eb) => eb.fn.max<number>('ordinal').as('n'))
    .where('case_id', '=', caseId)
    .executeTakeFirst();
  const from = Math.max(Number(last?.n ?? 1), 1) + 1;
  await trx
    .insertInto('ap_case_receipt')
    .values(receiptIds.map((receiptId, i) => ({ org_id: orgId, case_id: caseId, receipt_id: receiptId, ordinal: from + i })))
    .execute();
}

export interface OpenInvoiceCase {
  id: string;
  state: ApCaseState;
  reference: string; // the invoice's delivery-note reference as read ('' when none)
}

// The supplier's invoice cases in these states, with the reference their
// invoice reading cites. Cases of an unknown supplier (no supplier_id) aren't
// any supplier's.
export async function openInvoiceCases(trx: Tx, companyId: string, supplierPib: string, states: ApCaseState[]): Promise<OpenInvoiceCase[]> {
  const rows = await trx
    .selectFrom('ap_case')
    .innerJoin('supplier', 'supplier.id', 'ap_case.supplier_id')
    .innerJoin('extraction', 'extraction.id', 'ap_case.invoice_extraction_id')
    .select(['ap_case.id', 'ap_case.state', sql<string | null>`extraction.payload->'deliveryNote'->>'value'`.as('reference')])
    .where('ap_case.company_id', '=', companyId)
    .where('ap_case.state', 'in', states)
    .where('supplier.pib', '=', supplierPib.trim())
    .orderBy('ap_case.created_at')
    .orderBy('ap_case.id')
    .execute();
  return rows.map((r) => ({ id: r.id, state: r.state, reference: r.reference ?? '' }));
}

// Ranked candidate receipts for an invoice (rankCandidates): the free
// receipts of the invoice's supplier around its issue date.
export async function candidatesFor(trx: Tx, companyId: string, invoice: InvoiceDoc): Promise<PairingCandidate[]> {
  const issue = /^\d{4}-\d{2}-\d{2}$/.test(invoice.issueDate.value) ? invoice.issueDate.value : null;
  return rankCandidates(invoice, await freeReceipts(trx, companyId, invoice.supplierPib.value, issue));
}

// The candidates the case view shows for a case awaiting pairing. [] when
// the case isn't visible or has no invoice reading.
export async function pairingCandidates(trx: Tx, caseId: string): Promise<PairingCandidate[]> {
  const c = await trx
    .selectFrom('ap_case')
    .innerJoin('extraction', 'extraction.id', 'ap_case.invoice_extraction_id')
    .select(['ap_case.company_id', 'extraction.payload_kind', 'extraction.payload'])
    .where('ap_case.id', '=', caseId)
    .executeTakeFirst();
  if (!c || c.payload_kind !== 'invoice') return [];
  return candidatesFor(trx, c.company_id, c.payload as InvoiceDoc);
}
