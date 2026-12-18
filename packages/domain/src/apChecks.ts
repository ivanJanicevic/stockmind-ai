// The AP checks the prototype did not have (E10-T3): duplicate invoice,
// already paid, bank account changed, the recurring amount of a two-way
// case, and the missing-documents report. Each is a pure function over the
// facts the database loader gives it (packages/db/src/repositories/
// matchInputs.ts); matchInvoice / matchTwoWay (ap.ts) call them. Every check
// cites its sources; a failed blocking one holds the case in decide().
//
// Not built here, on purpose:
// TODO(OQ-25): suppliers outside the VAT system and reverse charge (an
//   invoice with no VAT that the buyer must account for). Which supplier
//   types and cases apply to cafés is open, so there is no vat_regime check
//   yet; such an invoice is matched like any other.
// TODO(OQ-24): VAT rounding per line or per document stays the configurable
//   rule of money.ts used by line_total / invoice_total; no new check
//   depends on it.

import type { Check, Supplier } from './ap.js';
import type { InvoiceDoc } from './documents.js';
import { absMinor, formatMinor, minor, ZERO, type Minor } from './money.js';
import { compact } from './parsing.js';
import type { SourceRef } from './sources.js';
import { normalizeAccount } from './validation.js';

const check = (name: string, ok: boolean, detail: string, sources: SourceRef[], impactRsd: Minor = ZERO, blocking = true): Check => ({ name, ok, blocking, detail, impactRsd, sources });
const days = (a: string, b: string) => Math.abs(Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000));
const sameNo = (a: string, b: string) => compact(a) !== '' && compact(a) === compact(b);

// A same-amount invoice of the same supplier this close (issue dates, in
// days) is a possible duplicate (a warning).
export const DUPLICATE_AMOUNT_DAYS = 30;

// Another invoice of the same supplier and company: the invoice of an
// earlier AP case, or the original number a corrected case replaced (amount
// and issue date null: only its number is compared).
export interface OtherInvoice {
  invoiceNo: string;
  amount: Minor | null;
  issueDate: string | null;
  source: SourceRef; // the ap_case row
  // Seam for E08-T4: set when SEF reports that invoice cancelled (storno);
  // a cancelled invoice is no duplicate, so a legitimately re-issued number
  // passes, citing the cancellation. Nothing sets it yet.
  cancelled?: SourceRef;
}

// A payment order in a batch marked paid, with the invoice number of its case.
export interface PaidInvoice {
  invoiceNo: string | null;
  reference: string; // poziv na broj as exported
  source: SourceRef; // the payment_order row
}

// What the supplier's records say about the account the invoice prints:
// its status, or null when it was never seen.
export interface AccountOnRecord {
  status: 'confirmed' | 'pending_confirmation' | 'rejected';
  source: SourceRef; // the supplier_bank_account row
}

// The expected amount of a recurring bill (rent, utilities), para.
export interface RecurringExpense {
  category: string;
  expected: Minor;
  tolerance: Minor;
  source: SourceRef; // the recurring_expense row and version
}

// The facts about other invoices, payments and accounts that the E10-T3
// checks need. The loader keeps only the rows a check would flag (see
// isDuplicateCandidate, isPaidAs), so the inputs (and their hash) don't
// change when an unrelated invoice arrives.
export interface ApHistory {
  earlierInvoices: OtherInvoice[];
  paid: PaidInvoice[];
  printedAccount: AccountOnRecord | null;
  invoicesRef: SourceRef; // the ap_case table, cited when nothing matched
  paymentsRef: SourceRef; // the payment_order table
}

// Whether another invoice is a duplicate candidate of this one: the same
// normalised number, or the same amount within DUPLICATE_AMOUNT_DAYS.
export function isDuplicateCandidate(inv: Pick<InvoiceDoc, 'invoiceNumber' | 'totalAmount' | 'issueDate'>, other: Pick<OtherInvoice, 'invoiceNo' | 'amount' | 'issueDate'>): boolean {
  if (sameNo(inv.invoiceNumber.value, other.invoiceNo)) return true;
  return other.amount !== null && other.issueDate !== null && other.amount === inv.totalAmount.value && days(inv.issueDate.value, other.issueDate) <= DUPLICATE_AMOUNT_DAYS;
}

