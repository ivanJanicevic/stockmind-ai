// GET /api/owner/home (E12-T1): the owner's home screen. One answer to "what
// do I need to do, and what is my agency doing with my money?", for the
// companies the actor may view cases of in the selected org (X-Org-Id):
//
//   waiting   needs_approval cases, by due date, each with why it needs a
//             person (above the approval limit, or the policy approves every
//             invoice);
//   held      held cases with the owner's plain-language explanation
//             (hold_explanation, E10-T5) and the failed blocking checks of the
//             latest match run (name, detail, impact, sources): without an
//             explanation the browser builds the plain sentences from them
//             (E12-T5, apps/web/src/owner/holdText.ts);
//   upcoming  ready, approved or accepted in SEF (ready to pay) and
//             in_payment_batch (being paid), by due date;
//   summary   count and total of each group.
//
// The states are decide()'s, read from ap_case; nothing is recomputed here or
// in the browser. Every figure carries its sources: an amount cites the
// ap_case row and the printed total on the invoice, a due date the case row
// and the printed date, a limit the decision_log row whose policy snapshot
// held it, a total the case rows it sums.
//
// ?companyId= narrows the answer to one company (the shell's company
// context); a company outside the actor's scope is 404, as everywhere.
// canDecide says whether the actor may approve (approval.decide): a viewer
// sees the same screen read-only. Money is para as a digit string (ADR 004).
//
// GET /api/owner/cases/:caseId (E12-T5): one case for the owner's held-case
// view, with the same fields as a held item plus the company name and the
// claim (drafted or sent: what the bookkeeper is doing about it). case.view
// on the case's company; outside the actor's scope it is 404. A case that
// isn't held has no explanation, checks or claim.
//
// An explanation is shown only if it still passes the explain_hold guard
// (verifyExplanation: every figure in the failed checks, every cited check
// failed) against the checks it is shown with; otherwise it is dropped and the
// browser shows the plain sentences. Stored text is never regenerated here.

import { Hono } from 'hono';

import { verifyExplanation, type HoldCheck } from '../../../../packages/agents/src/tasks/explain_hold.js';
import { can, parseAccessSettings, type Resource } from '../../../../packages/domain/src/access.js';
import type { SourceRef } from '../../../../packages/domain/src/sources.js';
import { sourceRefs } from '../../../../packages/db/src/codec.js';
import type { ApCaseState, ClaimStatus } from '../../../../packages/db/src/schema.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { authMiddleware, type ApiEnv, type MiddlewareDeps } from '../middleware.js';
import { actorOf, requirePermission, type ResourceResolver } from '../permissions.js';

// A sourced amount in para.
export interface Figure {
  para: string;
  sources: SourceRef[];
}

export interface HomeCase {
  caseId: string;
  companyId: string;
  caseRef: string | null;
  supplier: string | null;
  invoiceNo: string | null;
  state: ApCaseState;
  version: number; // the invoice version the state is for (ap_case.version)
  amount: Figure | null;
  dueDate: { value: string; sources: SourceRef[] } | null;
  canDecide: boolean;
}

export type ApprovalReason = { kind: 'above_limit'; limit: Figure } | { kind: 'policy' };

export interface WaitingCase extends HomeCase {
  reason: ApprovalReason | null; // null: no decision row for this version (should not happen)
}

// A failed blocking check of the latest match run, as matchInvoice wrote it.
export interface FailedCheck {
  name: string; // e.g. "quantity ZP-ESP-1000"
  detail: string; // e.g. "ZP-ESP-1000 Espresso 1kg: invoiced 22, delivered 20 kg"
  impact: Figure; // the amount at stake, cited to the check_result row
  sources: SourceRef[]; // the check_result row, then the check's own sources
}

// The latest claim to the supplier for the case version: a sent one if any.
export interface OwnerClaim {
  status: ClaimStatus;
  createdAt: string;
  sentAt: string | null;
  sources: SourceRef[];
}

export interface HeldCase extends HomeCase {
  explanation: { text: string; checks: string[]; sources: SourceRef[] } | null;
  failedChecks: FailedCheck[]; // without an explanation, the browser's plain sentences come from these
  claimSentAt: string | null; // the latest claim sent to the supplier for this version
}

export interface OwnerCaseDetail extends HeldCase {
  companyName: string;
  claim: OwnerClaim | null;
}

