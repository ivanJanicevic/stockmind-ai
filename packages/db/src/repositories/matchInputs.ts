// The three-way match inputs of one AP case, from the database:
//   invoice    its extraction payload (ap_case.invoice_extraction_id, else the
//              latest invoice extraction of the document) and the text it was
//              read from; registerNo = ap_case.register_no (the original's
//              number for a corrected invoice);
//   receipt    our confirmed receiving record (and moreReceipts, the case's
//              later receipts from ap_case_receipt, E10-T2): its lines, number and date,
//              with the delivery note's text and the note extraction's header
//              quotes (and PIB), so verifyNote still checks every value
//              against the printed note. The note is never replaced;
//   priceLines when the invoice's supplier has a price list (E07-T3): its
//              price_list_line rows in force on the delivery date, one per
//              supplier code (priceLinesOn), citing the row and version;
//              registerRef cites the price_list_line table. Otherwise the
//              fallback: purchase_register_line rows with invoice_no =
//              registerNo; registerRef cites the purchase_register_line table;
//   supplier   the supplier with the invoice's PIB and its confirmed account,
//              both valid on the delivery date: of several confirmed accounts
//              (E07-T2), the one the invoice prints, else the latest ('' when
//              there is none, so the bank_account check holds the invoice; a
//              pending or rejected account is never used), citing the
//              supplier row and the account row (the supplier row when there
//              is no account); masterRef cites the supplier table;
//   payer      the company and its default confirmed account;
//   policy     the company's policy in force (companyPolicy, policy.ts:
//              DEFAULT_POLICY when none is stored), and policyVersion its
//              company.policy_version, read in the same query;
//   history    (E10-T3, historyOf) the same supplier's invoices in cases
//              whose invoice document arrived earlier, the payment orders in
//              paid batches, and the record of the account the invoice
//              prints. Only the rows a check would flag are kept, so an
//              unrelated invoice arriving doesn't change the input hash.
// null when the case isn't visible.
//
// loadTwoWayInputs: the same for a two_way_recurring case (no receipt, no
// price lines), with the supplier's recurring_expense rows valid on the
// invoice's issue date.

import { sql } from 'kysely';

import type { MatchInput, Policy, ReceiptInput, Supplier, TwoWayInput } from '../../../domain/src/ap.js';
import { accountOnRecord, isDuplicateCandidate, isPaidAs, type ApHistory, type OtherInvoice, type RecurringExpense } from '../../../domain/src/apChecks.js';
import type { InvoiceDoc, NoteDoc, NoteLine } from '../../../domain/src/documents.js';
import { compact } from '../../../domain/src/parsing.js';
import { priceLinesOn } from '../../../domain/src/priceLists.js';
import type { SourceRef } from '../../../domain/src/sources.js';
import { normalizeAccount } from '../../../domain/src/validation.js';

import { sourceRef } from '../codec.js';
import type { ExtractionKind, TextLayer } from '../schema.js';
import type { Tx } from '../tx.js';
import { purchaseOf } from './dataset.js';
import { priceListLinesOn } from './priceLists.js';
import { companyPolicy } from './policy.js';

export type LoadedMatchInput = MatchInput & { policy: Policy; policyVersion: number; history: ApHistory };
export type LoadedTwoWayInput = TwoWayInput & { policy: Policy; policyVersion: number };

const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

const LAYERS: TextLayer[] = ['ubl', 'pdf_text', 'ocr']; // the first one a document has is the one it was read from

