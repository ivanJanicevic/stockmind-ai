// Imported rows that cite their file: POS receipt lines, the purchase register
// and operating costs. Each row keeps its source_line in the imported
// document, so a database SourceRef can still name the file row (D9).
// Callers pass rows from the same mappers the fixture loader uses
// (src/data/load.ts).

import type { Cost, Purchase, Sale } from '../../../domain/src/dataset.js';
import type { Tx } from '../tx.js';
import type { CompanyScope } from './documents.js';

const CHUNK = 500; // rows per INSERT, well under the 65535 parameter limit

async function insertChunked<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) await insert(rows.slice(i, i + CHUNK));
}

// One POS export for one location. productIds maps the POS article code to
// the product row (a code with no product row keeps product_id null).
export async function importPosExport(
  trx: Tx,
  scope: CompanyScope & { locationId: string },
  documentId: string,
  sales: Sale[],
  productIds: ReadonlyMap<number, string>,
  importedBy?: string
): Promise<string> {
  if (!sales.length) throw new Error('POS export has no rows');
  const days = sales.map((s) => s.date).sort();
  const { id } = await trx
    .insertInto('pos_import')
    .values({
      org_id: scope.orgId,
      company_id: scope.companyId,
      location_id: scope.locationId,
      document_id: documentId,
      period_from: days[0]!,
      period_to: days.at(-1)!,
      row_count: sales.length,
      imported_by: importedBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await insertChunked(sales, (chunk) =>
    trx
      .insertInto('pos_receipt_line')
      .values(
        chunk.map((s) => ({
          org_id: scope.orgId,
          pos_import_id: id,
          location_id: scope.locationId,
          source_line: s.line,
          pfr_number: s.receipt,
          transaction_type: s.refund ? ('refund' as const) : ('sale' as const),
          sale_date: s.date,
          sale_time: s.time,
          business_day: s.businessDay,
          product_id: productIds.get(s.code) ?? null,
          product_code: String(s.code),
          name: s.name,
          quantity: s.qty,
          unit_price: s.unitPrice,
          vat_rate: String(s.vatRate),
          amount: s.amount,
          payment_method: s.paymentMethod,
        }))
      )
      .execute()
  );
  return id;
}

// The purchase register (D7). supplierIds maps the supplier name as printed in
// the register to the supplier row; a supplier with no master record keeps
// supplier_id null.
export async function importPurchaseRegister(
  trx: Tx,
  scope: CompanyScope,
  documentId: string,
  purchases: Purchase[],
  supplierIds: ReadonlyMap<string, string>
): Promise<void> {
  await insertChunked(purchases, (chunk) =>
    trx
      .insertInto('purchase_register_line')
      .values(
        chunk.map((p) => ({
          org_id: scope.orgId,
          company_id: scope.companyId,
          document_id: documentId,
          source_line: p.line,
          purchase_date: p.date,
          supplier_id: supplierIds.get(p.supplier) ?? null,
          supplier_name: p.supplier,
          invoice_no: p.invoiceNo,
          note_no: p.noteNo,
          supplier_code: p.supplierCode,
          name: p.name,
          unit: p.unit,
          quantity: p.qty,
          unit_price: p.price,
          vat_rate: String(p.vatRate),
          total_incl_vat: p.totalInclVat,
        }))
      )
      .execute()
  );
}

// Monthly operating costs excl. VAT (D7).
export async function importOperatingCosts(trx: Tx, scope: CompanyScope, documentId: string, costs: Cost[]): Promise<void> {
  await insertChunked(costs, (chunk) =>
    trx
      .insertInto('operating_cost')
      .values(
        chunk.map((c) => ({
          org_id: scope.orgId,
          company_id: scope.companyId,
          document_id: documentId,
          source_line: c.line,
          month: c.month,
          category: c.category,
          net_amount: c.net,
        }))
      )
      .execute()
  );
}
