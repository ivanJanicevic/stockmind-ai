// Database test helpers. Each test file gets a fresh database copied from a
// migrated template (CREATE DATABASE … TEMPLATE, plan D3), so tests start
// from schema v1 in milliseconds and never share rows.
//
// Needs Postgres (docker compose up postgres) and DATABASE_ADMIN_URL (a
// superuser in dev); without it every database test is skipped, so `npm test`
// still runs without Docker. The app login comes from DATABASE_URL (default:
// the compose dev login).

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { sql } from 'kysely';
import pg from 'pg';

import { Decimal } from '../../domain/src/money.js';
import type { SourceRef } from '../../domain/src/sources.js';
import { migrations } from '../migrations/index.js';
import { adminUrl, appUrl, createDb, type Db } from '../src/client.js';
import { toJsonb } from '../src/codec.js';
import { insertDocument } from '../src/import/documents.js';
import { migrator } from '../src/migrate.js';
import type { OrgFixture } from '../src/repositories/index.js';
import { withAdmin, withTenant } from '../src/tx.js';

// Pass as the `skip` option of a database test.
export const SKIP_WITHOUT_DB: string | false = process.env.DATABASE_ADMIN_URL ? false : 'set DATABASE_ADMIN_URL to run the database tests';

// A valid Serbian bank account (mod 97 control digits) for a bank code and
// account number, as BBB-AAAAAAAAAAAAA-KK (E07-T2 tests).
export function validAccount(bank: string, number: string): string {
  const middle = number.padStart(13, '0');
  const control = 98 - Number((BigInt(bank + middle) * 100n) % 97n);
  return `${bank}-${middle}-${String(control).padStart(2, '0')}`;
}

// One template per migration set: a changed migration gets a new template.
const TEMPLATE = `stockmind_tpl_${createHash('sha256')
  .update(Object.entries(migrations).map(([name, m]) => `${name}\n${m.up.toString()}\n${m.down?.toString() ?? ''}`).join('\n'))
  .digest('hex')
  .slice(0, 16)}`;
const LOCK = 70_301; // advisory lock serialising template work across test processes

export const urlFor = (base: string, database: string) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
};

async function maintenance<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK]);
    return await fn(client);
  } finally {
    await client.end(); // also releases the session's advisory lock
  }
}

// Built under another name and renamed when complete, so a crashed run never
// leaves a half-migrated template behind.
async function ensureTemplate(client: pg.Client): Promise<void> {
  const found = await client.query('select 1 from pg_database where datname = $1', [TEMPLATE]);
  if (found.rowCount) return;
  const building = `${TEMPLATE}_building`;
  await client.query(`drop database if exists ${building} with (force)`);
  await client.query(`create database ${building}`);
  const db = createDb(urlFor(adminUrl(), building), { max: 1 });
  try {
    const { error } = await migrator(db).migrateToLatest();
    if (error) throw error;
  } finally {
    await db.destroy();
  }
  await client.query(`alter database ${building} rename to ${TEMPLATE}`);
}

export interface TestDatabase {
  name: string;
  admin: Db; // the admin login: bypasses row-level security when it is a superuser
  app: Db; // stockmind_app: row-level security applies
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `stockmind_test_${randomBytes(6).toString('hex')}`;
  await maintenance(async (client) => {
    await ensureTemplate(client);
    await client.query(`create database ${name} template ${TEMPLATE}`);
  });
  const admin = createDb(urlFor(adminUrl(), name), { max: 2 });
  const app = createDb(urlFor(appUrl(), name), { max: 4 });
  return {
    name,
    admin,
    app,
    async drop() {
      await app.destroy();
      await admin.destroy();
      await maintenance((client) => client.query(`drop database if exists ${name} with (force)`));
    },
  };
}

// Two organizations with the same shape of data, for isolation tests: each
// has a user, company, bank account, location, supplier with an account, an
// item with a supplier item, an open item mapping proposal, an invoice
// document, a draft receipt with one line and an AP case.
// The organization and the user are created as support (the app role may not
// create either, 0010); everything else is written as the app role through
// withTenant.
export async function seedTwoOrgs(t: TestDatabase): Promise<{ a: OrgFixture; b: OrgFixture }> {
  return { a: await seedOrg(t, 'a'), b: await seedOrg(t, 'b') };
}