export async function loadMatchInputs(trx: Tx, caseId: string): Promise<LoadedMatchInput | null> {
  const c = await trx.selectFrom('ap_case').selectAll().where('id', '=', caseId).executeTakeFirst();
  if (!c) return null;
  const where = `ap_case ${caseId}`;
  if (!c.invoice_document_id) throw new Error(`${where} has no invoice document`);
  if (!c.receipt_id) throw new Error(`${where} has no receipt`);

  const invoiceDoc = await invoiceReadingOf(trx, { ...c, invoice_document_id: c.invoice_document_id }, where);

  const { input: receipt, deliveryDate: day } = await receiptInput(trx, where, c.receipt_id);
  // One invoice for several partial deliveries (E10-T2): the case's later
  // receipts, in order. Prices and the supplier are looked up on the first
  // receipt's delivery date.
  const later = await trx.selectFrom('ap_case_receipt').select('receipt_id').where('case_id', '=', c.id).orderBy('ordinal').execute();
  const moreReceipts: ReceiptInput[] = [];
  for (const r of later) moreReceipts.push((await receiptInput(trx, where, r.receipt_id)).input);

  const registerNo = c.register_no ?? invoiceDoc.invoiceNumber.value;
  const supplier = await supplierOn(trx, c.company_id, invoiceDoc.supplierPib.value.trim(), day, invoiceDoc.supplierAccount.value);
  const listed = supplier ? await priceListLinesOn(trx, supplier.id, day) : null;
  const priceLines = listed
    ? priceLinesOn(listed, day)
    : (
        await trx
          .selectFrom('purchase_register_line')
          .selectAll()
          .where('company_id', '=', c.company_id)
          .where(sql<string>`upper(regexp_replace(invoice_no, '[[:space:]]+', '', 'g'))`, '=', compact(registerNo))
          .orderBy('source_line')
          .execute()
      ).map(purchaseOf);

  const history = await historyOf(trx, { ...c, invoice_document_id: c.invoice_document_id }, invoiceDoc, supplier?.id);
  const company = await trx.selectFrom('company').select(['name', 'pib']).where('id', '=', c.company_id).executeTakeFirstOrThrow();
  const { policy, version: policyVersion } = (await companyPolicy(trx, c.company_id))!;
  const payerAccount = await trx
    .selectFrom('company_bank_account')
    .select('account_number')
    .where('company_id', '=', c.company_id)
    .where('is_default', '=', true)
    .where('status', '=', 'confirmed')
    .where('valid_from', '<=', day)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
    .executeTakeFirst();

  return {
    invoice: { doc: invoiceDoc, text: await documentText(trx, c.invoice_document_id), ref: await documentRef(trx, c.invoice_document_id), registerNo },
    receipt,
    ...(moreReceipts.length ? { moreReceipts } : {}),
    priceLines,
    priceSource: listed ? 'price_list' : 'purchase_register',
    registerRef: { locator: { kind: 'row', table: listed ? 'price_list_line' : 'purchase_register_line', id: '' } },
    supplier: supplier?.supplier,
    masterRef: { locator: { kind: 'row', table: 'supplier', id: '' } },
    payer: { naziv: company.name, pib: company.pib, racun: payerAccount?.account_number ?? '' },
    policy,
    policyVersion,
    history,
  };
}

// One confirmed receipt as the match sees it: its lines, number and date,
// with the delivery note's text and header quotes.
async function receiptInput(trx: Tx, where: string, receiptId: string): Promise<{ input: ReceiptInput; deliveryDate: string }> {
  const receipt = await trx.selectFrom('receipt').selectAll().where('id', '=', receiptId).executeTakeFirst();
  if (!receipt) throw new Error(`${where}: receipt ${receiptId} not found`);
  if (receipt.status !== 'confirmed') throw new Error(`${where}: receipt ${receipt.id} is not confirmed`);
  if (!receipt.delivery_note_document_id) throw new Error(`${where}: receipt ${receipt.id} has no delivery note document`);
  const noteRow = await latestExtraction(trx, receipt.delivery_note_document_id, 'delivery_note');
  if (!noteRow) throw new Error(`${where}: delivery note ${receipt.delivery_note_document_id} has no extraction`);
  const noteHeader = noteRow.payload as NoteDoc;

  const lines = await trx.selectFrom('receipt_line').selectAll().where('receipt_id', '=', receipt.id).orderBy('line_no').execute();
  const noteLines: NoteLine[] = lines.map((l) => {
    const sources = Object.fromEntries(Object.entries(l.sources).map(([field, ref]) => [field, sourceRef(ref, `receipt_line ${l.id} sources.${field}`)]));
    return {
      code: l.supplier_code,
      name: l.name,
      unit: l.unit,
      quantity: l.quantity,
      expiryDate: l.expiry_date ?? '',
      quote: sources.quantity?.quote ?? sources.code?.quote ?? '',
    };
  });
  const note: NoteDoc = {
    noteNumber: { value: receipt.delivery_note_no ?? noteHeader.noteNumber.value, quote: noteHeader.noteNumber.quote },
    supplierPib: noteHeader.supplierPib,
    deliveryDate: { value: receipt.delivery_date, quote: noteHeader.deliveryDate.quote },
    lines: noteLines,
  };
  return {
    input: { doc: note, text: await documentText(trx, receipt.delivery_note_document_id), ref: await documentRef(trx, receipt.delivery_note_document_id) },
    deliveryDate: receipt.delivery_date,
  };
}

