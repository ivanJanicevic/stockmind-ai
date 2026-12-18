// Support reads over pg-boss's tables and a dead-letter replay (plan E03-T4,
// "admin view"). No HTTP yet. Call these inside withAdmin (stockmind_support,
// granted DML on the pgboss schema by installBoss): jobs of every tenant are
// listed, and pg-boss's tables have no row-level security.

import { sql } from 'kysely';
import { fromKysely, type PgBoss } from 'pg-boss';

import type { Tx } from '../../../packages/db/src/tx.js';
import { BOSS_SCHEMA } from './boss.js';
import type { AnyJob } from './defineJob.js';

const JOB = sql.id(BOSS_SCHEMA, 'job');
const QUEUE = sql.id(BOSS_SCHEMA, 'queue');

export interface QueueDepth {
  name: string;
  deadLetter: string | null;
  queued: number; // created or retry, including deferred
  active: number;
  failed: number; // retained failed jobs
}

export async function queueDepth(trx: Tx): Promise<QueueDepth[]> {
  const { rows } = await sql<QueueDepth>`
    select q.name,
           q.dead_letter as "deadLetter",
           (count(j.id) filter (where j.state in ('created', 'retry')))::int as queued,
           (count(j.id) filter (where j.state = 'active'))::int as active,
           (count(j.id) filter (where j.state = 'failed'))::int as failed
      from ${QUEUE} q
      left join ${JOB} j on j.name = q.name
     group by q.name, q.dead_letter
     order by q.name`.execute(trx);
  return rows;
}

export interface FailedJob {
  id: string;
  name: string;
  retryCount: number;
  createdOn: Date;
  completedOn: Date | null;
  output: unknown; // the last error, as pg-boss stored it
}

// Jobs that failed their last retry, newest first. Each one also has a copy
// in its dead-letter queue (see deadLetters / replayDeadLetters).
export async function failedJobs(trx: Tx, { name, limit = 100 }: { name?: string; limit?: number } = {}): Promise<FailedJob[]> {
  const { rows } = await sql<FailedJob>`
    select id, name, retry_count as "retryCount", created_on as "createdOn", completed_on as "completedOn", output
      from ${JOB}
     where state = 'failed' ${name === undefined ? sql`` : sql`and name = ${name}`}
     order by completed_on desc nulls last
     limit ${limit}`.execute(trx);
  return rows;
}

export interface DeadLetter {
  id: string;
  sourceName: string | null;
  sourceId: string | null;
  createdOn: Date;
  data: unknown; // ids and orgId only
}

// Jobs waiting in a job's dead-letter queue, oldest first.
export async function deadLetters(trx: Tx, job: AnyJob, limit = 100): Promise<DeadLetter[]> {
  const { rows } = await sql<DeadLetter>`
    select id, source_name as "sourceName", source_id as "sourceId", created_on as "createdOn", data
      from ${JOB}
     where name = ${job.deadLetter} and state in ('created', 'retry')
     order by created_on
     limit ${limit}`.execute(trx);
  return rows;
}

// Moves dead-lettered jobs back into their queue (all of them, or only
// `ids`), inside the caller's transaction. A replayed job still goes through
// run.ts, so one whose earlier attempt had committed does nothing.
export function replayDeadLetters(trx: Tx, boss: PgBoss, job: AnyJob, ids?: string[]): Promise<number> {
  return boss.redrive(job.deadLetter, { db: fromKysely(trx), sourceName: job.name, ...(ids ? { ids } : {}) });
}
