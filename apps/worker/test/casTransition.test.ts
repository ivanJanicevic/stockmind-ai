// casTransition: a compare-and-set on (state, version) through the domain's
// transition table. Plus send()'s payload rule, which needs no database.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB } from '../../../packages/db/test/helpers.js';
import { casTransition, CaseTransitionError } from '../src/casTransition.js';
import { followUp } from './fixtures/jobs.js';

const isError = (reason: CaseTransitionError['reason']) => (err: unknown) => err instanceof CaseTransitionError && err.reason === reason;

test('casTransition rejects a stale version and an invalid event, and applies a current one', { skip: SKIP_WITHOUT_DB }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t.app); // the case is `matching` at version 1
    const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, a.orgId, fn);
    const read = () => tenant((trx) => trx.selectFrom('ap_case').select(['state', 'version']).where('id', '=', a.caseId).executeTakeFirstOrThrow());

    await tenant((trx) => trx.updateTable('ap_case').set({ version: 2 }).where('id', '=', a.caseId).execute()); // a correction arrived

    await assert.rejects(tenant((trx) => casTransition(trx, a.caseId, 'matching', 1, 'case_closed')), isError('stale'));
    await assert.rejects(tenant((trx) => casTransition(trx, a.caseId, 'held', 2, 'case_closed')), isError('stale'));
    await assert.rejects(tenant((trx) => casTransition(trx, a.caseId, 'matching', 2, 'batch_paid')), isError('invalid'));
    assert.deepEqual({ ...(await read()) }, { state: 'matching', version: 2 });

    assert.deepEqual({ ...(await tenant((trx) => casTransition(trx, a.caseId, 'matching', 2, 'case_closed'))) }, { state: 'closed', version: 2 });
    assert.deepEqual({ ...(await read()) }, { state: 'closed', version: 2 });
  } finally {
    await t.drop();
  }
});

test('send rejects a bigint and non-JSON values in a payload before enqueuing', async () => {
  const trx = {} as Tx; // never reached
  await assert.rejects(followUp.send(trx, { orgId: '00000000-0000-4000-8000-000000000001', caseId: 'c', version: 10n as unknown as number }), /bigint/);
  await assert.rejects(followUp.send(trx, { orgId: '00000000-0000-4000-8000-000000000001', caseId: 'c', version: new Date() as unknown as number }), /plain JSON/);
  await assert.rejects(followUp.send(trx, { orgId: 'org-1', caseId: 'c', version: 1 }), /orgId/);
});
