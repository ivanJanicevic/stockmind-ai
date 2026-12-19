// casTransition under the period lock (E11-T5): the ap_case trigger refuses a
// transition of a case dated in a closed month, and casTransition reports it
// as reason 'period_locked'. After the month is reopened the same transition
// applies.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { toJsonb } from '../../../packages/db/src/codec.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB } from '../../../packages/db/test/helpers.js';
import { casTransition, CaseTransitionError } from '../src/casTransition.js';

const locked = (err: unknown) => err instanceof CaseTransitionError && err.reason === 'period_locked';

test('casTransition refuses a case dated in a closed month, and applies it once the month is reopened', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t); // the case is `matching` at version 1
    const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, a.orgId, fn);
    await tenant((trx) => trx.updateTable('ap_case').set({ issue_date: '2026-11-10' }).where('id', '=', a.caseId).execute());
    const lockId = await tenant(async (trx) => {
      const row = await trx
        .insertInto('period_lock')
        .values({ org_id: a.orgId, company_id: a.companyId, period: '2026-11-01', locked_by: a.userId, blockers: toJsonb<Record<string, number>>({}) })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });

    await assert.rejects(tenant((trx) => casTransition(trx, a.caseId, 'matching', 1, 'decide_held')), locked);
    const state = await tenant((trx) => trx.selectFrom('ap_case').select('state').where('id', '=', a.caseId).executeTakeFirstOrThrow());
    assert.equal(state.state, 'matching');

    await tenant((trx) => trx.updateTable('period_lock').set({ reopened_by: a.userId, reopened_at: new Date(), reopen_reason: 'a late credit note' }).where('id', '=', lockId).execute());
    assert.deepEqual({ ...(await tenant((trx) => casTransition(trx, a.caseId, 'matching', 1, 'decide_held'))) }, { state: 'held', version: 1 });
  } finally {
    await t.drop();
  }
});
