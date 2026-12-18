// The worker process: pg-boss as the app login, the registered jobs, and
// (later) the schedules. Run `npm run db:migrate` first; it installs the
// pgboss schema as the owner.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { WorkOptions } from 'pg-boss';

import { createDb, type Db } from '../../../packages/db/src/client.js';
import { getBoss, startBoss, stopBoss } from './boss.js';
import type { AnyJob } from './defineJob.js';

// Pipeline jobs are added by the epics that need them (E10 ports the
// prototype's dispatch / completePair / maybeStartReviewer here).
export const JOBS: readonly AnyJob[] = [];

// Cron placeholders, not scheduled yet: each is implemented in its own epic,
// which defines its job and calls boss.schedule(name, cron) for it.
export const SCHEDULES = [
  { name: 'sef.sync', cron: '*/15 * * * *' },
  { name: 'ap.deadline-scan', cron: '0 6 * * *' },
  { name: 'analytics.nightly', cron: '0 2 * * *' },
  { name: 'digest.weekly', cron: '0 7 * * 1' },
] as const;

// Creates each job's queues and starts a worker for it on the started boss.
export async function startWorker(db: Db, jobs: readonly AnyJob[], options: WorkOptions = {}): Promise<void> {
  const boss = getBoss();
  for (const job of jobs) {
    await job.createQueues(boss);
    await boss.work<unknown>(job.name, options, async (batch) => {
      for (const one of batch) await job.process(db, one);
    });
  }
}

async function main(): Promise<void> {
  const db = createDb();
  await startBoss();
  await startWorker(db, JOBS);
  const shutdown = async () => {
    await stopBoss({ graceful: true, timeout: 30_000 });
    await db.destroy();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  console.log(`worker started: ${JOBS.length} jobs`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
