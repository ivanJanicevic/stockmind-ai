// E10-T4 on the seeded demo tenant: a company's policy is read with its
// version, a change is validated, bumps policy_version and is audited, and
// the match inputs carry the policy in force.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { DEFAULT_POLICY, type Policy } from '../../domain/src/ap.js';
import { toMinor } from '../../domain/src/money.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { auditTrail } from '../src/audit.js';
import { companyPolicy, loadMatchInputs, updateCompanyPolicy } from '../src/repositories/index.js';
import { withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB, type TestDatabase } from './helpers.js';

describe('company decision policy', { skip: SKIP_WITHOUT_DB }, () => {
  let t: TestDatabase;
  let demo: DemoTenant;
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);

  before(async () => {
    t = await createTestDatabase();
    demo = await seedDemo(t.app, t.admin);
  });
  after(() => t?.drop());

  test('the seeded policy is the default at version 1, and the match inputs carry it', async () => {
    assert.deepEqual(await tenant((trx) => companyPolicy(trx, demo.companyId)), { policy: DEFAULT_POLICY, version: 1 });
    const input = await tenant((trx) => loadMatchInputs(trx, demo.caseIds.get('06')!));
    assert.deepEqual([input!.policy, input!.policyVersion], [DEFAULT_POLICY, 1]);
  });

  test('a change bumps policy_version and writes an audit row; the same policy again changes nothing', async () => {
    const stricter: Policy = { ...DEFAULT_POLICY, approvalLimitRsd: toMinor(20_000), approvers: [demo.ownerId], blockingWarnings: ['short_expiry'], priceTolerance: { pct: 1 } };
    const changed = await tenant((trx) => updateCompanyPolicy(trx, demo.companyId, stricter, { userId: demo.ownerId }));
    assert.deepEqual(changed, { policy: stricter, version: 2 });
    assert.deepEqual(await tenant((trx) => companyPolicy(trx, demo.companyId)), { policy: stricter, version: 2 });
    const input = await tenant((trx) => loadMatchInputs(trx, demo.caseIds.get('06')!));
    assert.deepEqual([input!.policy, input!.policyVersion], [stricter, 2]);

    const again = await tenant((trx) => updateCompanyPolicy(trx, demo.companyId, { ...stricter }, { userId: demo.ownerId }));
    assert.equal(again.version, 2);

    const trail = await tenant((trx) => auditTrail(trx, { entity: 'company', id: demo.companyId }));
    const changes = trail.filter((a) => a.action === 'company.policy_change');
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.actor_user_id, demo.ownerId);
    assert.deepEqual(changes[0]!.before, { policy: DEFAULT_POLICY, policyVersion: 1 });
    assert.deepEqual(changes[0]!.after, { policy: stricter, policyVersion: 2 });
  });

  test('an invalid policy or an approver outside the company is rejected and nothing changes', async () => {
    const start = await tenant((trx) => companyPolicy(trx, demo.companyId));
    await assert.rejects(tenant((trx) => updateCompanyPolicy(trx, demo.companyId, { ...DEFAULT_POLICY, priceTolerance: { pct: 150 } }, { userId: demo.ownerId })), /priceTolerance/);
    await assert.rejects(
      tenant((trx) => updateCompanyPolicy(trx, demo.companyId, { ...DEFAULT_POLICY, blockingWarnings: ['expired' as never] }, { userId: demo.ownerId })),
      /blockingWarnings/
    );
    // The receiver is a member of the location only.
    await assert.rejects(tenant((trx) => updateCompanyPolicy(trx, demo.companyId, { ...DEFAULT_POLICY, approvers: [demo.receiverId] }, { userId: demo.ownerId })), /not members/);
    assert.deepEqual(await tenant((trx) => companyPolicy(trx, demo.companyId)), start);
  });

  test('a stored E10-T1 policy is read as the equivalent policy, at its version', async () => {
    const legacy = { approvalLimitRsd: { $minor: '5000000' }, shortExpiryDays: 7, priceTolerancePara: { $minor: '1' }, amountTolerancePara: { $minor: '1' }, vatRounding: { scope: 'line', mode: 'half-up' } };
    const version = (await tenant((trx) => companyPolicy(trx, demo.companyId)))!.version;
    await tenant((trx) => trx.updateTable('company').set({ approval_policy: JSON.stringify(legacy) as never }).where('id', '=', demo.companyId).execute());
    assert.deepEqual(await tenant((trx) => companyPolicy(trx, demo.companyId)), { policy: DEFAULT_POLICY, version });
    await tenant((trx) => trx.updateTable('company').set({ approval_policy: null }).where('id', '=', demo.companyId).execute());
    assert.deepEqual(await tenant((trx) => companyPolicy(trx, demo.companyId)), { policy: DEFAULT_POLICY, version });
  });
});
