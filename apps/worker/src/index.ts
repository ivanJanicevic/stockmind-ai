// The worker process: pg-boss as the app login, the registered jobs, and
// (later) the schedules. Run `npm run db:migrate` first; it installs the
// pgboss schema as the owner.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { WorkOptions } from 'pg-boss';

import { createDb, type Db } from '../../../packages/db/src/client.js';
import { decideCase, matchCase, pairCase } from './ap/cases.js';
import { draftClaimJob, explainHoldJob } from './ap/claims.js';
import { extractInvoiceJob, extractNoteJob } from './ap/extract.js';
import { getBoss, startBoss, stopBoss } from './boss.js';
import type { AnyJob } from './defineJob.js';

// Pipeline jobs, added by the epics that need them. AP (E10-T1): the two
// reading jobs and the case jobs; their events are in ap/events.ts. E10-T5:
// the hold explanation and the claim draft.
export const JOBS: readonly AnyJob[] = [extractInvoiceJob, extractNoteJob, pairCase, matchCase, decideCase, explainHoldJob, draftClaimJob];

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
  // TODO(E02-T2): configurePipeline({ provider }) with the real AgentRuntime
  // adapter. Until then every reading fails closed into needs_manual_reading.
  // Pairing is by reference (ap/pairing.ts), the default in ap/seams.ts.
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
