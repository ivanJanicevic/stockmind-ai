// Invitations (E04-T3): an invite link is single-use, expires after 7 days and
// can be revoked; the role and scope come from the invitation, never from the
// invitee's request; the invitee joins with a magic link to the invited email
// or with a Google account of that email; removing a member ends their
// sessions. Everything is audited. Google's token endpoint is mocked (fetch),
// so nothing leaves the process.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';

import { withAdmin } from '../../../packages/db/src/tx.js';
import { APP_URL, createApiTest, Jar, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, testConfig, totp, type ApiTest, type OrgSeed } from './helpers.js';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const realFetch = globalThis.fetch;

// An id_token as Google's token endpoint returns it (see signup.test.ts).
function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [part({ alg: 'RS256', kid: 'test', typ: 'JWT' }), part({ iss: 'https://accounts.google.com', aud: testConfig.google.clientId, iat: now, exp: now + 3600, ...claims }), 'signature'].join('.');
}

function mockGoogle(profile: { sub: string; email: string; name: string }): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(GOOGLE_TOKEN_URL)) {
      return Response.json({
        access_token: 'test-access-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid email profile',
        id_token: idToken({ ...profile, email_verified: true }),
      });
    }
    throw new Error(`no network in tests: ${url}`);
  }) as typeof fetch;
}

