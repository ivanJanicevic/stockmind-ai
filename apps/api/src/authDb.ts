// The auth module's own pool, logged in as stockmind_auth (migration
// 20261219_e04t1_auth). It reaches only better-auth's tables, app_user, and
// the memberships of the user named by app.auth_user_id. The pool has none of
// packages/db's type parsers: better-auth expects pg's defaults.

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';

export interface AuthDatabase {
  app_user: { id: string; email: string; disabled_at: Date | null };
  session: { id: string; token: string; user_id: string; mfa_verified_at: Date | null; created_at: Date };
}

export type AuthDb = Kysely<AuthDatabase>;

export const createAuthDb = (connectionString: string, config: pg.PoolConfig = {}): AuthDb =>
  new Kysely<AuthDatabase>({ dialect: new PostgresDialect({ pool: new pg.Pool({ ...config, connectionString }) }) });

export type Scope = 'org' | 'company' | 'location';

// One entry of GET /api/me. id and name are the org's, company's or
// location's; orgId is what the client sends as X-Org-Id.
export interface Membership {
  scope: Scope;
  id: string;
  name: string;
  role: string;
  orgId: string;
}

// ADR 006: agency admins and bookkeepers must use TOTP.
const MFA_ROLES = new Set(['agency_admin', 'bookkeeper']);

export const mfaRequired = (memberships: Membership[]) => memberships.some((m) => m.scope === 'org' && MFA_ROLES.has(m.role));

// Every membership of one user across organizations. The auth role's policies
// show only the rows of app.auth_user_id, set for this transaction only.
export function loadMemberships(db: AuthDb, userId: string): Promise<Membership[]> {
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.auth_user_id', ${userId}, true)`.execute(trx);
    const { rows } = await sql<Membership>`
      select 'org' as scope, o.id, o.name, m.role, m.org_id as "orgId", 1 as rank
      from org_membership m join organization o on o.id = m.org_id
      where m.user_id = ${userId}
      union all
      select 'company', c.id, c.name, m.role, m.org_id, 2
      from company_membership m join company c on c.org_id = m.org_id and c.id = m.company_id
      where m.user_id = ${userId}
      union all
      select 'location', l.id, l.name, m.role, m.org_id, 3
      from location_membership m join location l on l.org_id = m.org_id and l.id = m.location_id
      where m.user_id = ${userId}
      order by rank, name, id`.execute(trx);
    return rows.map(({ scope, id, name, role, orgId }) => ({ scope, id, name, role, orgId }));
  });
}
