// A company's decision policy (E10-T4): read it, change it, replay decisions.
//   companyPolicy        the policy in force and its version (policy_version);
//                        a company with no stored policy (approval_policy
//                        null) has DEFAULT_POLICY at its current version;
//   updateCompanyPolicy  validates (policyProblems; approvers must belong to
//                        the company's organization or the company), stores the
//                        policy, bumps policy_version and writes an audit_log
//                        row, in the caller's transaction. A policy equal to
//                        the one in force changes nothing (no new version).
//                        The caller then sends policyChanged
//                        (apps/worker/src/ap/events.ts) in the same
//                        transaction, so the company's open cases are
//                        re-matched and re-decided under the new version;
//   replayDecisions      decide() again on what each decision_log row of a
//                        case recorded: the match run's check_result rows, the
//                        policy snapshot, the amount and the approvals that
//                        existed then.

import { sql } from 'kysely';

import { DEFAULT_POLICY, decideOn, type Check, type Decision, type Policy } from '../../../domain/src/ap.js';
import { parsePolicy, policyProblems } from '../../../domain/src/policy.js';

import { audit, type Actor } from '../audit.js';
import { sourceRefs, toJsonb } from '../codec.js';
import type { Tx } from '../tx.js';

export interface CompanyPolicy {
  policy: Policy;
  version: number; // company.policy_version
}

const stored = (value: unknown, companyId: string): Policy => parsePolicy(value ?? DEFAULT_POLICY, `company ${companyId} approval_policy`);

// null when the company isn't visible.
export async function companyPolicy(trx: Tx, companyId: string): Promise<CompanyPolicy | null> {
  const c = await trx.selectFrom('company').select(['approval_policy', 'policy_version']).where('id', '=', companyId).executeTakeFirst();
  return c ? { policy: stored(c.approval_policy, companyId), version: c.policy_version } : null;
}

export async function updateCompanyPolicy(trx: Tx, companyId: string, policy: Policy, actor: Actor): Promise<CompanyPolicy> {
  const c = await trx.selectFrom('company').select(['id', 'org_id', 'approval_policy', 'policy_version']).where('id', '=', companyId).forUpdate().executeTakeFirst();
  if (!c) throw new Error(`company ${companyId} not found`);
  const problems = policyProblems(policy);
  if (problems.length) throw new Error(`company ${companyId}: not a valid policy: ${problems.join('; ')}`);
  const next = parsePolicy(policy);
  if (next.approvers.length) {
    const members = await trx
      .selectFrom('org_membership')
      .select('user_id')
      .where('org_id', '=', c.org_id)
      .where('user_id', 'in', next.approvers)
      .union(trx.selectFrom('company_membership').select('user_id').where('company_id', '=', c.id).where('user_id', 'in', next.approvers))
      .execute();
    const unknown = next.approvers.filter((id) => !members.some((m) => m.user_id === id));
    if (unknown.length) throw new Error(`company ${companyId}: approvers ${unknown.join(', ')} are not members of its organization or the company`);
  }

  const current = { policy: stored(c.approval_policy, companyId), version: c.policy_version };
  if (toJsonb(next) === toJsonb(current.policy)) return current;
  const after = await trx
    .updateTable('company')
    .set({ approval_policy: toJsonb(next), policy_version: sql<number>`policy_version + 1`, version: sql<number>`version + 1` })
    .where('id', '=', c.id)
    .returning('policy_version')
    .executeTakeFirstOrThrow();
  await audit(trx, {
    actor,
    action: 'company.policy_change',
    entity: 'company',
    id: c.id,
    before: { policy: current.policy, policyVersion: current.version },
    after: { policy: next, policyVersion: after.policy_version },
  });
  return { policy: next, version: after.policy_version };
}

export interface Replay {
  decisionId: string;
  caseVersion: number;
  policyVersion: number;
  recorded: Decision;
  // decide() on the recorded inputs; null when it can't be replayed (see why).
  replayed: Decision | null;
  why?: string;
}

// Every decision of a case, oldest first; [] when the case isn't visible.
export async function replayDecisions(trx: Tx, caseId: string): Promise<Replay[]> {
  const log = await trx.selectFrom('decision_log').selectAll().where('case_id', '=', caseId).orderBy('decided_at').orderBy('id').execute();
  const replays: Replay[] = [];
  for (const d of log) {
    const base = { decisionId: d.id, caseVersion: d.case_version, policyVersion: d.policy_version, recorded: d.decision };
    if (d.decided_by !== null && d.decision === 'held') {
      replays.push({ ...base, replayed: null, why: 'an approver rejected the approval; not a decision of decide()' });
      continue;
    }
    if (!d.match_run_id) {
      replays.push({ ...base, replayed: null, why: 'no match run recorded' });
      continue;
    }
    const policy = parsePolicy(d.policy, `decision_log ${d.id} policy`);
    const rows = await trx.selectFrom('check_result').selectAll().where('match_run_id', '=', d.match_run_id).where('case_id', '=', caseId).orderBy('ordinal').orderBy('created_at').orderBy('id').execute();
    const checks: Check[] = rows.map((r) => ({ name: r.name, ok: r.ok, blocking: r.blocking, detail: r.detail, impactRsd: r.impact, sources: sourceRefs(r.sources, `check_result ${r.id}`) }));
    if (d.amount === null) {
      // Before E10-T4 the amount wasn't logged; a hold doesn't depend on it.
      if (checks.some((x) => !x.ok && x.blocking)) replays.push({ ...base, replayed: decideOn(checks, null, policy, false) });
      else replays.push({ ...base, replayed: null, why: 'recorded without its amount (before E10-T4)' });
      continue;
    }
    const approvals = await trx
      .selectFrom('approval')
      .select('id')
      .where('case_id', '=', caseId)
      .where('case_version', '=', d.case_version)
      .where('decision', '=', 'approved')
      .where('amount', '=', d.amount)
      .where('decided_at', '<=', d.decided_at)
      .$if(policy.approvers.length > 0, (q) => q.where('user_id', 'in', policy.approvers))
      .execute();
    replays.push({ ...base, replayed: decideOn(checks, d.amount, policy, approvals.length > 0) });
  }
  return replays;
}
