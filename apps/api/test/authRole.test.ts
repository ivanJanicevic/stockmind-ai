// stockmind_auth, the auth module's login, can't read tenant data: no grant on
// any tenant table except the id / name / role columns of the membership
// tables and their organization, company and location, and even those show
// only the rows of the user named by app.auth_user_id. The one exception is
// invitation (20261219_e04t3_invitations): readable, but only the row whose
// token hash is in app.invite_token_hash.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { sql } from 'kysely';

import { seedTwoOrgs, tenantTables } from '../../../packages/db/test/helpers.js';
import type { OrgFixture } from '../../../packages/db/src/repositories/index.js';
import { loadMemberships } from '../src/authDb.js';
import { createApiTest, SKIP_WITHOUT_DB, type ApiTest } from './helpers.js';

// Tables stockmind_auth may read some columns of (20261219_e04t1_auth).
const READABLE = new Set(['public.org_membership', 'public.company_membership', 'public.location_membership', 'public.organization', 'public.company', 'public.location', 'public.invitation']);
// Tables stockmind_auth may SELECT as a whole (20261219_e04t3_invitations).
const SELECTABLE = new Set(['public.invitation']);

describe('the stockmind_auth role', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let a!: OrgFixture;
  let b!: OrgFixture;
  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    ({ a, b } = await seedTwoOrgs(api.t));
  });
  after(async () => {
    await api?.drop();
  });

  test('has no privilege on any other tenant table, and no write on the readable ones', async () => {
    const problems: string[] = [];
    for (const { schema, table } of await tenantTables(api.t.admin)) {
      const name = `${schema}.${table}`;
      const { rows } = await sql<{ select: boolean; insert: boolean; update: boolean; delete: boolean; columns: boolean }>`
        select has_table_privilege('stockmind_auth', ${name}, 'SELECT') as select,
          has_table_privilege('stockmind_auth', ${name}, 'INSERT') as insert,
          has_table_privilege('stockmind_auth', ${name}, 'UPDATE') as update,
          has_table_privilege('stockmind_auth', ${name}, 'DELETE') as delete,
          has_any_column_privilege('stockmind_auth', ${name}, 'SELECT') as columns`.execute(api.t.admin);
      const p = rows[0];
      assert.ok(p);
      if ((p.select && !SELECTABLE.has(name)) || p.insert || p.update || p.delete) problems.push(`${name}: a table-level privilege`);
      if (p.columns !== READABLE.has(name)) problems.push(`${name}: column SELECT is ${p.columns}`);
    }
    assert.deepEqual(problems, []);
  });

  test('a query on a tenant table is refused', async () => {
    for (const table of ['ap_case', 'document', 'audit_log', 'company_bank_account', 'supplier']) {
      await assert.rejects(sql`select * from ${sql.table(table)}`.execute(api.authDb), (error: { code?: string }) => error.code === '42501', table);
    }
  });

  test('membership rows only of the user in app.auth_user_id', async () => {
    const count = (table: string) => sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(api.authDb).then((r) => r.rows[0]?.n);
    for (const table of ['org_membership', 'organization', 'company', 'location', 'invitation']) assert.equal(await count(table), 0, `${table} without app.auth_user_id or app.invite_token_hash`);

    const memberships = await loadMemberships(api.authDb, a.userId);
    assert.deepEqual(memberships, [{ scope: 'org', id: a.orgId, name: 'Agency A', role: 'bookkeeper', orgId: a.orgId }]);
    assert.ok(!memberships.some((m) => m.orgId === b.orgId));
  });
});