describe('invitations', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let org!: OrgSeed; // companyId with locationId
  let otherCompanyId!: string; // same org, not assigned to the bookkeeper
  let otherLocationId!: string; // a location of otherCompanyId
  let admin!: Jar;
  let bookkeeper!: Jar;
  let owner!: Jar;
  let adminId!: string;

  let n = 1;
  const ip = () => `198.18.${Math.floor(n / 250)}.${(n++ % 250) + 1}`;

  const call = (path: string, { method = 'GET', body, jar, orgId }: { method?: string; body?: unknown; jar?: Jar; orgId?: string } = {}) =>
    send(api.app, path, { method, ...(body !== undefined ? { body } : {}), ...(jar ? { jar } : {}), ip: ip(), headers: orgId ? { 'x-org-id': orgId } : {} });

  async function signInEnrolled(email: string): Promise<Jar> {
    const jar = await signInWithMagicLink(api, email, ip());
    const enabled = await send(api.app, '/api/auth/two-factor/enable', { method: 'POST', body: {}, jar, ip: ip() });
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const verified = await send(api.app, '/api/auth/two-factor/verify-totp', { method: 'POST', body: { code: totp(totpURI) }, jar, ip: ip() });
    assert.equal(verified.status, 200, await verified.clone().text());
    return jar;
  }

  async function invite(jar: Jar, body: Record<string, unknown>): Promise<{ id: string; token: string; link: string }> {
    const res = await call('/api/invitations', { method: 'POST', body, jar, orgId: org.orgId });
    assert.equal(res.status, 201, await res.clone().text());
    const { invitation, link } = (await res.json()) as { invitation: { id: string }; link: string };
    const token = new URL(link).pathname.split('/').pop() ?? '';
    return { id: invitation.id, token, link };
  }

  // The magic link of POST /api/invite/:token/magic-link, opened: a session
  // of the invited email, back on the invite page.
  async function signInFromInvite(token: string, email: string): Promise<Jar> {
    const res = await call(`/api/invite/${token}/magic-link`, { method: 'POST', body: {} });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { sentTo: email });
    const link = api.mailer.last(email).text.match(/https?:\/\/\S+/)?.[0];
    assert.ok(link?.includes('/api/auth/magic-link/verify'), 'a sign-in link was mailed to the invited email');
    const jar = new Jar();
    const opened = await send(api.app, link, { jar, ip: ip() });
    assert.equal(opened.status, 302, await opened.clone().text());
    assert.equal(opened.headers.get('location'), `${APP_URL}/invite/${token}`);
    return jar;
  }

  async function signInWithGoogle(token: string): Promise<{ jar: Jar; res: Response }> {
    const jar = new Jar();
    const back = `${APP_URL}/invite/${token}`;
    const start = await send(api.app, '/api/auth/sign-in/social', { method: 'POST', body: { provider: 'google', callbackURL: back, errorCallbackURL: back }, jar, ip: ip() });
    assert.equal(start.status, 200, await start.clone().text());
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get('state');
    assert.ok(state);
    const res = await send(api.app, `/api/auth/callback/google?code=test-code&state=${encodeURIComponent(state)}`, { jar, ip: ip() });
    return { jar, res };
  }

  const accept = (token: string, jar: Jar, body: unknown = {}) => call(`/api/invite/${token}/accept`, { method: 'POST', body, jar });

  async function memberships(jar: Jar): Promise<{ scope: string; id: string; role: string }[]> {
    const res = await call('/api/me', { jar });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { memberships: { scope: string; id: string; role: string }[] }).memberships.map(({ scope, id, role }) => ({ scope, id, role }));
  }

  const userByEmail = (email: string) => withAdmin(api.t.admin, (trx) => trx.selectFrom('app_user').select(['id', 'display_name']).where('email', '=', email).executeTakeFirst());

  const auditOf = (entityId: string) =>
    withAdmin(api.t.admin, (trx) => trx.selectFrom('audit_log').select(['action', 'actor_kind', 'actor_user_id', 'after']).where('entity_id', '=', entityId).orderBy('at').orderBy('id').execute());

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    org = await seedOrg(api.t, 'A');
    ({ otherCompanyId, otherLocationId } = await withAdmin(api.t.admin, async (trx) => {
      const { id: otherCompanyId } = await trx.insertInto('company').values({ org_id: org.orgId, name: 'Bar d.o.o. A2', pib: '100000029', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
      const { id: otherLocationId } = await trx.insertInto('location').values({ org_id: org.orgId, company_id: otherCompanyId, name: 'Bar A2' }).returning('id').executeTakeFirstOrThrow();
      return { otherCompanyId, otherLocationId };
    }));
    adminId = await seedUser(api.t, 'admin@agencija.example', 'Ana Admin', org, { scope: 'org', role: 'agency_admin' });
    const bookkeeperId = await seedUser(api.t, 'knjigovodja@agencija.example', 'Branko Knjigovođa', org, { scope: 'org', role: 'bookkeeper' });
    await withAdmin(api.t.admin, (trx) => trx.insertInto('company_assignment').values({ org_id: org.orgId, company_id: org.companyId, user_id: bookkeeperId }).execute());
    await seedUser(api.t, 'vlasnik@kafe.example', 'Vesna Vlasnik', org, { scope: 'company', role: 'client_owner' });
    admin = await signInEnrolled('admin@agencija.example');
    bookkeeper = await signInEnrolled('knjigovodja@agencija.example');
    owner = await signInWithMagicLink(api, 'vlasnik@kafe.example', ip());
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  after(async () => {
    await api?.drop();
  });

  test('an agency admin invites an owner: a bilingual email and a copyable 7-day link, stored hashed, audited', async () => {
    const res = await call('/api/invitations', { method: 'POST', body: { email: ' Nova.Vlasnica@Kafe.example ', name: 'Nova Vlasnica', role: 'client_owner', companyId: org.companyId }, jar: admin, orgId: org.orgId });
    assert.equal(res.status, 201, await res.clone().text());
    const { invitation, link, emailSent } = (await res.json()) as { invitation: { id: string; email: string; status: string; expiresAt: string }; link: string; emailSent: boolean };
    assert.equal(emailSent, true);
    assert.equal(invitation.email, 'nova.vlasnica@kafe.example');
    assert.equal(invitation.status, 'pending');
    assert.match(link, new RegExp(`^${APP_URL}/invite/[A-Za-z0-9_-]{43}$`));
    const days = (Date.parse(invitation.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 6.99 && days <= 7, `expires in 7 days (${days})`);

    const mail = api.mailer.last('nova.vlasnica@kafe.example');
    assert.match(mail.subject, /Poziv u StockMind/);
    assert.ok(mail.text.includes(link), 'the email carries the link');
    assert.match(mail.text, /vlasnik \(Café d\.o\.o\. A\)/);
    assert.match(mail.text, /as owner \(Café d\.o\.o\. A\)/);
    assert.match(mail.text, /važi 7 dana/);

    const token = new URL(link).pathname.split('/').pop() ?? '';
    const stored = await withAdmin(api.t.admin, (trx) => trx.selectFrom('invitation').select(['token_hash', 'company_role', 'invited_by']).where('id', '=', invitation.id).executeTakeFirstOrThrow());
    assert.equal(stored.token_hash, createHash('sha256').update(token).digest('hex'));
    assert.equal(stored.company_role, 'client_owner');
    assert.equal(stored.invited_by, adminId);

    const rows = await auditOf(invitation.id);
    assert.deepEqual(rows.map((r) => [r.action, r.actor_user_id]), [['invitation.create', adminId]]);
    assert.ok(!JSON.stringify(rows).includes(token), 'the token is not in the audit log');
  });

  test('accepting with a magic link to the invited email creates the user and the membership', async () => {
    const { id, token } = await invite(admin, { email: 'konobar@kafe.example', name: 'Kosta Konobar', role: 'receiver', locationId: org.locationId });
    assert.equal(await userByEmail('konobar@kafe.example'), undefined);

    const view = await call(`/api/invite/${token}`);
    assert.equal(view.status, 200);
    const { invitation } = (await view.json()) as { invitation: Record<string, unknown> };
    assert.deepEqual(
      { email: invitation.email, role: invitation.role, scope: invitation.scope, orgName: invitation.orgName, scopeName: invitation.scopeName, inviterName: invitation.inviterName },
      { email: 'konobar@kafe.example', role: 'receiver', scope: 'location', orgName: 'Agency A', scopeName: 'Café A', inviterName: 'Ana Admin' }
    );

    const jar = await signInFromInvite(token, 'konobar@kafe.example');
    const user = await userByEmail('konobar@kafe.example');
    assert.ok(user);
    assert.equal(user.display_name, 'Kosta Konobar');
    assert.deepEqual(await memberships(jar), [], 'signing in grants nothing yet');

    const res = await accept(token, jar);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await memberships(jar), [{ scope: 'location', id: org.locationId, role: 'receiver' }]);

    const invitationAudit = await auditOf(id);
    assert.deepEqual(invitationAudit.map((r) => [r.action, r.actor_user_id]), [
      ['invitation.create', adminId],
      ['invitation.accept', user.id],
    ]);
    const userAudit = await auditOf(user.id);
    assert.deepEqual(userAudit.map((r) => [r.action, r.actor_kind]), [['user.create', 'job']]);
    const membershipAudit = await withAdmin(api.t.admin, (trx) => trx.selectFrom('audit_log').select('action').where('actor_user_id', '=', user.id).where('action', '=', 'membership.create').execute());
    assert.equal(membershipAudit.length, 1);
  });

  test('a used link: 410 invitation_used, and grants nothing to anyone', async () => {
    const { token } = await invite(admin, { email: 'jednom@kafe.example', name: 'Jednom', role: 'client_viewer', companyId: org.companyId });
    const jar = await signInFromInvite(token, 'jednom@kafe.example');
    assert.equal((await accept(token, jar)).status, 200);

    const again = await accept(token, jar);
    assert.equal(again.status, 410);
    assert.deepEqual(await again.json(), { error: 'invitation_used' });
    const view = await call(`/api/invite/${token}`);
    assert.equal(view.status, 410);
    assert.deepEqual(await view.json(), { error: 'invitation_used' });
    assert.equal((await call(`/api/invite/${token}/magic-link`, { method: 'POST', body: {} })).status, 410);
    assert.deepEqual(await memberships(jar), [{ scope: 'company', id: org.companyId, role: 'client_viewer' }]);
  });

  test('an expired link: 410 invitation_expired, no user created, no membership', async () => {
    const { id, token } = await invite(admin, { email: 'kasno@kafe.example', name: 'Kasno', role: 'client_viewer', companyId: org.companyId });
    // Prepared while valid (the user exists and can sign in), then expired.
    assert.equal((await call(`/api/invite/${token}/prepare`, { method: 'POST', body: {} })).status, 200);
    await withAdmin(api.t.admin, (trx) => trx.updateTable('invitation').set({ expires_at: new Date(Date.now() - 1000) }).where('id', '=', id).execute());

    const view = await call(`/api/invite/${token}`);
    assert.equal(view.status, 410);
    assert.deepEqual(await view.json(), { error: 'invitation_expired' });
    const jar = await signInWithMagicLink(api, 'kasno@kafe.example', ip());
    const res = await accept(token, jar);
    assert.equal(res.status, 410);
    assert.deepEqual(await res.json(), { error: 'invitation_expired' });
    assert.deepEqual(await memberships(jar), []);

    // An expired invite can't create a user either.
    const { id: id2, token: token2 } = await invite(admin, { email: 'nikad@kafe.example', name: 'Nikad', role: 'client_viewer', companyId: org.companyId });
    await withAdmin(api.t.admin, (trx) => trx.updateTable('invitation').set({ expires_at: new Date(Date.now() - 1000) }).where('id', '=', id2).execute());
    assert.equal((await call(`/api/invite/${token2}/prepare`, { method: 'POST', body: {} })).status, 410);
    assert.equal(await userByEmail('nikad@kafe.example'), undefined);
  });

  test('a revoked link: 410 invitation_revoked, no email, revoke audited', async () => {
    const { id, token } = await invite(admin, { email: 'opozvan@kafe.example', name: 'Opozvan', role: 'client_approver', companyId: org.companyId });
    const revoked = await call(`/api/invitations/${id}/revoke`, { method: 'POST', body: {}, jar: admin, orgId: org.orgId });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.equal((await call(`/api/invitations/${id}/revoke`, { method: 'POST', body: {}, jar: admin, orgId: org.orgId })).status, 409);

    const view = await call(`/api/invite/${token}`);
    assert.equal(view.status, 410);
    assert.deepEqual(await view.json(), { error: 'invitation_revoked' });
    const mails = api.mailer.messages.length;
    assert.equal((await call(`/api/invite/${token}/magic-link`, { method: 'POST', body: {} })).status, 410);
    assert.equal(api.mailer.messages.length, mails, 'no sign-in link');
    assert.equal(await userByEmail('opozvan@kafe.example'), undefined);
    assert.deepEqual((await auditOf(id)).map((r) => r.action), ['invitation.create', 'invitation.revoke']);

    const list = await call('/api/invitations', { jar: admin, orgId: org.orgId });
    const { invitations } = (await list.json()) as { invitations: { id: string; status: string }[] };
    assert.equal(invitations.find((i) => i.id === id)?.status, 'revoked');
  });

  test('an unknown or malformed token: 404 invitation_invalid', async () => {
    for (const token of ['x'.repeat(43), 'kratko']) {
      const res = await call(`/api/invite/${token}`);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'invitation_invalid' });
    }
  });

  test('Google with the invited email: linked to the invitee, accepted', async () => {
    const { token } = await invite(admin, { email: 'gost@gmail.example', name: 'Gost', role: 'client_viewer', companyId: org.companyId });
    assert.equal((await call(`/api/invite/${token}/prepare`, { method: 'POST', body: {} })).status, 200);
    mockGoogle({ sub: 'google-invitee-1', email: 'gost@gmail.example', name: 'Gost (Google)' });
    const { jar, res } = await signInWithGoogle(token);
    assert.equal(res.status, 302, await res.clone().text());
    assert.equal(res.headers.get('location'), `${APP_URL}/invite/${token}`);
    const accepted = await accept(token, jar);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.deepEqual(await memberships(jar), [{ scope: 'company', id: org.companyId, role: 'client_viewer' }]);
  });

  test('Google with another email: an unknown account gets no session, another user gets 403 email_mismatch, nothing granted', async () => {
    const { token } = await invite(admin, { email: 'pravi@kafe.example', name: 'Pravi', role: 'client_owner', companyId: org.companyId });
    assert.equal((await call(`/api/invite/${token}/prepare`, { method: 'POST', body: {} })).status, 200);

    mockGoogle({ sub: 'google-stranger-1', email: 'stranac@gmail.example', name: 'Stranac' });
    const unknown = await signInWithGoogle(token);
    assert.equal(unknown.res.status, 302);
    assert.equal(new URL(unknown.res.headers.get('location') ?? '', APP_URL).searchParams.get('error'), 'signup_disabled');
    assert.ok(!unknown.jar.names().some((name) => name.endsWith('session_token')));

    await seedUser(api.t, 'drugi@gmail.example', 'Drugi');
    mockGoogle({ sub: 'google-other-1', email: 'drugi@gmail.example', name: 'Drugi' });
    const other = await signInWithGoogle(token);
    assert.equal(other.res.status, 302, await other.res.clone().text());
    const res = await accept(token, other.jar);
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'email_mismatch' });
    assert.deepEqual(await memberships(other.jar), []);
    assert.equal((await call(`/api/invite/${token}`)).status, 200, 'the invitation is still pending');
  });

  test('the invitee cannot change the role or scope', async () => {
    const { token } = await invite(owner, { email: 'sanker@kafe.example', name: 'Šanker', role: 'receiver', locationId: org.locationId });
    const jar = await signInFromInvite(token, 'sanker@kafe.example');
    // Everything in the body is ignored.
    const res = await accept(token, jar, { role: 'agency_admin', scope: 'org', org_role: 'agency_admin', companyId: otherCompanyId, company_role: 'client_owner', locationId: otherLocationId });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await memberships(jar), [{ scope: 'location', id: org.locationId, role: 'receiver' }]);

    // Nor give themselves more by inviting: a receiver may invite no one.
    const self = await call('/api/invitations', { method: 'POST', body: { email: 'sanker@kafe.example', name: 'Šanker', role: 'client_owner', companyId: org.companyId }, jar, orgId: org.orgId });
    assert.equal(self.status, 404);
  });

  test('who may invite whom follows can() user.invite', async () => {
    const post = (jar: Jar, body: Record<string, unknown>) => call('/api/invitations', { method: 'POST', body: { email: 'neko@kafe.example', name: 'Neko', ...body }, jar, orgId: org.orgId });
    // An owner: receivers of their company only.
    assert.equal((await post(owner, { role: 'client_owner', companyId: org.companyId })).status, 403);
    assert.equal((await post(owner, { role: 'receiver', locationId: otherLocationId })).status, 404);
    assert.equal((await post(owner, { role: 'agency_admin' })).status, 404);
    // A bookkeeper: client roles and receivers of assigned companies.
    // The organization itself is outside a bookkeeper's scope: 404.
    assert.equal((await post(bookkeeper, { role: 'agency_admin' })).status, 404);
    assert.equal((await post(bookkeeper, { role: 'bookkeeper' })).status, 404);
    assert.equal((await post(bookkeeper, { role: 'client_approver', companyId: otherCompanyId })).status, 404);
    assert.equal((await post(bookkeeper, { role: 'client_approver', companyId: org.companyId })).status, 201);
    assert.equal((await post(bookkeeper, { role: 'receiver', locationId: org.locationId })).status, 201);
    // An agency admin: anyone.
    assert.equal((await post(admin, { role: 'bookkeeper' })).status, 201);
    // The scope must fit the role.
    assert.equal((await post(admin, { role: 'client_owner' })).status, 400);
    assert.equal((await post(admin, { role: 'bookkeeper', companyId: org.companyId })).status, 400);
    assert.equal((await post(admin, { role: 'superuser' })).status, 400);

    const options = await call('/api/invitations/options', { jar: owner, orgId: org.orgId });
    assert.deepEqual((await options.json()) as unknown, { options: [{ role: 'receiver', scope: 'location', targets: [{ locationId: org.locationId, name: 'Café d.o.o. A · Café A' }] }] });
    const list = await call('/api/invitations', { jar: owner, orgId: org.orgId });
    const { invitations } = (await list.json()) as { invitations: { role: string }[] };
    assert.ok(invitations.length > 0 && invitations.every((i) => i.role === 'receiver'), 'an owner sees only the receiver invitations');
  });

  test('removing a member ends all of their sessions at once, audited', async () => {
    const receiverId = await seedUser(api.t, 'otpusten@kafe.example', 'Otpušten', org, { scope: 'location', role: 'receiver' });
    const phone = await signInWithMagicLink(api, 'otpusten@kafe.example', ip());
    const tablet = await signInWithMagicLink(api, 'otpusten@kafe.example', ip());
    assert.equal((await call('/api/me', { jar: phone })).status, 200);

    // An owner may remove receivers of their company, not an agency member.
    const body = { userId: receiverId, scope: 'location', locationId: org.locationId };
    assert.equal((await call('/api/memberships/remove', { method: 'POST', body: { userId: adminId, scope: 'org' }, jar: owner, orgId: org.orgId })).status, 404);
    const res = await call('/api/memberships/remove', { method: 'POST', body, jar: owner, orgId: org.orgId });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { removed: true, sessionsRevoked: 2 });

    assert.equal((await call('/api/me', { jar: phone })).status, 401);
    assert.equal((await call('/api/me', { jar: tablet })).status, 401);
    const removed = await withAdmin(api.t.admin, (trx) => trx.selectFrom('audit_log').select(['entity_type', 'before']).where('action', '=', 'membership.remove').execute());
    assert.ok(removed.some((r) => r.entity_type === 'location_membership' && JSON.stringify(r.before).includes(receiverId)));
    const revoked = (await auditOf(receiverId)).filter((r) => r.action === 'auth.sessions_revoked');
    assert.equal(revoked.length, 1);
    assert.deepEqual(revoked[0]?.after, { sessions: 2, reason: 'membership.remove' });
    assert.equal((await call('/api/memberships/remove', { method: 'POST', body, jar: owner, orgId: org.orgId })).status, 404, 'already removed');
  });
});
