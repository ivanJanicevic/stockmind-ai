// GET /api/me: 401 without a session, and the contract shared with the web
// shell with one. Sign-in and sign-out write audit rows in the user's
// organization.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { withAdmin } from '../../../packages/db/src/tx.js';
import { auditActions, createApiTest, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, type ApiTest, type OrgSeed } from './helpers.js';

describe('GET /api/me', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let org!: OrgSeed;
  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    org = await seedOrg(api.t, 'A');
  });
  after(async () => {
    await api?.drop();
  });

  test('401 without a session, and with a made-up session cookie', async () => {
    assert.equal((await send(api.app, '/api/me')).status, 401);
    const res = await send(api.app, '/api/me', { headers: { cookie: 'stockmind.session_token=forged.signature' } });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'unauthorized' });
  });

  test('with a session: the user, every membership with its orgId, the MFA state and the locale', async () => {
    const userId = await seedUser(api.t, 'vlasnica@kafe.example', 'Vlasnica Kafea', org, { scope: 'company', role: 'client_owner' });
    const jar = await signInWithMagicLink(api, 'vlasnica@kafe.example', '203.0.113.21');

    const res = await send(api.app, '/api/me', { jar });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      user: { id: userId, email: 'vlasnica@kafe.example', name: 'Vlasnica Kafea' },
      memberships: [{ scope: 'company', id: org.companyId, name: 'Café d.o.o. A', role: 'client_owner', orgId: org.orgId }],
      mfa: { required: false, enrolled: false, verified: false },
      locale: 'sr-Latn',
    });

    const english = await send(api.app, '/api/me', { jar, headers: { 'accept-language': 'en-GB,en;q=0.9' } });
    assert.equal(((await english.json()) as { locale: string }).locale, 'en');

    // An owner doesn't need MFA, so data endpoints are open to the session.
    assert.equal((await send(api.app, '/api/test/protected', { jar })).status, 200);

    assert.deepEqual(await auditActions(api.t, userId), [{ action: 'auth.sign_in', org_id: org.orgId }]);
  });

  test('memberships at every scope, org first', async () => {
    const userId = await seedUser(api.t, 'admin@agencija.example', 'Admin Agencije', org, { scope: 'org', role: 'agency_admin' });
    const other = await seedOrg(api.t, 'B');
    await withAdmin(api.t.admin, (trx) =>
      trx.insertInto('location_membership').values({ org_id: other.orgId, location_id: other.locationId, user_id: userId, role: 'receiver' }).execute()
    );
    const jar = await signInWithMagicLink(api, 'admin@agencija.example', '203.0.113.22');
    const me = (await (await send(api.app, '/api/me', { jar })).json()) as { memberships: unknown[]; mfa: unknown };
    assert.deepEqual(me.memberships, [
      { scope: 'org', id: org.orgId, name: 'Agency A', role: 'agency_admin', orgId: org.orgId },
      { scope: 'location', id: other.locationId, name: 'Café B', role: 'receiver', orgId: other.orgId },
    ]);
    assert.deepEqual(me.mfa, { required: true, enrolled: false, verified: false });
  });

  test('sign-out ends the session and is audited', async () => {
    const userId = await seedUser(api.t, 'odjava@kafe.example', 'Odjava', org, { scope: 'company', role: 'client_viewer' });
    const jar = await signInWithMagicLink(api, 'odjava@kafe.example', '203.0.113.23');
    const copy = jar.clone();

    const out = await send(api.app, '/api/auth/sign-out', { method: 'POST', body: {}, jar, ip: '203.0.113.23' });
    assert.equal(out.status, 200, await out.clone().text());
    // The old cookie no longer works: the session row is gone.
    assert.equal((await send(api.app, '/api/me', { jar: copy })).status, 401);
    assert.deepEqual((await auditActions(api.t, userId)).map((r) => r.action), ['auth.sign_in', 'auth.sign_out']);
  });

  test('a state-changing request from another origin is refused', async () => {
    await seedUser(api.t, 'csrf@kafe.example', 'CSRF', org, { scope: 'company', role: 'client_viewer' });
    const jar = await signInWithMagicLink(api, 'csrf@kafe.example', '203.0.113.24');
    const res = await send(api.app, '/api/auth/sign-out', { method: 'POST', body: {}, jar, headers: { origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
    assert.equal((await send(api.app, '/api/me', { jar })).status, 200, 'still signed in');
  });
});

