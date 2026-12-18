// missing_invoice / missing_receipt (E10-T3), report only: the prototype's
// missingDocuments rebuilt on the database, by key lookups instead of
// searching invoice texts. For one company and period (dates inclusive):
//   - confirmed receipts with no invoice yet (no case with this receipt has an
//     invoice document): missing_invoice;
//   - three-way invoices waiting for their receipt (awaiting_receipt or
//     awaiting_pairing): missing_receipt;
//   - purchase-register invoices whose number (compact) is no case's invoice,
//     corrected-original or revision number: missing_invoice.
// Each waits at least `afterDays` days on `asOf`. No case is held by it; the
// period checklist (E11-T5) shows it. An invoice whose reading failed has no
// number yet (needs_manual_reading), so its register invoice is listed until
// a person enters the fields (E10-T6).

import { missingCounterparts, type MissingCounterpart, type OpenDocument } from '../../../domain/src/apChecks.js';
import { missingDocuments } from '../../../domain/src/ap.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import type { Tx } from '../tx.js';
import { purchaseOf } from './dataset.js';

export interface MissingDocumentsQuery {
  from: string;
  to: string;
  asOf: string; // the report day
  afterDays: number;
}

const row = (table: string, id: string, version?: number): SourceRef => ({ locator: { kind: 'row', table, id, ...(version !== undefined ? { version } : {}) } });

// [] when the company isn't visible.
export async function loadMissingDocuments(trx: Tx, companyId: string, q: MissingDocumentsQuery): Promise<MissingCounterpart[]> {
  const company = await trx.selectFrom('company').select('id').where('id', '=', companyId).executeTakeFirst();
  if (!company) return [];

  const receipts = await trx
    .selectFrom('receipt as r')
    .innerJoin('supplier as s', 's.id', 'r.supplier_id')
    .select(['r.id', 'r.delivery_note_no', 'r.delivery_date', 's.name'])
    .where('r.company_id', '=', companyId)
    .where('r.status', '=', 'confirmed')
    .where('r.delivery_date', '>=', q.from)
    .where('r.delivery_date', '<=', q.to)
    .where((eb) => eb.not(eb.exists(eb.selectFrom('ap_case as a').select('a.id').whereRef('a.receipt_id', '=', 'r.id').where('a.invoice_document_id', 'is not', null))))
    // A further receipt of an invoice case (E10-T2, ap_case_receipt) has its invoice too.
    .where((eb) =>
      eb.not(eb.exists(eb.selectFrom('ap_case_receipt as cr').innerJoin('ap_case as a', 'a.id', 'cr.case_id').select('cr.id').whereRef('cr.receipt_id', '=', 'r.id').where('a.invoice_document_id', 'is not', null)))
    )
    .orderBy('r.delivery_date')
    .orderBy('r.id')
    .execute();

  const invoices = await trx
    .selectFrom('ap_case as a')
    .leftJoin('supplier as s', 's.id', 'a.supplier_id')
    .select(['a.id', 'a.version', 'a.invoice_no', 'a.issue_date', 'a.amount', 'a.invoice_document_id', 's.name'])
    .where('a.company_id', '=', companyId)
    .where('a.match_type', '=', 'three_way')
    .where('a.state', 'in', ['awaiting_receipt', 'awaiting_pairing'])
    .where('a.receipt_id', 'is', null)
    .where('a.issue_date', '>=', q.from)
    .where('a.issue_date', '<=', q.to)
    .orderBy('a.issue_date')
    .orderBy('a.id')
    .execute();

  const register = (
    await trx
      .selectFrom('purchase_register_line')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('purchase_date', '>=', q.from)
      .where('purchase_date', '<=', q.to)
      .orderBy('source_line')
      .execute()
  ).map(purchaseOf);
  const cases = await trx.selectFrom('ap_case').select(['id', 'invoice_no', 'corrects_invoice_no']).where('company_id', '=', companyId).execute();
  const revisions = await trx
    .selectFrom('ap_case_revision as v')
    .innerJoin('ap_case as a', 'a.id', 'v.case_id')
    .select('v.invoice_no')
    .where('a.company_id', '=', companyId)
    .execute();
  const held = [...cases.flatMap((c) => [c.invoice_no, c.corrects_invoice_no]), ...revisions.map((v) => v.invoice_no)].filter((n): n is string => n !== null);

  const open: OpenDocument[] = [
    ...receipts.map((r) => ({ kind: 'receipt' as const, number: r.delivery_note_no ?? '', supplier: r.name, date: r.delivery_date, amount: null, sources: [row('receipt', r.id)] })),
    ...invoices.map((a) => ({
      kind: 'invoice' as const,
      number: a.invoice_no ?? '',
      supplier: a.name ?? '',
      date: a.issue_date!,
      amount: a.amount,
      sources: [row('ap_case', a.id, a.version), ...(a.invoice_document_id ? [{ documentId: a.invoice_document_id, locator: { kind: 'line' as const, n: 0 } }] : [])],
    })),
    ...missingDocuments(register, held).map((m) => ({ kind: 'register' as const, number: m.invoiceNo, supplier: m.supplier, date: m.date, amount: m.totalInclVat, sources: m.sources })),
  ];
  return missingCounterparts(open, q.asOf, q.afterDays);
}
