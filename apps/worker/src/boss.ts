// pg-boss on our Postgres (ADR 002, plan D1 / D6).
//
// Two logins, like the rest of the database:
// - installBoss (part of `npm run db:migrate`) runs as the admin login with
//   role stockmind_owner, so the owner owns the pgboss schema exactly as it
//   owns ours; it then grants the app and support roles DML only.
// - startBoss is what the worker (and later the API, to send jobs) uses: it
//   logs in as stockmind_app, never migrates and never runs DDL.
// pg-boss's tables stay outside row-level security (they hold no tenant
// rows, only ids and orgId); tenant data is only touched in run.ts.
//
//   tsx apps/worker/src/boss.ts     install or upgrade the pgboss schema

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { PgBoss, type ConstructorOptions, type StopOptions } from 'pg-boss';

import { adminUrl, appUrl } from '../../../packages/db/src/client.js';

export const BOSS_SCHEMA = 'pgboss';

const ROLES = 'stockmind_app, stockmind_support';

const GRANTS = `
grant usage on schema ${BOSS_SCHEMA} to ${ROLES};
grant select, insert, update, delete on all tables in schema ${BOSS_SCHEMA} to ${ROLES};
grant usage, select on all sequences in schema ${BOSS_SCHEMA} to ${ROLES};
grant execute on all functions in schema ${BOSS_SCHEMA} to ${ROLES};
alter default privileges for role stockmind_owner in schema ${BOSS_SCHEMA} grant select, insert, update, delete on tables to ${ROLES};
alter default privileges for role stockmind_owner in schema ${BOSS_SCHEMA} grant usage, select on sequences to ${ROLES};
`;

const logError = (err: Error) => console.error('pg-boss:', err);

// Installs the pgboss schema, or migrates it to this pg-boss version, as
// stockmind_owner. Idempotent. `url` is an admin login that is a member of
// stockmind_owner (0001_roles) and may create schemas.
export async function installBoss(url: string = adminUrl()): Promise<void> {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`create schema if not exists ${BOSS_SCHEMA} authorization stockmind_owner`);
    const boss = new PgBoss({
      connectionString: url,
      options: '-c role=stockmind_owner', // every pg-boss connection runs as the owner
      schema: BOSS_SCHEMA,
      max: 2,
      migrate: true,
      createSchema: false,
      supervise: false,
      schedule: false,
      registerInstance: false,
    });
    boss.on('error', logError);
    await boss.start();
    await boss.stop({ graceful: false });
    await admin.query('set role stockmind_owner');
    await admin.query(GRANTS);
  } finally {
    await admin.end();
  }
}

let current: PgBoss | null = null;

// Starts the process's pg-boss instance as the app login. defineJob's send()
// uses it, so start it before sending. `options` overrides the defaults
// (tests pass their database's connectionString and short intervals).
export async function startBoss(options: ConstructorOptions = {}): Promise<PgBoss> {
  if (current) throw new Error('pg-boss is already started in this process');
  const boss = new PgBoss({
    connectionString: appUrl(),
    schema: BOSS_SCHEMA,
    migrate: false, // installBoss migrates; the app role can't run DDL
    createSchema: false,
    reindex: false, // REINDEX needs the owner
    ...options,
  });
  boss.on('error', logError);
  await boss.start();
  current = boss;
  return boss;
}

export function getBoss(): PgBoss {
  if (!current) throw new Error('pg-boss is not started: call startBoss() first');
  return current;
}

export async function stopBoss(options: StopOptions = {}): Promise<void> {
  const boss = current;
  current = null;
  await boss?.stop(options);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  installBoss().then(
    () => console.log(`ok  pg-boss schema ${BOSS_SCHEMA}`),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    }
  );
}
