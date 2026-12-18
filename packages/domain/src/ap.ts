// Accounts payable: three-way match of each supplier invoice against its
// delivery note and the agreed purchase prices, then the payment decision.
// All of this is deterministic; the clerk agents only read the documents.

import type { Purchase } from './dataset.js';
import { historyChecks, recurringAmountCheck, type ApHistory, type RecurringExpense } from './apChecks.js';
import { verifyInvoice, verifyNote, type InvoiceDoc, type InvoiceLine, type NoteDoc } from './documents.js';
import { absMinor, documentTotal, formatMinor, formatSr, lineTotal, minor, sumMinor, VAT_ROUNDING_DEFAULT, withVat, ZERO, Decimal, type Minor, type VatRounding } from './money.js';
import { sameNoteRefs } from './pairing.js';
import { compact } from './parsing.js';
import { withinTolerance, type PriceLine, type PriceTolerance } from './priceLists.js';
import type { SourceRef } from './sources.js';
import { normalizeAccount, validateAccount } from './validation.js';

export interface Check {
  name: string;
  ok: boolean;
  blocking: boolean; // a failed blocking check holds the payment
  detail: string;
  impactRsd: Minor; // amount at stake, incl. VAT (0 if none)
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
  atStakeRsd: Minor;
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
  source: SourceRef; // the supplier's master record
  accountSource: SourceRef; // where `racun` comes from (the master record, later its bank account row)
}

export interface Master {
  platilac: { naziv: string; pib: string; racun: string };
  dobavljaci: Supplier[];
}

// A company's decision policy (E10-T4), stored in company.approval_policy and
// versioned by company.policy_version; every decision_log row keeps the policy
// it used. Amounts are in para. A policy can only add strictness: it can make
// a warning blocking but never a blocking check a warning, and no field lets
// an approval release a held invoice. Read and validated by parsePolicy
// (policy.ts).
export interface Policy {
  // Approval (decide).
  approvalLimitRsd: Minor; // above this an invoice needs a person's approval
  approvalBelowLimit: boolean; // true: every invoice that passes its checks needs approval, whatever its amount
  approvers: string[]; // app_user ids whose approval counts; [] = any approver of the organization
  // Match (matchInvoice).
  shortExpiryDays: number; // expiry this many days after delivery or fewer is the short_expiry warning
  // How far an invoiced unit price may be from the agreed one, one of:
  //   { para: n }  absolute: a difference that rounds to n para or more fails
  //                ({ para: 1 } = any difference of 0,01 RSD or more fails);
  //   { pct: p }   relative: a difference up to p % of the agreed price passes.
  // A price-list line's own tolerance wins over this one (priceLists.ts).
  priceTolerance: PriceTolerance;
  amountTolerancePara: Minor; // line and invoice total differences up to this are ignored
  vatRounding: VatRounding; // see money.ts; per line or per document is open question OQ-24 (default per line, half-up)
  blockingWarnings: WarningCheck[]; // warnings this company treats as blocking, e.g. ['short_expiry']
}

// The checks matchInvoice reports as warnings (blocking: false) when they
// fail; a policy may upgrade them to blocking.
export const WARNING_CHECKS = ['short_expiry', 'not_invoiced'] as const;
export type WarningCheck = (typeof WARNING_CHECKS)[number];

export const MATCH_DEFAULTS: Pick<Policy, 'shortExpiryDays' | 'priceTolerance' | 'amountTolerancePara' | 'vatRounding' | 'blockingWarnings'> = {
  shortExpiryDays: 7,
  priceTolerance: { para: minor(1n) },
  amountTolerancePara: minor(1n),
  vatRounding: VAT_ROUNDING_DEFAULT,
  blockingWarnings: [],
};

// The prototype's behaviour: approval above 50.000,00 RSD (its
// DEFAULT_APPROVAL_LIMIT_RSD), by any approver. A company with no stored
// policy (approval_policy null) decides with this one.
export const DEFAULT_POLICY: Policy = {
  approvalLimitRsd: minor(5_000_000n),
  approvalBelowLimit: false,
  approvers: [],
  ...MATCH_DEFAULTS,
};

// One confirmed receiving record and the delivery note's text it cites.
export interface ReceiptInput {
  doc: NoteDoc;
  text: string;
  ref: SourceRef;
}

