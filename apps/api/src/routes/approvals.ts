// Approvals with identity (E04-T4). An approval is an `approval` row (append-
// only, 0009) with the approver's user id, the case version, the amount, the
// needs_approval decision it answers (decision_log id and input hash), the
// time, IP and user agent. approvalRecorded (worker ap/events.ts) runs in the
// same transaction: an approval sends case.decide, which releases the case to
// approved; a rejection holds it at once (holdRejectedApproval).
//
//   POST /api/cases/:caseId/approvals   { decision: 'approve' | 'reject', comment, version, decisionId }
//   GET  /api/approvals/pending          the needs_approval cases the actor may decide
//
// Rules (ported from the prototype's approveInvoice, invariants.md #2):
// - only a needs_approval case can be approved or rejected: a held case is
//   refused (an approval never releases a hold), and so is a case below the
//   limit ("no approval needed": it is ready, not needs_approval);
// - the version and decisionId the approver saw must still be the case's
//   current ones, otherwise "this invoice changed, please review again";
// - approval.decide (can()) for the case's company, and, when the policy names
//   approvers, the user must be one of them (otherwise the approval wouldn't
//   count in case.decide);
// - a rejection needs a comment;
// - step-up (E04-T1, E12-T2): above STEP_UP_FACTOR × the approval limit of
//   the decision's policy, the session must have been re-confirmed within
//   STEP_UP_MINUTES: a TOTP verification (session.mfa_verified_at) for a user
//   with TOTP, a fresh sign-in (a new magic-link session, session.created_at)
//   for one without. Applies to approve and reject alike.
// Every recorded decision and every refusal on a visible case is audited.

import { getIP } from 'better-auth/api';
import { Hono, type Context } from 'hono';

import { approvalRecorded } from '../../../worker/src/ap/events.js';
import { lockCase } from '../../../worker/src/ap/cases.js';
import { audit } from '../../../../packages/db/src/audit.js';
import { can, parseAccessSettings } from '../../../../packages/domain/src/access.js';
import type { Policy } from '../../../../packages/domain/src/ap.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { authMiddleware, type ApiEnv, type MiddlewareDeps } from '../middleware.js';
import { actorOf, requirePermission, type ResourceResolver } from '../permissions.js';

export const STEP_UP_FACTOR = 2n; // default per E12-T2: 2× the approval limit
export const STEP_UP_MINUTES = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ApprovalRequest {
  decision: 'approve' | 'reject';
  comment: string; // required for reject
  version: number; // ap_case.version the approver saw
  decisionId: string; // the needs_approval decision_log row the approver saw
}

// null when the body isn't a valid request.
export function parseApprovalRequest(body: unknown): ApprovalRequest | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.decision !== 'approve' && b.decision !== 'reject') return null;
  const comment = typeof b.comment === 'string' ? b.comment.trim() : b.comment === undefined ? '' : null;
  if (comment === null || (b.decision === 'reject' && comment === '')) return null;
  if (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 1) return null;
  if (typeof b.decisionId !== 'string' || !UUID.test(b.decisionId)) return null;
  return { decision: b.decision, comment, version: b.version, decisionId: b.decisionId };
}

// One entry of GET /api/approvals/pending (amounts in para, as strings).
export interface PendingApproval {
  caseId: string;
  companyId: string;
  companyName: string;
  caseRef: string | null;
  invoiceNo: string | null;
  supplierName: string | null;
  amount: string;
  currency: string;
  dueDate: string | null;
  version: number;
  decisionId: string;
  reasons: string[];
  approvalLimit: string;
  stepUpRequired: boolean; // the amount is above the step-up threshold
}