// A two-way case: the invoice against the supplier's recurring expenses
// valid on its issue date (also the day the supplier and its account are
// looked up on). An issue date that isn't a day finds no supplier, so the
// case holds on known_supplier.
export async function loadTwoWayInputs(trx: Tx, caseId: string): Promise<LoadedTwoWayInput | null> {
  const c = await trx.selectFrom('ap_case').selectAll().where('id', '=', caseId).executeTakeFirst();
  if (!c) return null;
  const where = `ap_case ${caseId}`;
  if (c.match_type !== 'two_way_recurring') throw new Error(`${where} is not a two-way case`);
  if (!c.invoice_document_id) throw new Error(`${where} has no invoice document`);
  const docId = c.invoice_document_id;
  const invoiceDoc = await invoiceReadingOf(trx, { ...c, invoice_document_id: docId }, where);
  const day = invoiceDoc.issueDate.value;
  const supplier = isDay(day) ? await supplierOn(trx, c.company_id, invoiceDoc.supplierPib.value.trim(), day, invoiceDoc.supplierAccount.value) : undefined;
  const recurring: RecurringExpense[] = supplier
    ? (
        await trx
          .selectFrom('recurring_expense')
          .select(['id', 'version', 'category', 'expected_amount', 'tolerance'])
          .where('company_id', '=', c.company_id)
          .where('supplier_id', '=', supplier.id)
          .where('valid_from', '<=', day)
          .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
          .orderBy('valid_from', 'desc')
          .orderBy('id')
          .execute()
      ).map((r) => ({ category: r.category, expected: r.expected_amount, tolerance: r.tolerance, source: { locator: { kind: 'row' as const, table: 'recurring_expense', id: r.id, version: r.version } } }))
    : [];
  const { policy, version: policyVersion } = (await companyPolicy(trx, c.company_id))!;
  return {
    invoice: { doc: invoiceDoc, text: await documentText(trx, docId), ref: await documentRef(trx, docId) },
    recurring,
    recurringRef: { locator: { kind: 'row', table: 'recurring_expense', id: '' } },
    supplier: supplier?.supplier,
    masterRef: { locator: { kind: 'row', table: 'supplier', id: '' } },
    history: await historyOf(trx, { ...c, invoice_document_id: docId }, invoiceDoc, supplier?.id),
    policy,
    policyVersion,
  };
}

// The case's invoice reading: ap_case.invoice_extraction_id, else the latest
// invoice extraction of its document.
async function invoiceReadingOf(trx: Tx, c: { invoice_document_id: string; invoice_extraction_id: string | null }, where: string): Promise<InvoiceDoc> {
  const row = c.invoice_extraction_id
    ? await trx.selectFrom('extraction').select(['document_id', 'payload_kind', 'payload']).where('id', '=', c.invoice_extraction_id).executeTakeFirst()
    : await latestExtraction(trx, c.invoice_document_id, 'invoice');
  if (!row || row.payload_kind !== 'invoice' || row.document_id !== c.invoice_document_id) {
    throw new Error(`${where} has no invoice extraction of its invoice document`);
  }
  return row.payload as InvoiceDoc;
}

// The E10-T3 history of a case's invoice (see the top of the file). Without
// a known supplier there is nothing to compare (known_supplier holds it).
// "Earlier" is by the arrival of the invoice document (received_at, then id),
// so of two invoices with the same number the second one holds, and the
// first keeps its decision when it is re-matched.
// TODO(E08-T4): set OtherInvoice.cancelled from the SEF status (storno) of
//   the earlier invoice, so a legitimately re-issued number passes.
// TODO(E13): marking a batch paid should re-match the supplier's open cases
//   (already_paid); nothing sends that event yet.
async function historyOf(trx: Tx, c: { id: string; company_id: string; invoice_document_id: string }, inv: InvoiceDoc, supplierId: string | undefined): Promise<ApHistory> {
  const invoicesRef: SourceRef = { locator: { kind: 'row', table: 'ap_case', id: '' } };
  const paymentsRef: SourceRef = { locator: { kind: 'row', table: 'payment_order', id: '' } };
  if (!supplierId) return { earlierInvoices: [], paid: [], printedAccount: null, invoicesRef, paymentsRef };

  const doc = await trx.selectFrom('document').select(['id', 'received_at']).where('id', '=', c.invoice_document_id).executeTakeFirstOrThrow();
  const others = await trx
    .selectFrom('ap_case as a')
    .innerJoin('document as d', 'd.id', 'a.invoice_document_id')
    .select(['a.id', 'a.version', 'a.invoice_no', 'a.corrects_invoice_no', 'a.amount', 'a.issue_date'])
    .where('a.company_id', '=', c.company_id)
    .where('a.supplier_id', '=', supplierId)
    .where('a.id', '<>', c.id)
    .where((eb) => eb.or([eb('d.received_at', '<', doc.received_at), eb.and([eb('d.received_at', '=', doc.received_at), eb('d.id', '<', doc.id)])]))
    .orderBy('d.received_at')
    .orderBy('d.id')
    .execute();
  const earlierInvoices = others
    .flatMap((o): OtherInvoice[] => {
      const source: SourceRef = { locator: { kind: 'row', table: 'ap_case', id: o.id, version: o.version } };
      return [
        ...(o.invoice_no ? [{ invoiceNo: o.invoice_no, amount: o.amount, issueDate: o.issue_date, source }] : []),
        // The original number a corrected case replaced: only its number counts.
        ...(o.corrects_invoice_no && compact(o.corrects_invoice_no) !== compact(o.invoice_no ?? '') ? [{ invoiceNo: o.corrects_invoice_no, amount: null, issueDate: null, source }] : []),
      ];
    })
    .filter((o) => isDuplicateCandidate(inv, o));

  const paid = (
    await trx
      .selectFrom('payment_order as po')
      .innerJoin('payment_batch as b', 'b.id', 'po.batch_id')
      .innerJoin('ap_case as a', 'a.id', 'po.case_id')
      .select(['po.id', 'po.reference', 'a.invoice_no'])
      .where('b.status', '=', 'paid')
      .where('a.company_id', '=', c.company_id)
      .where('a.supplier_id', '=', supplierId)
      .orderBy('po.id')
      .execute()
  )
    .map((r) => ({ invoiceNo: r.invoice_no, reference: r.reference, source: { locator: { kind: 'row', table: 'payment_order', id: r.id } } as SourceRef }))
    .filter((p) => isPaidAs(inv.invoiceNumber.value, p));

  const accounts = await trx.selectFrom('supplier_bank_account').select(['id', 'version', 'account_number', 'status']).where('supplier_id', '=', supplierId).orderBy('id').execute();
  const printedAccount = accountOnRecord(
    inv.supplierAccount.value,
    accounts.map((a) => ({ accountNumber: a.account_number, status: a.status, source: { locator: { kind: 'row' as const, table: 'supplier_bank_account', id: a.id, version: a.version } } }))
  );
  return { earlierInvoices, paid, printedAccount, invoicesRef, paymentsRef };
}

