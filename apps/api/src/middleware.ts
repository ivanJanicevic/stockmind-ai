// authMiddleware: resolves the better-auth session, enforces the MFA rule and
// CSRF origin check, and for endpoints that work on an organization's data
// opens withTenant for the org named in X-Org-Id, which must be one of the
// user's memberships.
//
// MFA (ADR 006): an agency admin or bookkeeper without TOTP gets 403
// mfa_enrollment_required on every endpoint except the enrolment ones
// (better-auth's /api/auth/two-factor/*) and GET /api/me. Any user with TOTP
// gets 403 mfa_verification_required until they pass it in this session.

import type { Context, MiddlewareHandler } from 'hono';

import type { Db } from '../../../packages/db/src/client.js';
import type { Actor } from '../../../packages/domain/src/access.js';
import { withTenant, type Tx } from '../../../packages/db/src/tx.js';
import type { Auth } from './auth.js';
import { loadMemberships, mfaRequired, type AuthDb, type Membership } from './authDb.js';
import type { Config } from './config.js';

export interface Principal {
  user: { id: string; email: string; name: string };
  sessionId: string;
  memberships: Membership[];
  mfa: { required: boolean; enrolled: boolean; verified: boolean };
}

export type ApiEnv = {
  Variables: {
    principal: Principal;
    orgId: string | undefined; // the X-Org-Id the request runs under
    tx: Tx | undefined; // the withTenant transaction for orgId
    actor: Actor | undefined; // the memberships in orgId (permissions.ts actorOf)
  };
};

export interface MiddlewareDeps {
  config: Config;
  auth: Auth;
  authDb: AuthDb;
  appDb: Db;
}

export interface AuthOptions {
  // GET /api/me: the client must see the MFA state to send the user to
  // enrolment or verification.
  allowPendingMfa?: boolean;
  // The endpoint reads or writes an organization's data: X-Org-Id is required.
  tenant?: boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const refuse = (c: Context, status: 400 | 401 | 403, error: string) => c.json({ error }, status);

export function authMiddleware(deps: MiddlewareDeps, options: AuthOptions = {}): MiddlewareHandler<ApiEnv> {
  const appOrigin = new URL(deps.config.appUrl).origin;
  return async (c, next) => {
    const found = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (!found) return refuse(c, 401, 'unauthorized');
    const user = found.user as typeof found.user & { twoFactorEnabled?: boolean | null; disabledAt?: Date | null };
    const session = found.session as typeof found.session & { mfaVerifiedAt?: Date | null };
    if (user.disabledAt) return refuse(c, 401, 'unauthorized');

    // CSRF for our own endpoints (better-auth checks its own): a
    // state-changing request must come from the web app.
    if (!SAFE_METHODS.has(c.req.method) && c.req.header('origin') !== appOrigin) return refuse(c, 403, 'invalid_origin');

    const memberships = await loadMemberships(deps.authDb, user.id);
    const principal: Principal = {
      user: { id: user.id, email: user.email, name: user.name },
      sessionId: session.id,
      memberships,
      mfa: { required: mfaRequired(memberships), enrolled: user.twoFactorEnabled === true, verified: session.mfaVerifiedAt != null },
    };
    if (!options.allowPendingMfa) {
      if (principal.mfa.required && !principal.mfa.enrolled) return refuse(c, 403, 'mfa_enrollment_required');
      if (principal.mfa.enrolled && !principal.mfa.verified) return refuse(c, 403, 'mfa_verification_required');
    }
    c.set('principal', principal);

    const orgId = c.req.header('x-org-id');
    if (orgId === undefined) {
      if (options.tenant) return refuse(c, 400, 'org_required');
      c.set('orgId', undefined);
      c.set('tx', undefined);
      return next();
    }
    if (!memberships.some((m) => m.orgId === orgId)) return refuse(c, 403, 'org_not_allowed');

    // The handler runs inside the tenant transaction. A handler error is
    // rethrown inside it so the transaction rolls back; Hono has already
    // turned it into the response.
    const failed = Symbol('handler failed');
    try {
      await withTenant(deps.appDb, orgId, async (trx) => {
        c.set('orgId', orgId);
        c.set('tx', trx);
        await next();
        if (c.error) throw failed;
      });
    } catch (error) {
      if (error !== failed) throw error;
    } finally {
      c.set('tx', undefined);
    }
  };
}
