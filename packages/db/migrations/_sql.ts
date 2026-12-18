// Shared pieces of the migrations. Migrations are raw SQL only (ADR 007):
// tables, row-level security, triggers and grants stay plain Postgres.

import { sql, type Kysely } from 'kysely';

// Runs the statements as stockmind_owner, so the owner role owns every table,
// function and policy. The migrating login must be a member of the role
// (0001_roles grants it). The role is reset afterwards, because the Migrator
// records the migration in its own table in the same transaction.
export async function asOwner(db: Kysely<unknown>, statements: string): Promise<void> {
  await sql`set local role stockmind_owner`.execute(db);
  await sql.raw(statements).execute(db);
  await sql`reset role`.execute(db);
}

// The tenant filter. `nullif` because current_setting returns '' (not null)
// on a pooled connection after a transaction that set app.org_id has ended:
// no tenant set means no rows, never all rows.
export const CURRENT_ORG = `nullif(current_setting('app.org_id', true), '')::uuid`;

// Row-level security for a tenant table: ENABLE + FORCE (the owner doesn't
// bypass it either) and the one policy, for reads and writes.
export const tenantTable = (table: string, column = 'org_id') => `
alter table ${table} enable row level security;
alter table ${table} force row level security;
create policy tenant_isolation on ${table} using (${column} = ${CURRENT_ORG}) with check (${column} = ${CURRENT_ORG});
`;

// A lowercase hex sha256.
export const SHA256 = `'^[0-9a-f]{64}$'`;

// Validity of a versioned master-data row: valid_from inclusive, valid_to
// inclusive or open.
export const VALIDITY = `
  valid_from date not null,
  valid_to date,
  version integer not null default 1 check (version >= 1),
  check (valid_to is null or valid_to >= valid_from)`;
