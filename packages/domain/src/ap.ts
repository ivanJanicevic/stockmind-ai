// Accounts payable: three-way match of each supplier invoice against its
// delivery note and the agreed purchase prices, then the payment decision.
// All of this is deterministic; the clerk agents only read the documents.

import { FILES, ref, type Purchase } from './dataset.js';
import { verifyInvoice, verifyNote, type InvoiceDoc, type NoteDoc } from './documents.js';
import { round2 } from './analytics.js';
import { compact } from './parsing.js';
import type { SourceRef } from './sources.js';
import { normalizeAccount, validateAccount } from './validation.js';

export interface Check {
  name: string;
  ok: boolean;
  blocking: boolean; // a failed blocking check holds the payment
  detail: string;
  impactRsd: number; // amount at stake, incl. VAT (0 if none)
  sources: SourceRef[];
}

export interface Claim {
  to: string;
  subject: string;
  body: string;
}

// An earlier version of a case's invoice, kept when the supplier sends a
// corrected invoice: what it was, why it was held, and the claim it got.
export interface Revision {
  version: number;
  invoiceNo: string;
  supplier: string;
  invoicePdf: string;
  decision: Decision;
  problems: string[];
  atStakeRsd: number;
  claim?: Claim;
}

// Shared runtime state: one case per invoice + delivery-note pair.
export interface ApCase {
  id: string; // "04" from faktura-04-…
  invoiceFile: string;
  noteFile: string;
  invoicePdf: string; // the document of record, e.g. data/fakture/faktura-04-….pdf
  invoiceRef: string; // its text layer, as cited in checks, e.g. text/faktura-04-….txt
  version: number; // 1, then +1 for every corrected invoice
  // Set once the supplier sent a corrected invoice: the held original it
  // replaces (agreed lines in the purchase register are keyed by its number).
  corrects?: { invoiceNo: string; pib: string };
  history: Revision[];
  invoiceText: string;
  noteText: string;
  invoice?: InvoiceDoc;
  note?: NoteDoc;
  checks: Check[];
  errors: string[]; // agent failures: unparseable answer, timeout
  claim?: Claim;
  claimError?: string;
  done: boolean;
}

export type Decision = 'ready' | 'approved' | 'needs_approval' | 'held';

export interface Supplier {
  naziv: string;
  pib: string;
  racun: string;
  email: string;
  telefon: string;
}

export interface Master {
  platilac: { naziv: string; pib: string; racun: string };
  dobavljaci: Supplier[];
}

// Match tolerances and the short-expiry window, plus the agent's approval
// limit. Amounts are RSD.
export interface Policy {
  approvalLimitRsd: number; // above this an invoice needs a human approval
  shortExpiryDays: number; // expiry this close to delivery is a warning
  priceToleranceRsd: number; // price differences below this are ignored
  amountToleranceRsd: number; // line and invoice total differences up to this are ignored
}

export const MATCH_DEFAULTS = { shortExpiryDays: 7, priceToleranceRsd: 0.005, amountToleranceRsd: 0.01 } as const;

// The pure inputs of the three-way match.
export interface MatchInput {
  // The invoice as read by the clerk, the text it was read from and how that
  // text is cited. `registerNo` keys the agreed lines: the invoice's own
  // number, or the original's for a corrected invoice.
  invoice: { doc: InvoiceDoc; text: string; ref: SourceRef; registerNo: string };
  // Our confirmed receiving record; for now the delivery note as read.
  receipt: { doc: NoteDoc; text: string; ref: SourceRef };
  // Agreed price lines for this invoice (for now its purchase register rows).
  priceLines: Purchase[];
  // Master record of the supplier with the invoice's PIB, if any.
  supplier: Supplier | undefined;
  payer: Master['platilac']; // the paying company; not used by any check yet
  policy: Pick<Policy, 'shortExpiryDays' | 'priceToleranceRsd' | 'amountToleranceRsd'>;
}

