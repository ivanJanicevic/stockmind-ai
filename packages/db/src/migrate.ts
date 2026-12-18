// Migration CLI (Kysely Migrator, ADR 007). Runs as the admin login
// (DATABASE_ADMIN_URL); each migration switches to stockmind_owner itself.
//   tsx packages/db/src/migrate.ts up     apply every pending migration
//   tsx packages/db/src/migrate.ts down   revert the last one
// Production is forward-only; down is for dev and staging.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Migrator, type Kysely, type MigrationResultSet } from 'kysely';

import { migrations } from '../migrations/index.js';
import { adminUrl, createDb } from './client.js';

// allowUnorderedMigrations: parallel branches add timestamp-named migrations
// (migrations/index.ts), which may land after a later one was applied.
export const migrator = (db: Kysely<any>) => new Migrator({ db, provider: { getMigrations: async () => migrations }, allowUnorderedMigrations: true });

function report({ error, results }: MigrationResultSet): void {
  for (const r of results ?? []) console.log(`${r.status === 'Success' ? 'ok' : r.status.toLowerCase()}  ${r.direction.toLowerCase()}  ${r.migrationName}`);
  if (results?.length === 0) console.log('nothing to migrate');
  if (error) throw error;
}

export async function migrateToLatest(url: string = adminUrl()): Promise<void> {
  const db = createDb(url);
  try {
    report(await migrator(db).migrateToLatest());
  } finally {
    await db.destroy();
  }
}

export async function migrateDown(url: string = adminUrl()): Promise<void> {
  const db = createDb(url);
  try {
    report(await migrator(db).migrateDown());
  } finally {
    await db.destroy();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const direction = process.argv[2] ?? 'up';
  if (direction !== 'up' && direction !== 'down') {
    console.error('usage: migrate.ts [up|down]');
    process.exit(2);
  }
  (direction === 'up' ? migrateToLatest() : migrateDown()).catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