// The case named by :caseId, as a can() resource of its company.
export const caseParam: ResourceResolver = async (c, tx) => {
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

// The case's last decision for a version (the one an approval answers).
const latestDecision = (tx: Tx, caseId: string, version: number) =>
  tx
    .selectFrom('decision_log')
    .select(['id', 'decision', 'reasons', 'policy', 'input_hash'])
    .where('case_id', '=', caseId)
    .where('case_version', '=', version)
    .orderBy('decided_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

const stepUpThreshold = (policy: Policy) => STEP_UP_FACTOR * policy.approvalLimitRsd;

const mayDecide = (policy: Policy, userId: string) => policy.approvers.length === 0 || policy.approvers.includes(userId);

export function approvalRoutes(deps: MiddlewareDeps): Hono<ApiEnv> {
  const routes = new Hono<ApiEnv>();
  const tenant = authMiddleware(deps, { tenant: true });

  // Whether this session was re-confirmed within STEP_UP_MINUTES.
  async function steppedUp(c: Context<ApiEnv>): Promise<boolean> {
    const { sessionId, mfa } = c.get('principal');
    const s = await deps.authDb.selectFrom('session').select(['created_at', 'mfa_verified_at']).where('id', '=', sessionId).executeTakeFirst();
    const at = s ? (mfa.enrolled ? s.mfa_verified_at : s.created_at) : null;
    return at != null && Date.now() - at.getTime() <= STEP_UP_MINUTES * 60_000;
  }

  routes.post('/api/cases/:caseId/approvals', tenant, requirePermission('approval.decide', caseParam), async (c) => {
    const tx = c.get('tx')!;
    const userId = c.get('principal').user.id;
    const ip = getIP(c.req.raw.headers, deps.auth.options) ?? undefined;
    const ua = c.req.header('user-agent');
    const request = { ...(ip ? { ip } : {}), ...(ua ? { ua } : {}) };

    const req = parseApprovalRequest(await c.req.json().catch(() => null));
    if (!req) return c.json({ error: 'invalid_request' }, 400);

    const k = await lockCase(tx, c.req.param('caseId'));
    if (!k) return c.json({ error: 'not_found' }, 404);
    const refuse = async (status: 403 | 409, error: string) => {
      await audit(tx, { actor: { userId }, action: 'approval.refused', entity: 'ap_case', id: k.id, before: null, after: { error, decision: req.decision, version: req.version, decisionId: req.decisionId, state: k.state, caseVersion: k.version }, ...request });
      return c.json({ error }, status);
    };

    if (k.state === 'held') return refuse(409, 'case_held');
    if (k.state !== 'needs_approval') return refuse(409, 'not_awaiting_approval');
    const last = await latestDecision(tx, k.id, k.version);
    if (req.version !== k.version || !last || last.id !== req.decisionId) return refuse(409, 'case_changed');
    if (last.decision !== 'needs_approval' || k.amount === null) return refuse(409, 'not_awaiting_approval');
    if (!mayDecide(last.policy, userId)) return refuse(403, 'not_an_approver');
    if (k.amount > stepUpThreshold(last.policy) && !(await steppedUp(c))) return refuse(403, 'step_up_required');

    const approval = await tx
      .insertInto('approval')
      .values({
        org_id: k.org_id,
        case_id: k.id,
        case_version: k.version,
        decision: req.decision === 'approve' ? 'approved' : 'rejected',
        user_id: userId,
        reason: req.comment || null,
        amount: k.amount,
        decision_id: last.id,
        input_hash: last.input_hash,
        ip: ip ?? null,
        user_agent: ua ?? null,
      })
      .returning(['id', 'decided_at'])
      .executeTakeFirstOrThrow();
    await audit(tx, {
      actor: { userId },
      action: req.decision === 'approve' ? 'approval.approve' : 'approval.reject',
      entity: 'ap_case',
      id: k.id,
      before: { state: k.state },
      after: { approvalId: approval.id, decision: req.decision, version: k.version, amount: k.amount, decisionId: last.id, comment: req.comment || null },
      ...request,
    });
    await approvalRecorded(tx, { orgId: k.org_id, approvalId: approval.id });

    // A rejection is held now; an approval is released by case.decide.
    const after = await tx.selectFrom('ap_case').select('state').where('id', '=', k.id).executeTakeFirstOrThrow();
    c.header('Cache-Control', 'no-store');
    return c.json({ approvalId: approval.id, decision: req.decision, decidedAt: approval.decided_at.toISOString(), caseState: after.state }, 201);
  });

  routes.get('/api/approvals/pending', tenant, async (c) => {
    const tx = c.get('tx')!;
    const actor = await actorOf(c, tx);
    const rows = await tx
      .selectFrom('ap_case as k')
      .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'k.org_id').onRef('co.id', '=', 'k.company_id'))
      .leftJoin('supplier as s', (j) => j.onRef('s.org_id', '=', 'k.org_id').onRef('s.id', '=', 'k.supplier_id'))
      .select(['k.id', 'k.org_id', 'k.company_id', 'co.name as company_name', 'co.access_settings', 'k.case_ref', 'k.invoice_no', 's.name as supplier_name', 'k.amount', 'k.currency', 'k.due_date', 'k.version'])
      .where('k.state', '=', 'needs_approval')
      .orderBy('k.due_date', (o) => o.asc().nullsLast())
      .orderBy('k.id')
      .execute();
    const pending: PendingApproval[] = [];
    for (const r of rows) {
      if (r.amount === null || !can(actor, 'approval.decide', { orgId: r.org_id, companyId: r.company_id, access: parseAccessSettings(r.access_settings) })) continue;
      const last = await latestDecision(tx, r.id, r.version);
      if (!last || last.decision !== 'needs_approval' || !mayDecide(last.policy, actor.userId)) continue;
      pending.push({
        caseId: r.id,
        companyId: r.company_id,
        companyName: r.company_name,
        caseRef: r.case_ref,
        invoiceNo: r.invoice_no,
        supplierName: r.supplier_name,
        amount: r.amount.toString(),
        currency: r.currency,
        dueDate: r.due_date,
        version: r.version,
        decisionId: last.id,
        reasons: last.reasons,
        approvalLimit: last.policy.approvalLimitRsd.toString(),
        stepUpRequired: r.amount > stepUpThreshold(last.policy),
      });
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ approvals: pending });
  });

  return routes;
}
