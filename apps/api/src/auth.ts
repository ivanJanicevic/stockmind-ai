// better-auth (ADR 006): Google OAuth 2.0 and email magic links, sessions in
// Postgres through the Kysely adapter, TOTP for agency admins and
// bookkeepers.
//
// Storage: better-auth's user model is our app_user (custom model and field
// names below); session, account, verification and two_factor are its own
// tables (migration 20261219_e04t1_auth). Everything runs on the
// stockmind_auth pool; audit rows go through the app pool in withTenant.
//
// No open sign-up: a magic link is mailed only to an existing, enabled
// app_user (the answer is the same for any address, so it doesn't reveal who
// has an account), the plugin's disableSignUp refuses unknown emails at
// verification, and Google sign-in has disableSignUp, so it only links to an
// existing user with the same verified email. Invitations create the users
// (E04-T3, routes/invitations.ts).
//
// MFA: the two-factor plugin challenges only password sign-ins (its after
// hook matches /sign-in/email, /sign-in/username and /sign-in/phone-number),
// and we have none. So the challenge is ours: session.mfa_verified_at is set
// when the user passes TOTP or a backup code in that session (enrolment
// included), and the API refuses data endpoints to an enrolled user until
// then, and to an agency admin or bookkeeper until they enrol
// (middleware.ts). The hooks below also keep an unverified session from
// changing the second factor.

import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { APIError, createAuthMiddleware, getIP, getSessionFromCtx, isAPIError } from 'better-auth/api';
import { magicLink, twoFactor } from 'better-auth/plugins';
import type { Kysely } from 'kysely';

import { audit } from '../../../packages/db/src/audit.js';
import type { Db } from '../../../packages/db/src/client.js';
import { withTenant } from '../../../packages/db/src/tx.js';
import { loadMemberships, mfaRequired, type AuthDb } from './authDb.js';
import type { Config } from './config.js';
import { localeFrom, MAGIC_LINK_MINUTES, magicLinkEmail, type Mailer } from './mailer.js';

export interface AuthDeps {
  config: Config;
  authDb: AuthDb; // stockmind_auth
  appDb: Db; // stockmind_app, for audit rows
  mailer: Mailer;
}

// The second-factor checks; every other /two-factor/* endpoint changes the
// factor and needs a verified session once the user is enrolled.
const VERIFY_PATHS = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code']);

// What auditAuth needs of a hook's context.
interface HookContext {
  request?: Request | undefined;
  headers?: Headers | undefined;
  context: { options: BetterAuthOptions };
}
type SessionWithMfa = { mfaVerifiedAt?: Date | null };
type UserWithMfa = { twoFactorEnabled?: boolean | null };

