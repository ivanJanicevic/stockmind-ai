// MFA (ADR 006): a bookkeeper signed in with a magic link has a session that
// can only enrol TOTP; after enrolment the data endpoints open. A later
// sign-in needs the TOTP code again, and an unverified session can't remove
// or replace the factor. Enrolment and a failed code are audited.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { auditActions, createApiTest, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, totp, type ApiTest, type OrgSeed } from './helpers.js';

describe('TOTP for agency roles', { skip: SKIP_WITHOUT_DB }, () => {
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

  test('a bookkeeper without TOTP: mfa.required, refused at a data endpoint until enrolled', async () => {
    const email = 'knjigovodja@agencija.example';
    const userId = await seedUser(api.t, email, 'Knjigovođa', org, { scope: 'org', role: 'bookkeeper' });
    const ip = '203.0.113.31';
    const jar = await signInWithMagicLink(api, email, ip);

    const me = (await (await send(api.app, '/api/me', { jar })).json()) as { mfa: unknown };
    assert.deepEqual(me.mfa, { required: true, enrolled: false, verified: false });
    const refused = await send(api.app, '/api/test/protected', { jar });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'mfa_enrollment_required' });
    const tenant = await send(api.app, '/api/test/org', { jar, headers: { 'x-org-id': org.orgId } });
    assert.equal(tenant.status, 403, 'no company data either');

    // Enrolment without a password (the user has none).
    // Separate addresses, so the plugin's limit (3 per 10 s) doesn't interfere.
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: '203.0.113.41' });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI, backupCodes } = (await enabled.json()) as { totpURI: string; backupCodes: string[] };
    assert.ok(backupCodes.length > 0, 'backup codes are issued');
    assert.equal((await send(api.app, '/api/test/protected', { jar })).status, 403, 'not enrolled until the code is verified');

    const code = totp(totpURI);
    const wrong = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: code === '000000' ? '111111' : '000000' }, jar, ip: '203.0.113.42' });
    assert.equal(wrong.status, 401);
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code }, jar, ip: '203.0.113.43' });
    assert.equal(verified.status, 200, await verified.clone().text());

    assert.deepEqual(((await (await send(api.app, '/api/me', { jar })).json()) as { mfa: unknown }).mfa, { required: true, enrolled: true, verified: true });
    assert.equal((await send(api.app, '/api/test/protected', { jar })).status, 200);

    assert.deepEqual(
      (await auditActions(api.t, userId)).map((r) => r.action),
      ['auth.sign_in', 'auth.mfa_failed', 'auth.mfa_enrolled']
    );

    // The next sign-in (magic link, like Google, isn't challenged by the
    // plugin) gives a session that must pass TOTP first.
    const ip2 = '203.0.113.32';
    const again = await signInWithMagicLink(api, email, ip2);
    const pendingMe = (await (await send(api.app, '/api/me', { jar: again })).json()) as { mfa: unknown };
    assert.deepEqual(pendingMe.mfa, { required: true, enrolled: true, verified: false }, 'the web guard sends this session to /auth/totp');
    const pending = await send(api.app, '/api/test/protected', { jar: again });
    assert.equal(pending.status, 403);
    assert.deepEqual(await pending.json(), { error: 'mfa_verification_required' });

    // An unverified session can't remove or replace the factor.
    assert.equal((await send(api.app, '/api/auth/two-factor/disable', { method: 'POST', body: {}, jar: again, ip: ip2 })).status, 403);
    assert.equal((await send(api.app, '/api/auth/two-factor/get-totp-uri', { method: 'POST', body: {}, jar: again, ip: '203.0.113.35' })).status, 403);

    const ok = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar: again, ip: '203.0.113.33' });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await send(api.app, '/api/test/protected', { jar: again })).status, 200);

    // A bookkeeper may not turn TOTP off, even from a verified session.
    assert.equal((await send(api.app, '/api/auth/two-factor/disable', { method: 'POST', body: {}, jar: again, ip: '203.0.113.34' })).status, 403);
  });
});