export interface Total {
  count: number;
  para: string;
  sources: SourceRef[]; // the ap_case rows summed
}

export interface OwnerHome {
  companies: { id: string; name: string; canDecide: boolean }[];
  waiting: WaitingCase[];
  held: HeldCase[];
  upcoming: HomeCase[];
  summary: { needsApproval: Total; held: Total; readyToPay: Total; inPayment: Total };
}

const READY: readonly ApCaseState[] = ['ready', 'approved', 'accepted_in_sef'];
const HOME_STATES: ApCaseState[] = ['needs_approval', 'held', ...READY, 'in_payment_batch'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The case named by :caseId, as a can() resource of its company.
const caseParam: ResourceResolver = async (c, tx) => {
  const id = c.req.param('caseId');
  if (!id || !UUID.test(id)) return null;
  const row = await tx
    .selectFrom('ap_case as k')
    .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'k.org_id').onRef('co.id', '=', 'k.company_id'))
    .select(['k.org_id', 'k.company_id', 'co.access_settings'])
    .where('k.id', '=', id)
    .executeTakeFirst();
  return row ? { orgId: row.org_id, companyId: row.company_id, access: parseAccessSettings(row.access_settings) } : null;
};

export const caseRow = (id: string, version: number): SourceRef => ({ locator: { kind: 'row', table: 'ap_case', id, version } });

// The printed text on the invoice, as the extraction quoted it (line unknown:
// the document as a whole).
export const printed = (documentId: string | null, quote: unknown): SourceRef[] =>
  documentId && typeof quote === 'string' && quote !== '' ? [{ documentId, locator: { kind: 'line', n: 0 }, quote }] : [];

export const quoteOf = (payload: unknown, field: string): unknown => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const v = (payload as Record<string, unknown>)[field];
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>).quote : undefined;
};

// Sorted by due date, undated last, then by case reference.
const byDue = (a: HomeCase, b: HomeCase) =>
  (a.dueDate?.value ?? '9999-12-31').localeCompare(b.dueDate?.value ?? '9999-12-31') || (a.caseRef ?? '').localeCompare(b.caseRef ?? '') || a.caseId.localeCompare(b.caseId);

function total(cases: HomeCase[]): Total {
  let sum = 0n;
  for (const c of cases) if (c.amount) sum += BigInt(c.amount.para);
  return { count: cases.length, para: sum.toString(), sources: cases.map((c) => caseRow(c.caseId, c.version)) };
}

