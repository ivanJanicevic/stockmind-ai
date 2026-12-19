// The month-end checklist's facts and the period lock (E11-T5). The checklist
// rules are pure (packages/domain/src/monthEnd.ts buildChecklist); this loads
// one company's facts for them and writes the lock. The lock itself is
// enforced by the database (migration 20261219_e11t5_period_lock: triggers on
// ap_case and approval), so every writer is covered.

import { belgradeLocal } from '../../../domain/src/dates.js';
import { buildChecklist, periodBounds, type Checklist, type MonthEndFacts, type Period } from '../../../domain/src/monthEnd.js';
import { audit } from '../audit.js';
import { toJsonb } from '../codec.js';
import type { Tx } from '../tx.js';
import { loadMissingDocuments } from './missingDocuments.js';

// The SQLSTATE the lock triggers raise.
export const PERIOD_LOCKED = 'SMPL1';

export const isPeriodLockedError = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === PERIOD_LOCKED;

const firstDay = (period: Period) => `${period}-01`;

// The open (not reopened) locks of a company.
export const openLocks = (trx: Tx, companyId: string) =>
  trx
    .selectFrom('period_lock')
    .select(['id', 'period', 'locked_by', 'locked_at', 'blockers', 'close_reason'])
    .where('company_id', '=', companyId)
    .where('reopened_at', 'is', null)
    .orderBy('period')
    .execute();

export const lockedPeriods = async (trx: Tx, companyId: string): Promise<Period[]> => (await openLocks(trx, companyId)).map((l) => l.period.slice(0, 7));

// Every close and reopen of one month, newest first, with the people's names.
export const lockHistory = (trx: Tx, companyId: string, period: Period) =>
  trx
    .selectFrom('period_lock as l')
    .leftJoin('app_user as lu', 'lu.id', 'l.locked_by')
    .leftJoin('app_user as ru', 'ru.id', 'l.reopened_by')
    .select(['l.id', 'l.locked_by', 'l.locked_at', 'l.blockers', 'l.close_reason', 'l.reopened_by', 'l.reopened_at', 'l.reopen_reason', 'lu.display_name as locked_by_name', 'ru.display_name as reopened_by_name'])
    .where('l.company_id', '=', companyId)
    .where('l.period', '=', firstDay(period))
    .orderBy('l.locked_at', 'desc')
    .orderBy('l.id', 'desc')
    .execute();

// Up to the month's end: earlier months matter while they are open
// (buildChecklist's carriedOver). null when the company isn't visible.
export async function loadMonthEndFacts(trx: Tx, companyId: string, period: Period, asOf: string): Promise<MonthEndFacts | null> {
  const company = await trx.selectFrom('company').select('id').where('id', '=', companyId).executeTakeFirst();
  if (!company) return null;
  const { to } = periodBounds(period);
  const locked = await lockedPeriods(trx, companyId);

  const cases = await trx
    .selectFrom('ap_case as a')
    .leftJoin('receipt as r', 'r.id', 'a.receipt_id')
    .leftJoin('supplier as s', 's.id', 'a.supplier_id')
    .select(['a.id', 'a.version', 'a.state', 'a.invoice_no', 'a.case_ref', 'a.amount', 'a.issue_date', 'a.due_date', 'a.receipt_id', 'r.delivery_date', 'r.delivery_note_no', 's.name'])
    .where('a.company_id', '=', companyId)
    .where('a.state', 'not in', ['paid', 'closed'])
    .orderBy('a.id')
    .execute();

  const receiptsWithoutPhoto = await trx
    .selectFrom('receipt as r')
    .innerJoin('supplier as s', 's.id', 'r.supplier_id')
    .select(['r.id', 'r.delivery_note_no', 'r.delivery_date', 's.name'])
    .where('r.company_id', '=', companyId)
    .where('r.status', '=', 'confirmed')
    .where('r.delivery_note_document_id', 'is', null)
    .where('r.delivery_date', '<=', to)
    .orderBy('r.delivery_date')
    .orderBy('r.id')
    .execute();

  const pendingAccounts = await trx
    .selectFrom('supplier_bank_account as b')
    .innerJoin('supplier as s', 's.id', 'b.supplier_id')
    .select(['b.id', 'b.supplier_id', 'b.account_number', 'b.created_at', 's.name'])
    .where('s.company_id', '=', companyId)
    .where('b.status', '=', 'pending_confirmation')
    .orderBy('b.created_at')
    .orderBy('b.id')
    .execute();

  // Missing documents of every month up to this one's end, waiting any time.
  const missing = await loadMissingDocuments(trx, companyId, { from: '0001-01-01', to, asOf, afterDays: 0 });

  return {
    period,
    asOf,
    locked,
    cases: cases
      .filter((c) => {
        const date = c.issue_date ?? c.delivery_date;
        return date === null || date <= to;
      })
      .map((c) => ({
        id: c.id,
        version: c.version,
        state: c.state,
        number: c.invoice_no ?? c.delivery_note_no ?? c.case_ref ?? '',
        supplier: c.name ?? '',
        date: c.issue_date ?? c.delivery_date ?? null,
        dueDate: c.due_date,
        amount: c.amount,
        receiptId: c.receipt_id,
      })),
    missing,
    receiptsWithoutPhoto: receiptsWithoutPhoto.map((r) => ({ id: r.id, number: r.delivery_note_no ?? '', supplier: r.name, date: r.delivery_date })),
    pendingAccounts: pendingAccounts.map((b) => ({ id: b.id, supplierId: b.supplier_id, supplier: b.name, account: b.account_number, since: belgradeLocal(b.created_at).date })),
  };
}

