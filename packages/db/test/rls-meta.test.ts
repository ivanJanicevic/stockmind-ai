// Acceptance for E03-T2, the catalog side: row-level security is on for every
// tenant table, the policy is the tenant filter and nothing wider, and the app
// role can't get around it. Tables are read from the catalog, so a tenant
// table added without a policy fails here.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { sql } from 'kysely';

import { withAdmin } from '../src/tx.js';
import { createTestDatabase, SKIP_WITHOUT_DB, tenantTables, type TestDatabase } from './helpers.js';

// The only tables outside row-level security, each with its reason. A table
// lands here only by an explicit decision.
const EXCEPTION_TABLES: Record<string, string> = {
  'public.kysely_migration': "the Kysely Migrator's bookkeeping, created and owned by the admin login; no tenant data and no grant to stockmind_app",
  'public.kysely_migration_lock': "the Kysely Migrator's lock row, created and owned by the admin login; no tenant data and no grant to stockmind_app",
  // better-auth's tables (E04-T1): a login happens before any organization is
  // known, so they have no org_id. Only stockmind_auth has grants on them.
  'public.session': 'better-auth sessions of a user across organizations; only stockmind_auth may read or write them (session tokens never reach the app role)',
  'public.account': "a user's linked Google identity (OAuth tokens encrypted); only stockmind_auth may read or write it",
  'public.verification': 'magic-link tokens (stored hashed) and two-factor challenges, issued before an organization is known; only stockmind_auth may read or write them',
  'public.two_factor': "a user's encrypted TOTP secret and backup codes; only stockmind_auth may read or write them",
};
const AUTH_TABLES = ['public.session', 'public.account', 'public.verification', 'public.two_factor'];
const EXCEPTION_SCHEMAS: Record<string, string> = {
  pgboss: "pg-boss's own tables (the job queue); job payloads carry ids only and every handler runs its queries in withTenant (plan E03, Risks)",
};
// Tables with row-level security but no org_id, so not the tenant policy.
const MEMBERSHIP_TABLES: Record<string, string> = {
  'public.app_user':
    'global: a user can belong to several organizations, so it has no org_id; stockmind_app may only read the users with a membership in the current organization (0010), stockmind_auth may read every user and update only the better-auth columns (E04-T1), and insert only the invitee of a pending invitation whose token hash is in app.invite_token_hash (E04-T3)',
};
// The only policies besides the tenant filter on tenant tables: SELECT for
// stockmind_auth on the rows of the user it is resolving (app.auth_user_id),
// so GET /api/me can list a user's memberships across organizations and the
// API can tell who must use MFA (E04-T1). They don't apply to stockmind_app.
const AUTH_POLICIES: Record<string, string> = {
  'public.org_membership': "the user's own org memberships (role decides the MFA requirement)",
  'public.company_membership': "the user's own company memberships",
  'public.location_membership': "the user's own location memberships",
  'public.organization': 'the names of the organizations the user is a member of',
  'public.company': 'the names of the companies the user is a member of',
  'public.location': 'the names of the locations the user is a member of',
};
const AUTH_POLICY = 'auth_own_membership';
// SELECT for stockmind_auth on the invitation whose token hash is in
// app.invite_token_hash, and on the names it points at, so an invite link
// works before the invitee has an account (E04-T3).
const INVITE_POLICIES: Record<string, string> = {
  'public.invitation': 'the one invitation of the token in the link',
  'public.organization': 'the name of the organization the invitation is for',
  'public.company': 'the name of the company the invitation is for',
  'public.location': 'the name of the location the invitation is for',
};
const INVITE_POLICY = 'auth_invite_token';
// The digest's organization scan (E12-T3, migrations/20261219_e12t3_notifications):
// SELECT on organization for stockmind_owner only, so the security-definer
// function notification_org_ids() can return every organization's id. No login
// has the role; stockmind_app only gets EXECUTE on the function.
const SCAN_POLICY = { table: 'public.organization', name: 'notification_scan' };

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
      // The auth policy, where listed: SELECT only, for stockmind_auth only.
      const isAuth = (p: (typeof own)[number]) => name in AUTH_POLICIES && p.name === AUTH_POLICY && p.cmd === 'SELECT' && p.roles === 'stockmind_auth' && p.with_check === null;
      if (name in AUTH_POLICIES && !own.some(isAuth)) problems.push(`${name}: the ${AUTH_POLICY} policy (SELECT, stockmind_auth only) is missing`);
      const isInvite = (p: (typeof own)[number]) =>
        name in INVITE_POLICIES && p.name === INVITE_POLICY && p.cmd === 'SELECT' && p.roles === 'stockmind_auth' && p.with_check === null && (p.qual ?? '').includes('app.invite_token_hash');
      if (name in INVITE_POLICIES && !own.some(isInvite)) problems.push(`${name}: the ${INVITE_POLICY} policy (SELECT, stockmind_auth only) is missing`);
      // Permissive policies are OR-ed: any other one would widen what a tenant sees.
      const isScan = (p: (typeof own)[number]) => name === SCAN_POLICY.table && p.name === SCAN_POLICY.name && p.cmd === 'SELECT' && p.roles === 'stockmind_owner' && p.with_check === null;
      for (const p of own.filter((p) => p.permissive === 'PERMISSIVE' && !isTenant(p) && !isAuth(p) && !isInvite(p) && !isScan(p))) {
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
    for (const reason of Object.values({ ...AUTH_POLICIES, ...INVITE_POLICIES })) assert.ok(reason.trim().length > 0);
  });

  test('the auth tables: no grant to stockmind_app or stockmind_support, full DML for stockmind_auth', async () => {
    const problems: string[] = [];
    for (const table of AUTH_TABLES) {
      const { rows } = await sql<{ role: string; privilege: string; has: boolean }>`
        select r.role, p.privilege, has_table_privilege(r.role, ${table}, p.privilege) as has
        from (values ('stockmind_app'), ('stockmind_support'), ('stockmind_auth')) r (role)
        cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p (privilege)`.execute(t.admin);
      for (const r of rows) {
        if (r.has !== (r.role === 'stockmind_auth')) problems.push(`${table}: ${r.role} ${r.has ? 'has' : 'lacks'} ${r.privilege}`);
      }
    }
    assert.deepEqual(problems, []);
  });

  test('app_user: ENABLE + FORCE row-level security, one SELECT policy on memberships in app.org_id plus the stockmind_auth login policies, and stockmind_app may only read it', async () => {
    const flag = await sql<{ enabled: boolean; forced: boolean }>`
      select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = 'public.app_user'::regclass`.execute(t.admin);
    assert.deepEqual(flag.rows, [{ enabled: true, forced: true }]);

    const { rows: all } = await sql<{ name: string; permissive: string; roles: string; cmd: string; qual: string | null; with_check: string | null }>`
      select policyname as name, permissive, array_to_string(roles, ',') as roles, cmd, qual, with_check
      from pg_policies where schemaname = 'public' and tablename = 'app_user' order by policyname`.execute(t.admin);
    // The login lookup (E04-T1): stockmind_auth reads and updates any user;
    // its column grants limit the update to the better-auth columns. It
    // inserts only an invitee (E04-T3), email and display name only.
    const auth = all.filter((p) => p.roles === 'stockmind_auth');
    assert.deepEqual(
      auth.map((p) => ({ name: p.name, cmd: p.cmd })),
      [
        { name: 'auth_invited_user', cmd: 'INSERT' },
        { name: 'auth_login_read', cmd: 'SELECT' },
        { name: 'auth_login_update', cmd: 'UPDATE' },
      ]
    );
    const policies = all.filter((p) => p.roles !== 'stockmind_auth');
    assert.equal(policies.length, 1, 'only the membership policy applies to the other roles');
    const [p] = policies;
    assert.ok(p);
    assert.deepEqual({ permissive: p.permissive, roles: p.roles, cmd: p.cmd, with_check: p.with_check }, { permissive: 'PERMISSIVE', roles: 'public', cmd: 'SELECT', with_check: null });
    const qual = normalise(p.qual ?? '');
    for (const membership of ['org_membership', 'company_membership', 'location_membership']) {
      assert.ok(qual.includes(membership), `the policy checks ${membership}`);
    }
    assert.equal(qual.split(normalise("nullif(current_setting('app.org_id', true), '')::uuid")).length - 1, 3, 'each membership is filtered on app.org_id');

    // The app role creates no users (invitations go through stockmind_auth)
    // and no organizations.
    const { rows: grants } = await sql<Record<string, boolean>>`
      select has_table_privilege('stockmind_app', 'public.app_user', 'SELECT') as app_user_select,
        has_table_privilege('stockmind_app', 'public.app_user', 'INSERT') as app_user_insert,
        has_table_privilege('stockmind_app', 'public.app_user', 'UPDATE') as app_user_update,
        has_table_privilege('stockmind_app', 'public.app_user', 'DELETE') as app_user_delete,
        has_table_privilege('stockmind_app', 'public.organization', 'INSERT') as organization_insert`.execute(t.admin);
    assert.deepEqual(grants, [{ app_user_select: true, app_user_insert: false, app_user_update: false, app_user_delete: false, organization_insert: false }]);

    const { rows: authGrants } = await sql<Record<string, boolean>>`
      select has_table_privilege('stockmind_auth', 'public.app_user', 'INSERT') as app_user_insert,
        has_table_privilege('stockmind_auth', 'public.app_user', 'DELETE') as app_user_delete,
        has_column_privilege('stockmind_auth', 'public.app_user', 'two_factor_enabled', 'UPDATE') as two_factor_enabled_update,
        has_column_privilege('stockmind_auth', 'public.app_user', 'email', 'UPDATE') as email_update,
        has_column_privilege('stockmind_auth', 'public.app_user', 'disabled_at', 'UPDATE') as disabled_at_update,
        has_column_privilege('stockmind_auth', 'public.app_user', 'email', 'INSERT') as email_insert,
        has_column_privilege('stockmind_auth', 'public.app_user', 'display_name', 'INSERT') as display_name_insert,
        has_column_privilege('stockmind_auth', 'public.app_user', 'disabled_at', 'INSERT') as disabled_at_insert,
        has_column_privilege('stockmind_auth', 'public.app_user', 'id', 'INSERT') as id_insert`.execute(t.admin);
    assert.deepEqual(authGrants, [
      {
        app_user_insert: false,
        app_user_delete: false,
        two_factor_enabled_update: true,
        email_update: false,
        disabled_at_update: false,
        email_insert: true,
        display_name_insert: true,
        disabled_at_insert: false,
        id_insert: false,
      },
    ]);
  });

  test('stockmind_app and stockmind_auth do not bypass row-level security and own no table', async () => {
    const role = await sql<{ name: string; super: boolean; bypass: boolean }>`
      select rolname as name, rolsuper as super, rolbypassrls as bypass from pg_roles where rolname in ('stockmind_app', 'stockmind_auth') order by 1`.execute(t.admin);
    assert.deepEqual(role.rows, [
      { name: 'stockmind_app', super: false, bypass: false },
      { name: 'stockmind_auth', super: false, bypass: false },
    ]);

    // An owner is exempt from row-level security unless it is forced, and can
    // turn it off; the app role must own nothing.
    const owned = await sql<{ name: string }>`
      select n.nspname || '.' || c.relname as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relowner in (select oid from pg_roles where rolname in ('stockmind_app', 'stockmind_auth'))
      order by 1`.execute(t.admin);
    assert.deepEqual(owned.rows, []);
  });

  test('the digest scan: notification_org_ids() returns organization ids to stockmind_app, which still reads no organization row, and only stockmind_app may execute it', async () => {
    const org = await withAdmin(t.admin, (trx) => trx.insertInto('organization').values({ name: 'Scan test', kind: 'direct' }).returning('id').executeTakeFirstOrThrow());
    const { rows: ids } = await sql<{ id: string }>`select notification_org_ids() as id`.execute(t.app);
    assert.ok(ids.some((r) => r.id === org.id));
    const { rows: direct } = await sql<{ n: number }>`select count(*)::int as n from organization`.execute(t.app);
    assert.deepEqual(direct, [{ n: 0 }]);
    const { rows: grants } = await sql<{ role: string; has: boolean }>`
      select r.role, has_function_privilege(r.role, 'notification_org_ids()', 'EXECUTE') as has
      from (values ('stockmind_app'), ('stockmind_auth'), ('stockmind_support')) r (role) order by 1`.execute(t.admin);
    assert.deepEqual(grants, [
      { role: 'stockmind_app', has: true },
      { role: 'stockmind_auth', has: false },
      { role: 'stockmind_support', has: false },
    ]);
  });
});