// The companies' cases (in the given states, or the one case), with sourced figures.
async function homeCases(tx: Tx, canDecide: ReadonlyMap<string, boolean>, only: { states: ApCaseState[] } | { caseId: string }): Promise<HomeCase[]> {
  let q = tx
    .selectFrom('ap_case as c')
    .leftJoin('supplier as s', (j) => j.onRef('s.org_id', '=', 'c.org_id').onRef('s.id', '=', 'c.supplier_id'))
    .leftJoin('extraction as e', (j) => j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.invoice_extraction_id'))
    .select(['c.id', 'c.company_id', 'c.case_ref', 'c.state', 'c.version', 'c.invoice_no', 'c.amount', 'c.due_date', 'c.invoice_document_id', 's.name as supplier_name', 'e.payload'])
    .where('c.company_id', 'in', [...canDecide.keys()]);
  q = 'caseId' in only ? q.where('c.id', '=', only.caseId) : q.where('c.state', 'in', only.states);
  const rows = await q.execute();

  return rows.map((r) => ({
    caseId: r.id,
    companyId: r.company_id,
    caseRef: r.case_ref,
    supplier: r.supplier_name,
    invoiceNo: r.invoice_no,
    state: r.state,
    amount: r.amount === null ? null : { para: r.amount.toString(), sources: [caseRow(r.id, r.version), ...printed(r.invoice_document_id, quoteOf(r.payload, 'totalAmount'))] },
    dueDate: r.due_date === null ? null : { value: r.due_date, sources: [caseRow(r.id, r.version), ...printed(r.invoice_document_id, quoteOf(r.payload, 'dueDate'))] },
    canDecide: canDecide.get(r.company_id) === true,
    version: r.version,
  }));
}

interface Hold {
  explanation: HeldCase['explanation'];
  failedChecks: FailedCheck[];
  claim: OwnerClaim | null;
}

// For held cases: the failed blocking checks of the latest run of the case's
// version, the explanation if it still passes the guard against them, and
// the latest claim (a sent one first).
async function holdsOf(tx: Tx, held: HomeCase[]): Promise<Map<string, Hold>> {
  const holds = new Map<string, Hold>(held.map((c) => [c.caseId, { explanation: null, failedChecks: [], claim: null }]));
  if (!held.length) return holds;
  const ids = held.map((c) => c.caseId);
  const byId = new Map(held.map((c) => [c.caseId, c]));
  const versionMatches = (caseId: string, version: number) => byId.get(caseId)?.version === version;

  const checks = await tx
    .selectFrom('check_result')
    .select(['id', 'case_id', 'case_version', 'match_run_id', 'name', 'ok', 'blocking', 'detail', 'impact', 'sources'])
    .where('case_id', 'in', ids)
    .orderBy('created_at', 'desc')
    .orderBy('ordinal', 'asc')
    .orderBy('id', 'asc')
    .execute();
  const latestRun = new Map<string, string>();
  const guarded = new Map<string, HoldCheck[]>(); // the same checks, as verifyExplanation reads them
  for (const r of checks) {
    if (!versionMatches(r.case_id, r.case_version)) continue;
    if (!latestRun.has(r.case_id)) latestRun.set(r.case_id, r.match_run_id);
    if (latestRun.get(r.case_id) !== r.match_run_id || r.ok || !r.blocking) continue;
    const row: SourceRef = { locator: { kind: 'row', table: 'check_result', id: r.id } };
    holds.get(r.case_id)!.failedChecks.push({
      name: r.name,
      detail: r.detail,
      impact: { para: r.impact.toString(), sources: [row] },
      sources: [row, ...sourceRefs(r.sources, `check_result ${r.id}`)],
    });
    guarded.set(r.case_id, [...(guarded.get(r.case_id) ?? []), { name: r.name, detail: r.detail, impactRsd: r.impact }]);
  }

  const texts = await tx.selectFrom('hold_explanation').select(['id', 'case_id', 'case_version', 'text', 'checks', 'sources']).where('case_id', 'in', ids).execute();
  for (const x of texts) {
    const c = byId.get(x.case_id);
    const hold = holds.get(x.case_id);
    if (!c || !hold || !versionMatches(x.case_id, x.case_version)) continue;
    const failedChecks = guarded.get(x.case_id) ?? [];
    if (verifyExplanation({ text: x.text, checks: x.checks }, { invoiceNo: c.invoiceNo ?? '', supplier: c.supplier ?? '', failedChecks }).length) continue;
    const sources = sourceRefs(x.sources, `hold_explanation ${x.id}`);
    hold.explanation = { text: x.text, checks: x.checks, sources: [{ locator: { kind: 'row', table: 'hold_explanation', id: x.id } }, ...sources] };
  }

  const claims = await tx
    .selectFrom('claim')
    .select(['id', 'case_id', 'case_version', 'status', 'created_at', 'sent_at'])
    .where('case_id', 'in', ids)
    .orderBy('sent_at', (o) => o.desc().nullsLast())
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  for (const s of claims) {
    const hold = holds.get(s.case_id);
    if (!hold || hold.claim || !versionMatches(s.case_id, s.case_version)) continue;
    hold.claim = { status: s.status, createdAt: s.created_at.toISOString(), sentAt: s.sent_at?.toISOString() ?? null, sources: [{ locator: { kind: 'row', table: 'claim', id: s.id } }] };
  }
  return holds;
}

const heldCase = (c: HomeCase, hold: Hold | undefined): HeldCase => ({
  ...c,
  explanation: hold?.explanation ?? null,
  failedChecks: hold?.failedChecks ?? [],
  claimSentAt: hold?.claim?.sentAt ?? null,
});

export async function loadOwnerHome(tx: Tx, companies: OwnerHome['companies']): Promise<OwnerHome> {
  if (companies.length === 0) {
    const none = total([]);
    return { companies, waiting: [], held: [], upcoming: [], summary: { needsApproval: none, held: none, readyToPay: none, inPayment: none } };
  }
  const canDecide = new Map(companies.map((c) => [c.id, c.canDecide]));
  const cases = await homeCases(tx, canDecide, { states: HOME_STATES });
  const inState = (states: readonly ApCaseState[]) => cases.filter((c) => states.includes(c.state));

  const waitingRows = inState(['needs_approval']);
  const heldRows = inState(['held']);
  const versionMatches = (caseId: string, version: number) => cases.some((c) => c.caseId === caseId && c.version === version);

  // Why each waiting case needs a person: the latest decision for its version.
  const reasons = new Map<string, ApprovalReason>();
  if (waitingRows.length) {
    const decisions = await tx
      .selectFrom('decision_log')
      .select(['id', 'case_id', 'case_version', 'policy'])
      .where(
        'case_id',
        'in',
        waitingRows.map((c) => c.caseId)
      )
      .where('decision', '=', 'needs_approval')
      .orderBy('decided_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    for (const d of decisions) {
      if (reasons.has(d.case_id) || !versionMatches(d.case_id, d.case_version)) continue;
      const limit = (d.policy as { approvalLimitRsd?: unknown } | null)?.approvalLimitRsd;
      const amount = waitingRows.find((c) => c.caseId === d.case_id)?.amount;
      const source: SourceRef = { locator: { kind: 'row', table: 'decision_log', id: d.id } };
      reasons.set(
        d.case_id,
        typeof limit === 'bigint' && amount && BigInt(amount.para) > limit ? { kind: 'above_limit', limit: { para: limit.toString(), sources: [source] } } : { kind: 'policy' }
      );
    }
  }

  const holds = await holdsOf(tx, heldRows);
  const waiting: WaitingCase[] = waitingRows.map((c) => ({ ...c, reason: reasons.get(c.caseId) ?? null })).sort(byDue);
  const held: HeldCase[] = heldRows.map((c) => heldCase(c, holds.get(c.caseId))).sort(byDue);
  const upcoming = inState([...READY, 'in_payment_batch']).sort(byDue);

  return {
    companies,
    waiting,
    held,
    upcoming,
    summary: {
      needsApproval: total(waitingRows),
      held: total(heldRows),
      readyToPay: total(inState(READY)),
      inPayment: total(inState(['in_payment_batch'])),
    },
  };
}

export function ownerRoutes(deps: MiddlewareDeps): Hono<ApiEnv> {
  const routes = new Hono<ApiEnv>();
  routes.get('/api/owner/home', authMiddleware(deps, { tenant: true }), async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const actor = await actorOf(c, tx);
    const only = c.req.query('companyId');
    if (only !== undefined && !UUID.test(only)) return c.json({ error: 'not_found' }, 404);

    const rows = await tx.selectFrom('company').select(['id', 'org_id', 'name', 'access_settings']).orderBy('name').orderBy('id').execute();
    const companies: OwnerHome['companies'] = [];
    for (const r of rows) {
      const resource: Resource = { orgId: r.org_id, companyId: r.id, access: parseAccessSettings(r.access_settings) };
      if (!can(actor, 'case.view', resource) || (only !== undefined && r.id !== only)) continue;
      companies.push({ id: r.id, name: r.name, canDecide: can(actor, 'approval.decide', resource) });
    }
    if (only !== undefined && companies.length === 0) return c.json({ error: 'not_found' }, 404);

    c.header('Cache-Control', 'no-store');
    return c.json(await loadOwnerHome(tx, companies));
  });

  routes.get('/api/owner/cases/:caseId', authMiddleware(deps, { tenant: true }), requirePermission('case.view', caseParam), async (c) => {
    const tx = c.get('tx')!;
    const actor = await actorOf(c, tx);
    const company = await tx
      .selectFrom('ap_case as k')
      .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'k.org_id').onRef('co.id', '=', 'k.company_id'))
      .select(['co.id', 'co.org_id', 'co.name', 'co.access_settings'])
      .where('k.id', '=', c.req.param('caseId'))
      .executeTakeFirstOrThrow();
    const resource: Resource = { orgId: company.org_id, companyId: company.id, access: parseAccessSettings(company.access_settings) };
    const [k] = await homeCases(tx, new Map([[company.id, can(actor, 'approval.decide', resource)]]), { caseId: c.req.param('caseId') });
    if (!k) return c.json({ error: 'not_found' }, 404);
    const hold = k.state === 'held' ? (await holdsOf(tx, [k])).get(k.caseId) : undefined;
    const detail: OwnerCaseDetail = { ...heldCase(k, hold), companyName: company.name, claim: hold?.claim ?? null };
    c.header('Cache-Control', 'no-store');
    return c.json(detail);
  });
  return routes;
}
