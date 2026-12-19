// GET /api/inbox (E11-T2): the bookkeeper's cross-company inbox. The AP cases
// of every company the actor may view (can(actor, 'case.view')) in the
// selected org: all companies for an agency admin, the assigned ones for a
// bookkeeper, their own for client roles, none for a receiver. Row-level
// security keeps the query in the org (X-Org-Id); can() decides the
// companies. Both always apply.
//
// Query (all optional; repeated or comma-separated where a list is allowed):
//   state=held,needs_approval   AP case states
//   company=<uuid>              one company (an invisible one gives no rows)
//   supplier=<uuid>             one supplier
//   amountMin / amountMax       para (integer minor units, ADR 004), inclusive
//   issuedFrom / issuedTo       issue date, YYYY-MM-DD, inclusive
//   sort=priority|dueDate|amount|issueDate|updated, dir=asc|desc (not for
//                               priority, which has a fixed order)
//   page (1-based), pageSize (1–100, default 50)
//
// Server-side paging: only the page's rows are read with their reason. The
// counts per state use every filter except state, so the queue chips show
// what each state would list.
//
// The priority sort is the epic's default: SEF deadline → due date → amount
// at stake. ap_case.sef_deadline stays null until the SEF status sync
// (E08-T4, blocked on OQ-02 / OQ-06 / OQ-07) fills it; the key is already in
// the order, so the sort needs no change then.
//
// Each row carries its main blocking reason: the failed blocking checks of the
// latest match run of the case's current version (check_result), the one with
// the highest impact first, with its sources.

import type { Context } from 'hono';
import { sql } from 'kysely';

import { can, parseAccessSettings } from '../../../../packages/domain/src/access.js';
import { minor } from '../../../../packages/domain/src/money.js';
import { formatRef, type SourceRef } from '../../../../packages/domain/src/sources.js';
import { sourceRefs } from '../../../../packages/db/src/codec.js';
import { AP_CASE_STATES, type ApCaseState } from '../../../../packages/db/src/schema.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import type { ApiEnv } from '../middleware.js';
import { actorOf } from '../permissions.js';

export const INBOX_SORTS = ['priority', 'dueDate', 'amount', 'issueDate', 'updated'] as const;
export type InboxSort = (typeof INBOX_SORTS)[number];

