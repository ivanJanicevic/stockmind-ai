// The month-end checklist and the period lock rules (E11-T5). Pure: the
// database side (packages/db/src/repositories/monthEnd.ts) loads the facts of
// one company, and buildChecklist turns them into the checklist the
// bookkeeper reads before closing the month.
//
// A period is a calendar month ('YYYY-MM') of one company. A case is dated
// by its invoice (issue date) or, before the invoice arrives, by its receipt
// (delivery date); a case with neither (an unread invoice) has no date and is
// always listed.
//
// The checklist of a month lists what is dated in that month, plus what is
// still open from an earlier month that was not closed (carriedOver): an open
// November hold still shows in December's checklist until November is closed
// (with its reason) or the hold is resolved.
//
// Items and their weight (the epic's blockers; which are hard and which soft
// is still to confirm with the pilots, E11-T5 risks):
//   held                    blocker  cases held on a failed check
//   undecided               blocker  cases not decided yet (manual reading,
//                                    matching, approval)
//   missing_invoice         blocker  receipts with no invoice, register
//                                    invoices with no document
//   missing_receipt         blocker  three-way invoices waiting for a receipt
//                                    (or for a person to pair it)
//   receipts_without_photo  blocker  confirmed receipts with no delivery-note
//                                    photo or scan
//   unpaid_due              blocker  payable cases (ready, approved, accepted in
//                                    SEF, in a batch) due by the month's end
//   pending_accounts        warning  supplier accounts awaiting confirmation
//   unpaid_not_due          info     payable cases due after the month's end
//   open_cases              info     every open case, counted by state
//   sef_without_action      blocker  not available until E08 (SEF): seam
//
// Closing a month with open blockers needs a reason, stored with the lock
// and in the audit log. Only a month that has ended can be closed. Reopening
// is for an agency admin only, always with a reason (canReopen).
//
// Not built here: the accounting export (E13-T5, waits on OQ-29) and bank
// statement reconciliation (E16-T5); see EXPORT_SEAM.

import type { Actor, Resource } from './access.js';
import { can, rolesOver } from './access.js';
import type { MissingCounterpart } from './apChecks.js';
import type { CaseState } from './caseState.js';
import type { Minor } from './money.js';
import type { SourceRef } from './sources.js';

export type Period = string; // 'YYYY-MM'

const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const isPeriod = (value: unknown): value is Period => typeof value === 'string' && PERIOD.test(value);
export const isDay = (value: unknown): value is string => typeof value === 'string' && DAY.test(value) && !Number.isNaN(Date.parse(value));

export const periodOf = (day: string): Period => day.slice(0, 7);