export function createAuth({ config, authDb, appDb, mailer }: AuthDeps) {
  const secure = new URL(config.authUrl).protocol === 'https:';

  // Sign-in, sign-out and MFA events are about a user, not an organization,
  // but audit_log (and domain_event) need an org_id. So the row is written in
  // every organization the user is a member of: each org's audit view shows
  // its own members' sign-ins. A user with no membership can't see any data;
  // their event goes to the server log only.
  async function auditAuth(ctx: HookContext, userId: string, action: string, after: Record<string, unknown>): Promise<void> {
    const orgIds = [...new Set((await loadMemberships(authDb, userId)).map((m) => m.orgId))];
    if (orgIds.length === 0) {
      console.warn(JSON.stringify({ level: 'warn', msg: 'auth event of a user without an organization, not audited', action, userId }));
      return;
    }
    const headers = ctx.request?.headers ?? ctx.headers;
    const ip = headers ? getIP(headers, ctx.context.options) : null;
    const ua = headers?.get('user-agent');
    for (const orgId of orgIds) {
      await withTenant(appDb, orgId, (trx) =>
        audit(trx, { actor: { userId }, action, entity: 'app_user', id: userId, before: null, after, ...(ip ? { ip } : {}), ...(ua ? { ua } : {}) })
      );
    }
  }

  return betterAuth({
    appName: 'StockMind',
    baseURL: config.authUrl,
    basePath: '/api/auth',
    secret: config.authSecret,
    // CSRF: better-auth checks the Origin of every state-changing request and
    // every callback URL against these (plus baseURL).
    trustedOrigins: [config.appUrl],
    database: { db: authDb as unknown as Kysely<any>, type: 'postgres', transaction: true },

    user: {
      modelName: 'app_user',
      fields: { name: 'display_name', emailVerified: 'email_verified', createdAt: 'created_at', updatedAt: 'updated_at' },
      additionalFields: {
        disabledAt: { type: 'date', required: false, input: false, fieldName: 'disabled_at' },
      },
    },
    session: {
      modelName: 'session',
      fields: { userId: 'user_id', expiresAt: 'expires_at', ipAddress: 'ip_address', userAgent: 'user_agent', createdAt: 'created_at', updatedAt: 'updated_at' },
      additionalFields: {
        mfaVerifiedAt: { type: 'date', required: false, input: false, fieldName: 'mfa_verified_at' },
      },
    },
    account: {
      modelName: 'account',
      fields: {
        userId: 'user_id',
        accountId: 'account_id',
        providerId: 'provider_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      encryptOAuthTokens: true,
      // A Google sign-in links to the existing user with the same email;
      // Google verifies its addresses. Users exist only by invitation or an
      // admin (no self-signup), and are created with email_verified false,
      // so better-auth's default requireLocalEmailVerified would refuse every
      // link with account_not_linked.
      accountLinking: { enabled: true, trustedProviders: ['google'], requireLocalEmailVerified: false },
    },
    verification: {
      modelName: 'verification',
      fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' },
    },
    // Profile changes aren't part of E04-T1, and stockmind_auth may not
    // write display_name.
    disabledPaths: ['/update-user'],

    socialProviders: {
      google: {
        clientId: config.google.clientId,
        clientSecret: config.google.clientSecret,
        disableSignUp: true,
        prompt: 'select_account',
      },
    },

    plugins: [
      magicLink({
        expiresIn: MAGIC_LINK_MINUTES * 60,
        storeToken: 'hashed',
        disableSignUp: true,
        async sendMagicLink({ email, url }, ctx) {
          const user = await authDb
            .selectFrom('app_user')
            .select('id')
            .where('email', '=', email.toLowerCase())
            .where('disabled_at', 'is', null)
            .executeTakeFirst();
          if (!user) return;
          const headers = ctx?.request?.headers ?? ctx?.headers;
          const message = { to: email, ...magicLinkEmail(localeFrom(headers?.get('accept-language')), url) };
          // Not awaited, so a known address answers as fast as an unknown one
          // and an SMTP failure isn't visible to the caller.
          mailer.send(message).catch((error: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'magic link email failed', userId: user.id, error: String(error) })));
        },
      }),
      twoFactor({
        issuer: 'StockMind',
        // Users sign in with Google or a magic link and have no password.
        allowPasswordless: true,
        schema: {
          user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
          twoFactor: {
            modelName: 'two_factor',
            fields: { backupCodes: 'backup_codes', userId: 'user_id', failedVerificationCount: 'failed_verification_count', lockedUntil: 'locked_until' },
          },
        },
      }),
    ],

    // better-auth's limiter (off by default outside production). In memory,
    // per API process; the plugins add their own stricter rules (magic link
    // 5 a minute, two-factor 3 per 10 seconds).
    rateLimit: { enabled: true, window: 60, max: 100, storage: 'memory' },

    advanced: {
      database: { generateId: 'uuid' },
      cookiePrefix: 'stockmind',
      useSecureCookies: secure,
      defaultCookieAttributes: { httpOnly: true, secure, sameSite: 'lax' },
    },

    databaseHooks: {
      session: {
        create: {
          // A disabled user gets no new session.
          async before(session) {
            const user = await authDb.selectFrom('app_user').select('disabled_at').where('id', '=', session.userId).executeTakeFirst();
            if (!user || user.disabled_at) return false;
          },
        },
      },
    },

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-out') {
          const current = await getSessionFromCtx(ctx);
          if (current) await auditAuth(ctx, current.user.id, 'auth.sign_out', {});
          return;
        }
        if (ctx.path.startsWith('/two-factor/') && !VERIFY_PATHS.has(ctx.path)) {
          const current = await getSessionFromCtx(ctx);
          if (!current) return; // the endpoint answers 401 itself
          const user = current.user as typeof current.user & UserWithMfa;
          const session = current.session as typeof current.session & SessionWithMfa;
          if (ctx.path === '/two-factor/disable' && mfaRequired(await loadMemberships(authDb, user.id))) {
            throw new APIError('FORBIDDEN', { message: 'TOTP is mandatory for agency admins and bookkeepers', code: 'MFA_MANDATORY' });
          }
          if (user.twoFactorEnabled && !session.mfaVerifiedAt) {
            throw new APIError('FORBIDDEN', { message: 'Verify your TOTP code in this session first', code: 'MFA_VERIFICATION_REQUIRED' });
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const signIn = ctx.path === '/magic-link/verify' ? 'magic_link' : ctx.path.startsWith('/callback/') ? (ctx.params?.id ?? 'oauth') : null;
        if (signIn) {
          const created = ctx.context.newSession;
          if (created) await auditAuth(ctx, created.user.id, 'auth.sign_in', { method: signIn });
          return;
        }
        if (VERIFY_PATHS.has(ctx.path)) {
          const method = ctx.path === '/two-factor/verify-totp' ? 'totp' : 'backup_code';
          // Enrolment replaces the session (newSession with a new token); a
          // later verification keeps the request's session.
          const requestToken = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
          const fresh = ctx.context.newSession;
          const current = fresh ?? (await getSessionFromCtx(ctx));
          if (!current) return;
          if (isAPIError(ctx.context.returned)) {
            await auditAuth(ctx, current.user.id, 'auth.mfa_failed', { method });
            return;
          }
          await authDb.updateTable('session').set({ mfa_verified_at: new Date() }).where('token', '=', current.session.token).execute();
          if (fresh && fresh.session.token !== requestToken) await auditAuth(ctx, current.user.id, 'auth.mfa_enrolled', { method });
        }
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