export interface InboxQuery {
  states: ApCaseState[];
  companyId: string | null;
  supplierId: string | null;
  amountMin: bigint | null;
  amountMax: bigint | null;
  issuedFrom: string | null;
  issuedTo: string | null;
  sort: InboxSort;
  dir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export interface InboxSource {
  ref: SourceRef;
  label: string; // formatRef
}

export interface InboxReason {
  check: string; // check_result.name
  detail: string;
  impact: string; // para
  sources: InboxSource[];
}

export interface InboxRow {
  id: string;
  companyId: string;
  companyName: string;
  supplierId: string | null;
  supplierName: string | null;
  caseRef: string | null;
  invoiceNo: string | null;
  amount: string | null; // para
  currency: string;
  issueDate: string | null;
  dueDate: string | null;
  sefDeadline: string | null; // null until E08-T4
  state: ApCaseState;
  stateReason: string | null;
  stateChangedAt: string;
  reason: InboxReason | null; // the main blocking reason
  failedChecks: string[]; // every failed blocking check of the latest run
}

export interface InboxResponse {
  rows: InboxRow[];
  total: number; // rows matching every filter
  page: number;
  pageSize: number;
  counts: Record<ApCaseState, number>; // every filter except state
  suppliers: { id: string; name: string }[]; // the suppliers of the visible cases, for the filter
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PARA = /^\d{1,15}$/;
const MAX_PAGE_SIZE = 100;

const isState = (v: string): v is ApCaseState => (AP_CASE_STATES as readonly string[]).includes(v);
const isSort = (v: string): v is InboxSort => (INBOX_SORTS as readonly string[]).includes(v);

// The query string, checked; a string naming the bad field otherwise.
export function parseInboxQuery(params: URLSearchParams): InboxQuery | string {
  const one = (name: string) => {
    const v = params.get(name);
    return v === null || v.trim() === '' ? null : v.trim();
  };
  const states = params
    .getAll('state')
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  if (!states.every(isState)) return 'state';
  const companyId = one('company');
  if (companyId !== null && !UUID.test(companyId)) return 'company';
  const supplierId = one('supplier');
  if (supplierId !== null && !UUID.test(supplierId)) return 'supplier';
  const amount = (name: string): bigint | null | undefined => {
    const v = one(name);
    if (v === null) return null;
    return PARA.test(v) ? BigInt(v) : undefined;
  };
  const amountMin = amount('amountMin');
  if (amountMin === undefined) return 'amountMin';
  const amountMax = amount('amountMax');
  if (amountMax === undefined) return 'amountMax';
  const day = (name: string): string | null | undefined => {
    const v = one(name);
    if (v === null) return null;
    return DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : undefined;
  };
  const issuedFrom = day('issuedFrom');
  if (issuedFrom === undefined) return 'issuedFrom';
  const issuedTo = day('issuedTo');
  if (issuedTo === undefined) return 'issuedTo';
  const sort = one('sort') ?? 'priority';
  if (!isSort(sort)) return 'sort';
  const dir = one('dir') ?? (sort === 'amount' || sort === 'updated' ? 'desc' : 'asc');
  if (dir !== 'asc' && dir !== 'desc') return 'dir';
  const int = (name: string, fallback: number, max: number): number | undefined => {
    const v = one(name);
    if (v === null) return fallback;
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= max ? n : undefined;
  };
  const page = int('page', 1, 1_000_000);
  if (page === undefined) return 'page';
  const pageSize = int('pageSize', 50, MAX_PAGE_SIZE);
  if (pageSize === undefined) return 'pageSize';
  return { states: [...new Set(states)], companyId, supplierId, amountMin, amountMax, issuedFrom, issuedTo, sort, dir, page, pageSize };
}

// The companies whose cases the actor may view in the transaction's org.
async function viewableCompanies(c: Context<ApiEnv>, tx: Tx): Promise<Map<string, string>> {
  const actor = await actorOf(c, tx);
  const rows = await tx.selectFrom('company').select(['id', 'org_id', 'name', 'access_settings']).execute();
  return new Map(
    rows.filter((r) => can(actor, 'case.view', { orgId: r.org_id, companyId: r.id, access: parseAccessSettings(r.access_settings) })).map((r) => [r.id, r.name])
  );
}

const emptyCounts = () => Object.fromEntries(AP_CASE_STATES.map((s) => [s, 0])) as Record<ApCaseState, number>;

export async function listInbox(c: Context<ApiEnv>, tx: Tx, q: InboxQuery): Promise<InboxResponse> {
  const companies = await viewableCompanies(c, tx);
  const companyIds = q.companyId === null ? [...companies.keys()] : companies.has(q.companyId) ? [q.companyId] : [];
  const empty: InboxResponse = { rows: [], total: 0, page: q.page, pageSize: q.pageSize, counts: emptyCounts(), suppliers: [] };
  if (companyIds.length === 0) return empty;

  // Every filter but state.
  const base = tx
    .selectFrom('ap_case as c')
    .where('c.company_id', 'in', companyIds)
    .$if(q.supplierId !== null, (b) => b.where('c.supplier_id', '=', q.supplierId!))
    .$if(q.amountMin !== null, (b) => b.where('c.amount', '>=', minor(q.amountMin!)))
    .$if(q.amountMax !== null, (b) => b.where('c.amount', '<=', minor(q.amountMax!)))
    .$if(q.issuedFrom !== null, (b) => b.where('c.issue_date', '>=', q.issuedFrom!))
    .$if(q.issuedTo !== null, (b) => b.where('c.issue_date', '<=', q.issuedTo!));
  const filtered = base.$if(q.states.length > 0, (b) => b.where('c.state', 'in', q.states));

  const [countRows, suppliers] = await Promise.all([
    base.select(['c.state', sql<bigint>`count(*)`.as('n')]).groupBy('c.state').execute(),
    tx
      .selectFrom('ap_case as c')
      .innerJoin('supplier as s', (j) => j.onRef('s.org_id', '=', 'c.org_id').onRef('s.id', '=', 'c.supplier_id'))
      .where('c.company_id', 'in', companyIds)
      .select(['s.id', 's.name'])
      .distinct()
      .orderBy('s.name')
      .orderBy('s.id')
      .execute(),
  ]);
  const counts = emptyCounts();
  for (const r of countRows) counts[r.state] = Number(r.n);
  const total = q.states.length > 0 ? q.states.reduce((sum, s) => sum + counts[s], 0) : Object.values(counts).reduce((a, b) => a + b, 0);

  const dir = q.dir;
  const cases = await filtered
    .leftJoin('supplier as s', (j) => j.onRef('s.org_id', '=', 'c.org_id').onRef('s.id', '=', 'c.supplier_id'))
    .select([
      'c.id',
      'c.company_id',
      'c.supplier_id',
      's.name as supplier_name',
      'c.case_ref',
      'c.invoice_no',
      'c.amount',
      'c.currency',
      'c.issue_date',
      'c.due_date',
      'c.sef_deadline',
      'c.state',
      'c.state_reason',
      'c.state_changed_at',
      'c.version',
    ])
    .$call((b) => {
      switch (q.sort) {
        case 'priority': // fixed order, dir doesn't apply: the nearest deadline and the most money first
          return b
            .orderBy('c.sef_deadline', (o) => o.asc().nullsLast())
            .orderBy('c.due_date', (o) => o.asc().nullsLast())
            .orderBy('c.amount', (o) => o.desc().nullsLast());
        case 'dueDate':
          return b.orderBy('c.due_date', (o) => (dir === 'asc' ? o.asc() : o.desc()).nullsLast());
        case 'amount':
          return b.orderBy('c.amount', (o) => (dir === 'asc' ? o.asc() : o.desc()).nullsLast());
        case 'issueDate':
          return b.orderBy('c.issue_date', (o) => (dir === 'asc' ? o.asc() : o.desc()).nullsLast());
        case 'updated':
          return b.orderBy('c.state_changed_at', (o) => (dir === 'asc' ? o.asc() : o.desc()));
      }
    })
    .orderBy('c.id')
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
    .execute();

  const reasons = await failedChecks(tx, cases);
  const rows: InboxRow[] = cases.map((r) => {
    const failed = reasons.get(r.id) ?? [];
    const main = failed[0];
    return {
      id: r.id,
      companyId: r.company_id,
      companyName: companies.get(r.company_id) ?? '',
      supplierId: r.supplier_id,
      supplierName: r.supplier_name,
      caseRef: r.case_ref,
      invoiceNo: r.invoice_no,
      amount: r.amount === null ? null : r.amount.toString(),
      currency: r.currency,
      issueDate: r.issue_date,
      dueDate: r.due_date,
      sefDeadline: r.sef_deadline === null ? null : new Date(r.sef_deadline).toISOString(),
      state: r.state,
      stateReason: r.state_reason,
      stateChangedAt: new Date(r.state_changed_at).toISOString(),
      reason: main ?? null,
      failedChecks: failed.map((f) => f.check),
    };
  });
  return { rows, total, page: q.page, pageSize: q.pageSize, counts, suppliers };
}

// The failed blocking checks of each case's latest match run at its current
// version, the highest impact first (then the run's order).
async function failedChecks(tx: Tx, cases: { id: string; version: number }[]): Promise<Map<string, InboxReason[]>> {
  const out = new Map<string, InboxReason[]>();
  if (cases.length === 0) return out;
  const versions = new Map(cases.map((c) => [c.id, c.version]));
  const runs = await tx
    .selectFrom('check_result as cr')
    .innerJoin('ap_case as c', (j) => j.onRef('c.org_id', '=', 'cr.org_id').onRef('c.id', '=', 'cr.case_id').onRef('c.version', '=', 'cr.case_version'))
    .where('cr.case_id', 'in', [...versions.keys()])
    .distinctOn('cr.case_id')
    .select(['cr.case_id', 'cr.match_run_id'])
    .orderBy('cr.case_id')
    .orderBy('cr.created_at', 'desc')
    .orderBy('cr.id', 'desc')
    .execute();
  if (runs.length === 0) return out;
  const failed = await tx
    .selectFrom('check_result')
    .select(['case_id', 'match_run_id', 'name', 'detail', 'impact', 'sources'])
    .where('match_run_id', 'in', runs.map((r) => r.match_run_id))
    .where('case_id', 'in', runs.map((r) => r.case_id))
    .where('ok', '=', false)
    .where('blocking', '=', true)
    .orderBy('case_id')
    .orderBy('impact', 'desc')
    .orderBy('ordinal')
    .execute();
  const runOf = new Map(runs.map((r) => [r.case_id, r.match_run_id]));
  for (const f of failed) {
    if (runOf.get(f.case_id) !== f.match_run_id) continue; // an earlier run of the case
    const list = out.get(f.case_id) ?? [];
    const refs = sourceRefs(f.sources, `check_result of case ${f.case_id}`);
    list.push({ check: f.name, detail: f.detail, impact: f.impact.toString(), sources: refs.map((ref) => ({ ref, label: formatRef(ref) })) });
    out.set(f.case_id, list);
  }
  return out;
}

export async function inboxHandler(c: Context<ApiEnv>) {
  const tx = c.get('tx');
  if (!tx) return c.json({ error: 'org_required' }, 400);
  const q = parseInboxQuery(new URL(c.req.url).searchParams);
  if (typeof q === 'string') return c.json({ error: 'invalid_query', field: q }, 400);
  const body = await listInbox(c, tx, q);
  c.header('Cache-Control', 'no-store');
  return c.json(body);
}
