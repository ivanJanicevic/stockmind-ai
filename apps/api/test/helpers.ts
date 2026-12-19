// API test helpers: a fresh test database (packages/db/test/helpers.ts), the
// app wired to it, a recording Mailer, a cookie jar, magic-link sign-in and a
// TOTP generator. Requests go straight to the Hono app (app.request): no
// server, no network.

import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';

import type { Context, Hono } from 'hono';

import { adminUrl } from '../../../packages/db/src/client.js';
import { withAdmin } from '../../../packages/db/src/tx.js';
import type { Action } from '../../../packages/domain/src/access.js';
import { createTestDatabase, urlFor, type TestDatabase } from '../../../packages/db/test/helpers.js';
import { createApp } from '../src/app.js';
import type { Auth } from '../src/auth.js';
import { createAuthDb, type AuthDb } from '../src/authDb.js';
import type { Config } from '../src/config.js';
import type { MailMessage, Mailer } from '../src/mailer.js';
import { authMiddleware, type ApiEnv } from '../src/middleware.js';
import { companyParam, locationParam, requirePermission } from '../src/permissions.js';

export { SKIP_WITHOUT_DB } from '../../../packages/db/test/helpers.js';

export const AUTH_URL = 'http://localhost:3001';
export const APP_URL = 'http://localhost:5173';

export const testConfig: Config = {
  port: 3001,
  authSecret: 'test-secret-test-secret-test-secret-0123456789',
  authUrl: AUTH_URL,
  appUrl: APP_URL,
  databaseUrl: 'unused-in-tests',
  databaseAuthUrl: 'unused-in-tests',
  google: { clientId: 'test-client-id.apps.googleusercontent.com', clientSecret: 'test-client-secret' },
  smtp: { host: 'localhost', port: 1025, secure: false, user: undefined, password: undefined, from: 'StockMind <no-reply@stockmind.test>' },
};

export class RecordingMailer implements Mailer {
  messages: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> {
    this.messages.push(message);
  }
  last(to: string): MailMessage {
    const found = this.messages.filter((m) => m.to === to).at(-1);
    assert.ok(found, `an email to ${to}`);
    return found;
  }
}

export interface ApiTest {
  t: TestDatabase;
  authDb: AuthDb; // stockmind_auth on the test database
  app: Hono<ApiEnv>;
  auth: Auth;
  mailer: RecordingMailer;
  drop(): Promise<void>;
}

// The auth pool logs in as the admin and switches to stockmind_auth at
// connection start, so the tests don't depend on that role's password; the
// privileges and policies are the role's own.
export async function createApiTest(): Promise<ApiTest> {
  const t = await createTestDatabase();
  const authDb = createAuthDb(urlFor(adminUrl(), t.name), { max: 4, options: '-c role=stockmind_auth' });
  const mailer = new RecordingMailer();
  const deps = { config: testConfig, authDb, appDb: t.app, mailer };
  const { app, auth } = createApp(deps);
  // Stand-ins for the data endpoints of later tasks.
  app.get('/api/test/protected', authMiddleware({ ...deps, auth }), (c) => c.json({ ok: true }));
  app.get('/api/test/org', authMiddleware({ ...deps, auth }, { tenant: true }), async (c) => {
    const tx = c.get('tx');
    assert.ok(tx);
    const companies = await tx.selectFrom('company').select('id').execute();
    return c.json({ orgId: c.get('orgId'), companies: companies.map((x) => x.id) });
  });
  // Stand-ins for permission-checked endpoints (E04-T2).
  const tenant = authMiddleware({ ...deps, auth }, { tenant: true });
  const ok = (c: Context<ApiEnv>) => c.json({ ok: true });
  app.get('/api/test/companies/:companyId/cases', tenant, requirePermission('case.view', companyParam()), ok);
  app.post('/api/test/companies/:companyId/sef/accept', tenant, requirePermission('case.accept_in_sef', companyParam()), ok);
  app.post('/api/test/companies/:companyId/approve', tenant, requirePermission('approval.decide', companyParam()), ok);
  app.post('/api/test/locations/:locationId/receipts', tenant, requirePermission('receipt.create', locationParam()), ok);
  app.post('/api/test/locations/:locationId/receipts/confirm', tenant, requirePermission('receipt.confirm', locationParam()), ok);
  app.get('/api/test/companies/:companyId/unknown', tenant, requirePermission('case.delete' as Action, companyParam()), ok);
  return {
    t,
    authDb,
    app,
    auth,
    mailer,
    async drop() {
      await authDb.destroy();
      await t.drop();
    },
  };
}

export interface OrgSeed {
  orgId: string;
  companyId: string;
  locationId: string;
}

