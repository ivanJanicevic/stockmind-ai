// GET /api/inbox (apps/api/src/routes/inbox.ts): the types the inbox page
// reads and the query it sends. Amounts are para (ADR 004) as digit strings.

import type { CaseState } from '../ui/Badge';
import { api, ApiError } from '../session/api';

export type InboxSource = { ref: unknown; label: string };

export type InboxReason = {
  check: string;
  detail: string;
  impact: string;
  sources: InboxSource[];
};

export type InboxRow = {
  id: string;
  companyId: string;
  companyName: string;
  supplierId: string | null;
  supplierName: string | null;
  caseRef: string | null;
  invoiceNo: string | null;
  amount: string | null;
  currency: string;
  issueDate: string | null;
  dueDate: string | null;
  sefDeadline: string | null; // null until the SEF status sync (E08-T4)
  state: CaseState;
  stateReason: string | null;
  stateChangedAt: string;
  reason: InboxReason | null;
  failedChecks: string[];
};

export type InboxResponse = {
  rows: InboxRow[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<CaseState, number>;
  suppliers: { id: string; name: string }[];
};

export const INBOX_SORTS = ['priority', 'dueDate', 'amount', 'issueDate', 'updated'] as const;
export type InboxSort = (typeof INBOX_SORTS)[number];

export type InboxQuery = {
  state: CaseState | null;
  companyId: string | null;
  supplierId: string | null;
  amountMin: string | null; // para
  amountMax: string | null;
  issuedFrom: string | null; // YYYY-MM-DD
  issuedTo: string | null;
  sort: InboxSort;
  page: number;
};

export const PAGE_SIZE = 50;

export const DEFAULT_QUERY: InboxQuery = {
  state: null,
  companyId: null,
  supplierId: null,
  amountMin: null,
  amountMax: null,
  issuedFrom: null,
  issuedTo: null,
  sort: 'priority',
  page: 1,
};

export function inboxPath(q: InboxQuery): string {
  const p = new URLSearchParams();
  if (q.state) p.set('state', q.state);
  if (q.companyId) p.set('company', q.companyId);
  if (q.supplierId) p.set('supplier', q.supplierId);
  if (q.amountMin) p.set('amountMin', q.amountMin);
  if (q.amountMax) p.set('amountMax', q.amountMax);
  if (q.issuedFrom) p.set('issuedFrom', q.issuedFrom);
  if (q.issuedTo) p.set('issuedTo', q.issuedTo);
  if (q.sort !== 'priority') p.set('sort', q.sort);
  if (q.page > 1) p.set('page', String(q.page));
  p.set('pageSize', String(PAGE_SIZE));
  return `/api/inbox?${p.toString()}`;
}

export async function fetchInbox(q: InboxQuery): Promise<InboxResponse> {
  const body = await api<InboxResponse>(inboxPath(q));
  // Anything but the inbox's shape is a failed load, not a crash.
  if (!body || !Array.isArray(body.rows) || typeof body.counts !== 'object') throw new ApiError(502);
  return body;
}

// An amount the user typed in RSD ("1.234,50", "50.000", "1234,5",
// "1234.50", "1234") as para; null when empty, undefined when it isn't an
// amount. Dots are thousands separators when there is a comma, or when they
// group digits by three; otherwise a dot is the decimal point.
export function rsdToPara(text: string): string | null | undefined {
  const s = text.replace(/\s/g, '');
  if (s === '') return null;
  const grouped = /^\d{1,3}(\.\d{3})+$/.test(s);
  const normal = s.includes(',') || grouped ? s.replace(/\./g, '').replace(',', '.') : s;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normal);
  if (!m) return undefined;
  const para = BigInt(m[1] ?? '0') * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
  return para.toString();
}