// The pure inputs of the three-way match.
export interface MatchInput {
  // The invoice as read by the clerk, the text it was read from and how that
  // text is cited. `registerNo` keys the agreed lines: the invoice's own
  // number, or the original's for a corrected invoice.
  invoice: { doc: InvoiceDoc; text: string; ref: SourceRef; registerNo: string };
  // Our confirmed receiving record; for now the delivery note as read.
  receipt: ReceiptInput;
  // Further receipts when one invoice covers several partial deliveries
  // (E10-T2), after `receipt` in the order the invoice cites them. Absent for
  // the usual single receipt, which is then matched exactly as before.
  moreReceipts?: ReceiptInput[];
  // Agreed price lines for this invoice and where they come from: the
  // supplier's price-list lines valid on the delivery date, or (no price list
  // yet, the default) the invoice's purchase register rows. registerRef cites
  // that table as a whole (for whether there are any lines).
  priceLines: PriceLine[];
  priceSource?: 'price_list' | 'purchase_register';
  registerRef: SourceRef;
  // Master record of the supplier with the invoice's PIB, if any, and the
  // supplier master as a whole (cited when the PIB isn't in it).
  supplier: Supplier | undefined;
  masterRef: SourceRef;
  payer: Master['platilac']; // the paying company; not used by any check yet
  policy: Pick<Policy, 'shortExpiryDays' | 'priceTolerance' | 'amountTolerancePara' | 'vatRounding' | 'blockingWarnings'>;
  // Other invoices, paid batches and the printed account's record (E10-T3):
  // the database loader always gives it; the prototype's file inputs don't,
  // so its checks (bank_account_changed, duplicate_invoice, duplicate_amount,
  // already_paid) only run on the database.
  history?: ApHistory;
}

// How an AP case is matched (ap_case.match_type). no_match_manual (a
// bookkeeper decided there is nothing to match, with a reason) is not built.
// TODO(E10-T3 follow-up): which checks a no_match_manual case gets and
// whether it always needs an approval is a decision for E10-T4's policy.
export type MatchType = 'three_way' | 'two_way_recurring';

// The inputs of a two-way case: an invoice with no delivery (rent,
// utilities; the supplier is marked two_way_recurring) against the
// supplier's recurring expenses valid on the issue date.
export interface TwoWayInput {
  invoice: { doc: InvoiceDoc; text: string; ref: SourceRef };
  recurring: RecurringExpense[];
  recurringRef: SourceRef; // the recurring_expense table, cited when there is none
  supplier: Supplier | undefined;
  masterRef: SourceRef;
  history: ApHistory;
  policy: Pick<Policy, 'amountTolerancePara' | 'vatRounding' | 'blockingWarnings'>;
}

const daysFrom = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const money = (n: Minor | Decimal) => (typeof n === 'bigint' ? formatMinor(n) : formatSr(n, 2, 2));

export const findSupplier = (master: Master, pib: string) => master.dobavljaci.find((s) => s.pib === pib.trim());

const check = (name: string, ok: boolean, detail: string, sources: SourceRef[], impactRsd: Minor = ZERO, blocking = true): Check => ({ name, ok, blocking, detail, impactRsd, sources });

// A warning the policy upgrades (blockingWarnings) is blocking; nothing turns
// a blocking check into a warning.
const upgraded = (c: Check, policy: Pick<Policy, 'blockingWarnings'>): Check =>
  !c.blocking && (policy.blockingWarnings as readonly string[]).includes(c.name.split(' ')[0]!) ? { ...c, blocking: true } : c;

// The checks a three-way and a two-way match share.
function supplierChecks(inv: InvoiceDoc, invSrc: SourceRef, supplier: Supplier | undefined, masterRef: SourceRef): Check[] {
  return [
    check('known_supplier', !!supplier, supplier ? `PIB ${inv.supplierPib.value} = ${supplier.naziv}` : `PIB ${inv.supplierPib.value} not in supplier master`, [invSrc, supplier?.source ?? masterRef]),
    check(
      'bank_account',
      !!supplier && validateAccount(inv.supplierAccount.value) && normalizeAccount(inv.supplierAccount.value) === normalizeAccount(supplier.racun),
      supplier ? `invoice account ${inv.supplierAccount.value}, master ${supplier.racun}` : `invoice account ${inv.supplierAccount.value}, no master record`,
      [invSrc, supplier?.accountSource ?? masterRef]
    ),
  ];
}

const dueDateCheck = (inv: InvoiceDoc, invSrc: SourceRef) => check('due_date', inv.dueDate.value >= inv.issueDate.value, `issued ${inv.issueDate.value}, due ${inv.dueDate.value}`, [invSrc]);