const daysFrom = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const withVat = (net: number, vatRate: number) => net * (1 + vatRate / 100);
const money = (n: number) => n.toLocaleString('sr-RS', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const findSupplier = (master: Master, pib: string) => master.dobavljaci.find((s) => s.pib === pib.trim());

export function matchInvoice({ invoice, receipt, priceLines, supplier, policy }: MatchInput): Check[] {
  const inv = invoice.doc;
  const note = receipt.doc;
  const invSrc = invoice.ref;
  const noteSrc = receipt.ref;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, sources: SourceRef[], impactRsd = 0, blocking = true) =>
    checks.push({ name, ok, blocking, detail, impactRsd: round2(impactRsd), sources });

  const invoiceProblems = verifyInvoice(inv, invoice.text);
  const noteProblems = verifyNote(note, receipt.text);
  add('invoice_sources', !invoiceProblems.length, invoiceProblems.join('; ') || 'every extracted value matches a quote in the invoice', [invSrc]);
  add('note_sources', !noteProblems.length, noteProblems.join('; ') || 'every extracted value matches a quote in the delivery note', [noteSrc]);

  add('known_supplier', !!supplier, supplier ? `PIB ${inv.supplierPib.value} = ${supplier.naziv}` : `PIB ${inv.supplierPib.value} not in supplier master`, [invSrc, ref(FILES.suppliers)]);
  add(
    'bank_account',
    !!supplier && validateAccount(inv.supplierAccount.value) && normalizeAccount(inv.supplierAccount.value) === normalizeAccount(supplier.racun),
    supplier ? `invoice account ${inv.supplierAccount.value}, master ${supplier.racun}` : `invoice account ${inv.supplierAccount.value}, no master record`,
    [invSrc, ref(FILES.suppliers)]
  );
  add('same_supplier', compact(note.supplierPib.value) === compact(inv.supplierPib.value), `invoice PIB ${inv.supplierPib.value}, delivery note PIB ${note.supplierPib.value}`, [invSrc, noteSrc]);
  add('note_reference', compact(inv.deliveryNote.value) === compact(note.noteNumber.value), `invoice refers to ${inv.deliveryNote.value}, delivery note is ${note.noteNumber.value}`, [invSrc, noteSrc]);

  // A corrected invoice is matched against the agreed lines of the invoice it
  // replaces; its own number may be new or the same.
  const registerNo = invoice.registerNo;
  const register = priceLines;
  add('in_purchase_register', register.length > 0, register.length ? `${register.length} agreed lines for ${registerNo}` : `${registerNo} not in the purchase register`, [ref(FILES.purchases)]);

  // Dates are cross-checked, not just found somewhere in the document: the
  // delivery date must be the register's receipt date (it drives the expiry
  // check) and the due date can't be before the issue date.
  if (register[0]) {
    add('delivery_date', note.deliveryDate.value === register[0].date, `delivery note dated ${note.deliveryDate.value}, received ${register[0].date} in the purchase register`, [noteSrc, ref(FILES.purchases, register[0].line)]);
  }
  add('due_date', inv.dueDate.value >= inv.issueDate.value, `issued ${inv.issueDate.value}, due ${inv.dueDate.value}`, [invSrc]);

  for (const line of inv.lines) {
    const delivered = note.lines.find((n) => n.code === line.code);
    const agreed = register.find((p) => p.supplierCode === line.code);
    const lineRef = [invSrc, ...(delivered ? [noteSrc] : []), ...(agreed ? [ref(FILES.purchases, agreed.line)] : [])];
    const label = `${line.code} ${line.name}`;

    if (!delivered) {
      add(`not_delivered ${line.code}`, false, `${label}: invoiced ${line.quantity} ${line.unit} but not on the delivery note`, lineRef, line.lineTotal);
    } else if (delivered.quantity !== line.quantity) {
      add(
        `quantity ${line.code}`,
        false,
        `${label}: invoiced ${line.quantity}, delivered ${delivered.quantity} ${line.unit}`,
        lineRef,
        withVat((line.quantity - delivered.quantity) * line.unitPrice, line.vatRate)
      );
    }

    if (!agreed) {
      add(`no_agreed_price ${line.code}`, false, `${label}: no agreed price in the purchase register`, lineRef);
    } else if (Math.abs(agreed.price - line.unitPrice) >= policy.priceToleranceRsd) {
      add(
        `price ${line.code}`,
        false,
        `${label}: invoiced ${money(line.unitPrice)}, agreed ${money(agreed.price)} per ${line.unit} (excl. VAT)`,
        lineRef,
        withVat((line.unitPrice - agreed.price) * line.quantity, line.vatRate)
      );
    }

    if (agreed && agreed.vatRate !== line.vatRate) {
      add(`vat_rate ${line.code}`, false, `${label}: invoiced VAT ${line.vatRate}%, register ${agreed.vatRate}%`, lineRef);
    }

    const expected = withVat(line.quantity * line.unitPrice, line.vatRate);
    if (Math.abs(expected - line.lineTotal) > policy.amountToleranceRsd) {
      add(`line_total ${line.code}`, false, `${label}: ${line.quantity} × ${money(line.unitPrice)} + ${line.vatRate}% VAT = ${money(expected)}, invoice says ${money(line.lineTotal)}`, [invSrc]);
    }

    if (delivered?.expiryDate) {
      const days = daysFrom(note.deliveryDate.value, delivered.expiryDate);
      if (days < 0) {
        add(`expired ${line.code}`, false, `${label}: expired ${delivered.expiryDate}, delivered ${note.deliveryDate.value}`, lineRef, line.lineTotal);
      } else if (days <= policy.shortExpiryDays) {
        add(`short_expiry ${line.code}`, false, `${label}: expires ${delivered.expiryDate}, ${days} days after delivery`, lineRef, 0, false);
      }
    }
  }

  for (const n of note.lines) {
    if (!inv.lines.some((l) => l.code === n.code)) {
      add(`not_invoiced ${n.code}`, false, `${n.code} ${n.name}: delivered ${n.quantity} ${n.unit} but not invoiced`, [noteSrc], 0, false);
    }
  }

  const sum = inv.lines.reduce((s, l) => s + l.lineTotal, 0);
  add('invoice_total', Math.abs(sum - inv.totalAmount.value) <= policy.amountToleranceRsd, `lines ${money(sum)} vs total to pay ${money(inv.totalAmount.value)}`, [invSrc]);
  return checks;
}

