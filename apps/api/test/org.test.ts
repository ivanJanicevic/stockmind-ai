// X-Org-Id: authMiddleware opens withTenant only for an organization the
// user is a member of.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { createApiTest, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, type ApiTest, type OrgSeed } from './helpers.js';

describe('X-Org-Id', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let a!: OrgSeed;
  let b!: OrgSeed;
  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    a = await seedOrg(api.t, 'A');
    b = await seedOrg(api.t, 'B');
  });
  after(async () => {
    await api?.drop();
  });

  test("a member's org opens a tenant transaction; any other org is refused", async () => {
    await seedUser(api.t, 'vlasnik@kafe-a.example', 'Vlasnik A', a, { scope: 'company', role: 'client_owner' });
    const jar = await signInWithMagicLink(api, 'vlasnik@kafe-a.example', '203.0.113.61');

    const own = await send(api.app, '/api/test/org', { jar, headers: { 'x-org-id': a.orgId } });
    assert.equal(own.status, 200);
    assert.deepEqual(await own.json(), { orgId: a.orgId, companies: [a.companyId] });

    for (const orgId of [b.orgId, randomUUID(), 'not-a-uuid']) {
      const res = await send(api.app, '/api/test/org', { jar, headers: { 'x-org-id': orgId } });
      assert.equal(res.status, 403, orgId);
      assert.deepEqual(await res.json(), { error: 'org_not_allowed' });
    }

    const missing = await send(api.app, '/api/test/org', { jar });
    assert.equal(missing.status, 400);
    assert.deepEqual(await missing.json(), { error: 'org_required' });
  });
});
