// requirePermission and GET /api/companies (E04-T2): row-level security keeps
// a request in the selected org, can() decides the role. A bookkeeper sees
// only assigned companies, an owner can't read another company, a receiver
// reaches only the receiving actions at their location, and an unknown action
// is denied. Outside the actor's scope the answer is 404, not 403.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { toJsonb } from '../../../packages/db/src/codec.js';
import { withAdmin } from '../../../packages/db/src/tx.js';
import { createApiTest, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, totp, type ApiTest, type Jar, type OrgSeed } from './helpers.js';

describe('roles and the can() policy', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let a!: OrgSeed; // companyId (Café d.o.o. A) with locationId
  let b!: OrgSeed;
  let otherCompanyId!: string; // Bar d.o.o. A2, same org
  let otherLocationId!: string; // a second location of a.companyId

  // A fresh address per auth request: the limiter counts per IP (magic link
  // 5 a minute, two-factor 3 per 10 seconds).
  let n = 1;
  const ip = () => `198.51.100.${n++}`;

  const get = (path: string, jar: Jar, orgId?: string) => send(api.app, path, { jar, ...(orgId ? { headers: { 'x-org-id': orgId } } : {}) });
  const post = (path: string, jar: Jar, orgId: string) => send(api.app, path, { method: 'POST', body: {}, jar, headers: { 'x-org-id': orgId } });
  const companies = async (jar: Jar, orgId: string) => {
    const res = await get('/api/companies', jar, orgId);
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { companies: { id: string }[] }).companies.map((c) => c.id);
  };

  // Agency roles must pass TOTP before any data endpoint.
  async function signInEnrolled(email: string): Promise<Jar> {
    const jar = await signInWithMagicLink(api, email, ip());
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: ip() });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar, ip: ip() });
    assert.equal(verified.status, 200, await verified.clone().text());
    return jar;
  }

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    a = await seedOrg(api.t, 'A');
    b = await seedOrg(api.t, 'B');
    ({ otherCompanyId, otherLocationId } = await withAdmin(api.t.admin, async (trx) => {
      const { id: otherCompanyId } = await trx.insertInto('company').values({ org_id: a.orgId, name: 'Bar d.o.o. A2', pib: '100000029', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('location').values({ org_id: a.orgId, company_id: otherCompanyId, name: 'Bar A2' }).execute();
      const { id: otherLocationId } = await trx.insertInto('location').values({ org_id: a.orgId, company_id: a.companyId, name: 'Café A, Vračar' }).returning('id').executeTakeFirstOrThrow();
      return { otherCompanyId, otherLocationId };
    }));
  });
  after(async () => {
    await api?.drop();
  });

  test('a bookkeeper sees only assigned companies; an agency admin sees all of them', async () => {
    const bookkeeper = await seedUser(api.t, 'knjigovodja@agencija.example', 'Knjigovođa', a, { scope: 'org', role: 'bookkeeper' });
    await withAdmin(api.t.admin, (trx) => trx.insertInto('company_assignment').values({ org_id: a.orgId, company_id: a.companyId, user_id: bookkeeper }).execute());
    await seedUser(api.t, 'admin@agencija.example', 'Admin', a, { scope: 'org', role: 'agency_admin' });
    await seedUser(api.t, 'novi@agencija.example', 'Bez dodele', a, { scope: 'org', role: 'bookkeeper' });

    const bk = await signInEnrolled('knjigovodja@agencija.example');
    assert.deepEqual(await companies(bk, a.orgId), [a.companyId]);
    assert.equal((await get(`/api/test/companies/${a.companyId}/cases`, bk, a.orgId)).status, 200);
    const unassigned = await get(`/api/test/companies/${otherCompanyId}/cases`, bk, a.orgId);
    assert.equal(unassigned.status, 404, 'not 403: the company is not revealed');
    assert.deepEqual(await unassigned.json(), { error: 'not_found' });
    // Another org's company, under this org: row-level security hides it.
    assert.equal((await get(`/api/test/companies/${b.companyId}/cases`, bk, a.orgId)).status, 404);
    // And that org itself isn't one of the user's.
    assert.equal((await get('/api/companies', bk, b.orgId)).status, 403);

    const admin = await signInEnrolled('admin@agencija.example');
    assert.deepEqual(await companies(admin, a.orgId), [otherCompanyId, a.companyId], 'all companies, by name');
    assert.equal((await get(`/api/test/companies/${otherCompanyId}/cases`, admin, a.orgId)).status, 200);

    const none = await signInEnrolled('novi@agencija.example');
    assert.deepEqual(await companies(none, a.orgId), [], 'a bookkeeper with no assignment sees no company');
  });

  test("an owner reads their company only, approves, and accepts in SEF only with the agency's permission", async () => {
    await seedUser(api.t, 'vlasnik@kafe-a.example', 'Vlasnik', a, { scope: 'company', role: 'client_owner' });
    const owner = await signInWithMagicLink(api, 'vlasnik@kafe-a.example', ip());

    assert.deepEqual(await companies(owner, a.orgId), [a.companyId]);
    assert.equal((await get(`/api/test/companies/${a.companyId}/cases`, owner, a.orgId)).status, 200);
    assert.equal((await get(`/api/test/companies/${otherCompanyId}/cases`, owner, a.orgId)).status, 404);
    assert.equal((await post(`/api/test/companies/${a.companyId}/approve`, owner, a.orgId)).status, 200);

    const refused = await post(`/api/test/companies/${a.companyId}/sef/accept`, owner, a.orgId);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'forbidden' });
    await withAdmin(api.t.admin, (trx) =>
      trx.updateTable('company').set({ access_settings: toJsonb({ ownerSefDecisions: true, confirmAndExport: false }) }).where('id', '=', a.companyId).execute()
    );
    assert.equal((await post(`/api/test/companies/${a.companyId}/sef/accept`, owner, a.orgId)).status, 200);
    await withAdmin(api.t.admin, (trx) => trx.updateTable('company').set({ access_settings: null }).where('id', '=', a.companyId).execute());
  });

  test('a receiver reaches only the receiving actions, at their own location', async () => {
    await seedUser(api.t, 'sanker@kafe-a.example', 'Šanker', a, { scope: 'location', role: 'receiver' });
    const receiver = await signInWithMagicLink(api, 'sanker@kafe-a.example', ip());

    assert.equal((await post(`/api/test/locations/${a.locationId}/receipts`, receiver, a.orgId)).status, 200);
    assert.equal((await post(`/api/test/locations/${a.locationId}/receipts/confirm`, receiver, a.orgId)).status, 200);
    assert.equal((await post(`/api/test/locations/${otherLocationId}/receipts`, receiver, a.orgId)).status, 404, 'another location of the same company');
    // No invoices, amounts or approvals: the company's endpoints don't exist for them.
    assert.equal((await get(`/api/test/companies/${a.companyId}/cases`, receiver, a.orgId)).status, 404);
    assert.equal((await post(`/api/test/companies/${a.companyId}/approve`, receiver, a.orgId)).status, 404);
    assert.deepEqual(await companies(receiver, a.orgId), []);
  });

  test('an unknown action is denied, and so is a malformed id or a missing org', async () => {
    await seedUser(api.t, 'admin2@agencija.example', 'Admin 2', a, { scope: 'org', role: 'agency_admin' });
    const admin = await signInEnrolled('admin2@agencija.example');

    const unknown = await get(`/api/test/companies/${a.companyId}/unknown`, admin, a.orgId);
    assert.equal(unknown.status, 403);
    assert.deepEqual(await unknown.json(), { error: 'forbidden' });
    assert.equal((await get('/api/test/companies/not-a-uuid/cases', admin, a.orgId)).status, 404);
    assert.equal((await get(`/api/test/companies/${a.companyId}/cases`, admin)).status, 400, 'no X-Org-Id');
    assert.equal((await get('/api/companies', admin)).status, 400);
  });
});