function lineTotalCheck(line: InvoiceLine, invSrc: SourceRef, policy: Pick<Policy, 'amountTolerancePara' | 'vatRounding'>): Check | undefined {
  const expected = lineTotal(line, policy.vatRounding);
  if (absMinor(minor(expected - line.lineTotal)) <= policy.amountTolerancePara) return undefined;
  return check(`line_total ${line.code}`, false, `${line.code} ${line.name}: ${line.quantity} × ${money(line.unitPrice)} + ${line.vatRate}% VAT = ${money(expected)}, invoice says ${money(line.lineTotal)}`, [invSrc]);
}

// Per-line rounding: the printed line totals must add up to the total. Per
// document: the total is recomputed per VAT rate (money.ts, OQ-24).
function invoiceTotalCheck(inv: InvoiceDoc, invSrc: SourceRef, policy: Pick<Policy, 'amountTolerancePara' | 'vatRounding'>): Check {
  const vat = policy.vatRounding;
  const sum = vat.scope === 'line' ? sumMinor(inv.lines.map((l) => l.lineTotal)) : documentTotal(inv.lines, vat);
  return check('invoice_total', absMinor(minor(sum - inv.totalAmount.value)) <= policy.amountTolerancePara, `lines ${money(sum)} vs total to pay ${money(inv.totalAmount.value)}`, [invSrc]);
}