async function latestExtraction(trx: Tx, documentId: string, kind: ExtractionKind) {
  return trx
    .selectFrom('extraction')
    .select(['document_id', 'payload_kind', 'payload'])
    .where('document_id', '=', documentId)
    .where('payload_kind', '=', kind)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
}

// The text layer joined back exactly as it was stored (import/documents.ts).
// '' when the document has none: only a reading entered by hand (E10-T6) gets
// here without one, and its quotes then fail invoice_sources / note_sources,
// so the case is held (fail closed).
async function documentText(trx: Tx, documentId: string): Promise<string> {
  const rows = await trx.selectFrom('document_text').select(['layer', 'text']).where('document_id', '=', documentId).orderBy('line_no').execute();
  const layer = LAYERS.find((l) => rows.some((r) => r.layer === l));
  if (!layer) return '';
  return rows
    .filter((r) => r.layer === layer)
    .map((r) => r.text)
    .join('\n');
}

async function documentRef(trx: Tx, documentId: string): Promise<SourceRef> {
  const d = await trx.selectFrom('document').select(['id', 'sha256']).where('id', '=', documentId).executeTakeFirstOrThrow();
  return { documentId: d.id, sha256: d.sha256, locator: { kind: 'line', n: 0 } };
}

async function supplierOn(trx: Tx, companyId: string, pib: string, day: string, printedAccount: string): Promise<{ id: string; supplier: Supplier } | undefined> {
  const s = await trx
    .selectFrom('supplier')
    .select(['id', 'version', 'name', 'pib', 'emails', 'phone'])
    .where('company_id', '=', companyId)
    .where('pib', '=', pib)
    .where('valid_from', '<=', day)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
    .orderBy('valid_from', 'desc')
    .executeTakeFirst();
  if (!s) return undefined;
  const accounts = await trx
    .selectFrom('supplier_bank_account')
    .select(['id', 'version', 'account_number'])
    .where('supplier_id', '=', s.id)
    .where('status', '=', 'confirmed')
    .where('valid_from', '<=', day)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', day)]))
    .orderBy('valid_from', 'desc')
    .orderBy('id')
    .execute();
  const printed = normalizeAccount(printedAccount);
  const account = accounts.find((a) => printed !== null && normalizeAccount(a.account_number) === printed) ?? accounts[0];
  const source: SourceRef = { locator: { kind: 'row', table: 'supplier', id: s.id, version: s.version } };
  return {
    id: s.id,
    supplier: {
      naziv: s.name,
      pib: s.pib,
      racun: account?.account_number ?? '',
      email: s.emails[0] ?? '',
      telefon: s.phone ?? '',
      source,
      accountSource: account ? { locator: { kind: 'row', table: 'supplier_bank_account', id: account.id, version: account.version } } : source,
    },
  };
}
