// Acceptance for E03-T2, the data side: as organization A, nothing of
// organization B can be read or written, through the repository registry or
// directly in SQL, and a connection without app.org_id sees no tenant rows.
// Everything runs as stockmind_app, the login the API and the worker use.
//
// The registry is iterated, not listed here: each task that adds a repository
// adds its entries to src/repositories/index.ts and is covered from then on.
// The direct SQL checks cover every tenant table from the catalog whether or
// not a repository reads it.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { sql, type RawBuilder } from 'kysely';

import { appUrl, createDb, type Db } from '../src/client.js';
import { repositories, type OrgFixture } from '../src/repositories/index.js';
import { withAdmin, withTenant, type Tx } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB, tenantTables, urlFor, type TenantTable, type TestDatabase } from './helpers.js';

const code = (e: unknown) => (e as { code?: unknown }).code;
const RLS_VIOLATION = (e: unknown) => code(e) === '42501' && /row-level security/.test(String((e as Error).message));
const PERMISSION_DENIED = (e: unknown) => code(e) === '42501' && /permission denied/.test(String((e as Error).message));
const FK_VIOLATION = (e: unknown) => code(e) === '23503';
const isEmpty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.length === 0);

// Tables seedTwoOrgs writes a row to for each organization: the checks below
// must find B's rows there (as support) for "A sees none of them" to mean
// anything.
const SEEDED = ['organization', 'org_membership', 'company', 'company_bank_account', 'location', 'supplier', 'supplier_bank_account', 'item', 'supplier_item', 'item_mapping_proposal', 'document', 'receipt', 'receipt_line', 'ap_case'];

