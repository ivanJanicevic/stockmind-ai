// The planning parameters of one company: the company-wide row (safety stock,
// review period) and a lead time per supplier, keyed by supplier name as the
// purchase register prints it (what replenishment looks up). Only the rows in
// force now (valid_to is null). null when there is no company-wide row with
// both values: replenishment then says what is missing instead of guessing.
// Per-item rows and min_order_qty have no place in PlanningParams yet.

import type { PlanningParams } from '../../../domain/src/planning.js';
import type { Tx } from '../tx.js';

export async function loadPlanningParams(trx: Tx, companyId: string): Promise<PlanningParams | null> {
  const rows = await trx
    .selectFrom('planning_params as pp')
    .leftJoin('supplier as s', 's.id', 'pp.supplier_id')
    .select(['pp.supplier_id', 'pp.lead_time_days', 'pp.safety_stock_days', 'pp.review_period_days', 'pp.provenance', 's.name as supplier_name'])
    .where('pp.company_id', '=', companyId)
    .where('pp.valid_to', 'is', null)
    .where('pp.item_id', 'is', null)
    .orderBy('pp.valid_from', 'desc')
    .execute();

  const base = rows.find((r) => r.supplier_id === null);
  if (!base || base.safety_stock_days === null || base.review_period_days === null) return null;

  const leadTimeDays: Record<string, number> = {};
  for (const r of rows) {
    if (r.supplier_id === null || r.lead_time_days === null || r.supplier_name === null) continue;
    if (!(r.supplier_name in leadTimeDays)) leadTimeDays[r.supplier_name] = r.lead_time_days; // latest valid_from first
  }
  return {
    synthetic: rows.some((r) => r.provenance === 'synthetic'),
    leadTimeDays,
    safetyStockDays: base.safety_stock_days,
    reviewPeriodDays: base.review_period_days,
  };
}
