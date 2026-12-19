// Company onboarding (E07-T1, routes/companies.ts): an agency admin creates a
// company (defaults written, the same PIB refused twice in one org), adds a
// location and a bank account (mod 97 refused), sets the policy (validation
// problems come back), and resumes from the server's progress. Every change
// is audited. An owner can't reach another company (404) and may not change
// their own company's settings (403).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { validateAccount } from '../../../packages/domain/src/validation.js';
import type { OnboardingStatus } from '../src/routes/companies.js';
import { auditActions, createApiTest, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, totp, type ApiTest, type Jar, type OrgSeed } from './helpers.js';

// A valid account: control digits = 98 − (first 16 digits × 100 mod 97).
function account(first16: string): string {
  const control = 98 - Number((BigInt(first16) * 100n) % 97n);
  return `${first16.slice(0, 3)}-${first16.slice(3)}-${String(control).padStart(2, '0')}`;
}

describe('company onboarding', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let a!: OrgSeed;
  let adminId!: string;
  let admin!: Jar;

  let n = 1;
  const ip = () => `198.51.100.${n++}`;

  const call = (method: string, path: string, jar: Jar, orgId: string, body?: unknown) =>
    send(api.app, path, { method, jar, headers: { 'x-org-id': orgId }, ...(body !== undefined ? { body } : {}) });

  async function signInEnrolled(email: string): Promise<Jar> {
    const jar = await signInWithMagicLink(api, email, ip());
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: ip() });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar, ip: ip() });
    assert.equal(verified.status, 200, await verified.clone().text());
    return jar;
  }

  async function create(pib: string): Promise<OnboardingStatus> {
    const res = await call('POST', '/api/companies', admin, a.orgId, { name: `Kafe ${pib} d.o.o.`, pib, mb: '21234567', address: 'Bulevar 1, Beograd', vatPayer: true });
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as OnboardingStatus;
  }

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    a = await seedOrg(api.t, 'A');
    adminId = await seedUser(api.t, 'admin@agencija.example', 'Admin', a, { scope: 'org', role: 'agency_admin' });
    admin = await signInEnrolled('admin@agencija.example');
  });
  after(async () => {
    await api?.drop();
  });

  test('creates a company with the default policy, and refuses an invalid or repeated PIB', async () => {
    const s = await create('101234567');
    assert.equal(s.company.pib, '101234567');
    assert.equal(s.policy.approvalLimitRsd, '5000000', 'the 50.000,00 RSD default is written');
    assert.equal(s.policyVersion, 1);
    assert.equal(s.next, 'locations');
    assert.deepEqual(
      s.checklist.filter((x) => !x.ok).map((x) => x.item),
      ['location', 'bank_account', 'policy', 'owner', 'suppliers', 'price_list', 'sef']
    );

    const repeated = await call('POST', '/api/companies', admin, a.orgId, { name: 'Druga firma', pib: '101234567', vatPayer: false });
    assert.equal(repeated.status, 409);
    assert.deepEqual(await repeated.json(), { error: 'pib_taken', problems: [{ field: 'pib', code: 'pib_taken' }] });

    const bad = await call('POST', '/api/companies', admin, a.orgId, { name: '', pib: '12-34', mb: '12', vatPayer: 'da' });
    assert.equal(bad.status, 400);
    const { problems } = (await bad.json()) as { problems: { field: string; code: string }[] };
    assert.deepEqual(
      problems.map((p) => `${p.field}:${p.code}`),
      ['name:required', 'pib:pib_format', 'mb:mb_format', 'vatPayer:required']
    );

    assert.ok((await auditActions(api.t, adminId)).some((r) => r.action === 'company.create' && r.org_id === a.orgId));
  });

  test('adds a location and a bank account, refuses an account that fails mod 97, and resumes where it stopped', async () => {
    const { company } = await create('102345678');
    const base = `/api/companies/${company.id}`;

    const noLocation = await call('POST', `${base}/onboarding/steps/locations`, admin, a.orgId, {});
    assert.equal(noLocation.status, 409, 'the step needs a location');
    const badCutoff = await call('POST', `${base}/locations`, admin, a.orgId, { name: 'Kafe Dorćol', dayCutoff: '25:00' });
    assert.equal(badCutoff.status, 400);
    const loc = await call('POST', `${base}/locations`, admin, a.orgId, { name: 'Kafe Dorćol', address: 'Dušanova 1', dayCutoff: '04:00' });
    assert.equal(loc.status, 201, await loc.clone().text());
    assert.equal((await call('POST', `${base}/onboarding/steps/locations`, admin, a.orgId, {})).status, 200);

    const valid = account('1605100000000001');
    assert.ok(validateAccount(valid));
    const wrong = `${valid.slice(0, -2)}${valid.endsWith('00') ? '01' : '00'}`;
    const refused = await call('POST', `${base}/bank-accounts`, admin, a.orgId, { accountNumber: wrong });
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { error: 'invalid', problems: [{ field: 'accountNumber', code: 'account_checksum' }] });
    const malformed = await call('POST', `${base}/bank-accounts`, admin, a.orgId, { accountNumber: 'abc' });
    assert.deepEqual(((await malformed.json()) as { problems: unknown[] }).problems, [{ field: 'accountNumber', code: 'account_format' }]);

    const added = await call('POST', `${base}/bank-accounts`, admin, a.orgId, { accountNumber: valid, bankName: 'Banka' });
    assert.equal(added.status, 201, await added.clone().text());
    const s = (await added.json()) as OnboardingStatus;
    assert.deepEqual(
      s.bankAccounts.map((x) => [x.accountNumber, x.isDefault]),
      [[valid, true]],
      'the first account is the default'
    );
    assert.equal((await call('POST', `${base}/bank-accounts`, admin, a.orgId, { accountNumber: valid })).status, 409);
    assert.equal((await call('POST', `${base}/onboarding/steps/bank_accounts`, admin, a.orgId, {})).status, 200);

    // Leave and come back: the server knows where the wizard stopped.
    const resumed = await call('GET', `${base}/onboarding`, admin, a.orgId);
    assert.equal(resumed.status, 200);
    const r = (await resumed.json()) as OnboardingStatus;
    assert.equal(r.next, 'policy');
    assert.deepEqual(r.locations.map((l) => [l.name, l.dayCutoff]), [['Kafe Dorćol', '04:00']]);
    assert.ok(r.checklist.find((x) => x.item === 'location')?.ok);
    assert.ok(r.checklist.find((x) => x.item === 'bank_account')?.ok);

    const actions = (await auditActions(api.t, adminId)).map((x) => x.action);
    for (const action of ['location.create', 'company_bank_account.create', 'company.onboarding_step']) assert.ok(actions.includes(action), action);
  });

  test('policy validation problems come back; a valid policy gets a new version and marks the step', async () => {
    const s = await create('103456789');
    const base = `/api/companies/${s.company.id}`;

    const bad = await call('PUT', `${base}/policy`, admin, a.orgId, { ...s.policy, approvalLimitRsd: '-1', priceTolerance: { pct: 200 } });
    assert.equal(bad.status, 400);
    const body = (await bad.json()) as { error: string; problems: string[] };
    assert.equal(body.error, 'invalid_policy');
    assert.ok(body.problems.some((p) => p.includes('approvalLimitRsd')));
    assert.ok(body.problems.some((p) => p.includes('priceTolerance')));

    const stranger = await call('PUT', `${base}/policy`, admin, a.orgId, { ...s.policy, approvers: ['00000000-0000-4000-8000-000000000000'] });
    assert.equal(stranger.status, 400, 'an approver must be a member');

    const ok = await call('PUT', `${base}/policy`, admin, a.orgId, { ...s.policy, approvalLimitRsd: '10000000', approvers: [adminId] });
    assert.equal(ok.status, 200, await ok.clone().text());
    const saved = (await ok.json()) as OnboardingStatus;
    assert.equal(saved.policy.approvalLimitRsd, '10000000');
    assert.equal(saved.policyVersion, 2);
    assert.ok(saved.steps.find((x) => x.id === 'policy')?.done);
    assert.ok((await auditActions(api.t, adminId)).some((r) => r.action === 'company.policy_change'));

    const access = await call('PUT', `${base}/access-settings`, admin, a.orgId, { ownerSefDecisions: true, confirmAndExport: false });
    assert.equal(access.status, 200);
    assert.deepEqual(((await access.json()) as OnboardingStatus).accessSettings, { ownerSefDecisions: true, confirmAndExport: false });
  });

  test("an owner can't reach another company's onboarding, and may not change their own company's settings", async () => {
    const other = await create('104567890');
    await seedUser(api.t, 'vlasnik@kafe-a.example', 'Vlasnik', a, { scope: 'company', role: 'client_owner' });
    const owner = await signInWithMagicLink(api, 'vlasnik@kafe-a.example', ip());

    const elsewhere = await call('GET', `/api/companies/${other.company.id}/onboarding`, owner, a.orgId);
    assert.equal(elsewhere.status, 404, 'not 403: the company is not revealed');
    assert.equal((await call('PUT', `/api/companies/${other.company.id}/policy`, owner, a.orgId, other.policy)).status, 404);

    const own = await call('PUT', `/api/companies/${a.companyId}/policy`, owner, a.orgId, other.policy);
    assert.equal(own.status, 403);
    assert.deepEqual(await own.json(), { error: 'forbidden' });
    assert.equal((await call('POST', '/api/companies', owner, a.orgId, { name: 'Moja firma', pib: '105678901', vatPayer: true })).status, 404, 'creating is an org action');
  });
});