export function matchInvoice({ invoice, receipt, moreReceipts = [], priceLines, priceSource = 'purchase_register', registerRef, supplier, masterRef, policy, history }: MatchInput): Check[] {
  const inv = invoice.doc;
  const note = receipt.doc;
  const invSrc = invoice.ref;
  const receipts = [receipt, ...moreReceipts];
  const several = receipts.length > 1;
  const noteSrcs = receipts.map((r) => r.ref);
  const checks: Check[] = [];
  // Every check goes through the policy's blocking upgrade.
  const push = (...cs: Check[]) => checks.push(...cs.map((c) => upgraded(c, policy)));
  const add = (name: string, ok: boolean, detail: string, sources: SourceRef[], impactRsd: Minor = ZERO, blocking = true) => push(check(name, ok, detail, sources, impactRsd, blocking));
  const vat = policy.vatRounding;
  // A line's own tolerance wins over the company's.
  const toleranceOf = (p: PriceLine): PriceTolerance => p.tolerance ?? policy.priceTolerance;

  const invoiceProblems = verifyInvoice(inv, invoice.text);
  const noteProblems = receipts.flatMap((r) => verifyNote(r.doc, r.text).map((p) => (several ? `${r.doc.noteNumber.value}: ${p}` : p)));
  add('invoice_sources', !invoiceProblems.length, invoiceProblems.join('; ') || 'every extracted value matches a quote in the invoice', [invSrc]);
  add('note_sources', !noteProblems.length, noteProblems.join('; ') || `every extracted value matches a quote in the delivery note${several ? 's' : ''}`, noteSrcs);

  push(...supplierChecks(inv, invSrc, supplier, masterRef));
  const notePibs = receipts.map((r) => r.doc.supplierPib.value);
  add('same_supplier', notePibs.every((pib) => compact(pib) === compact(inv.supplierPib.value)), `invoice PIB ${inv.supplierPib.value}, delivery note PIB ${notePibs.join(', ')}`, [invSrc, ...noteSrcs]);
  // Several receipts: the invoice must cite exactly their note numbers (pairing.ts).
  const noteNos = receipts.map((r) => r.doc.noteNumber.value);
  add(
    'note_reference',
    several ? sameNoteRefs(inv.deliveryNote.value, noteNos) : compact(inv.deliveryNote.value) === compact(note.noteNumber.value),
    `invoice refers to ${inv.deliveryNote.value}, delivery note${several ? 's are' : ' is'} ${noteNos.join(', ')}`,
    [invSrc, ...noteSrcs]
  );

  // A corrected invoice is matched against the agreed lines of the invoice it
  // replaces; its own number may be new or the same.
  const registerNo = invoice.registerNo;
  const register = priceLines;
  const fromList = priceSource === 'price_list';
  const agreedIn = fromList ? `the price list valid on ${note.deliveryDate.value}` : 'the purchase register';
  const lineCount = register.length ? `${register.length} agreed lines for ${registerNo}${fromList ? ` in ${agreedIn}` : ''}` : fromList ? `${registerNo}: no line of ${agreedIn}` : `${registerNo} not in the purchase register`;
  add('in_purchase_register', register.length > 0, lineCount, [registerRef]);

  // Dates are cross-checked, not just found somewhere in the document: the
  // delivery date must be the register's receipt date (it drives the expiry
  // check; price lists have no receipt date) and the due date can't be before
  // the issue date.
  const received = register[0]?.date;
  if (received !== undefined) {
    const dates = receipts.map((r) => r.doc.deliveryDate.value);
    add('delivery_date', dates.every((d) => d === received), `delivery note${several ? 's' : ''} dated ${dates.join(', ')}, received ${received} in the purchase register`, [...noteSrcs, register[0]!.source]);
  }
  push(dueDateCheck(inv, invSrc));

  for (const line of inv.lines) {
    // The first line with the code on each receipt; several receipts add up.
    const deliveries = receipts.flatMap((r) => {
      const l = r.doc.lines.find((n) => n.code === line.code);
      return l ? [{ receipt: r, line: l }] : [];
    });
    const delivered =
      deliveries.length === 0 ? undefined : deliveries.length === 1 ? deliveries[0]!.line.quantity : deliveries.reduce((sum, d) => sum.plus(d.line.quantity), new Decimal(0));
    const agreed = register.find((p) => p.supplierCode === line.code);
    const lineRef = [invSrc, ...deliveries.map((d) => d.receipt.ref), ...(agreed ? [agreed.source] : [])];
    const label = `${line.code} ${line.name}`;

    if (!delivered) {
      add(`not_delivered ${line.code}`, false, `${label}: invoiced ${line.quantity} ${line.unit} but not on the delivery note`, lineRef, line.lineTotal);
    } else if (!delivered.eq(line.quantity)) {
      add(
        `quantity ${line.code}`,
        false,
        `${label}: invoiced ${line.quantity}, delivered ${delivered} ${line.unit}`,
        lineRef,
        withVat(line.quantity.minus(delivered).times(line.unitPrice), line.vatRate, vat.mode)
      );
    }

    if (!agreed) {
      add(`no_agreed_price ${line.code}`, false, `${label}: no agreed price in ${agreedIn}`, lineRef);
    } else if (withinTolerance(agreed.price, line.unitPrice, toleranceOf(agreed))) {
      if (!agreed.price.eq(line.unitPrice)) {
        // price_tolerance (E10-T3): a difference within the policy's tolerance passes, shown as a note.
        add(`price_tolerance ${line.code}`, true, `${label}: invoiced ${money(line.unitPrice)}, agreed ${money(agreed.price)} per ${line.unit} (excl. VAT), within tolerance`, lineRef, ZERO, false);
      }
    } else {
      add(
        `price ${line.code}`,
        false,
        `${label}: invoiced ${money(line.unitPrice)}, agreed ${money(agreed.price)} per ${line.unit} (excl. VAT)`,
        lineRef,
        withVat(line.unitPrice.minus(agreed.price).times(line.quantity), line.vatRate, vat.mode)
      );
    }

    if (agreed && agreed.vatRate !== line.vatRate) {
      add(`vat_rate ${line.code}`, false, `${label}: invoiced VAT ${line.vatRate}%, ${fromList ? 'price list' : 'register'} ${agreed.vatRate}%`, lineRef);
    }

    const total = lineTotalCheck(line, invSrc, policy);
    if (total) push(total);

    // Each receipt's lot against that receipt's delivery date.
    for (const d of deliveries) {
      if (!d.line.expiryDate) continue;
      const deliveredOn = d.receipt.doc.deliveryDate.value;
      const days = daysFrom(deliveredOn, d.line.expiryDate);
      if (days < 0) {
        add(`expired ${line.code}`, false, `${label}: expired ${d.line.expiryDate}, delivered ${deliveredOn}`, lineRef, line.lineTotal);
      } else if (days <= policy.shortExpiryDays) {
        add(`short_expiry ${line.code}`, false, `${label}: expires ${d.line.expiryDate}, ${days} days after delivery`, lineRef, ZERO, false);
      }
    }
  }

  for (const r of receipts) {
    for (const n of r.doc.lines) {
      if (!inv.lines.some((l) => l.code === n.code)) {
        add(`not_invoiced ${n.code}`, false, `${n.code} ${n.name}: delivered ${n.quantity} ${n.unit} but not invoiced`, [r.ref], ZERO, false);
      }
    }
  }

  push(invoiceTotalCheck(inv, invSrc, policy));
  if (history) push(...historyChecks(inv, invSrc, supplier, masterRef, history));
  return checks;
}

