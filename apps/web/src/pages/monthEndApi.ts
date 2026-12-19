// The month-end API (E11-T5): the checklist of one company and month, and
// closing / reopening the month. Amounts arrive as para digit strings.

import type { CaseState } from '../ui/Badge';
import { api } from '../session/api';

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

export type ChecklistEntry = {
  caseId: string | null;
  receiptId: string | null;
  supplierId: string | null;
  state: CaseState | null;
  number: string;
  supplier: string;
  date: string | null;
  dueDate: string | null;
  amount: string | null;
  carriedOver: boolean;
};

export type ChecklistItem = {
  kind: ItemKind;
  severity: 'blocker' | 'warning' | 'info';
  available: boolean;
  pendingTask: string | null;
  count: number;
  entries: ChecklistEntry[];
  byState: Partial<Record<CaseState, number>> | null;
};

export type PeriodLock = {
  id: string;
  lockedBy: { id: string; name: string };
  lockedAt: string;
  closeReason: string | null;
  reopenedBy: { id: string; name: string } | null;
  reopenedAt: string | null;
  reopenReason: string | null;
};

export type MonthEnd = {
  companyId: string;
  checklist: { period: string; from: string; to: string; asOf: string; blockers: number; items: ChecklistItem[] };
  lock: PeriodLock | null;
  history: PeriodLock[];
  permissions: { close: boolean; reopen: boolean };
  export: { available: boolean; pendingTask: string };
};

const path = (companyId: string, period: string) => `/api/companies/${encodeURIComponent(companyId)}/month-end/${encodeURIComponent(period)}`;

const post = (url: string, reason: string) =>
  api<unknown>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason }) });

export const fetchMonthEnd = (companyId: string, period: string) => api<MonthEnd>(path(companyId, period));
export const closeMonth = (companyId: string, period: string, reason: string) => post(`${path(companyId, period)}/close`, reason);
export const reopenMonth = (companyId: string, period: string, reason: string) => post(`${path(companyId, period)}/reopen`, reason);

// The month a bookkeeper usually closes: the previous one.
export function previousMonth(now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export const isMonth = (value: string | null): value is string => value !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
