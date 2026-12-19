// The API app: better-auth at /api/auth/*, and GET /api/me (the contract
// shared with the web shell, E11-T1). Later endpoints use authMiddleware.

import { Hono } from 'hono';
import { cors } from 'hono/cors';

import type { Db } from '../../../packages/db/src/client.js';
import { createAuth, type Auth } from './auth.js';
import type { AuthDb, Membership } from './authDb.js';
import type { Config } from './config.js';
import { localeFrom, type Locale, type Mailer } from './mailer.js';
import { authMiddleware, type ApiEnv } from './middleware.js';

export interface AppDeps {
  config: Config;
  authDb: AuthDb;
  appDb: Db;
  mailer: Mailer;
}

export interface Me {
  user: { id: string; email: string; name: string };
  memberships: Membership[];
  mfa: { required: boolean; enrolled: boolean };
  locale: Locale;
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
    const me: Me = { user, memberships, mfa: { required: mfa.required, enrolled: mfa.enrolled }, locale: localeFrom(c.req.header('accept-language')) };
    c.header('Cache-Control', 'no-store');
    return c.json(me);
  });

  return { app, auth };
}
