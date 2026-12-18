// Receipts (our receiving record) and AP cases.

import type { NoteDoc } from '../../../domain/src/documents.js';
import type { Minor } from '../../../domain/src/money.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import { toJsonb } from '../codec.js';
import type { ApCaseState, CaseMatchType } from '../schema.js';
import type { Tx } from '../tx.js';
import type { CompanyScope } from './documents.js';

export interface NewReceipt {
  locationId: string;
  supplierId: string;
  note: NoteDoc; // the delivery note as read
  noteDocumentId: string;
  itemIdsBySupplierCode: ReadonlyMap<string, string>;
  createdBy?: string;
}

// A draft receipt with one line per delivery-note line. Every field cites the
// printed note row it came from.
export async function createReceipt(trx: Tx, scope: CompanyScope, r: NewReceipt): Promise<string> {
  const { id } = await trx
    .insertInto('receipt')
    .values({
      org_id: scope.orgId,
      company_id: scope.companyId,
      location_id: r.locationId,
      supplier_id: r.supplierId,
      delivery_note_document_id: r.noteDocumentId,
      delivery_note_no: r.note.noteNumber.value,
      delivery_date: r.note.deliveryDate.value,
      created_by: r.createdBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (r.note.lines.length) {
    await trx
      .insertInto('receipt_line')
      .values(
        r.note.lines.map((l, i) => {
          const source: SourceRef = { documentId: r.noteDocumentId, locator: { kind: 'line', n: 0 }, quote: l.quote };
          return {
            org_id: scope.orgId,
            receipt_id: id,
            line_no: i + 1,
            item_id: r.itemIdsBySupplierCode.get(l.code) ?? null,
            supplier_code: l.code,
            name: l.name,
            quantity: l.quantity,
            unit: l.unit,
            expiry_date: l.expiryDate || null,
            sources: toJsonb<Record<string, SourceRef>>({ code: source, name: source, quantity: source, unit: source, ...(l.expiryDate ? { expiryDate: source } : {}) }),
          };
        })
      )
      .execute();
  }
  return id;
}

// From here on the receipt and its lines are immutable (database triggers).
export async function confirmReceipt(trx: Tx, receiptId: string, userId: string): Promise<void> {
  const { numUpdatedRows } = await trx
    .updateTable('receipt')
    .set({ status: 'confirmed', confirmed_by: userId, confirmed_at: new Date() })
    .where('id', '=', receiptId)
    .where('status', '=', 'draft')
    .executeTakeFirst();
  if (numUpdatedRows !== 1n) throw new Error(`receipt ${receiptId} is not a draft`);
}

export interface NewApCase {
  caseRef?: string;
  locationId?: string;
  supplierId?: string;
  matchType: CaseMatchType;
  state: ApCaseState;
  invoiceDocumentId?: string;
  invoiceExtractionId?: string;
  receiptId?: string;
  invoiceNo?: string;
  registerNo?: string;
  amount?: Minor;
  issueDate?: string;
  dueDate?: string;
}

export async function createApCase(trx: Tx, scope: CompanyScope, c: NewApCase): Promise<string> {
  const { id } = await trx
    .insertInto('ap_case')
    .values({
      org_id: scope.orgId,
      company_id: scope.companyId,
      case_ref: c.caseRef ?? null,
      location_id: c.locationId ?? null,
      supplier_id: c.supplierId ?? null,
      match_type: c.matchType,
      state: c.state,
      invoice_document_id: c.invoiceDocumentId ?? null,
      invoice_extraction_id: c.invoiceExtractionId ?? null,
      receipt_id: c.receiptId ?? null,
      invoice_no: c.invoiceNo ?? null,
      register_no: c.registerNo ?? null,
      amount: c.amount ?? null,
      issue_date: c.issueDate ?? null,
      due_date: c.dueDate ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}
