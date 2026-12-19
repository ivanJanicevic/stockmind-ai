// Month-end checklist and period lock (E11-T5).
//
//   GET  /api/companies/:companyId/month-end/:period          (case.view)
//        the checklist of the month (period = YYYY-MM; ?asOf=YYYY-MM-DD, default
//        today in Belgrade), its lock and lock history, and what the actor may do
//   POST /api/companies/:companyId/month-end/:period/close    (period.close)
//        { reason? } closes the month; 409 period_not_ended, already_closed, or
//        reason_required when blockers are open
//   POST /api/companies/:companyId/month-end/:period/reopen   (period.close and
//        agency admin) { reason } reopens it; 400 reason_required, 409 not_closed
//
// Both actions are audited with the user (period.close, period.reopen). The
// lock is enforced by the database, not here: the ap_case and approval
// triggers of migration 20261219_e11t5_period_lock refuse changes to cases
// dated in a closed month, whoever writes them.
//
// Not built: SEF items (E08), the accounting export (E13-T5, OQ-29) and bank
// reconciliation (E16-T5); the response carries their seams.

import type { Context, Hono } from 'hono';

import { belgradeLocal } from '../../../../packages/domain/src/dates.js';
import { canClose, canReopen, closeRefusal, EXPORT_SEAM, isDay, isPeriod, RECONCILIATION_SEAM, type Checklist } from '../../../../packages/domain/src/monthEnd.js';
import { closePeriod, loadChecklist, lockedPeriods, lockHistory, reopenPeriod } from '../../../../packages/db/src/repositories/monthEnd.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { authMiddleware, type ApiEnv, type MiddlewareDeps } from '../middleware.js';
import { actorOf, companyParam, requirePermission } from '../permissions.js';

const today = () => belgradeLocal(new Date()).date;

// Money is bigint para: sent as a digit string.
const checklistJson = (c: Checklist) => ({
  ...c,
  items: c.items.map((i) => ({ ...i, entries: i.entries.map((e) => ({ ...e, amount: e.amount === null ? null : e.amount.toString() })) })),
});

async function body(c: Context<ApiEnv>): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => ({}));
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const reasonOf = (b: Record<string, unknown>): string | null => (typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim() : null);

const client = (c: Context<ApiEnv>) => {
  const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  const ua = c.req.header('user-agent');
  return { ...(ip ? { ip } : {}), ...(ua ? { ua } : {}) };
};

async function lockState(tx: Tx, companyId: string, period: string) {
  const history = (await lockHistory(tx, companyId, period)).map((l) => ({
    id: l.id,
    lockedBy: { id: l.locked_by, name: l.locked_by_name ?? '' },
    lockedAt: l.locked_at.toISOString(),
    blockers: l.blockers,
    closeReason: l.close_reason,
    reopenedBy: l.reopened_by ? { id: l.reopened_by, name: l.reopened_by_name ?? '' } : null,
    reopenedAt: l.reopened_at ? l.reopened_at.toISOString() : null,
    reopenReason: l.reopen_reason,
  }));
  return { lock: history.find((l) => l.reopenedAt === null) ?? null, history };
}

export function registerMonthEnd(app: Hono<ApiEnv>, deps: MiddlewareDeps): void {
  const tenant = authMiddleware(deps, { tenant: true });
  const path = '/api/companies/:companyId/month-end/:period';

  app.get(path, tenant, requirePermission('case.view', companyParam()), async (c) => {
    const tx = c.get('tx')!;
    const companyId = c.req.param('companyId');
    const period = c.req.param('period');
    if (!isPeriod(period)) return c.json({ error: 'invalid_period' }, 400);
    const asOfParam = c.req.query('asOf');
    if (asOfParam !== undefined && !isDay(asOfParam)) return c.json({ error: 'invalid_as_of' }, 400);
    const asOf = asOfParam ?? today();

    // requirePermission found the company, so the checklist exists.
    const checklist = (await loadChecklist(tx, companyId, period, asOf))!;
    const actor = await actorOf(c, tx);
    const resource = (await companyParam()(c, tx))!;
    c.header('Cache-Control', 'no-store');
    return c.json({
      companyId,
      checklist: checklistJson(checklist),
      ...(await lockState(tx, companyId, period)),
      permissions: { close: canClose(actor, resource), reopen: canReopen(actor, resource) },
      export: EXPORT_SEAM,
      reconciliation: RECONCILIATION_SEAM,
    });
  });

  app.post(`${path}/close`, tenant, requirePermission('period.close', companyParam()), async (c) => {
    const tx = c.get('tx')!;
    const companyId = c.req.param('companyId');
    const period = c.req.param('period');
    if (!isPeriod(period)) return c.json({ error: 'invalid_period' }, 400);
    const reason = reasonOf(await body(c));
    const day = today();

    const checklist = (await loadChecklist(tx, companyId, period, day))!;
    const refusal = closeRefusal({ period, today: day, locked: await lockedPeriods(tx, companyId), blockers: checklist.blockers, reason });
    if (refusal) return c.json({ error: refusal, blockers: checklist.blockers }, 409);
    const lockId = await closePeriod(tx, { orgId: c.get('orgId')!, companyId, period, userId: c.get('principal').user.id, checklist, reason, ...client(c) });
    if (!lockId) return c.json({ error: 'already_closed', blockers: checklist.blockers }, 409);
    return c.json(await lockState(tx, companyId, period), 201);
  });

  app.post(`${path}/reopen`, tenant, requirePermission('period.close', companyParam()), async (c) => {
    const tx = c.get('tx')!;
    const companyId = c.req.param('companyId');
    const period = c.req.param('period');
    if (!isPeriod(period)) return c.json({ error: 'invalid_period' }, 400);
    const resource = (await companyParam()(c, tx))!;
    if (!canReopen(await actorOf(c, tx), resource)) return c.json({ error: 'forbidden' }, 403);
    const reason = reasonOf(await body(c));
    if (!reason) return c.json({ error: 'reason_required' }, 400);

    const lockId = await reopenPeriod(tx, { companyId, period, userId: c.get('principal').user.id, reason, ...client(c) });
    if (!lockId) return c.json({ error: 'not_closed' }, 409);
    return c.json(await lockState(tx, companyId, period));
  });
}
