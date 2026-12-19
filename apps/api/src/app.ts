// The API app: better-auth at /api/auth/*, GET /api/me (the contract shared
// with the web shell, E11-T1) and GET /api/companies (the shell's company
// switcher, E04-T2). Later endpoints use authMiddleware with { tenant: true }
// and requirePermission (permissions.ts).

import { Hono } from 'hono';
import { cors } from 'hono/cors';

import type { Db } from '../../../packages/db/src/client.js';
import type { Storage } from '../../../packages/db/src/storage/s3.js';
import { covers } from '../../../packages/domain/src/access.js';
import { createAuth, type Auth } from './auth.js';
import type { AuthDb, Membership } from './authDb.js';
import type { Config } from './config.js';
import { localeFrom, type Locale, type Mailer } from './mailer.js';
import { authMiddleware, type ApiEnv } from './middleware.js';
import { actorOf } from './permissions.js';
import { approvalRoutes } from './routes/approvals.js';
import { inboxHandler } from './routes/inbox.js';
import { companyRoutes } from './routes/companies.js';
import { evidenceRoutes } from './routes/evidence.js';
import { notificationRoutes } from './routes/notifications.js';
import { ownerRoutes } from './routes/owner.js';
import { masterDataRoutes } from './routes/masterData.js';
import { invitationRoutes } from './routes/invitations.js';
import { registerMonthEnd } from './routes/monthEnd.js';

export interface AppDeps {
  config: Config;
  authDb: AuthDb;
  appDb: Db;
  mailer: Mailer;
  storage?: Storage; // uploaded documents (E11-T4 price lists); the shared S3 client by default
}

export interface Me {
  user: { id: string; email: string; name: string };
  memberships: Membership[];
  // verified: this session passed TOTP or a backup code (session.mfa_verified_at).
  mfa: { required: boolean; enrolled: boolean; verified: boolean };
  locale: Locale;
}

// One entry of GET /api/companies.
export interface CompanySummary {
  id: string;
  name: string;
  pib: string;
}

export function createApp(deps: AppDeps): { app: Hono<ApiEnv>; auth: Auth } {
  const auth = createAuth(deps);
  const app = new Hono<ApiEnv>();

  // The web app may call the API from its own origin, with cookies.
  app.use(
    '/api/*',
    cors({
      origin: new URL(deps.config.appUrl).origin,
      credentials: true,
      allowHeaders: ['Content-Type', 'X-Org-Id'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    })
  );

  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));

  app.get('/api/me', authMiddleware({ ...deps, auth }, { allowPendingMfa: true }), (c) => {
    const { user, memberships, mfa } = c.get('principal');
    const me: Me = { user, memberships, mfa, locale: localeFrom(c.req.header('accept-language')) };
    c.header('Cache-Control', 'no-store');
    return c.json(me);
  });

  // The companies the actor can see in the selected org: every company for
  // an agency admin, the assigned ones for a bookkeeper, their own for client
  // roles (a receiver sees none: only their location). Row-level security
  // limits the query to the org; covers() (the can() policy) to the scope.
  app.get('/api/companies', authMiddleware({ ...deps, auth }, { tenant: true }), async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const actor = await actorOf(c, tx);
    const rows = await tx.selectFrom('company').select(['id', 'org_id', 'name', 'pib']).orderBy('name').orderBy('id').execute();
    const companies: CompanySummary[] = rows.filter((r) => covers(actor, { orgId: r.org_id, companyId: r.id })).map(({ id, name, pib }) => ({ id, name, pib }));
    c.header('Cache-Control', 'no-store');
    return c.json({ companies });
  });

  app.route('/', approvalRoutes({ ...deps, auth }));
  // The cross-company inbox (E11-T2, routes/inbox.ts).
  app.get('/api/inbox', authMiddleware({ ...deps, auth }, { tenant: true }), inboxHandler);
  // Company onboarding (E07-T1, routes/companies.ts).
  app.route('/api/companies', companyRoutes(authMiddleware({ ...deps, auth }, { tenant: true })));
  app.route('/', ownerRoutes({ ...deps, auth }));
  // E11-T4: suppliers, bank accounts, price lists, items and mapping.
  app.route('/', masterDataRoutes({ ...deps, auth }));
  app.route('/', invitationRoutes({ ...deps, auth }));
  registerMonthEnd(app, { ...deps, auth });
  // The approval card's evidence and document downloads (E12-T2, routes/evidence.ts).
  app.route('/', evidenceRoutes({ ...deps, auth }));
  // Notification preferences and push subscriptions (E12-T3, routes/notifications.ts).
  app.route('/', notificationRoutes({ ...deps, auth }));

  return { app, auth };
}