// The first and last day of the month, inclusive.
export function periodBounds(period: Period): { from: string; to: string } {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, '0')}` };
}

export function shiftPeriod(period: Period, months: number): Period {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + months, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// The month a bookkeeper usually closes on `today`: the previous one.
export const defaultPeriod = (today: string): Period => shiftPeriod(periodOf(today), -1);

// ── facts ───────────────────────────────────────────────────────────────────

export interface CaseFact {
  id: string;
  version: number;
  state: CaseState;
  number: string; // invoice number, or the delivery-note number before the invoice
  supplier: string;
  date: string | null; // issue date, else the receipt's delivery date
  dueDate: string | null;
  amount: Minor | null;
  receiptId: string | null;
}

export interface ReceiptFact {
  id: string;
  number: string; // delivery-note number
  supplier: string;
  date: string; // delivery date
}

export interface AccountFact {
  id: string; // supplier_bank_account id
  supplierId: string;
  supplier: string;
  account: string;
  since: string; // the day it was seen or entered
}

export interface MonthEndFacts {
  period: Period;
  asOf: string; // the report day
  locked: readonly Period[]; // the company's closed months
  cases: readonly CaseFact[]; // every case of the company that isn't paid or closed
  missing: readonly MissingCounterpart[]; // loadMissingDocuments up to the month's end
  receiptsWithoutPhoto: readonly ReceiptFact[]; // confirmed, no delivery-note document
  pendingAccounts: readonly AccountFact[]; // supplier accounts awaiting confirmation
}

// ── the checklist ───────────────────────────────────────────────────────────

export type ItemKind =
  | 'held'
  | 'undecided'
  | 'missing_invoice'
  | 'missing_receipt'
  | 'receipts_without_photo'
  | 'unpaid_due'
  | 'sef_without_action'
  | 'pending_accounts'
  | 'unpaid_not_due'
  | 'open_cases';

export type Severity = 'blocker' | 'warning' | 'info';

// One line of an item. Links: caseId opens the case, receiptId the receipt,
// supplierId the supplier. Every amount and date cites its sources.
export interface ChecklistEntry {
  caseId: string | null;
  receiptId: string | null;
  supplierId: string | null;
  state: CaseState | null;
  number: string;
  supplier: string;
  date: string | null;
  dueDate: string | null;
  amount: Minor | null;
  carriedOver: boolean; // dated in an earlier month that is still open
  sources: SourceRef[];
}

export interface ChecklistItem {
  kind: ItemKind;
  severity: Severity;
  available: boolean; // false: the data doesn't exist yet (seam)
  pendingTask: string | null; // the roadmap task that makes it available
  count: number;
  entries: ChecklistEntry[];
  byState: Partial<Record<CaseState, number>> | null; // open_cases only
}

export interface Checklist {
  period: Period;
  from: string;
  to: string;
  asOf: string;
  blockers: number; // entries in available blocker items
  items: ChecklistItem[];
}

// awaiting_pairing is not here: such an invoice is listed under missing_receipt.
const UNDECIDED: readonly CaseState[] = ['needs_manual_reading', 'matching', 'needs_approval'];
const PAYABLE: readonly CaseState[] = ['ready', 'approved', 'accepted_in_sef', 'in_payment_batch'];

const caseRef = (c: CaseFact): SourceRef => ({ locator: { kind: 'row', table: 'ap_case', id: c.id, version: c.version } });

// Whether something dated `date` belongs in the checklist of `period`:
// dated in it, undated, or dated in an earlier month that isn't closed.
export function inChecklist(date: string | null, period: Period, locked: readonly Period[]): { listed: boolean; carriedOver: boolean } {
  if (date === null) return { listed: true, carriedOver: false };
  const month = periodOf(date);
  if (month === period) return { listed: true, carriedOver: false };
  if (month < period && !locked.includes(month)) return { listed: true, carriedOver: true };
  return { listed: false, carriedOver: false };
}

const item = (kind: ItemKind, severity: Severity, entries: ChecklistEntry[], extra: Partial<ChecklistItem> = {}): ChecklistItem => ({
  kind,
  severity,
  available: true,
  pendingTask: null,
  count: entries.length,
  entries,
  byState: null,
  ...extra,
});

const byDate = (a: ChecklistEntry, b: ChecklistEntry): number => {
  const [x, y] = [a.date ?? '', b.date ?? ''];
  return x < y ? -1 : x > y ? 1 : a.number.localeCompare(b.number);
};

const rowId = (sources: readonly SourceRef[], table: string): string | null => {
  for (const s of sources) if (s.locator.kind === 'row' && s.locator.table === table && s.locator.id) return s.locator.id;
  return null;
};

export function buildChecklist(f: MonthEndFacts): Checklist {
  const { from, to } = periodBounds(f.period);
  const listed = (date: string | null) => inChecklist(date, f.period, f.locked);

  const caseEntries = f.cases
    .map((c) => ({ c, scope: listed(c.date) }))
    .filter((x) => x.scope.listed)
    .map(
      ({ c, scope }): ChecklistEntry & { fact: CaseFact } => ({
        fact: c,
        caseId: c.id,
        receiptId: c.receiptId,
        supplierId: null,
        state: c.state,
        number: c.number,
        supplier: c.supplier,
        date: c.date,
        dueDate: c.dueDate,
        amount: c.amount,
        carriedOver: scope.carriedOver,
        sources: [caseRef(c)],
      })
    );
  const strip = ({ fact: _fact, ...e }: ChecklistEntry & { fact: CaseFact }): ChecklistEntry => e;
  const casesIn = (states: readonly CaseState[]) => caseEntries.filter((e) => states.includes(e.fact.state)).map(strip).sort(byDate);

  const caseOfReceipt = new Map(f.cases.filter((c) => c.receiptId).map((c) => [c.receiptId!, c.id]));
  const missing = f.missing
    .map((m) => ({ m, scope: listed(m.date) }))
    .filter((x) => x.scope.listed)
    .map(({ m, scope }) => {
      const receiptId = m.kind === 'receipt' ? rowId(m.sources, 'receipt') : null;
      const entry: ChecklistEntry = {
        caseId: rowId(m.sources, 'ap_case') ?? (receiptId ? (caseOfReceipt.get(receiptId) ?? null) : null),
        receiptId,
        supplierId: null,
        state: null,
        number: m.number,
        supplier: m.supplier,
        date: m.date,
        dueDate: null,
        amount: m.amount,
        carriedOver: scope.carriedOver,
        sources: [...m.sources],
      };
      return { check: m.check, entry };
    });

  const photos = f.receiptsWithoutPhoto
    .map((r) => ({ r, scope: listed(r.date) }))
    .filter((x) => x.scope.listed)
    .map(
      ({ r, scope }): ChecklistEntry => ({
        caseId: caseOfReceipt.get(r.id) ?? null,
        receiptId: r.id,
        supplierId: null,
        state: null,
        number: r.number,
        supplier: r.supplier,
        date: r.date,
        dueDate: null,
        amount: null,
        carriedOver: scope.carriedOver,
        sources: [{ locator: { kind: 'row', table: 'receipt', id: r.id } }],
      })
    )
    .sort(byDate);

  // Payable cases: due by the month's end, or later.
  const payable = caseEntries.filter((e) => PAYABLE.includes(e.fact.state));
  const due = payable.filter((e) => e.fact.dueDate !== null && e.fact.dueDate <= to).map(strip).sort(byDate);
  const notDue = payable.filter((e) => e.fact.dueDate === null || e.fact.dueDate > to).map(strip).sort(byDate);

  // An account is a current fact, not dated in a month: always listed.
  const accounts = f.pendingAccounts
    .map(
      (a): ChecklistEntry => ({
        caseId: null,
        receiptId: null,
        supplierId: a.supplierId,
        state: null,
        number: a.account,
        supplier: a.supplier,
        date: a.since,
        dueDate: null,
        amount: null,
        carriedOver: false,
        sources: [{ locator: { kind: 'row', table: 'supplier_bank_account', id: a.id } }],
      })
    )
    .sort(byDate);

  const open = caseEntries.map(strip).sort(byDate);
  const byState: Partial<Record<CaseState, number>> = {};
  for (const e of open) byState[e.state!] = (byState[e.state!] ?? 0) + 1;

  const items: ChecklistItem[] = [
    item('held', 'blocker', casesIn(['held'])),
    item('undecided', 'blocker', casesIn(UNDECIDED)),
    item('missing_invoice', 'blocker', missing.filter((x) => x.check === 'missing_invoice').map((x) => x.entry)),
    item('missing_receipt', 'blocker', missing.filter((x) => x.check === 'missing_receipt').map((x) => x.entry)),
    item('receipts_without_photo', 'blocker', photos),
    item('unpaid_due', 'blocker', due),
    // TODO(E08): SEF invoices with no accept / reject / hold-with-reason.
    item('sef_without_action', 'blocker', [], { available: false, pendingTask: 'E08' }),
    item('pending_accounts', 'warning', accounts),
    item('unpaid_not_due', 'info', notDue),
    item('open_cases', 'info', open, { byState }),
  ];
  const blockers = items.filter((i) => i.available && i.severity === 'blocker').reduce((n, i) => n + i.count, 0);
  return { period: f.period, from, to, asOf: f.asOf, blockers, items };
}

// What the checklist can't offer yet: the accounting export (only closed
// periods export as final, E13-T5; its VAT content waits on OQ-29) and bank
// statement reconciliation (E16-T5).
export interface Seam {
  available: boolean;
  pendingTask: string;
  openQuestions: string[];
}
export const EXPORT_SEAM: Seam = { available: false, pendingTask: 'E13-T5', openQuestions: ['OQ-28', 'OQ-29'] };
export const RECONCILIATION_SEAM: Seam = { available: false, pendingTask: 'E16-T5', openQuestions: [] };

// ── closing and reopening ───────────────────────────────────────────────────

export type CloseRefusal = 'period_not_ended' | 'already_closed' | 'reason_required';

// Why the month can't be closed now, or null. A month closes once it has
// ended (its last day is before `today`); open blockers need a reason.
export function closeRefusal(c: { period: Period; today: string; locked: readonly Period[]; blockers: number; reason: string | null }): CloseRefusal | null {
  if (periodBounds(c.period).to >= c.today) return 'period_not_ended';
  if (c.locked.includes(c.period)) return 'already_closed';
  if (c.blockers > 0 && !c.reason?.trim()) return 'reason_required';
  return null;
}

// Closing needs period.close (agency admin, assigned bookkeeper). Reopening
// a closed month is reversible only by an agency admin (E11-T5 acceptance):
// period.close plus the agency_admin role over the company.
export const canClose = (actor: Actor, resource: Resource): boolean => can(actor, 'period.close', resource);
export const canReopen = (actor: Actor, resource: Resource): boolean => canClose(actor, resource) && rolesOver(actor, resource).includes('agency_admin');
