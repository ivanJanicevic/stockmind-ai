// Worker test helpers: a fresh test database (packages/db/test/helpers.ts)
// with the pgboss schema installed as the owner, the way db:migrate does it.

import { setTimeout as sleep } from 'node:timers/promises';

import { sql } from 'kysely';

import type { Db } from '../../../packages/db/src/client.js';
import { adminUrl, appUrl } from '../../../packages/db/src/client.js';
import { createTestDatabase, type TestDatabase } from '../../../packages/db/test/helpers.js';
import { installBoss } from '../src/boss.js';

export { SKIP_WITHOUT_DB, validAccount } from '../../../packages/db/test/helpers.js';

const urlFor = (base: string, database: string) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
};

export interface BossDatabase extends TestDatabase {
  appUrl: string; // the app login on this database, for pg-boss and child workers
}

export async function createBossDatabase(): Promise<BossDatabase> {
  const t = await createTestDatabase();
  await installBoss(urlFor(adminUrl(), t.name));
  return Object.assign(t, { appUrl: urlFor(appUrl(), t.name) });
}

export async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

// Read through the admin login (pg-boss's tables have no tenant filter anyway).
export async function jobState(db: Db, id: string): Promise<{ state: string; retryCount: number } | undefined> {
  const { rows } = await sql<{ state: string; retryCount: number }>`select state::text as state, retry_count as "retryCount" from pgboss.job where id = ${id}`.execute(db);
  return rows[0];
}

export async function jobCount(db: Db, name: string): Promise<number> {
  const { rows } = await sql<{ n: number }>`select count(*)::int as n from pgboss.job where name = ${name}`.execute(db);
  return rows[0]?.n ?? 0;
}
