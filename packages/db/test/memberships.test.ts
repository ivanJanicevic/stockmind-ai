// E04-T2: every membership change (create, change role, remove, and a
// bookkeeper's company assignments) writes an audit row in the same
// transaction, and loadActor reads the user's memberships in one org.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { addMembership, assignCompany, changeMembershipRole, loadActor, removeMembership, unassignCompany } from '../src/repositories/memberships.js';
import type { OrgFixture } from '../src/repositories/index.js';
import { withAdmin, withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB, type TestDatabase } from './helpers.js';

describe('memberships', { skip: SKIP_WITHOUT_DB }, () => {
  let t!: TestDatabase;
  let a!: OrgFixture;
  let userId!: string;
  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    t = await createTestDatabase();
    ({ a } = await seedTwoOrgs(t));
    userId = await withAdmin(t.admin, async (trx) => (await trx.insertInto('app_user').values({ email: 'clan@kafe.example', display_name: 'Član' }).returning('id').executeTakeFirstOrThrow()).id);
  });
  after(async () => {
    await t?.drop();
  });

  const trail = () =>
    withAdmin(t.admin, (trx) =>
      trx.selectFrom('audit_log').select(['action', 'entity_type', 'actor_user_id', 'before', 'after']).where('org_id', '=', a.orgId).where('action', 'like', 'membership.%').orderBy('at').orderBy('id').execute()
    );

  test('create, change role and remove at every scope, and assignments: each audited', async () => {
    const by = { userId: a.userId };
    // One transaction per change: audit_log.at is the transaction's time,
    // so the rows sort in the order of the changes.
    const run = (fn: (trx: Tx) => Promise<unknown>) => withTenant(t.app, a.orgId, fn);
    await run((trx) => addMembership(trx, by, { scope: 'org', userId, role: 'bookkeeper' }));
    await run((trx) => assignCompany(trx, by, { userId, companyId: a.companyId }));
    await run((trx) => addMembership(trx, by, { scope: 'company', userId, companyId: a.companyId, role: 'client_viewer' }));
    await run((trx) => addMembership(trx, by, { scope: 'location', userId, locationId: a.locationId, role: 'receiver' }));

    const actor = await withTenant(t.app, a.orgId, (trx) => loadActor(trx, a.orgId, userId));
    assert.deepEqual(actor, {
      userId,
      orgId: a.orgId,
      orgRole: 'bookkeeper',
      assignedCompanyIds: [a.companyId],
      companyRoles: { [a.companyId]: 'client_viewer' },
      locationRoles: { [a.locationId]: 'receiver' },
    });

    await run((trx) => changeMembershipRole(trx, by, { scope: 'org', userId, role: 'agency_admin' }));
    await run((trx) => changeMembershipRole(trx, by, { scope: 'company', userId, companyId: a.companyId, role: 'client_owner' }));
    // The same role again: no change, no audit row.
    await run((trx) => changeMembershipRole(trx, by, { scope: 'company', userId, companyId: a.companyId, role: 'client_owner' }));
    await run((trx) => unassignCompany(trx, by, { userId, companyId: a.companyId }));
    await run((trx) => removeMembership(trx, by, { scope: 'location', userId, locationId: a.locationId }));
    await run((trx) => removeMembership(trx, by, { scope: 'company', userId, companyId: a.companyId }));
    await run((trx) => removeMembership(trx, by, { scope: 'org', userId }));

    const rows = await trail();
    assert.deepEqual(
      rows.map((r) => [r.action, r.entity_type]),
      [
        ['membership.create', 'org_membership'],
        ['membership.create', 'company_assignment'],
        ['membership.create', 'company_membership'],
        ['membership.create', 'location_membership'],
        ['membership.change_role', 'org_membership'],
        ['membership.change_role', 'company_membership'],
        ['membership.remove', 'company_assignment'],
        ['membership.remove', 'location_membership'],
        ['membership.remove', 'company_membership'],
        ['membership.remove', 'org_membership'],
      ]
    );
    assert.ok(rows.every((r) => r.actor_user_id === a.userId));
    assert.deepEqual(rows[4]?.before, { scope: 'org', userId, role: 'bookkeeper' });
    assert.deepEqual(rows[4]?.after, { scope: 'org', userId, role: 'agency_admin' });
    assert.deepEqual(rows[9]?.after, null);

    const gone = await withTenant(t.app, a.orgId, (trx) => loadActor(trx, a.orgId, userId));
    assert.deepEqual(gone, { userId, orgId: a.orgId, orgRole: null, assignedCompanyIds: [], companyRoles: {}, locationRoles: {} });
  });

  test('a change of a membership that does not exist fails and writes nothing', async () => {
    const before = (await trail()).length;
    await assert.rejects(withTenant(t.app, a.orgId, (trx) => changeMembershipRole(trx, { userId: a.userId }, { scope: 'org', userId, role: 'bookkeeper' })), /no membership/);
    await assert.rejects(withTenant(t.app, a.orgId, (trx) => removeMembership(trx, { userId: a.userId }, { scope: 'company', userId, companyId: a.companyId })), /no membership/);
    await assert.rejects(withTenant(t.app, a.orgId, (trx) => unassignCompany(trx, { userId: a.userId }, { userId, companyId: a.companyId })), /not assigned/);
    assert.equal((await trail()).length, before);
  });
});