// Whether a paid payment order is for this invoice number (its case's
// invoice number or the payment reference).
export const isPaidAs = (invoiceNo: string, paid: Pick<PaidInvoice, 'invoiceNo' | 'reference'>) => (paid.invoiceNo !== null && sameNo(invoiceNo, paid.invoiceNo)) || sameNo(invoiceNo, paid.reference);

// duplicate_invoice (blocking): the same supplier already sent an invoice
// with this normalised number, whatever its amount. duplicate_amount
// (warning, only when found): the same amount within 30 days under another
// number.
export function duplicateInvoiceChecks(inv: InvoiceDoc, invSrc: SourceRef, earlier: readonly OtherInvoice[], invoicesRef: SourceRef): Check[] {
  const no = inv.invoiceNumber.value;
  const numbered = earlier.filter((e) => sameNo(no, e.invoiceNo));
  const live = numbered.filter((e) => !e.cancelled);
  const cancelled = numbered.filter((e) => e.cancelled);
  const checks: Check[] = [];
  if (live.length) {
    checks.push(check('duplicate_invoice', false, `invoice ${no} was already received from this supplier (${live.length} earlier)`, [invSrc, ...live.map((e) => e.source)], inv.totalAmount.value));
  } else if (cancelled.length) {
    checks.push(check('duplicate_invoice', true, `invoice ${no} was received before and cancelled (storno)`, [invSrc, ...cancelled.flatMap((e) => [e.source, e.cancelled!])]));
  } else {
    checks.push(check('duplicate_invoice', true, `no earlier invoice ${no} from this supplier`, [invSrc, invoicesRef]));
  }

  const sameAmount = earlier.filter((e) => !e.cancelled && !sameNo(no, e.invoiceNo) && isDuplicateCandidate(inv, e));
  if (sameAmount.length) {
    const list = sameAmount.map((e) => `${e.invoiceNo} of ${e.issueDate}`).join(', ');
    checks.push(check('duplicate_amount', false, `same amount ${formatMinor(inv.totalAmount.value)} as ${list}, within ${DUPLICATE_AMOUNT_DAYS} days`, [invSrc, ...sameAmount.map((e) => e.source)], ZERO, false));
  }
  return checks;
}

// already_paid (blocking): this supplier's invoice number is already in a
// batch marked paid.
export function alreadyPaidCheck(inv: InvoiceDoc, invSrc: SourceRef, paid: readonly PaidInvoice[], paymentsRef: SourceRef): Check {
  const no = inv.invoiceNumber.value;
  const hits = paid.filter((p) => isPaidAs(no, p));
  return hits.length
    ? check('already_paid', false, `invoice ${no} is already in a paid batch (${hits.length} payment order${hits.length > 1 ? 's' : ''})`, [invSrc, ...hits.map((p) => p.source)], inv.totalAmount.value)
    : check('already_paid', true, `invoice ${no} is in no paid batch`, [invSrc, paymentsRef]);
}

// bank_account_changed (blocking): the account the invoice prints is new to
// us, or waits for a person's confirmation, or was rejected. Only a person
// confirming it (E07-T2) clears it.
export function bankAccountChangedCheck(inv: InvoiceDoc, invSrc: SourceRef, supplier: Supplier | undefined, printed: AccountOnRecord | null, masterRef: SourceRef): Check {
  const account = inv.supplierAccount.value;
  if (!supplier) return check('bank_account_changed', false, `account ${account}: supplier not in the master, so the account is unknown`, [invSrc, masterRef]);
  if (!printed) return check('bank_account_changed', false, `account ${account} is seen for the first time for ${supplier.naziv}`, [invSrc, supplier.source]);
  const status = { confirmed: 'confirmed', pending_confirmation: 'waiting for confirmation', rejected: 'rejected' }[printed.status];
  return check('bank_account_changed', printed.status === 'confirmed', `account ${account} of ${supplier.naziv} is ${status}`, [invSrc, printed.source]);
}