// The two-way match of an invoice with no delivery: the reading, the
// supplier and its account, the dates and totals, the recurring amount, and
// the invoice's history. Lines aren't matched against anything (no receipt,
// no price list).
export function matchTwoWay({ invoice, recurring, recurringRef, supplier, masterRef, history, policy }: TwoWayInput): Check[] {
  const inv = invoice.doc;
  const invSrc = invoice.ref;
  const problems = verifyInvoice(inv, invoice.text);
  const checks: Check[] = [check('invoice_sources', !problems.length, problems.join('; ') || 'every extracted value matches a quote in the invoice', [invSrc])];
  checks.push(...supplierChecks(inv, invSrc, supplier, masterRef));
  checks.push(dueDateCheck(inv, invSrc));
  for (const line of inv.lines) {
    const total = lineTotalCheck(line, invSrc, policy);
    if (total) checks.push(total);
  }
  checks.push(invoiceTotalCheck(inv, invSrc, policy));
  checks.push(recurringAmountCheck(inv, invSrc, recurring, recurringRef));
  checks.push(...historyChecks(inv, invSrc, supplier, masterRef, history));
  return checks.map((c) => upgraded(c, policy));
}

// Agreed lines in the purchase register for one invoice number.
export const registerLines = (purchases: Purchase[], invoiceNo: string) => purchases.filter((p) => compact(p.invoiceNo) === compact(invoiceNo));

export const blockingFailures = (c: Pick<ApCase, 'checks'>) => c.checks.filter((x) => !x.ok && x.blocking);

// The payment decision on a finished match (E10-T4): held on any failed
// blocking check, or with no amount to pay (a reading is missing); otherwise
// needs_approval when the policy asks for one (amount above the limit, or
// approvalBelowLimit), approved when a counting approval exists, else ready.
// `approved` is never looked at for a held case.
export function decideOn(checks: readonly Check[], amountRsd: Minor | null, policy: Pick<Policy, 'approvalLimitRsd' | 'approvalBelowLimit'>, approved: boolean): Decision {
  if (amountRsd === null || checks.some((x) => !x.ok && x.blocking)) return 'held';
  if (policy.approvalBelowLimit || amountRsd > policy.approvalLimitRsd) return approved ? 'approved' : 'needs_approval';
  return 'ready';
}

// An approval names an invoice number (upper case) or a case id. It only
// releases invoices the policy sends to approval; it never overrides a failed
// check or an agent error. A three-way case needs its delivery note; a
// two-way case has none and needs a passing recurring_amount check instead.
export function decide(
  c: Pick<ApCase, 'id' | 'invoice' | 'note' | 'errors' | 'checks'> & { matchType?: MatchType },
  policy: Pick<Policy, 'approvalLimitRsd' | 'approvalBelowLimit'>,
  approvals: readonly string[] = []
): Decision {
  const basis = c.matchType === 'two_way_recurring' ? c.checks.some((x) => x.name === 'recurring_amount' && x.ok) : !!c.note;
  if (!c.invoice || !basis || c.errors.length > 0) return 'held';
  return decideOn(c.checks, c.invoice.totalAmount.value, policy, approvals.includes(c.invoice.invoiceNumber.value.toUpperCase()) || approvals.includes(c.id));
}

export interface MissingDocument {
  invoiceNo: string;
  supplier: string;
  date: string;
  totalInclVat: Minor;
  sources: SourceRef[];
}

// Invoices in the purchase register with no invoice document to check.
// `invoiceNos`: the invoice numbers we hold documents for (incl. the
// originals that corrected invoices replace), matched as compact keys.
// `unreadTexts`: the text of each invoice document whose number wasn't parsed
// (the Invoice Clerk failed); a register number printed in one of them has its
// document, so it isn't missing.
export function missingDocuments(purchases: Purchase[], invoiceNos: string[], unreadTexts: string[] = []): MissingDocument[] {
  const have = new Set(invoiceNos.map(compact));
  const unread = unreadTexts.map(compact);
  const numbers = [...new Set(purchases.map((p) => p.invoiceNo))];
  return numbers
    .filter((no) => !have.has(compact(no)) && !unread.some((text) => text.includes(compact(no))))
    .map((no) => {
      const rows = purchases.filter((p) => p.invoiceNo === no);
      return {
        invoiceNo: no,
        supplier: rows[0]!.supplier,
        date: rows[0]!.date,
        totalInclVat: sumMinor(rows.map((p) => p.totalInclVat)),
        sources: rows.map((p) => p.source),
      };
    });
}