describe('tenant isolation', { skip: SKIP_WITHOUT_DB }, () => {
  let t!: TestDatabase;
  let a!: OrgFixture;
  let b!: OrgFixture;
  let tables!: TenantTable[];

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    t = await createTestDatabase();
    ({ a, b } = await seedTwoOrgs(t));
    tables = await tenantTables(t.admin);
  });
  after(async () => {
    await t?.drop();
  });

  const rel = (x: TenantTable) => sql.id(x.schema, x.table);
  const col = (x: TenantTable) => sql.id(x.column);
  // Runs a count as support (orgId null: bypasses row-level security) or as a tenant.
  const count = (db: Db, orgId: string | null, query: RawBuilder<{ n: bigint }>) => {
    const run = async (trx: Tx) => (await query.execute(trx)).rows[0]?.n;
    return orgId === null ? withAdmin(db, run) : withTenant(db, orgId, run);
  };

  test('each registry entry, as one organization with the other one\'s ids: reads return nothing, writes fail', async (s) => {
    if (repositories.length === 0) s.diagnostic('the repository registry is empty on this branch; the direct SQL checks below cover every tenant table');
    for (const entry of repositories) {
      for (const [actor, target] of [
        [a, b],
        [b, a],
      ] as const) {
        await s.test(`${entry.kind} ${entry.name} (as ${actor === a ? 'A' : 'B'})`, async () => {
          const run = withTenant(t.app, actor.orgId, (trx) => entry.run(trx, target));
          if (entry.kind === 'read') {
            const result = await run;
            assert.ok(isEmpty(result), `${entry.name} returned another organization's data: ${JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
          } else {
            await assert.rejects(run, `${entry.name} wrote to another organization`);
          }
        });
      }
    }
  });

  test('direct SQL on every tenant table: A sees, updates and deletes none of B\'s rows', async () => {
    assert.ok(tables.length >= SEEDED.length, 'the catalog lists the tenant tables');
    const names = new Set(tables.map((x) => x.table));
    for (const table of SEEDED) assert.ok(names.has(table), `${table} is a tenant table`);

    const withRowsOfB: string[] = [];
    for (const x of tables) {
      const name = `${x.schema}.${x.table}`;
      const ofB = sql<{ n: bigint }>`select count(*) as n from ${rel(x)} where ${col(x)} = ${b.orgId}`;
      const notOfA = sql<{ n: bigint }>`select count(*) as n from ${rel(x)} where ${col(x)} is distinct from ${a.orgId}`;
      if ((await count(t.admin, null, ofB)) !== 0n) withRowsOfB.push(x.table);

      assert.equal(await count(t.app, a.orgId, ofB), 0n, `${name}: A reads B's rows`);
      assert.equal(await count(t.app, a.orgId, notOfA), 0n, `${name}: A reads rows of another organization`);

      // A write that can't see B's rows touches none; an evidence table may
      // refuse UPDATE / DELETE outright (0009), which is also a failure to write.
      for (const statement of [
        sql`update ${rel(x)} set ${col(x)} = ${col(x)} where ${col(x)} = ${b.orgId}`,
        sql`delete from ${rel(x)} where ${col(x)} = ${b.orgId}`,
      ]) {
        let changed: bigint;
        try {
          changed = (await withTenant(t.app, a.orgId, (trx) => statement.execute(trx))).numAffectedRows ?? 0n;
        } catch (e) {
          assert.equal(code(e), '42501', `${name}: unexpected error ${String(e)}`);
          continue;
        }
        assert.equal(changed, 0n, `${name}: A changed B's rows`);
      }
    }
    assert.deepEqual(withRowsOfB.filter((x) => SEEDED.includes(x)).sort(), [...SEEDED].sort(), "B's fixture rows exist, so the checks above are not vacuous");
  });

  test("inserting or moving a row into B's organization fails the with check", async () => {
    const insertCompany = withTenant(t.app, a.orgId, (trx) =>
      trx.insertInto('company').values({ org_id: b.orgId, name: 'Planted', pib: '100000036', vat_payer: true }).execute()
    );
    await assert.rejects(insertCompany, RLS_VIOLATION);

    // All of B's ids: the foreign key holds, only the policy stops it.
    const insertLocation = withTenant(t.app, a.orgId, (trx) =>
      trx.insertInto('location').values({ org_id: b.orgId, company_id: b.companyId, name: 'Planted' }).execute()
    );
    await assert.rejects(insertLocation, RLS_VIOLATION);

    // The app role may not create organizations at all (0010).
    const insertOrganization = withTenant(t.app, a.orgId, (trx) =>
      trx.insertInto('organization').values({ id: randomUUID(), name: 'Planted', kind: 'agency' }).execute()
    );
    await assert.rejects(insertOrganization, PERMISSION_DENIED);

    const moveSupplier = withTenant(t.app, a.orgId, (trx) =>
      trx.updateTable('supplier').set({ org_id: b.orgId }).where('id', '=', a.supplierId).execute()
    );
    await assert.rejects(moveSupplier, RLS_VIOLATION);
  });

  test("app_user: A reads only its own members, and can't create, change or delete users", async () => {
    const visible = await withTenant(t.app, a.orgId, (trx) => trx.selectFrom('app_user').select('id').execute());
    assert.deepEqual(visible, [{ id: a.userId }]);

    for (const write of [
      (trx: Tx) => trx.insertInto('app_user').values({ email: `planted-${randomUUID()}@example.test`, display_name: 'Planted' }).execute(),
      (trx: Tx) => trx.updateTable('app_user').set({ display_name: 'Changed' }).where('id', '=', b.userId).execute(),
      (trx: Tx) => trx.deleteFrom('app_user').where('id', '=', b.userId).execute(),
    ]) {
      await assert.rejects(withTenant(t.app, a.orgId, write), PERMISSION_DENIED);
    }
  });

  test("a row of A can't reference B's rows: the composite foreign keys fail", async () => {
    // Foreign key checks ignore row-level security, so only (org_id, parent_id)
    // stops these: B's parent rows exist, but not under A's org_id.
    await assert.rejects(
      withTenant(t.app, a.orgId, (trx) => trx.insertInto('location').values({ org_id: a.orgId, company_id: b.companyId, name: 'Linked' }).execute()),
      FK_VIOLATION
    );
    await assert.rejects(
      withTenant(t.app, a.orgId, (trx) =>
        trx.insertInto('supplier_bank_account').values({ org_id: a.orgId, supplier_id: b.supplierId, account_number: '000-0000000000002-92', status: 'confirmed', valid_from: '2026-01-01' }).execute()
      ),
      FK_VIOLATION
    );
    await assert.rejects(
      withTenant(t.app, a.orgId, (trx) =>
        trx.insertInto('ap_case').values({ org_id: a.orgId, company_id: a.companyId, match_type: 'three_way', state: 'matching', invoice_document_id: b.documentId, invoice_no: 'F-2' }).execute()
      ),
      FK_VIOLATION
    );
    await assert.rejects(
      withTenant(t.app, a.orgId, (trx) => trx.updateTable('ap_case').set({ receipt_id: b.receiptId }).where('id', '=', a.caseId).execute()),
      FK_VIOLATION
    );
  });

  test('without app.org_id every tenant table returns 0 rows, also on a pooled connection reused after withTenant', async () => {
    // One connection, so the query after withTenant runs on the very
    // connection that had app.org_id set.
    const single = createDb(urlFor(appUrl(), t.name), { max: 1 });
    try {
      const pid = async () => (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(single)).rows[0]?.pid;
      const all = (x: TenantTable) => sql<{ n: bigint }>`select count(*) as n from ${rel(x)}`;
      const noneVisible = async (when: string) => {
        for (const x of tables) {
          const n = (await all(x).execute(single)).rows[0]?.n;
          assert.equal(n, 0n, `${x.schema}.${x.table}: ${when}, a query without app.org_id sees ${String(n)} rows`);
        }
      };

      const first = await pid();
      await noneVisible('on a fresh connection');

      const seen = await withTenant(single, a.orgId, async (trx) => ({
        pid: (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)).rows[0]?.pid,
        n: (await sql<{ n: bigint }>`select count(*) as n from company`.execute(trx)).rows[0]?.n,
      }));
      assert.equal(seen.pid, first, 'withTenant ran on the same pooled connection');
      assert.equal(seen.n, 1n, 'inside withTenant A sees its company');

      assert.equal(await pid(), first, 'the next query reuses the connection');
      // The setting outlives the transaction as '' (hence the nullif in the policy).
      const setting = (await sql<{ v: string | null }>`select current_setting('app.org_id', true) as v`.execute(single)).rows[0]?.v;
      assert.ok(setting === '' || setting === null, `app.org_id after withTenant is ${JSON.stringify(setting)}`);
      await noneVisible('after a committed withTenant');

      await assert.rejects(
        withTenant(single, b.orgId, async () => {
          throw new Error('rolled back');
        }),
        /rolled back/
      );
      assert.equal(await pid(), first);
      await noneVisible('after a rolled-back withTenant');
    } finally {
      await single.destroy();
    }
  });
});