// Agreed lines in the purchase register for one invoice number.
export const registerLines = (purchases: Purchase[], invoiceNo: string) => purchases.filter((p) => compact(p.invoiceNo) === compact(invoiceNo));

export const blockingFailures = (c: Pick<ApCase, 'checks'>) => c.checks.filter((x) => !x.ok && x.blocking);

// An approval names an invoice number (upper case) or a case id. It only
// releases invoices above the agent's limit; it never overrides a failed
// check or an agent error.
export function decide(c: Pick<ApCase, 'id' | 'invoice' | 'note' | 'errors' | 'checks'>, policy: Pick<Policy, 'approvalLimitRsd'>, approvals: readonly string[] = []): Decision {
  if (!c.invoice || !c.note || c.errors.length > 0 || blockingFailures(c).length > 0) return 'held';
  if (c.invoice.totalAmount.value > policy.approvalLimitRsd) {
    return approvals.includes(c.invoice.invoiceNumber.value.toUpperCase()) || approvals.includes(c.id) ? 'approved' : 'needs_approval';
  }
  return 'ready';
}

export interface MissingDocument {
  invoiceNo: string;
  supplier: string;
  date: string;
  totalInclVat: number;
  sources: SourceRef[];
}

// Invoices in the purchase register with no invoice document to check.
// `invoiceNos`: the invoice numbers we hold documents for (incl. the
// originals that corrected invoices replace), matched as compact keys.
export function missingDocuments(purchases: Purchase[], invoiceNos: string[]): MissingDocument[] {
  const have = new Set(invoiceNos.map(compact));
  const numbers = [...new Set(purchases.map((p) => p.invoiceNo))];
  return numbers
    .filter((no) => !have.has(compact(no)))
    .map((no) => {
      const rows = purchases.filter((p) => p.invoiceNo === no);
      return {
        invoiceNo: no,
        supplier: rows[0]!.supplier,
        date: rows[0]!.date,
        totalInclVat: round2(rows.reduce((s, p) => s + p.totalInclVat, 0)),
        sources: rows.map((p) => ref(FILES.purchases, p.line)),
      };
    });
}
