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
//   policy     company.approval_policy (revived by the codec), checked.
// null when the case isn't visible.

import { sql } from 'kysely';

import type { MatchInput, Policy, ReceiptInput, Supplier } from '../../../domain/src/ap.js';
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

export type LoadedMatchInput = MatchInput & { policy: Policy };

const LAYERS: TextLayer[] = ['ubl', 'pdf_text', 'ocr']; // the first one a document has is the one it was read from

export async function loadMatchInputs(trx: Tx, caseId: string): Promise<LoadedMatchInput | null> {
  const c = await trx.selectFrom('ap_case').selectAll().where('id', '=', caseId).executeTakeFirst();
  if (!c) return null;
  const where = `ap_case ${caseId}`;
  if (!c.invoice_document_id) throw new Error(`${where} has no invoice document`);
  if (!c.receipt_id) throw new Error(`${where} has no receipt`);

  const invoiceRow = c.invoice_extraction_id
    ? await trx.selectFrom('extraction').select(['document_id', 'payload_kind', 'payload']).where('id', '=', c.invoice_extraction_id).executeTakeFirst()
    : await latestExtraction(trx, c.invoice_document_id, 'invoice');
  if (!invoiceRow || invoiceRow.payload_kind !== 'invoice' || invoiceRow.document_id !== c.invoice_document_id) {
    throw new Error(`${where} has no invoice extraction of its invoice document`);
  }
  const invoiceDoc = invoiceRow.payload as InvoiceDoc;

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

  const company = await trx.selectFrom('company').select(['name', 'pib', 'approval_policy']).where('id', '=', c.company_id).executeTakeFirstOrThrow();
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
    policy: policyOf(company.approval_policy, `company ${c.company_id} approval_policy`),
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

// The stored policy as written by toJsonb: amounts revived to Minor.
function policyOf(value: unknown, where: string): Policy {
  const p = value as Partial<Policy> | null;
  const vat = p?.vatRounding;
  if (
    !p ||
    typeof p.approvalLimitRsd !== 'bigint' ||
    typeof p.priceTolerancePara !== 'bigint' ||
    typeof p.amountTolerancePara !== 'bigint' ||
    (p.priceTolerancePct !== undefined && (typeof p.priceTolerancePct !== 'number' || !(p.priceTolerancePct >= 0))) ||
    typeof p.shortExpiryDays !== 'number' ||
    !vat ||
    (vat.scope !== 'line' && vat.scope !== 'document') ||
    (vat.mode !== 'half-up' && vat.mode !== 'half-even')
  ) {
    throw new Error(`${where} is missing or not a Policy`);
  }
  return {
    approvalLimitRsd: p.approvalLimitRsd,
    shortExpiryDays: p.shortExpiryDays,
    priceTolerancePara: p.priceTolerancePara,
    amountTolerancePara: p.amountTolerancePara,
    ...(p.priceTolerancePct !== undefined ? { priceTolerancePct: p.priceTolerancePct } : {}),
    vatRounding: { scope: vat.scope, mode: vat.mode },
  };
}
