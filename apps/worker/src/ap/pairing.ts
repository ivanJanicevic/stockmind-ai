// Pairing by reference (E10-T2), the default Pairer (seams.ts). It replaces
// the prototype's pairing by file name (src/ap.ts loadCases).
//
// The exact rule: same company, same supplier PIB, and the invoice's
// delivery-note reference equal to the receipt's note number after `compact`
// (packages/domain/src/pairing.ts). One invoice may cite several receipts
// (partial deliveries invoiced together); it pairs once every cited receipt
// is confirmed. Never paired silently, a person pairs instead
// (awaiting_pairing, then pair_confirmed in cases.ts confirmPair):
//   - two confirmed receipts of the supplier with the same number;
//   - a cited receipt already used by another invoice, or another open
//     invoice citing the same number (many invoices ↔ one receipt);
//   - no reference on the invoice while candidate receipts exist (same
//     supplier, delivered within 7 days, ranked by item overlap and amount);
//   - an invoice from a supplier we don't know (no PIB match), so no receipt
//     can be found by PIB.
// An invoice whose cited number matches no receipt yet waits in
// awaiting_receipt: the receipt usually comes later. Per-supplier rules such
// as "pair by date + items" for suppliers that never print a note number come
// after the pilot (E10-T2 risks).
//
// The lookups only read. They run in case.pair's transaction, under its
// per-company lock (cases.ts).

import type { InvoiceDoc } from '../../../../packages/domain/src/documents.js';
import { noteRefs } from '../../../../packages/domain/src/pairing.js';
import { compact } from '../../../../packages/domain/src/parsing.js';
import { candidatesFor, openInvoiceCases, receiptsWithNoteNo } from '../../../../packages/db/src/repositories/pairing.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import type { InvoiceToPair, Pairer, Pairing, ReceiptToPair } from './seams.js';

const NONE: Pairing = { kind: 'none' };
const ambiguous = (reason: string): Pairing => ({ kind: 'ambiguous', reason });

// The invoice's delivery-note reference: today the reading's deliveryNote
// field (PDF / scan, verified against the text by verifyInvoice).
// TODO(OQ-09, E08-T3): a SEF invoice parsed from UBL will carry the reference
// in a UBL element; which one the Serbian profile uses is open question
// OQ-09. Read it here once known; nothing UBL-specific is assumed until then.
export const deliveryNoteReference = (invoice: InvoiceDoc): string => invoice.deliveryNote.value;

async function receiptsForInvoice(trx: Tx, inv: InvoiceToPair): Promise<Pairing> {
  const pib = inv.invoice.supplierPib.value.trim();
  if (!inv.supplierId) return ambiguous(`no supplier with PIB ${pib}: a person pairs the invoice`);
  const refs = noteRefs(deliveryNoteReference(inv.invoice));

  if (!refs.length) {
    const candidates = await candidatesFor(trx, inv.companyId, inv.invoice);
    return candidates.length ? ambiguous(`the invoice cites no delivery note; ${candidates.length} candidate receipt(s) of the supplier`) : NONE;
  }

  const others = (await openInvoiceCases(trx, inv.companyId, pib, ['awaiting_receipt', 'awaiting_pairing'])).filter((c) => c.id !== inv.caseId);
  const found: string[] = [];
  let waiting = false;
  for (const ref of refs) {
    if (others.some((c) => noteRefs(c.reference).includes(ref))) return ambiguous(`another open invoice also cites delivery note ${ref}`);
    const receipts = await receiptsWithNoteNo(trx, inv.companyId, pib, ref);
    if (receipts.length > 1) return ambiguous(`${receipts.length} confirmed receipts with delivery-note number ${ref}`);
    const [receipt] = receipts;
    if (!receipt) {
      waiting = true;
      continue;
    }
    if (receipt.usedBy) return ambiguous(`the receipt for delivery note ${ref} is already paired with another invoice`);
    found.push(receipt.id);
  }
  return waiting ? NONE : { kind: 'paired', receiptIds: found };
}

// The supplier's awaiting_receipt invoices that cite this receipt's number,
// then those that cite no number (this receipt may be a candidate for them).
async function casesForReceipt(trx: Tx, r: ReceiptToPair): Promise<string[]> {
  const receipt = await trx
    .selectFrom('receipt')
    .innerJoin('supplier', 'supplier.id', 'receipt.supplier_id')
    .select(['receipt.delivery_note_no', 'receipt.delivery_note_document_id', 'supplier.pib'])
    .where('receipt.id', '=', r.receiptId)
    .executeTakeFirst();
  if (!receipt) return [];
  const noteNo = receipt.delivery_note_no?.trim() || (await noteNumberRead(trx, receipt.delivery_note_document_id));
  const ref = compact(noteNo ?? '');
  const waiting = await openInvoiceCases(trx, r.companyId, receipt.pib, ['awaiting_receipt']);
  const citing = ref ? waiting.filter((c) => noteRefs(c.reference).includes(ref)) : [];
  const unreferenced = waiting.filter((c) => noteRefs(c.reference).length === 0);
  return [...citing, ...unreferenced].map((c) => c.id);
}

// The note number the delivery note's latest reading printed.
async function noteNumberRead(trx: Tx, documentId: string | null): Promise<string | null> {
  if (!documentId) return null;
  const e = await trx
    .selectFrom('extraction')
    .select('payload')
    .where('document_id', '=', documentId)
    .where('payload_kind', '=', 'delivery_note')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const value = (e?.payload as unknown as { noteNumber?: { value?: unknown } } | undefined)?.noteNumber?.value;
  return typeof value === 'string' ? value : null;
}

export const REFERENCE_PAIRING: Pairer = { receiptsForInvoice, casesForReceipt };
