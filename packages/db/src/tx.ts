// Transactions with the tenant set. Every request and job runs its queries in
// withTenant: set_config('app.org_id', …, true) is transaction-local (SET
// LOCAL), so a pooled connection never carries a tenant into the next
// transaction, and a query outside withTenant sees no tenant rows at all.
// Never use a session-level SET.

import { sql, type Transaction } from 'kysely';

import type { Db } from './client.js';
import type { Database } from './schema.js';

export type Tx = Transaction<Database>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function withTenant<T>(db: Db, orgId: string, fn: (trx: Tx) => Promise<T>): Promise<T> {
  if (!UUID.test(orgId)) throw new Error(`withTenant: "${orgId}" is not an organization id`);
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.org_id', ${orgId}, true)`.execute(trx);
    return fn(trx);
  });
}

// Support tooling across tenants: the transaction runs as stockmind_support,
// which bypasses row-level security. `db` must log in as a member of that
// role (adminUrl(), not the app login). Its use is audited in E04.
export function withAdmin<T>(db: Db, fn: (trx: Tx) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`set local role stockmind_support`.execute(trx);
    return fn(trx);
  });
}