// The record of the printed account among the supplier's accounts (any
// validity): confirmed wins over pending, pending over rejected.
export function accountOnRecord(printed: string, accounts: readonly { accountNumber: string; status: AccountOnRecord['status']; source: SourceRef }[]): AccountOnRecord | null {
  const key = normalizeAccount(printed);
  if (key === null) return null;
  const rank = { confirmed: 0, pending_confirmation: 1, rejected: 2 };
  const hit = accounts.filter((a) => normalizeAccount(a.accountNumber) === key).sort((a, b) => rank[a.status] - rank[b.status])[0];
  return hit ? { status: hit.status, source: hit.source } : null;
}

// recurring_amount (blocking, two-way cases): the amount to pay is within
// the tolerance of a recurring expense of the supplier valid on the issue
// date. None on record holds the invoice.
export function recurringAmountCheck(inv: InvoiceDoc, invSrc: SourceRef, expenses: readonly RecurringExpense[], recurringRef: SourceRef): Check {
  const amount = inv.totalAmount.value;
  if (!expenses.length) return check('recurring_amount', false, `amount ${formatMinor(amount)}: no recurring expense of this supplier on ${inv.issueDate.value}`, [invSrc, recurringRef], amount);
  const diff = (e: RecurringExpense) => absMinor(minor(amount - e.expected));
  const fit = expenses.find((e) => diff(e) <= e.tolerance);
  if (fit) return check('recurring_amount', true, `amount ${formatMinor(amount)}, expected ${formatMinor(fit.expected)} ± ${formatMinor(fit.tolerance)} (${fit.category})`, [invSrc, fit.source]);
  const closest = [...expenses].sort((a, b) => (diff(a) < diff(b) ? -1 : diff(a) > diff(b) ? 1 : 0))[0]!;
  return check(
    'recurring_amount',
    false,
    `amount ${formatMinor(amount)}, expected ${formatMinor(closest.expected)} ± ${formatMinor(closest.tolerance)} (${closest.category})`,
    [invSrc, ...expenses.map((e) => e.source)],
    diff(closest)
  );
}

// The checks on an invoice's history: duplicates, payments, the account.
export const historyChecks = (inv: InvoiceDoc, invSrc: SourceRef, supplier: Supplier | undefined, masterRef: SourceRef, h: ApHistory): Check[] => [
  bankAccountChangedCheck(inv, invSrc, supplier, h.printedAccount, masterRef),
  ...duplicateInvoiceChecks(inv, invSrc, h.earlierInvoices, h.invoicesRef),
  alreadyPaidCheck(inv, invSrc, h.paid, h.paymentsRef),
];

// ── missing_receipt / missing_invoice (report only) ─────────────────────────

// A document still waiting for its other half: a confirmed receipt with no
// invoice, a three-way invoice with no receipt, or a purchase-register
// invoice we hold no invoice document for.
export interface OpenDocument {
  kind: 'receipt' | 'invoice' | 'register';
  number: string; // delivery-note number or invoice number
  supplier: string;
  date: string; // delivery date, issue date or register date
  amount: Minor | null; // incl. VAT; null for a receipt
  sources: SourceRef[];
}

export interface MissingCounterpart extends OpenDocument {
  check: 'missing_invoice' | 'missing_receipt';
  days: number; // waiting since `date`, as of the report day
}

// The period checklist (E11-T5): the open documents waiting at least
// `afterDays` days on `asOf`, oldest first. Report only: no case is held by it.
export function missingCounterparts(open: readonly OpenDocument[], asOf: string, afterDays: number): MissingCounterpart[] {
  return open
    .map((d) => ({ ...d, check: d.kind === 'invoice' ? ('missing_receipt' as const) : ('missing_invoice' as const), days: Math.round((Date.parse(asOf) - Date.parse(d.date)) / 86_400_000) }))
    .filter((d) => d.days >= afterDays)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.number.localeCompare(b.number)));
}