// An organization with one company and one location, as support (the app
// role may not create organizations).
export async function seedOrg(t: TestDatabase, label: string): Promise<OrgSeed> {
  return withAdmin(t.admin, async (trx) => {
    const { id: orgId } = await trx.insertInto('organization').values({ name: `Agency ${label}`, kind: 'agency' }).returning('id').executeTakeFirstOrThrow();
    const { id: companyId } = await trx.insertInto('company').values({ org_id: orgId, name: `Café d.o.o. ${label}`, pib: '100000012', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
    const { id: locationId } = await trx.insertInto('location').values({ org_id: orgId, company_id: companyId, name: `Café ${label}` }).returning('id').executeTakeFirstOrThrow();
    return { orgId, companyId, locationId };
  });
}

export type Role =
  | { scope: 'org'; role: 'agency_admin' | 'bookkeeper' }
  | { scope: 'company'; role: 'client_owner' | 'client_approver' | 'client_viewer' }
  | { scope: 'location'; role: 'receiver' };

export async function seedUser(t: TestDatabase, email: string, name: string, org?: OrgSeed, role?: Role): Promise<string> {
  return withAdmin(t.admin, async (trx) => {
    const { id: userId } = await trx.insertInto('app_user').values({ email, display_name: name }).returning('id').executeTakeFirstOrThrow();
    if (org && role?.scope === 'org') await trx.insertInto('org_membership').values({ org_id: org.orgId, user_id: userId, role: role.role }).execute();
    if (org && role?.scope === 'company') await trx.insertInto('company_membership').values({ org_id: org.orgId, company_id: org.companyId, user_id: userId, role: role.role }).execute();
    if (org && role?.scope === 'location') await trx.insertInto('location_membership').values({ org_id: org.orgId, location_id: org.locationId, user_id: userId, role: role.role }).execute();
    return userId;
  });
}

export async function auditActions(t: TestDatabase, userId: string): Promise<{ action: string; org_id: string }[]> {
  return withAdmin(t.admin, (trx) => trx.selectFrom('audit_log').select(['action', 'org_id']).where('actor_user_id', '=', userId).orderBy('at').execute());
}

// Cookies across requests, the way a browser keeps them.
export class Jar {
  private cookies = new Map<string, string>();
  take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === '' || attributes.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  clone(): Jar {
    const copy = new Jar();
    for (const [name, value] of this.cookies) copy.cookies.set(name, value);
    return copy;
  }
  names(): string[] {
    return [...this.cookies.keys()];
  }
  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

export interface Send {
  method?: string;
  body?: unknown;
  jar?: Jar;
  ip?: string; // x-forwarded-for: the rate limiter counts per address
  headers?: Record<string, string>;
}

// A request from the web app (Origin = APP_URL).
export async function send(app: Hono<ApiEnv>, path: string, { method = 'GET', body, jar, ip = '203.0.113.10', headers = {} }: Send = {}): Promise<Response> {
  const h = new Headers({ origin: APP_URL, 'x-forwarded-for': ip, ...headers });
  if (body !== undefined) h.set('content-type', 'application/json');
  const cookie = jar?.header();
  if (cookie) h.set('cookie', cookie);
  const res = await app.request(new URL(path, AUTH_URL).toString(), { method, headers: h, redirect: 'manual', ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  jar?.take(res);
  return res;
}

// Requests a magic link, opens it, and returns the signed-in cookies.
export async function signInWithMagicLink(api: ApiTest, email: string, ip?: string): Promise<Jar> {
  const jar = new Jar();
  const requested = await send(api.app, '/api/auth/sign-in/magic-link', { method: 'POST', body: { email, callbackURL: `${APP_URL}/` }, ...(ip ? { ip } : {}) });
  assert.equal(requested.status, 200, await requested.clone().text());
  const link = api.mailer.last(email).text.match(/https?:\/\/\S+/)?.[0];
  assert.ok(link, 'the email contains the link');
  const opened = await send(api.app, link, { jar, ...(ip ? { ip } : {}) });
  assert.equal(opened.status, 302, await opened.clone().text());
  assert.ok(jar.names().some((n) => n.endsWith('session_token')), 'a session cookie is set');
  return jar;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of text.replace(/=+$/, '').toUpperCase()) {
    value = ((value << 5) | BASE32.indexOf(ch)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// RFC 6238 (SHA-1, 30 s, 6 digits), what an authenticator app shows for the
// secret of an otpauth:// URI.
export function totp(totpURI: string, now = Date.now()): string {
  const secret = new URL(totpURI).searchParams.get('secret');
  assert.ok(secret, 'the TOTP URI has a secret');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1]! & 0x0f;
  const n = (((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1_000_000;
  return String(n).padStart(6, '0');
}