async function seedOrg(t: TestDatabase, label: string): Promise<OrgFixture> {
  const orgId = randomUUID();
  const userId = await withAdmin(t.admin, async (trx) => {
    await trx.insertInto('organization').values({ id: orgId, name: `Agency ${label.toUpperCase()}`, kind: 'agency' }).execute();
    const user = await trx.insertInto('app_user').values({ email: `bookkeeper-${label}-${orgId}@example.test`, display_name: `Bookkeeper ${label}` }).returning('id').executeTakeFirstOrThrow();
    return user.id;
  });
  return withTenant(t.app, orgId, async (trx) => {
    await trx.insertInto('org_membership').values({ org_id: orgId, user_id: userId, role: 'bookkeeper' }).execute();
    const { id: companyId } = await trx.insertInto('company').values({ org_id: orgId, name: `Client ${label}`, pib: '100000012', vat_payer: true }).returning('id').executeTakeFirstOrThrow();
    const { id: companyBankAccountId } = await trx
      .insertInto('company_bank_account')
      .values({ org_id: orgId, company_id: companyId, account_number: '000-0000000000012-62', status: 'confirmed', is_default: true, valid_from: '2026-01-01' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id: locationId } = await trx.insertInto('location').values({ org_id: orgId, company_id: companyId, name: `Café ${label}` }).returning('id').executeTakeFirstOrThrow();
    const { id: supplierId } = await trx.insertInto('supplier').values({ org_id: orgId, company_id: companyId, name: `Supplier ${label}`, pib: '100000029', valid_from: '2026-01-01' }).returning('id').executeTakeFirstOrThrow();
    const { id: supplierBankAccountId } = await trx
      .insertInto('supplier_bank_account')
      .values({ org_id: orgId, supplier_id: supplierId, account_number: '000-0000000000001-95', status: 'confirmed', valid_from: '2026-01-01' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id: itemId } = await trx
      .insertInto('item')
      .values({ org_id: orgId, company_id: companyId, code: 'beans', name: 'Espresso beans 1 kg', unit: 'kom', recipe_unit: 'g', recipe_factor: new Decimal(1000), valid_from: '2026-01-01' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id: supplierItemId } = await trx
      .insertInto('supplier_item')
      .values({ org_id: orgId, supplier_id: supplierId, item_id: itemId, supplier_code: 'ZP-ESP-1000', supplier_name: 'Espresso beans 1 kg', unit: 'kom', valid_from: '2026-01-01' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id: itemProposalId } = await trx
      .insertInto('item_mapping_proposal')
      .values({
        org_id: orgId,
        company_id: companyId,
        supplier_id: supplierId,
        supplier_code: 'ZP-SUG-1',
        supplier_name: 'Sugar sticks 5 g',
        unit: 'kut',
        line_text: '2. ZP-SUG-1 Sugar sticks 5 g kut 2',
        source: toJsonb<SourceRef>({ locator: { kind: 'line', n: 2 } }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const documentId = await insertDocument(trx, { orgId, companyId }, {
      kind: 'invoice',
      channel: 'upload',
      bytes: Buffer.from(`fixture invoice ${label} ${orgId}`),
      mediaType: 'application/pdf',
      supplierId,
      number: 'F-1',
      receivedBy: userId,
    });
    const { id: receiptId } = await trx
      .insertInto('receipt')
      .values({ org_id: orgId, company_id: companyId, location_id: locationId, supplier_id: supplierId, delivery_note_no: 'OT-1', delivery_date: '2026-11-26', created_by: userId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id: receiptLineId } = await trx
      .insertInto('receipt_line')
      .values({
        org_id: orgId,
        receipt_id: receiptId,
        line_no: 1,
        item_id: itemId,
        supplier_code: 'ZP-ESP-1000',
        name: 'Espresso beans 1 kg',
        quantity: new Decimal(20),
        unit: 'kom',
        sources: toJsonb<Record<string, SourceRef>>({ quantity: { locator: { kind: 'user', userId, at: '2026-11-26T09:00:00Z' } } }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id: caseId } = await trx
      .insertInto('ap_case')
      .values({ org_id: orgId, company_id: companyId, location_id: locationId, supplier_id: supplierId, match_type: 'three_way', state: 'matching', invoice_document_id: documentId, receipt_id: receiptId, invoice_no: 'F-1', register_no: 'F-1' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { orgId, userId, companyId, companyBankAccountId, locationId, supplierId, supplierBankAccountId, itemId, supplierItemId, itemProposalId, documentId, receiptId, receiptLineId, caseId };
  });
}

export interface TenantTable {
  schema: string;
  table: string;
  column: 'org_id' | 'id'; // the column the tenant policy filters on
}

// Every table (and partition) the tenant policy must cover, read from the
// catalog rather than listed by hand, so a table added on any branch is
// included: each table with an org_id column, plus organization (filtered on
// its id).
export async function tenantTables(db: Db): Promise<TenantTable[]> {
  const { rows } = await sql<TenantTable>`
    select n.nspname as schema, c.relname as table,
      case when n.nspname = 'public' and c.relname = 'organization' then 'id' else 'org_id' end as column
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema') and left(n.nspname, 3) <> 'pg_'
      and (exists (select from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id' and a.attnum > 0 and not a.attisdropped)
        or (n.nspname = 'public' and c.relname = 'organization'))
    order by 1, 2`.execute(db);
  return rows;
}