export async function loadChecklist(trx: Tx, companyId: string, period: Period, asOf: string): Promise<Checklist | null> {
  const facts = await loadMonthEndFacts(trx, companyId, period, asOf);
  return facts && buildChecklist(facts);
}

// The checklist's counts per item, stored with the lock.
export const blockerCounts = (checklist: Checklist): Record<string, number> =>
  Object.fromEntries(checklist.items.filter((i) => i.available && i.severity === 'blocker').map((i) => [i.kind, i.count]));

export interface ClosePeriod {
  orgId: string;
  companyId: string;
  period: Period;
  userId: string;
  checklist: Checklist;
  reason: string | null;
  ip?: string;
  ua?: string;
}

// Closes the month: a human action, audited with the user. Returns null when
// it is already closed (the partial unique index decides under concurrency).
export async function closePeriod(trx: Tx, c: ClosePeriod): Promise<string | null> {
  const blockers = blockerCounts(c.checklist);
  const row = await trx
    .insertInto('period_lock')
    .values({ org_id: c.orgId, company_id: c.companyId, period: firstDay(c.period), locked_by: c.userId, blockers: toJsonb(blockers), close_reason: c.reason?.trim() || null })
    .onConflict((oc) => oc.columns(['org_id', 'company_id', 'period']).where('reopened_at', 'is', null).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return null;
  await audit(trx, {
    actor: { userId: c.userId },
    action: 'period.close',
    entity: 'period_lock',
    id: row.id,
    before: null,
    after: { companyId: c.companyId, period: c.period, blockers, reason: c.reason?.trim() || null },
    ...(c.ip ? { ip: c.ip } : {}),
    ...(c.ua ? { ua: c.ua } : {}),
  });
  return row.id;
}

export interface ReopenPeriod {
  companyId: string;
  period: Period;
  userId: string;
  reason: string;
  ip?: string;
  ua?: string;
}

// Reopens the month (the API allows it to an agency admin only), with the
// reason in the lock row and the audit log. Returns null when it isn't closed.
export async function reopenPeriod(trx: Tx, r: ReopenPeriod): Promise<string | null> {
  const lock = await trx
    .selectFrom('period_lock')
    .select(['id', 'locked_by', 'locked_at', 'close_reason'])
    .where('company_id', '=', r.companyId)
    .where('period', '=', firstDay(r.period))
    .where('reopened_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!lock) return null;
  const reason = r.reason.trim();
  await trx.updateTable('period_lock').set({ reopened_by: r.userId, reopened_at: new Date(), reopen_reason: reason }).where('id', '=', lock.id).execute();
  await audit(trx, {
    actor: { userId: r.userId },
    action: 'period.reopen',
    entity: 'period_lock',
    id: lock.id,
    before: { companyId: r.companyId, period: r.period, lockedBy: lock.locked_by, lockedAt: lock.locked_at.toISOString(), closeReason: lock.close_reason },
    after: { companyId: r.companyId, period: r.period, reopened: true, reason },
    ...(r.ip ? { ip: r.ip } : {}),
    ...(r.ua ? { ua: r.ua } : {}),
  });
  return lock.id;
}
