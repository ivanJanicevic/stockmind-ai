// Acceptance for E03-T2, the catalog side: row-level security is on for every
// tenant table, the policy is the tenant filter and nothing wider, and the app
// role can't get around it. Tables are read from the catalog, so a tenant
// table added without a policy fails here.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { sql } from 'kysely';

import { createTestDatabase, SKIP_WITHOUT_DB, tenantTables, type TestDatabase } from './helpers.js';

// The only tables outside row-level security, each with its reason. A table
// lands here only by an explicit decision.
const EXCEPTION_TABLES: Record<string, string> = {
  'public.kysely_migration': "the Kysely Migrator's bookkeeping, created and owned by the admin login; no tenant data and no grant to stockmind_app",
  'public.kysely_migration_lock': "the Kysely Migrator's lock row, created and owned by the admin login; no tenant data and no grant to stockmind_app",
};
const EXCEPTION_SCHEMAS: Record<string, string> = {
  pgboss: "pg-boss's own tables (the job queue); job payloads carry ids only and every handler runs its queries in withTenant (plan E03, Risks)",
};
// Tables with row-level security but no org_id, so not the tenant policy.
const MEMBERSHIP_TABLES: Record<string, string> = {
  'public.app_user':
    'global: a user can belong to several organizations, so it has no org_id; stockmind_app may only read the users with a membership in the current organization (0010), and users are created as support until E04',
};

// The policy expression, normalised so the comparison doesn't depend on how
// Postgres deparses it: `(org_id = (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid)`.
const normalise = (expr: string) => expr.toLowerCase().replace(/::text/g, '').replace(/[\s()]/g, '');
const tenantExpr = (column: string) => normalise(`${column} = nullif(current_setting('app.org_id', true), '')::uuid`);

