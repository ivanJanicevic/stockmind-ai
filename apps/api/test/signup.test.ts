// No open sign-up: an unknown email gets no magic link and can't sign in
// with Google; a known one can, with both. Google's token endpoint is mocked
// (fetch), so nothing leaves the process. Magic-link tokens are stored hashed.

import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';

import { sql } from 'kysely';

import { withAdmin } from '../../../packages/db/src/tx.js';
import { APP_URL, createApiTest, Jar, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, testConfig, type ApiTest, type OrgSeed } from './helpers.js';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// An id_token as Google's token endpoint returns it. better-auth decodes it
// without checking the signature on the code flow (the token came straight
// from Google over TLS), so a dummy signature does.
function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [
    part({ alg: 'RS256', kid: 'test', typ: 'JWT' }),
    part({ iss: 'https://accounts.google.com', aud: testConfig.google.clientId, iat: now, exp: now + 3600, ...claims }),
    'signature',
  ].join('.');
}

const realFetch = globalThis.fetch;
const outbound: string[] = [];

function mockGoogle(profile: { sub: string; email: string; name: string }): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    outbound.push(url);
    if (url.startsWith(GOOGLE_TOKEN_URL)) {
      return Response.json({
        access_token: 'test-access-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid email profile',
        id_token: idToken({ ...profile, email_verified: true, picture: 'https://example.test/p.png' }),
      });
    }
    throw new Error(`no network in tests: ${url}`);
  }) as typeof fetch;
}

// /sign-in/social → Google (not followed) → /callback/google with a code.
async function signInWithGoogle(api: ApiTest, ip: string): Promise<{ jar: Jar; res: Response }> {
  const jar = new Jar();
  const start = await send(api.app, '/api/auth/sign-in/social', { method: 'POST', body: { provider: 'google', callbackURL: `${APP_URL}/`, errorCallbackURL: `${APP_URL}/login` }, jar, ip });
  assert.equal(start.status, 200, await start.clone().text());
  const { url } = (await start.json()) as { url: string };
  const authorize = new URL(url);
  assert.equal(authorize.origin, 'https://accounts.google.com');
  const state = authorize.searchParams.get('state');
  assert.ok(state);
  const res = await send(api.app, `/api/auth/callback/google?code=test-code&state=${encodeURIComponent(state)}`, { jar, ip });
  return { jar, res };
}

describe('sign-in only for existing users', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let org!: OrgSeed;
  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    org = await seedOrg(api.t, 'A');
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  after(async () => {
    await api?.drop();
  });

  const userCount = () => withAdmin(api.t.admin, async (trx) => (await trx.selectFrom('app_user').select('id').execute()).length);

  test('an unknown email gets the same answer as a known one, but no email', async () => {
    const res = await send(api.app, '/api/auth/sign-in/magic-link', { method: 'POST', body: { email: 'nepoznat@example.test', callbackURL: `${APP_URL}/` }, ip: '203.0.113.51' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: true });
    assert.deepEqual(api.mailer.messages, []);
  });

  test('a known email gets a Serbian link valid for 15 minutes, stored hashed', async () => {
    await seedUser(api.t, 'konobar@kafe.example', 'Konobar', org, { scope: 'location', role: 'receiver' });
    await signInWithMagicLink(api, 'konobar@kafe.example', '203.0.113.52');
    const mail = api.mailer.last('konobar@kafe.example');
    assert.equal(mail.subject, 'Prijava u StockMind');
    assert.match(mail.text, /važi 15 minuta/);
    const token = new URL(mail.text.match(/https?:\/\/\S+/)![0]).searchParams.get('token');
    assert.ok(token);
    // Read as the admin login: only stockmind_auth has grants on the auth tables.
    const { rows: identifiers } = await sql<{ identifier: string }>`select identifier from verification`.execute(api.t.admin);
    assert.ok(identifiers.length > 0);
    for (const { identifier } of identifiers) assert.ok(!identifier.includes(token), 'the plain token is not stored');
  });

  test('a disabled user gets no link', async () => {
    const userId = await seedUser(api.t, 'bivsi@kafe.example', 'Bivši', org, { scope: 'company', role: 'client_viewer' });
    await withAdmin(api.t.admin, (trx) => trx.updateTable('app_user').set({ disabled_at: new Date() }).where('id', '=', userId).execute());
    const before = api.mailer.messages.length;
    const res = await send(api.app, '/api/auth/sign-in/magic-link', { method: 'POST', body: { email: 'bivsi@kafe.example', callbackURL: `${APP_URL}/` }, ip: '203.0.113.53' });
    assert.equal(res.status, 200);
    assert.equal(api.mailer.messages.length, before);
  });

  test('Google with an unknown email: signup_disabled, no user, no session', async () => {
    const users = await userCount();
    mockGoogle({ sub: 'google-unknown-1', email: 'stranac@gmail.example', name: 'Stranac' });
    const { jar, res } = await signInWithGoogle(api, '203.0.113.54');
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location') ?? '', APP_URL);
    assert.equal(location.searchParams.get('error'), 'signup_disabled');
    assert.ok(!jar.names().some((n) => n.endsWith('session_token')));
    assert.equal(await userCount(), users);
    assert.ok(outbound.every((url) => url.startsWith(GOOGLE_TOKEN_URL)), 'only the mocked token endpoint was called');
  });

  test("Google with an existing user's email: signed in and linked to that user", async () => {
    const userId = await seedUser(api.t, 'vlasnik@gmail.example', 'Vlasnik', org, { scope: 'company', role: 'client_owner' });
    mockGoogle({ sub: 'google-owner-1', email: 'vlasnik@gmail.example', name: 'Vlasnik (Google)' });
    const { jar, res } = await signInWithGoogle(api, '203.0.113.55');
    assert.equal(res.status, 302, await res.clone().text());
    assert.equal(res.headers.get('location'), `${APP_URL}/`);
    const me = await send(api.app, '/api/me', { jar });
    assert.equal(me.status, 200);
    assert.equal(((await me.json()) as { user: { id: string } }).user.id, userId);
    const { rows: accounts } = await sql<{ provider_id: string; account_id: string; user_id: string }>`select provider_id, account_id, user_id from account`.execute(api.t.admin);
    assert.deepEqual(accounts, [{ provider_id: 'google', account_id: 'google-owner-1', user_id: userId }]);
  });
});
