// requirePermission(action, resolve): the API side of can() (E04-T2). Runs
// after authMiddleware with { tenant: true }: the request is inside
// withTenant for the selected org (X-Org-Id), so row-level security keeps
// every query in that org, and can() decides the role. Both always apply.
//
// Deny by default:
// - no tenant transaction (no X-Org-Id): 400 org_required;
// - the resource isn't found (row-level security hides another org's rows):
//   404;
// - the resource is outside all of the actor's scopes (a bookkeeper and an
//   unassigned company, an owner and another company, a receiver and
//   anything above their location): 404, so it doesn't reveal that it
//   exists;
// - inside a scope, but the role may not do the action (or the action is
//   unknown): 403 forbidden.

import type { Context, MiddlewareHandler } from 'hono';

import { can, covers, parseAccessSettings, type Action, type Actor, type Resource } from '../../../packages/domain/src/access.js';
import { loadActor } from '../../../packages/db/src/repositories/memberships.js';
import type { Tx } from '../../../packages/db/src/tx.js';
import type { ApiEnv } from './middleware.js';

// The resource an action is about, read in the tenant transaction; null when
// it doesn't exist (or isn't visible).
export type ResourceResolver = (c: Context<ApiEnv>, tx: Tx) => Promise<Resource | null>;

// The actor in the selected org, loaded once per request.
export async function actorOf(c: Context<ApiEnv>, tx: Tx): Promise<Actor> {
  const cached = c.get('actor');
  if (cached) return cached;
  const actor = await loadActor(tx, c.get('orgId') ?? '', c.get('principal').user.id);
  c.set('actor', actor);
  return actor;
}

export function requirePermission(action: Action, resolve: ResourceResolver): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const actor = await actorOf(c, tx);
    const resource = await resolve(c, tx);
    if (!resource || !covers(actor, resource)) return c.json({ error: 'not_found' }, 404);
    if (!can(actor, action, resource)) return c.json({ error: 'forbidden' }, 403);
    await next();
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The company named by a route parameter, with its access settings.
export const companyParam =
  (name = 'companyId'): ResourceResolver =>
  async (c, tx) => {
    const id = c.req.param(name);
    if (!id || !UUID.test(id)) return null;
    const row = await tx.selectFrom('company').select(['id', 'org_id', 'access_settings']).where('id', '=', id).executeTakeFirst();
    return row ? { orgId: row.org_id, companyId: row.id, access: parseAccessSettings(row.access_settings) } : null;
  };

// The location named by a route parameter, with its company's access
// settings.
export const locationParam =
  (name = 'locationId'): ResourceResolver =>
  async (c, tx) => {
    const id = c.req.param(name);
    if (!id || !UUID.test(id)) return null;
    const row = await tx
      .selectFrom('location as l')
      .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'l.org_id').onRef('co.id', '=', 'l.company_id'))
      .select(['l.id', 'l.org_id', 'l.company_id', 'co.access_settings'])
      .where('l.id', '=', id)
      .executeTakeFirst();
    return row ? { orgId: row.org_id, companyId: row.company_id, locationId: row.id, access: parseAccessSettings(row.access_settings) } : null;
  };