describe('row-level security in the catalog', { skip: SKIP_WITHOUT_DB }, () => {
  let t!: TestDatabase;
  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    t = await createTestDatabase();
  });
  after(async () => {
    await t?.drop();
  });

  test('every table with org_id (and organization) has ENABLE + FORCE row-level security and only the tenant policy', async () => {
    const tables = await tenantTables(t.admin);
    assert.ok(tables.some((x) => x.table === 'organization' && x.column === 'id'), 'organization is covered, filtered on id');
    assert.ok(tables.length > 1, 'the schema has tenant tables');

    const { rows: flags } = await sql<{ schema: string; table: string; enabled: boolean; forced: boolean }>`
      select n.nspname as schema, c.relname as table, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
      from pg_class c join pg_namespace n on n.oid = c.relnamespace`.execute(t.admin);
    const { rows: policies } = await sql<{ schema: string; table: string; name: string; permissive: string; roles: string; cmd: string; qual: string | null; with_check: string | null }>`
      select schemaname as schema, tablename as table, policyname as name, permissive, array_to_string(roles, ',') as roles, cmd, qual, with_check
      from pg_policies`.execute(t.admin);

    const problems: string[] = [];
    for (const { schema, table, column } of tables) {
      const name = `${schema}.${table}`;
      const flag = flags.find((f) => f.schema === schema && f.table === table);
      if (!flag?.enabled) problems.push(`${name}: row-level security is not enabled`);
      if (!flag?.forced) problems.push(`${name}: row-level security is not forced (the owner would bypass it)`);

      const own = policies.filter((p) => p.schema === schema && p.table === table);
      const isTenant = (p: (typeof own)[number]) =>
        p.qual !== null && normalise(p.qual) === tenantExpr(column) && (p.with_check === null || normalise(p.with_check) === tenantExpr(column));
      if (!own.some((p) => p.permissive === 'PERMISSIVE' && p.cmd === 'ALL' && p.roles === 'public' && isTenant(p))) {
        problems.push(`${name}: no permissive policy for ALL commands filtering on ${column} = app.org_id`);
      }
      // Permissive policies are OR-ed: any other one would widen what a tenant sees.
      for (const p of own.filter((p) => p.permissive === 'PERMISSIVE' && !isTenant(p))) {
        problems.push(`${name}: policy ${p.name} (${p.cmd}) is not the tenant filter: using ${p.qual ?? '-'}, with check ${p.with_check ?? '-'}`);
      }
    }
    assert.deepEqual(problems, []);
  });

  test('every other table is an explicit exception with a reason', async () => {
    const tenant = new Set((await tenantTables(t.admin)).map((x) => `${x.schema}.${x.table}`));
    const { rows } = await sql<{ name: string; schema: string }>`
      select n.nspname || '.' || c.relname as name, n.nspname as schema
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and left(n.nspname, 3) <> 'pg_'
      order by 1`.execute(t.admin);

    const unlisted = rows
      .filter((r) => !tenant.has(r.name) && !(r.name in EXCEPTION_TABLES) && !(r.name in MEMBERSHIP_TABLES) && !(r.schema in EXCEPTION_SCHEMAS))
      .map((r) => r.name);
    assert.deepEqual(unlisted, [], 'a table without org_id needs row-level security or an entry in EXCEPTION_TABLES');

    // An exception must still be needed: it exists and has not become a tenant table.
    const names = new Set(rows.map((r) => r.name));
    for (const [name, reason] of Object.entries({ ...EXCEPTION_TABLES, ...MEMBERSHIP_TABLES })) {
      assert.ok(reason.trim().length > 0, `${name} has a reason`);
      assert.ok(names.has(name), `${name} is listed as an exception but does not exist`);
      assert.ok(!tenant.has(name), `${name} has org_id now: remove the exception, it needs the tenant policy`);
    }
    for (const reason of Object.values(EXCEPTION_SCHEMAS)) assert.ok(reason.trim().length > 0);
  });

  test('app_user: ENABLE + FORCE row-level security, one SELECT policy on memberships in app.org_id, and stockmind_app may only read it', async () => {
    const flag = await sql<{ enabled: boolean; forced: boolean }>`
      select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = 'public.app_user'::regclass`.execute(t.admin);
    assert.deepEqual(flag.rows, [{ enabled: true, forced: true }]);

    const { rows: policies } = await sql<{ permissive: string; roles: string; cmd: string; qual: string | null; with_check: string | null }>`
      select permissive, array_to_string(roles, ',') as roles, cmd, qual, with_check
      from pg_policies where schemaname = 'public' and tablename = 'app_user'`.execute(t.admin);
    assert.equal(policies.length, 1, 'only the membership policy');
    const [p] = policies;
    assert.ok(p);
    assert.deepEqual({ permissive: p.permissive, roles: p.roles, cmd: p.cmd, with_check: p.with_check }, { permissive: 'PERMISSIVE', roles: 'public', cmd: 'SELECT', with_check: null });
    const qual = normalise(p.qual ?? '');
    for (const membership of ['org_membership', 'company_membership', 'location_membership']) {
      assert.ok(qual.includes(membership), `the policy checks ${membership}`);
    }
    assert.equal(qual.split(normalise("nullif(current_setting('app.org_id', true), '')::uuid")).length - 1, 3, 'each membership is filtered on app.org_id');

    // Users and organizations are created as support until E04.
    const { rows: grants } = await sql<Record<string, boolean>>`
      select has_table_privilege('stockmind_app', 'public.app_user', 'SELECT') as app_user_select,
        has_table_privilege('stockmind_app', 'public.app_user', 'INSERT') as app_user_insert,
        has_table_privilege('stockmind_app', 'public.app_user', 'UPDATE') as app_user_update,
        has_table_privilege('stockmind_app', 'public.app_user', 'DELETE') as app_user_delete,
        has_table_privilege('stockmind_app', 'public.organization', 'INSERT') as organization_insert`.execute(t.admin);
    assert.deepEqual(grants, [{ app_user_select: true, app_user_insert: false, app_user_update: false, app_user_delete: false, organization_insert: false }]);
  });

  test('stockmind_app does not bypass row-level security and owns no table', async () => {
    const role = await sql<{ super: boolean; bypass: boolean }>`
      select rolsuper as super, rolbypassrls as bypass from pg_roles where rolname = 'stockmind_app'`.execute(t.admin);
    assert.deepEqual(role.rows, [{ super: false, bypass: false }]);

    // An owner is exempt from row-level security unless it is forced, and can
    // turn it off; the app role must own nothing.
    const owned = await sql<{ name: string }>`
      select n.nspname || '.' || c.relname as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relowner = (select oid from pg_roles where rolname = 'stockmind_app')
      order by 1`.execute(t.admin);
    assert.deepEqual(owned.rows, []);
  });
});
